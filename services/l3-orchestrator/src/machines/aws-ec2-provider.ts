import {
  DescribeInstancesCommand,
  EC2Client,
  RunInstancesCommand,
  StartInstancesCommand,
  StopInstancesCommand,
  TerminateInstancesCommand,
  type _InstanceType,
  type RunInstancesCommandInput,
} from '@aws-sdk/client-ec2';
import {
  GetCommandInvocationCommand,
  SSMClient,
  SendCommandCommand,
} from '@aws-sdk/client-ssm';
import type {
  ComputeClass,
  DisplayStreamOptions,
  DisplayStreamTicket,
  ExecOptions,
  ExecResult,
  MachineHandle,
  MachineSpec,
} from '../types.js';
import type { L0BudgetGate, MachineProvider } from './provider.js';

export interface AwsEc2MachineProviderConfig {
  region: string;
  ec2Client?: Pick<EC2Client, 'send'>;
  ssmClient?: Pick<SSMClient, 'send'>;
  budgetGate: L0BudgetGate;
  defaultSubnetId?: string;
  defaultSecurityGroupIds?: string[];
  defaultIamInstanceProfileArn?: string;
  dcvGatewayBaseUrl?: string;
  sidecarPort?: number;
  artifactsBucket?: string;
  ssmPollIntervalMs?: number;
  ssmPollMaxAttempts?: number;
}

const COMPUTE_TO_INSTANCE_TYPE: Record<ComputeClass, _InstanceType> = {
  'cpu-small': 'c7i.large',
  'cpu-large': 'c7i.2xlarge',
  'gpu-l4': 'g6.xlarge',
  'gpu-a10g': 'g5.xlarge',
};

export class AwsEc2MachineProvider implements MachineProvider {
  readonly driverName = 'aws-ec2';
  private readonly ec2: Pick<EC2Client, 'send'>;
  private readonly ssm: Pick<SSMClient, 'send'>;
  private readonly config: AwsEc2MachineProviderConfig;
  private readonly handles = new Map<string, MachineHandle>();

  constructor(config: AwsEc2MachineProviderConfig) {
    this.config = config;
    this.ec2 = config.ec2Client ?? new EC2Client({ region: config.region });
    this.ssm = config.ssmClient ?? new SSMClient({ region: config.region });
  }

  async spawn(tenantId: string, spec: MachineSpec): Promise<MachineHandle> {
    if (!tenantId || tenantId.trim().length === 0) {
      throw new Error('tenantId is required to spawn an EC2 machine');
    }

    // Enforce L0 realtime budget gate BEFORE launching compute
    await this.config.budgetGate.assertCanSpawn(tenantId, spec);

    const instanceType = COMPUTE_TO_INSTANCE_TYPE[spec.compute];
    const tags = [
      { Key: 'Project', Value: 'exorig' },
      { Key: 'TenantId', Value: tenantId },
      { Key: 'Role', Value: 'exorig-worker' },
      { Key: 'ManagedBy', Value: 'exorig-l3' },
      { Key: 'ComputeClass', Value: spec.compute },
      { Key: 'DisplayMode', Value: spec.display },
      { Key: 'OsType', Value: spec.os },
      { Key: 'TtlIdleMinutes', Value: String(spec.ttlIdleMinutes) },
      { Key: 'TtlMaxMinutes', Value: String(spec.ttlMaxMinutes) },
    ];

    const subnetId = spec.subnetId ?? this.config.defaultSubnetId;
    const securityGroupIds =
      spec.securityGroupIds ?? this.config.defaultSecurityGroupIds;
    const profileArn =
      spec.iamInstanceProfileArn ?? this.config.defaultIamInstanceProfileArn;

    const input: RunInstancesCommandInput = {
      ImageId: spec.imageId,
      InstanceType: instanceType,
      MinCount: 1,
      MaxCount: 1,
      MetadataOptions: {
        HttpEndpoint: 'enabled',
        HttpTokens: 'required',
        HttpPutResponseHopLimit: 2,
      },
      SubnetId: subnetId,
      SecurityGroupIds: securityGroupIds,
      IamInstanceProfile: profileArn ? { Arn: profileArn } : undefined,
      UserData: spec.userDataBase64,
      InstanceMarketOptions:
        spec.pricing === 'spot'
          ? {
              MarketType: 'spot',
              SpotOptions: {
                SpotInstanceType: 'one-time',
                InstanceInterruptionBehavior: 'terminate',
              },
            }
          : undefined,
      TagSpecifications: [
        { ResourceType: 'instance', Tags: tags },
        { ResourceType: 'volume', Tags: tags },
      ],
    };

    const output = await this.ec2.send(new RunInstancesCommand(input));
    const instance = output.Instances?.[0];
    if (!instance?.InstanceId) {
      throw new Error('EC2 RunInstances did not return an InstanceId');
    }

    const sidecarPort = this.config.sidecarPort ?? 9443;
    const privateIp = instance.PrivateIpAddress;
    const handle: MachineHandle = {
      machineId: instance.InstanceId,
      tenantId,
      spec,
      status: 'running',
      actualProvider: 'aws-ec2',
      actual_provider: 'aws-ec2',
      routingReason: 'explicit_aws_ec2',
      routing_reason: 'explicit_aws_ec2',
      privateIp,
      sidecarWsUrl: privateIp ? `ws://${privateIp}:${sidecarPort}/acp` : undefined,
      createdAt: new Date().toISOString(),
    };
    this.handles.set(handle.machineId, handle);
    return handle;
  }

