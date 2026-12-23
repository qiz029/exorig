import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import { Construct } from 'constructs';

export interface MachineLaunchTemplatesProps {
  readonly securityGroup: ec2.ISecurityGroup;
  readonly instanceProfile: iam.IInstanceProfile;
  readonly encryptionKey: kms.IKey;
  /**
   * Optional custom golden AMI ID built from `infra/images/linux-headless.pkr.hcl`.
   * Falls back to AWS SSM latest Amazon Linux 2023 AMI parameter when omitted.
   */
  readonly linuxAmiId?: string;
  /**
   * Optional custom golden AMI ID built from `infra/images/windows-virtual-gui.pkr.hcl`.
   * Falls back to AWS SSM latest Windows Server 2022 Full Base AMI parameter when omitted.
   */
  readonly windowsAmiId?: string;
}

/**
 * L1 EC2 Launch Templates for pure compute workstations:
 * 1. Linux `headless` (`c7i.large` default — non-burstable, avoids T3/T4g CPU credit traps)
 * 2. Windows `virtual-gui` (`g6.xlarge` default — GPU + local NVMe instance store + NICE DCV)
 *
 * Security & cost invariants enforced on BOTH templates:
 * - IMDSv2 strictly required (`HttpTokens=required`, `HttpPutResponseHopLimit=2`)
 * - Encrypted GP3 EBS root volumes using L0 KMS key with `DeleteOnTermination: true`
 * - Zero SSH key pairs attached (SSM Session Manager only)
 * - Strict least-privilege Worker Instance Profile and zero-SSH Security Group
 */
export class MachineLaunchTemplates extends Construct {
  public readonly linuxHeadlessTemplate: ec2.LaunchTemplate;
  public readonly windowsVirtualGuiTemplate: ec2.LaunchTemplate;

  constructor(scope: Construct, id: string, props: MachineLaunchTemplatesProps) {
    super(scope, id);

    const stack = cdk.Stack.of(this);

    const linuxMachineImage = props.linuxAmiId
      ? ec2.MachineImage.genericLinux({ [stack.region]: props.linuxAmiId })
      : ec2.MachineImage.fromSsmParameter(
          '/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64',
          { os: ec2.OperatingSystemType.LINUX },
        );

    const windowsMachineImage = props.windowsAmiId
      ? ec2.MachineImage.genericWindows({ [stack.region]: props.windowsAmiId })
      : ec2.MachineImage.fromSsmParameter(
          '/aws/service/ami-windows-latest/Windows_Server-2022-English-Full-Base',
          { os: ec2.OperatingSystemType.WINDOWS },
        );

    const linuxUserData = ec2.UserData.forLinux();
    linuxUserData.addCommands(
      'set -euo pipefail',
      'if [ -x /usr/local/bin/exorig-init-nvme.sh ]; then /usr/local/bin/exorig-init-nvme.sh; fi',
      'systemctl enable --now amazon-ssm-agent || true',
      'if systemctl list-unit-files | grep -q exorig-sidecar.service; then systemctl restart exorig-sidecar.service; fi',
    );

    const windowsUserData = ec2.UserData.forWindows();
    windowsUserData.addCommands(
      '$ErrorActionPreference = "Continue"',
      'if (Test-Path "C:\\ProgramData\\ExoRig\\scripts\\init-nvme-scratch.ps1") { & "C:\\ProgramData\\ExoRig\\scripts\\init-nvme-scratch.ps1" }',
      'if (Get-Service -Name "dcvserver" -ErrorAction SilentlyContinue) { Restart-Service -Name "dcvserver" -Force }',
      'if (Get-Service -Name "ExoRigSidecar" -ErrorAction SilentlyContinue) { Start-Service -Name "ExoRigSidecar" }',
    );

    this.linuxHeadlessTemplate = new ec2.LaunchTemplate(this, 'LinuxHeadlessTemplate', {
      launchTemplateName: 'exorig-l1-linux-headless',
      versionDescription: 'L1 Linux headless workstation (IMDSv2 required, encrypted ephemeral EBS)',
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.C7I, ec2.InstanceSize.LARGE),
      machineImage: linuxMachineImage,
      instanceProfile: props.instanceProfile,
      securityGroup: props.securityGroup,
      httpEndpoint: true,
      httpTokens: ec2.LaunchTemplateHttpTokens.REQUIRED,
      httpPutResponseHopLimit: 2,
      ebsOptimized: true,
      userData: linuxUserData,
      blockDevices: [
        {
          deviceName: '/dev/xvda',
          volume: ec2.BlockDeviceVolume.ebs(50, {
            volumeType: ec2.EbsDeviceVolumeType.GP3,
            encrypted: true,
            kmsKey: props.encryptionKey,
            deleteOnTermination: true,
          }),
        },
      ],
    });

    cdk.Tags.of(this.linuxHeadlessTemplate).add('Project', 'exorig');
    cdk.Tags.of(this.linuxHeadlessTemplate).add('Layer', 'L1');
    cdk.Tags.of(this.linuxHeadlessTemplate).add('Role', 'worker');
    cdk.Tags.of(this.linuxHeadlessTemplate).add('OsFamily', 'linux');
    cdk.Tags.of(this.linuxHeadlessTemplate).add('DisplayMode', 'headless');

    this.windowsVirtualGuiTemplate = new ec2.LaunchTemplate(this, 'WindowsVirtualGuiTemplate', {
      launchTemplateName: 'exorig-l1-windows-virtual-gui',
      versionDescription:
        'L1 Windows virtual-gui GPU workstation (IMDSv2 required, encrypted ephemeral EBS)',
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.G6, ec2.InstanceSize.XLARGE),
      machineImage: windowsMachineImage,
      instanceProfile: props.instanceProfile,
      securityGroup: props.securityGroup,
      httpEndpoint: true,
      httpTokens: ec2.LaunchTemplateHttpTokens.REQUIRED,
      httpPutResponseHopLimit: 2,
      ebsOptimized: true,
      userData: windowsUserData,
      blockDevices: [
        {
          deviceName: '/dev/sda1',
          volume: ec2.BlockDeviceVolume.ebs(120, {
            volumeType: ec2.EbsDeviceVolumeType.GP3,
            encrypted: true,
            kmsKey: props.encryptionKey,
            deleteOnTermination: true,
          }),
        },
      ],
    });

    cdk.Tags.of(this.windowsVirtualGuiTemplate).add('Project', 'exorig');
    cdk.Tags.of(this.windowsVirtualGuiTemplate).add('Layer', 'L1');
    cdk.Tags.of(this.windowsVirtualGuiTemplate).add('Role', 'worker');
    cdk.Tags.of(this.windowsVirtualGuiTemplate).add('OsFamily', 'windows');
    cdk.Tags.of(this.windowsVirtualGuiTemplate).add('DisplayMode', 'virtual-gui');
  }
}
