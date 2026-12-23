import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as events from 'aws-cdk-lib/aws-events';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
import { DcvConnectionGateway } from './constructs/dcv-gateway';
import { MachineLaunchTemplates } from './constructs/launch-templates';
import { MachineLifecycleAutomation } from './constructs/lifecycle-automation';
import { MachineSecurityGroups } from './constructs/security-groups';
import { WorkerInstanceIdentity } from './constructs/worker-role';

export interface ExorigL1MachineRuntimeStackProps extends cdk.StackProps {
  readonly vpc: ec2.IVpc;
  readonly stateBucket: s3.IBucket;
  readonly artifactsBucket: s3.IBucket;
  readonly machinesTable: dynamodb.ITable;
  readonly encryptionKey: kms.IKey;
  readonly eventBus: events.IEventBus;
  readonly oidcIssuerUrl: string;
  readonly tenantPermissionsBoundary?: iam.IManagedPolicy;
  readonly linuxAmiId?: string;
  readonly windowsAmiId?: string;
  readonly dcvClientCidr?: string;
  readonly dcvGatewayHostname?: string;
}

/**
 * L1 Machine Runtime Stack (`ExorigL1MachineRuntimeStack`).
 *
 * Pure Computer-as-a-Service layer (strictly domain-agnostic):
 * - Zero-SSH Security Groups (SSM Session Manager, internal VPC Lore 41337/41339, DCV 8443)
 * - Strict least-privilege Worker IAM Role & Instance Profile
 * - EC2 Launch Templates for Linux `headless` and Windows `virtual-gui` (IMDSv2 required, encrypted EBS)
 * - Idle Reaper Lambda (`ttl_idle_minutes` / `ttl_max_minutes`) + Spot 2-min Interruption Warning handler
 * - NICE DCV Connection Gateway streaming endpoint configuration
 */
export class ExorigL1MachineRuntimeStack extends cdk.Stack {
  public readonly securityGroups: MachineSecurityGroups;
  public readonly workerIdentity: WorkerInstanceIdentity;
  public readonly launchTemplates: MachineLaunchTemplates;
  public readonly lifecycle: MachineLifecycleAutomation;
  public readonly dcvGateway: DcvConnectionGateway;

  constructor(scope: Construct, id: string, props: ExorigL1MachineRuntimeStackProps) {
    super(scope, id, props);

    cdk.Tags.of(this).add('Project', 'exorig');
    cdk.Tags.of(this).add('Layer', 'L1');
    cdk.Tags.of(this).add('ManagedBy', 'cdk');

    this.securityGroups = new MachineSecurityGroups(this, 'SecurityGroups', {
      vpc: props.vpc,
      dcvClientCidr: props.dcvClientCidr,
    });

    this.workerIdentity = new WorkerInstanceIdentity(this, 'WorkerIdentity', {
      stateBucket: props.stateBucket,
      artifactsBucket: props.artifactsBucket,
      encryptionKey: props.encryptionKey,
      permissionsBoundary: props.tenantPermissionsBoundary,
    });

    this.launchTemplates = new MachineLaunchTemplates(this, 'LaunchTemplates', {
      securityGroup: this.securityGroups.workerSecurityGroup,
      instanceProfile: this.workerIdentity.instanceProfile,
      encryptionKey: props.encryptionKey,
      linuxAmiId: props.linuxAmiId,
      windowsAmiId: props.windowsAmiId,
    });

    this.lifecycle = new MachineLifecycleAutomation(this, 'LifecycleAutomation', {
      machinesTable: props.machinesTable,
      eventBus: props.eventBus,
    });

    this.dcvGateway = new DcvConnectionGateway(this, 'DcvConnectionGateway', {
      securityGroup: this.securityGroups.dcvGatewaySecurityGroup,
      encryptionKey: props.encryptionKey,
      oidcIssuerUrl: props.oidcIssuerUrl,
      gatewayHostname: props.dcvGatewayHostname,
    });

    new cdk.CfnOutput(this, 'WorkerSecurityGroupId', {
      value: this.securityGroups.workerSecurityGroup.securityGroupId,
    });
    new cdk.CfnOutput(this, 'DcvGatewaySecurityGroupId', {
      value: this.securityGroups.dcvGatewaySecurityGroup.securityGroupId,
    });
    new cdk.CfnOutput(this, 'HubSecurityGroupId', {
      value: this.securityGroups.hubSecurityGroup.securityGroupId,
    });
    new cdk.CfnOutput(this, 'WorkerInstanceProfileArn', {
      value: this.workerIdentity.instanceProfile.instanceProfileArn,
    });
    new cdk.CfnOutput(this, 'LinuxHeadlessLaunchTemplateId', {
      value: this.launchTemplates.linuxHeadlessTemplate.launchTemplateId ?? '',
    });
    new cdk.CfnOutput(this, 'WindowsVirtualGuiLaunchTemplateId', {
      value: this.launchTemplates.windowsVirtualGuiTemplate.launchTemplateId ?? '',
    });
    new cdk.CfnOutput(this, 'DcvGatewayConfigParameterName', {
      value: this.dcvGateway.configParameter.parameterName,
    });
    new cdk.CfnOutput(this, 'DcvGatewayLaunchTemplateId', {
      value: this.dcvGateway.gatewayLaunchTemplate.launchTemplateId ?? '',
    });
  }
}