  async exec(
    machineId: string,
    cmd: string,
    options: ExecOptions = { session: 'shell' },
  ): Promise<ExecResult> {
    const handle = this.handles.get(machineId);
    const isWindows = handle?.spec.os === 'windows';
    const documentName = isWindows
      ? 'AWS-RunPowerShellScript'
      : 'AWS-RunShellScript';

    const wrappedCmd =
      options.session === 'gui'
        ? isWindows
          ? `exorig-sidecar gui-exec --command ${JSON.stringify(cmd)}`
          : `DISPLAY=:0 exorig-sidecar gui-exec --command ${JSON.stringify(cmd)}`
        : cmd;

    const sendOut = await this.ssm.send(
      new SendCommandCommand({
        InstanceIds: [machineId],
        DocumentName: documentName,
        Parameters: {
          commands: [wrappedCmd],
          ...(options.workingDirectory
            ? { workingDirectory: [options.workingDirectory] }
            : {}),
        },
        TimeoutSeconds: options.timeoutSeconds ?? 300,
      }),
    );

    const commandId = sendOut.Command?.CommandId;
    if (!commandId) {
      throw new Error('SSM SendCommand did not return a CommandId');
    }

    const pollInterval = this.config.ssmPollIntervalMs ?? 250;
    const maxAttempts = this.config.ssmPollMaxAttempts ?? 20;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const inv = await this.ssm.send(
        new GetCommandInvocationCommand({
          CommandId: commandId,
          InstanceId: machineId,
        }),
      );

      const status = inv.Status;
      if (
        status === 'Success' ||
        status === 'Failed' ||
        status === 'Cancelled' ||
        status === 'TimedOut'
      ) {
        return {
          exitCode: inv.ResponseCode ?? (status === 'Success' ? 0 : 1),
          stdout: inv.StandardOutputContent ?? '',
          stderr: inv.StandardErrorContent ?? '',
          commandId,
        };
      }

      if (pollInterval > 0) {
        await new Promise((r) => setTimeout(r, pollInterval));
      }
    }

    throw new Error(
      `Timed out waiting for SSM command ${commandId} on instance ${machineId}`,
    );
  }

  async screenshot(machineId: string): Promise<Buffer> {
    const res = await this.exec(
      machineId,
      'exorig-sidecar screenshot --format base64',
      { session: 'gui', timeoutSeconds: 30 },
    );
    if (res.exitCode !== 0) {
      throw new Error(`Screenshot command failed on ${machineId}: ${res.stderr}`);
    }
    return Buffer.from(res.stdout.trim(), 'base64');
  }

  async recordScreen(machineId: string, seconds: number): Promise<string> {
    const bucket = this.config.artifactsBucket ?? 'exorig-artifacts';
    const key = `recordings/${machineId}/${Date.now()}.mp4`;
    const targetUri = `s3://${bucket}/${key}`;
    const res = await this.exec(
      machineId,
      `exorig-sidecar record-screen --seconds ${Math.max(1, Math.floor(seconds))} --output ${targetUri}`,
      { session: 'gui', timeoutSeconds: Math.max(60, seconds + 30) },
    );
    if (res.exitCode !== 0) {
      throw new Error(`recordScreen failed on ${machineId}: ${res.stderr}`);
    }
    return res.stdout.trim() || targetUri;
  }

  async getDisplayStreamUrl(
    machineId: string,
    options: DisplayStreamOptions = { ttlMinutes: 30 },
  ): Promise<DisplayStreamTicket> {
    const gateway =
      this.config.dcvGatewayBaseUrl ?? 'https://dcv.exorig.internal';
    const expiresAt = new Date(
      Date.now() + options.ttlMinutes * 60_000,
    ).toISOString();
    const bitrateParam = options.maxBitrateKbps
      ? `&maxBitrateKbps=${options.maxBitrateKbps}`
      : '';
    return {
      machineId,
      url: `${gateway}/session/${encodeURIComponent(machineId)}?ttl=${options.ttlMinutes}${bitrateParam}`,
      expiresAt,
      protocol: 'nice-dcv',
    };
  }

  async stop(machineId: string): Promise<void> {
    await this.ec2.send(new StopInstancesCommand({ InstanceIds: [machineId] }));
    const handle = this.handles.get(machineId);
    if (handle) {
      handle.status = 'stopped';
    }
  }

  async start(machineId: string): Promise<MachineHandle> {
    await this.ec2.send(new StartInstancesCommand({ InstanceIds: [machineId] }));
    const desc = await this.ec2.send(
      new DescribeInstancesCommand({ InstanceIds: [machineId] }),
    );
    const inst = desc.Reservations?.[0]?.Instances?.[0];
    const existing = this.handles.get(machineId);
    const sidecarPort = this.config.sidecarPort ?? 9443;
    const privateIp = inst?.PrivateIpAddress ?? existing?.privateIp;

    const updated: MachineHandle = {
      machineId,
      tenantId: existing?.tenantId ?? 'unknown',
      spec: existing?.spec ?? {
        os: 'linux',
        compute: 'cpu-small',
        display: 'headless',
        scratchNvme: false,
        pricing: 'on-demand',
        imageId: inst?.ImageId ?? '',
        ttlIdleMinutes: 20,
        ttlMaxMinutes: 240,
      },
      status: 'running',
      privateIp,
      sidecarWsUrl: privateIp
        ? `ws://${privateIp}:${sidecarPort}/acp`
        : existing?.sidecarWsUrl,
      createdAt: existing?.createdAt ?? new Date().toISOString(),
    };
    this.handles.set(machineId, updated);
    return updated;
  }

  async destroy(machineId: string): Promise<void> {
    await this.ec2.send(
      new TerminateInstancesCommand({ InstanceIds: [machineId] }),
    );
    const handle = this.handles.get(machineId);
    if (handle) {
      handle.status = 'terminated';
    }
  }
}
