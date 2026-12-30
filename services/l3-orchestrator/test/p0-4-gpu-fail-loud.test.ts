import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { RunInstancesCommand } from '@aws-sdk/client-ec2';
import {
  ControlPlaneServer,
  CoordinatorEngine,
  Hs256JwtVerifier,
  InMemoryWorkerStore,
  signHs256Jwt,
} from '../src/coordinator/index.js';
import {
  AwsEc2MachineProvider,
  GpuAmiNotConfiguredError,
  HybridMachineRouter,
  InMemoryBudgetGate,
  MockMachineProvider,
} from '../src/machines/index.js';
import { InMemorySnapshotIndexStore } from '../src/snapshot/index.js';
import type { MachineSpec } from '../src/types.js';

const JWT_SECRET = 'exorig-p0-4-gpu-ami-fail-loud-secret-32!';

const LINUX_GPU_L4_SPEC: MachineSpec = {
  os: 'linux',
  compute: 'gpu-l4',
  display: 'headless',
  scratchNvme: false,
  pricing: 'on-demand',
  imageId: '',
  vcpu: 4,
  memoryGb: 16,
  ttlIdleMinutes: 20,
  ttlMaxMinutes: 240,
};

const LINUX_GPU_A10G_SPEC: MachineSpec = {
  ...LINUX_GPU_L4_SPEC,
  compute: 'gpu-a10g',
};

