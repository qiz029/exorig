import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  RunInstancesCommand,
  StopInstancesCommand,
  TerminateInstancesCommand,
} from '@aws-sdk/client-ec2';
import {
  GetCommandInvocationCommand,
  SendCommandCommand,
} from '@aws-sdk/client-ssm';
import {
  AwsEc2MachineProvider,
  BudgetExceededError,
  InMemoryBudgetGate,
} from '../src/machines/index.js';
import type { MachineSpec } from '../src/types.js';

const gpuSpec: MachineSpec = {
  os: 'windows',
  compute: 'gpu-l4',
  display: 'virtual-gui',
  scratchNvme: true,
  pricing: 'spot',
  imageId: 'ami-0123456789abcdef0',
  ttlIdleMinutes: 20,
  ttlMaxMinutes: 240,
};

describe('AwsEc2MachineProvider', () => {
  it('blocks spawn before EC2 RunInstances when L0 budget gate rejects', async () => {
    const budgetGate = new InMemoryBudgetGate();
    budgetGate.setUsage({
      tenantId: 'tenant-alpha',
      spentUsd: 250,
      budgetUsdMonthly: 250,
      runningMachines: 1,
      maxConcurrentMachines: 5,
      quotaRemainingUsd: 0,
      hardStopTriggered: true,
    });

    const ec2Calls: unknown[] = [];
    const provider = new AwsEc2MachineProvider({
      region: 'us-east-2',
      budgetGate,
      ec2Client: {
        send: async (cmd: unknown) => {
          ec2Calls.push(cmd);
          return {};
        },
      } as never,
      ssmClient: { send: async () => ({}) } as never,
    });

    await assert.rejects(
      () => provider.spawn('tenant-alpha', gpuSpec),
      BudgetExceededError,
    );
    assert.equal(ec2Calls.length, 0);
  });

  it('enforces TenantId tags, IMDSv2 required, Spot options, and SSM GUI exec', async () => {
    const budgetGate = new InMemoryBudgetGate();
    const ec2Calls: unknown[] = [];
    const ssmCalls: unknown[] = [];

    const provider = new AwsEc2MachineProvider({
      region: 'us-east-2',
      budgetGate,
      defaultSubnetId: 'subnet-12345',
      defaultSecurityGroupIds: ['sg-worker-1'],
      defaultIamInstanceProfileArn: 'arn:aws:iam::123456789012:instance-profile/exorig-worker',
      ssmPollIntervalMs: 0,
      ec2Client: {
        send: async (cmd: unknown) => {
          ec2Calls.push(cmd);
          if (cmd instanceof RunInstancesCommand) {
            return {
              Instances: [
                {
                  InstanceId: 'i-0abc123456789def0',
                  PrivateIpAddress: '10.0.10.42',
                },
              ],
            };
          }
          return {};
        },
      } as never,
      ssmClient: {
        send: async (cmd: unknown) => {
          ssmCalls.push(cmd);
          if (cmd instanceof SendCommandCommand) {
            return { Command: { CommandId: 'cmd-ssm-001' } };
          }
          if (cmd instanceof GetCommandInvocationCommand) {
            return {
              Status: 'Success',
              ResponseCode: 0,
              StandardOutputContent: 'gui-ok',
              StandardErrorContent: '',
            };
          }
          return {};
        },
      } as never,
    });

    const handle = await provider.spawn('tenant-beta', gpuSpec);
    assert.equal(handle.machineId, 'i-0abc123456789def0');
    assert.equal(handle.sidecarWsUrl, 'ws://10.0.10.42:9443/acp');

    const runCmd = ec2Calls[0] as RunInstancesCommand;
    assert.ok(runCmd instanceof RunInstancesCommand);
    assert.equal(runCmd.input.InstanceType, 'g6.xlarge');
    assert.equal(runCmd.input.MetadataOptions?.HttpTokens, 'required');
    assert.equal(runCmd.input.MetadataOptions?.HttpPutResponseHopLimit, 2);
    assert.equal(runCmd.input.InstanceMarketOptions?.MarketType, 'spot');

    const instanceTags =
      runCmd.input.TagSpecifications?.find((t) => t.ResourceType === 'instance')
        ?.Tags ?? [];
    assert.ok(
      instanceTags.some((t) => t.Key === 'TenantId' && t.Value === 'tenant-beta'),
    );

    const execRes = await provider.exec(handle.machineId, 'render-check --dry-run', {
      session: 'gui',
    });
    assert.equal(execRes.exitCode, 0);
    assert.equal(execRes.stdout, 'gui-ok');

    const sendCmd = ssmCalls[0] as SendCommandCommand;
    assert.ok(sendCmd instanceof SendCommandCommand);
    assert.equal(sendCmd.input.DocumentName, 'AWS-RunPowerShellScript');
    assert.ok(
      sendCmd.input.Parameters?.commands?.[0].includes('exorig-sidecar gui-exec'),
    );

    const ticket = await provider.getDisplayStreamUrl(handle.machineId, {
      ttlMinutes: 15,
      maxBitrateKbps: 8000,
    });
    assert.equal(ticket.protocol, 'nice-dcv');
    assert.ok(ticket.url.includes('ttl=15'));

    await provider.stop(handle.machineId);
    assert.ok(ec2Calls[1] instanceof StopInstancesCommand);

    await provider.destroy(handle.machineId);
    assert.ok(
      ec2Calls.some((c) => c instanceof TerminateInstancesCommand),
      'expected TerminateInstancesCommand to be issued during destroy',
    );
  });
});
