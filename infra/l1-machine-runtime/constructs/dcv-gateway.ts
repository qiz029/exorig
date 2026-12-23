import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';

export interface DcvGatewayConfigProps {
  readonly securityGroup: ec2.ISecurityGroup;
  readonly encryptionKey: kms.IKey;
  readonly oidcIssuerUrl: string;
  /**
   * Optional custom domain or hostname where the NICE DCV Connection Gateway will be exposed.
   * @default 'dcv.exorig.dev'
   */
  readonly gatewayHostname?: string;
  /**
   * Default streaming bitrate cap in kbps to prevent unbounded AWS egress charges.
   * @default 15000
   */
  readonly maxBandwidthKbps?: number;
  /**
   * Default display stream ticket TTL in minutes.
   * @default 30
   */
  readonly defaultTicketTtlMinutes?: number;
}

/**
 * NICE DCV Connection Gateway configuration and launch template placeholder.
 *
 * Keeps interactive 60fps display streaming completely decoupled from virtual desktop execution:
 * - Zero egress bandwidth while no human viewer is connected.
 * - On-demand authenticated streaming via NICE DCV Connection Gateway (TLS + QUIC 8443).
 * - OIDC issuer URL wired from L0 Cognito for ticket validation.
 * - Default bitrate cap (`maxBandwidthKbps`) prevents runaway egress spend.
 */
export class DcvConnectionGateway extends Construct {
  public readonly gatewayRole: iam.Role;
  public readonly gatewayInstanceProfile: iam.InstanceProfile;
  public readonly gatewayLaunchTemplate: ec2.LaunchTemplate;
  public readonly configParameter: ssm.StringParameter;

  constructor(scope: Construct, id: string, props: DcvGatewayConfigProps) {
    super(scope, id);

    const stack = cdk.Stack.of(this);
    const gatewayHostname = props.gatewayHostname ?? 'dcv.exorig.dev';
    const maxBandwidthKbps = props.maxBandwidthKbps ?? 15000;
    const defaultTicketTtlMinutes = props.defaultTicketTtlMinutes ?? 30;

    this.gatewayRole = new iam.Role(this, 'GatewayRole', {
      roleName: `exorig-l1-dcv-gateway-role-${stack.region}`,
      description: 'Least-privilege role for NICE DCV Connection Gateway node',
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore'),
      ],
    });

    this.gatewayRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'AllowReadDcvConfigParameter',
        effect: iam.Effect.ALLOW,
        actions: ['ssm:GetParameter', 'ssm:GetParameters'],
        resources: [
          `arn:${stack.partition}:ssm:${stack.region}:${stack.account}:parameter/exorig/l1/dcv/*`,
        ],
      }),
    );

    this.gatewayRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'AllowDescribeExorigTargets',
        effect: iam.Effect.ALLOW,
        actions: ['ec2:DescribeInstances'],
        resources: ['*'],
      }),
    );

    this.gatewayInstanceProfile = new iam.InstanceProfile(this, 'GatewayInstanceProfile', {
      instanceProfileName: `exorig-l1-dcv-gateway-profile-${stack.region}`,
      role: this.gatewayRole,
    });

    this.configParameter = new ssm.StringParameter(this, 'DcvGatewayConfigParam', {
      parameterName: '/exorig/l1/dcv/config',
      description: 'NICE DCV Connection Gateway runtime & streaming endpoint configuration',
      stringValue: JSON.stringify({
        endpoint: `https://${gatewayHostname}:8443`,
        port: 8443,
        quicEnabled: true,
        oidcIssuerUrl: props.oidcIssuerUrl,
        maxBandwidthKbps,
        defaultTicketTtlMinutes,
        sessionResolverPath: '/resolve-session',
      }),
    });

    const userData = ec2.UserData.forLinux();
    userData.addCommands(
      'set -euo pipefail',
      'dnf update -y',
      'mkdir -p /etc/dcv-connection-gateway',
      'cat <<EOF > /etc/dcv-connection-gateway/dcv-connection-gateway.conf',
      '[gateway]',
      'web-listen-endpoints = ["0.0.0.0:8443"]',
      'quic-listen-endpoints = ["0.0.0.0:8443"]',
      '[resolver]',
      'url = "https://127.0.0.1:8444/resolve-session"',
      '[web-resources]',
      'url = "https://127.0.0.1:8444/static"',
      'EOF',
      'systemctl enable --now amazon-ssm-agent || true',
    );

    this.gatewayLaunchTemplate = new ec2.LaunchTemplate(this, 'GatewayLaunchTemplate', {
      launchTemplateName: 'exorig-l1-dcv-connection-gateway',
      versionDescription: 'NICE DCV Connection Gateway node (IMDSv2 required, encrypted EBS)',
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.C7I, ec2.InstanceSize.MEDIUM),
      machineImage: ec2.MachineImage.fromSsmParameter(
        '/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64',
        { os: ec2.OperatingSystemType.LINUX },
      ),
      instanceProfile: this.gatewayInstanceProfile,
      securityGroup: props.securityGroup,
      httpEndpoint: true,
      httpTokens: ec2.LaunchTemplateHttpTokens.REQUIRED,
      httpPutResponseHopLimit: 2,
      ebsOptimized: true,
      userData,
      blockDevices: [
        {
          deviceName: '/dev/xvda',
          volume: ec2.BlockDeviceVolume.ebs(30, {
            volumeType: ec2.EbsDeviceVolumeType.GP3,
            encrypted: true,
            kmsKey: props.encryptionKey,
            deleteOnTermination: true,
          }),
        },
      ],
    });

    cdk.Tags.of(this.gatewayLaunchTemplate).add('Project', 'exorig');
    cdk.Tags.of(this.gatewayLaunchTemplate).add('Layer', 'L1');
    cdk.Tags.of(this.gatewayLaunchTemplate).add('Role', 'dcv-gateway');
  }
}