describe('P0-4: Strict Linux GPU AMI Fail-Loud (Never Silently Fall Back to Non-Graphics Machine)', () => {
  it('(a) AwsEc2MachineProvider refuses gpu-l4 and gpu-a10g when only defaultLinuxAmiId is set, with 0 EC2 calls', async () => {
    const ec2Calls: unknown[] = [];
    const ec2Provider = new AwsEc2MachineProvider({
      region: 'us-east-2',
      budgetGate: new InMemoryBudgetGate(),
      defaultLinuxAmiId: 'ami-0linuxcpu2404only',
      defaultLinuxContainerImage:
        '123456789012.dkr.ecr.us-east-2.amazonaws.com/exorig/worker-linux:latest',
      waitForSidecarHealth: false,
      ec2Client: {
        send: async (cmd: unknown) => {
          ec2Calls.push(cmd);
          return {
            Instances: [{ InstanceId: 'i-should-never-run', PrivateIpAddress: '10.0.0.1' }],
          };
        },
      } as never,
      ssmClient: { send: async () => ({}) } as never,
    });

    await assert.rejects(
      () => ec2Provider.spawn('ten-p04', LINUX_GPU_L4_SPEC),
      (err: unknown) => {
        assert.ok(err instanceof GpuAmiNotConfiguredError);
        assert.equal(err.code, 'gpu_ami_not_configured');
        assert.equal(err.statusCode, 503);
        assert.match(err.message, /EXORIG_LINUX_GPU_AMI_ID/);
        return true;
      },
    );

    await assert.rejects(
      () => ec2Provider.spawn('ten-p04', LINUX_GPU_A10G_SPEC),
      GpuAmiNotConfiguredError,
    );

    // Even when a container image URI is set in spec.imageId, must NEVER treat it as a GPU AMI
    await assert.rejects(
      () =>
        ec2Provider.spawn('ten-p04', {
          ...LINUX_GPU_L4_SPEC,
          imageId: '123456789012.dkr.ecr.us-east-2.amazonaws.com/exorig/worker-linux:latest',
        }),
      GpuAmiNotConfiguredError,
    );

    assert.equal(ec2Calls.length, 0, 'EC2 RunInstances must NEVER be called when Linux GPU AMI is missing');
  });

  it('(b) HybridMachineRouter with awsLinuxGpuAmiReady=false throws GpuAmiNotConfiguredError in auto and aws-ec2 modes, while explicit provider=modal still routes to Modal', async () => {
    const awsMock = new MockMachineProvider();
    const modalMock = new MockMachineProvider();

    const router = new HybridMachineRouter({
      awsProvider: awsMock,
      modalProvider: modalMock,
      awsGpuQuotaVcpus: 8,
      modalMaxConcurrentGpus: 10,
      awsLinuxAmiReady: true,
      awsLinuxGpuAmiReady: false,
    });

    // auto mode fails loud
    assert.throws(
      () => router.decideRoute({ ...LINUX_GPU_L4_SPEC, provider: 'auto' }),
      GpuAmiNotConfiguredError,
    );
    await assert.rejects(
      () => router.spawn('ten-p04', { ...LINUX_GPU_L4_SPEC, provider: 'auto' }),
      GpuAmiNotConfiguredError,
    );

    // aws-ec2 mode fails loud
    assert.throws(
      () => router.decideRoute({ ...LINUX_GPU_A10G_SPEC, provider: 'aws-ec2' }),
      GpuAmiNotConfiguredError,
    );
    await assert.rejects(
      () => router.spawn('ten-p04', { ...LINUX_GPU_A10G_SPEC, provider: 'aws-ec2' }),
      GpuAmiNotConfiguredError,
    );

    // Explicit provider='modal' still routes cleanly to Modal
    const modalDecision = router.decideRoute({
      ...LINUX_GPU_L4_SPEC,
      provider: 'modal',
    });
    assert.equal(modalDecision.target, 'modal');
    assert.equal(modalDecision.reason, 'explicit_modal');
    const modalHandle = await router.spawn('ten-p04', {
      ...LINUX_GPU_L4_SPEC,
      provider: 'modal',
    });
    assert.equal(modalHandle.actual_provider, 'modal');

    // Even if awsLinuxGpuAmiReady=true on router, if underlying AwsEc2MachineProvider throws GpuAmiNotConfiguredError,
    // spawn() catch block must NEVER spill over to Modal!
    const misconfiguredEc2 = new AwsEc2MachineProvider({
      region: 'us-east-2',
      budgetGate: new InMemoryBudgetGate(),
      defaultLinuxAmiId: 'ami-0linuxcpu2404only',
      waitForSidecarHealth: false,
      ec2Client: { send: async () => ({}) } as never,
      ssmClient: { send: async () => ({}) } as never,
    });
    const routerWithMisconfiguredAws = new HybridMachineRouter({
      awsProvider: misconfiguredEc2,
      modalProvider: modalMock,
      awsGpuQuotaVcpus: 8,
      modalMaxConcurrentGpus: 10,
      awsLinuxAmiReady: true,
      awsLinuxGpuAmiReady: true,
    });
    await assert.rejects(
      () =>
        routerWithMisconfiguredAws.spawn('ten-p04', {
          ...LINUX_GPU_L4_SPEC,
          provider: 'auto',
        }),
      GpuAmiNotConfiguredError,
    );
  });

  it('(c) POST /api/v1/workers returns HTTP 503 { error: "gpu_ami_not_configured", message } in both sync and async modes when awsLinuxGpuAmiReady=false', async () => {
    const router = new HybridMachineRouter({
      awsProvider: new MockMachineProvider(),
      modalProvider: new MockMachineProvider(),
      awsGpuQuotaVcpus: 8,
      modalMaxConcurrentGpus: 10,
      awsLinuxAmiReady: true,
      awsLinuxGpuAmiReady: false,
    });

    const coordinator = new CoordinatorEngine({
      machineProvider: router,
      snapshotStore: new InMemorySnapshotIndexStore(),
      workerStore: new InMemoryWorkerStore(),
      autoSnapshotIntervalMinutes: 0,
      costMeterIntervalMs: 0,
    });

    const server = new ControlPlaneServer({
      coordinator,
      jwtVerifier: new Hs256JwtVerifier(JWT_SECRET),
    });
    const { url } = await server.listen(0, '127.0.0.1');
    const jwt = signHs256Jwt(
      { sub: 'owner-p04', tenant_id: 'ten-p04', role: 'admin' },
      JWT_SECRET,
    );

    try {
      // Sync spawn -> 503 gpu_ami_not_configured
      const syncRes = await fetch(`${url}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-p04-sync',
          agentProfile: 'claude-code',
          machineSpec: {
            os: 'linux',
            compute: 'gpu-l4',
            display: 'headless',
            pricing: 'on-demand',
            ttl_max_minutes: 120,
          },
          objective: '',
        }),
      });
      assert.equal(syncRes.status, 503);
      const syncBody = (await syncRes.json()) as {
        error: string;
        message: string;
      };
      assert.equal(syncBody.error, 'gpu_ami_not_configured');
      assert.match(syncBody.message, /EXORIG_LINUX_GPU_AMI_ID/);
      assert.equal(
        coordinator.getWorker('ten-p04', 'wrk-p04-sync'),
        undefined,
        'no worker record should be created on 503 fail-loud',
      );

      // Async spawn -> MUST return 503 upfront (NEVER 202 booting!)
      const asyncRes = await fetch(`${url}/api/v1/workers?async=true`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-p04-async',
          agentProfile: 'claude-code',
          machineSpec: {
            os: 'linux',
            compute: 'gpu-a10g',
            display: 'headless',
            pricing: 'on-demand',
            ttl_max_minutes: 120,
          },
          objective: '',
          async: true,
        }),
      });
      assert.equal(asyncRes.status, 503);
      const asyncBody = (await asyncRes.json()) as {
        error: string;
        message: string;
      };
      assert.equal(asyncBody.error, 'gpu_ami_not_configured');
      assert.match(asyncBody.message, /EXORIG_LINUX_GPU_AMI_ID/);
      assert.equal(
        coordinator.getWorker('ten-p04', 'wrk-p04-async'),
        undefined,
        'async spawn must NEVER create a booting worker record on 503 fail-loud',
      );
    } finally {
      await server.close();
    }
  });

  it('(d) awsLinuxGpuAmiReady=true with defaultLinuxGpuAmiId succeeds cleanly on aws-ec2', async () => {
    const runInputs: Array<RunInstancesCommand['input']> = [];
    const ec2Provider = new AwsEc2MachineProvider({
      region: 'us-east-2',
      budgetGate: new InMemoryBudgetGate(),
      defaultLinuxAmiId: 'ami-0linuxcpu2404',
      defaultLinuxGpuAmiId: 'ami-0linuxgpul42404',
      defaultLinuxContainerImage:
        '123456789012.dkr.ecr.us-east-2.amazonaws.com/exorig/worker-linux:latest',
      waitForSidecarHealth: false,
      ec2Client: {
        send: async (cmd: unknown) => {
          if (cmd instanceof RunInstancesCommand) {
            runInputs.push(cmd.input);
            return {
              Instances: [
                {
                  InstanceId: 'i-0p04gpuok1',
                  PrivateIpAddress: '10.42.2.10',
                },
              ],
            };
          }
          return {};
        },
      } as never,
      ssmClient: { send: async () => ({}) } as never,
    });

    const router = new HybridMachineRouter({
      awsProvider: ec2Provider,
      modalProvider: new MockMachineProvider(),
      awsGpuQuotaVcpus: 8,
      modalMaxConcurrentGpus: 10,
      awsLinuxAmiReady: true,
      awsLinuxGpuAmiReady: true,
    });

    const decision = router.previewRoute(LINUX_GPU_L4_SPEC);
    assert.equal(decision.target, 'aws-ec2');

    const handle = await router.spawn('ten-p04', LINUX_GPU_L4_SPEC);
    assert.equal(handle.actual_provider, 'aws-ec2');
    assert.equal(handle.machineId, 'i-0p04gpuok1');
    assert.equal(runInputs.length, 1);
    assert.equal(runInputs[0].ImageId, 'ami-0linuxgpul42404');
    assert.equal(runInputs[0].InstanceType, 'g6.xlarge');
  });
});
