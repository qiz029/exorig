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
  awsEc2HourlyRateUsd,
  type MachineProvider,
} from '../src/machines/index.js';
import { InMemorySnapshotIndexStore } from '../src/snapshot/index.js';
import type { MachineHandle, MachineSpec, WorkerRecord } from '../src/types.js';

const JWT_SECRET = 'exorig-wave30-gpu-ami-and-rate-secret-32!';

const LINUX_8C16G_SPEC: MachineSpec = {
  os: 'linux',
  compute: 'cpu-large',
  display: 'headless',
  scratchNvme: false,
  pricing: 'on-demand',
  imageId: '',
  vcpu: 8,
  memoryGb: 16,
  ttlIdleMinutes: 20,
  ttlMaxMinutes: 240,
};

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

describe('Wave 30: AWS Linux GPU AMI Routing & Async Spawn Hourly Rate Accuracy', () => {
  it('computes exact AWS EC2 Linux hourly rates for g6.xlarge, g6.2xlarge, and c7i tiers (OD & Spot)', () => {
    assert.equal(awsEc2HourlyRateUsd(LINUX_GPU_L4_SPEC), 0.805);
    assert.equal(
      awsEc2HourlyRateUsd({ ...LINUX_GPU_L4_SPEC, pricing: 'spot' }),
      0.322,
    );
    assert.equal(
      awsEc2HourlyRateUsd({ ...LINUX_GPU_L4_SPEC, vcpu: 8, memoryGb: 32 }),
      0.978,
    );
    assert.equal(
      awsEc2HourlyRateUsd({
        ...LINUX_GPU_L4_SPEC,
        vcpu: 8,
        memoryGb: 32,
        pricing: 'spot',
      }),
      0.3912,
    );
    assert.equal(awsEc2HourlyRateUsd(LINUX_8C16G_SPEC), 0.357);
    assert.equal(
      awsEc2HourlyRateUsd({ ...LINUX_8C16G_SPEC, pricing: 'spot' }),
      0.1428,
    );
    assert.equal(
      awsEc2HourlyRateUsd({ ...LINUX_8C16G_SPEC, compute: 'cpu-small', vcpu: 4 }),
      0.1785,
    );
    assert.equal(
      awsEc2HourlyRateUsd({ ...LINUX_8C16G_SPEC, vcpu: 16 }),
      0.714,
    );
  });

  it('selects EXORIG_LINUX_GPU_AMI_ID for Linux GPU workers and EXORIG_LINUX_AMI_ID for Linux CPU workers', async () => {
    const runInputs: Array<RunInstancesCommand['input']> = [];
    const ec2Provider = new AwsEc2MachineProvider({
      region: 'us-east-2',
      budgetGate: new InMemoryBudgetGate(),
      defaultLinuxAmiId: 'ami-0linuxcpu2404',
      defaultLinuxGpuAmiId: 'ami-0linuxgpul42404',
      defaultLinuxContainerImage:
        '908244052941.dkr.ecr.us-east-2.amazonaws.com/exorig/worker-linux:latest',
      waitForSidecarHealth: false,
      ec2Client: {
        send: async (cmd: unknown) => {
          if (cmd instanceof RunInstancesCommand) {
            runInputs.push(cmd.input);
            return {
              Instances: [
                {
                  InstanceId: `i-0w30test${runInputs.length}`,
                  PrivateIpAddress: `10.42.1.${10 + runInputs.length}`,
                },
              ],
            };
          }
          return {};
        },
      } as never,
      ssmClient: { send: async () => ({}) } as never,
    });

    await ec2Provider.spawn('ten-w30', LINUX_GPU_L4_SPEC);
    await ec2Provider.spawn('ten-w30', {
      ...LINUX_GPU_L4_SPEC,
      vcpu: 8,
      memoryGb: 32,
    });
    await ec2Provider.spawn('ten-w30', LINUX_8C16G_SPEC);

    assert.equal(runInputs.length, 3);
    assert.equal(runInputs[0].ImageId, 'ami-0linuxgpul42404');
    assert.equal(runInputs[0].InstanceType, 'g6.xlarge');
    assert.equal(runInputs[1].ImageId, 'ami-0linuxgpul42404');
    assert.equal(runInputs[1].InstanceType, 'g6.2xlarge');
    assert.equal(runInputs[2].ImageId, 'ami-0linuxcpu2404');
    assert.equal(runInputs[2].InstanceType, 'c7i.2xlarge');
  });

  it('routes Linux GPU via HybridMachineRouter using awsLinuxGpuAmiReady + quota and exposes previewRoute', async () => {
    const awsMock = new MockMachineProvider();
    const modalMock = new MockMachineProvider();

    // When awsLinuxGpuAmiReady=false -> fail loud with GpuAmiNotConfiguredError (never silently fall back to Modal!)
    const noGpuAmiRouter = new HybridMachineRouter({
      awsProvider: awsMock,
      modalProvider: modalMock,
      awsGpuQuotaVcpus: 8,
      modalMaxConcurrentGpus: 10,
      awsLinuxAmiReady: true,
      awsLinuxGpuAmiReady: false,
    });
    assert.throws(
      () => noGpuAmiRouter.previewRoute(LINUX_GPU_L4_SPEC),
      GpuAmiNotConfiguredError,
    );
    // Explicit provider='modal' still routes to Modal
    assert.equal(
      noGpuAmiRouter.previewRoute({ ...LINUX_GPU_L4_SPEC, provider: 'modal' })
        .target,
      'modal',
    );
    // CPU Linux still routes to AWS EC2 when awsLinuxAmiReady=true
    assert.equal(noGpuAmiRouter.previewRoute(LINUX_8C16G_SPEC).target, 'aws-ec2');

    // When awsLinuxGpuAmiReady=true and quota=8 -> fits 2x g6.xlarge (4 vCPU each), 3rd spills over to Modal
    const gpuReadyRouter = new HybridMachineRouter({
      awsProvider: awsMock,
      modalProvider: modalMock,
      awsGpuQuotaVcpus: 8,
      modalMaxConcurrentGpus: 10,
      awsLinuxAmiReady: true,
      awsLinuxGpuAmiReady: true,
    });
    assert.equal(
      gpuReadyRouter.previewRoute(LINUX_GPU_L4_SPEC).target,
      'aws-ec2',
    );

    const g1 = await gpuReadyRouter.spawn('ten-w30', LINUX_GPU_L4_SPEC);
    const g2 = await gpuReadyRouter.spawn('ten-w30', LINUX_GPU_L4_SPEC);
    const g3 = await gpuReadyRouter.spawn('ten-w30', LINUX_GPU_L4_SPEC);
    assert.equal(g1.actual_provider, 'aws-ec2');
    assert.equal(g2.actual_provider, 'aws-ec2');
    assert.equal(g3.actual_provider, 'modal');
    assert.equal(g3.routing_reason, 'aws_gpu_quota_saturated_spillover_modal');
  });

  it('returns accurate AWS EC2 hourly_rate_usd immediately on async 202 spawn (0.357 OD / 0.1428 Spot, never $0.95) and updates on Spot -> OD fallback', async () => {
    let releaseSpawn: (() => void) | undefined;
    let simulateSpotFallback = false;

    const slowAwsProvider: MachineProvider = {
      driverName: 'aws-ec2',
      async spawn(tenantId, spec, hooks): Promise<MachineHandle> {
        const effectiveSpec: MachineSpec = simulateSpotFallback
          ? { ...spec, pricing: 'on-demand' }
          : { ...spec };
        const machineId = `i-0w30slow-${spec.workerId ?? Date.now()}`;
        await hooks?.onAllocated?.({
          machineId,
          actualProvider: 'aws-ec2',
          routingReason: 'long_running_prefer_aws_ec2',
          privateIp: '10.42.1.99',
        });
        await new Promise<void>((resolve) => {
          releaseSpawn = resolve;
          setTimeout(resolve, 40);
        });
        return {
          machineId,
          tenantId,
          spec: effectiveSpec,
          status: 'running',
          actualProvider: 'aws-ec2',
          actual_provider: 'aws-ec2',
          routingReason: 'long_running_prefer_aws_ec2',
          routing_reason: 'long_running_prefer_aws_ec2',
          privateIp: '10.42.1.99',
          createdAt: new Date().toISOString(),
        };
      },
      async exec() {
        return { exitCode: 0, stdout: '', stderr: '' };
      },
      async screenshot() {
        return Buffer.alloc(0);
      },
      async recordScreen() {
        return '';
      },
      async getDisplayStreamUrl(machineId) {
        return {
          machineId,
          protocol: 'nice-dcv',
          url: 'https://example.invalid',
          expiresAt: new Date().toISOString(),
        };
      },
      async stop() {},
      async destroy() {},
    };

    const router = new HybridMachineRouter({
      awsProvider: slowAwsProvider,
      modalProvider: new MockMachineProvider(),
      awsGpuQuotaVcpus: 8,
      modalMaxConcurrentGpus: 10,
      awsLinuxAmiReady: true,
      awsLinuxGpuAmiReady: true,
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
      { sub: 'owner-w30', tenant_id: 'ten-w30', role: 'admin' },
      JWT_SECRET,
    );

    try {
      // 1. Async 202 spawn of 8c16g On-Demand -> immediately reports $0.357/h (NOT Modal $0.95/h!)
      const odRes = await fetch(`${url}/api/v1/workers?async=true`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-8c16g-od',
          agentProfile: 'claude-code',
          machineSpec: {
            os: 'linux',
            compute: 'cpu-large',
            display: 'headless',
            vcpu: 8,
            memory_gb: 16,
            pricing: 'on-demand',
            ttl_max_minutes: 240,
          },
          objective: '',
          async: true,
        }),
      });
      assert.equal(odRes.status, 202);
      const odBody = (await odRes.json()) as { worker: WorkerRecord };
      assert.equal(odBody.worker.state, 'booting');
      assert.equal(odBody.worker.actual_provider, 'aws-ec2');
      assert.equal(odBody.worker.routing_reason, 'long_running_prefer_aws_ec2');
      assert.equal(odBody.worker.hourly_rate_usd, 0.357);

      // 2. Async 202 spawn of 8c16g Spot -> immediately reports $0.1428/h!
      simulateSpotFallback = true;
      const spotRes = await fetch(`${url}/api/v1/workers?async=true`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-8c16g-spot',
          agentProfile: 'claude-code',
          machineSpec: {
            os: 'linux',
            compute: 'cpu-large',
            display: 'headless',
            vcpu: 8,
            memory_gb: 16,
            pricing: 'spot',
            ttl_max_minutes: 240,
          },
          objective: '',
          async: true,
        }),
      });
      assert.equal(spotRes.status, 202);
      const spotBody = (await spotRes.json()) as { worker: WorkerRecord };
      assert.equal(spotBody.worker.state, 'booting');
      assert.equal(spotBody.worker.actual_provider, 'aws-ec2');
      assert.equal(spotBody.worker.hourly_rate_usd, 0.1428);

      // 3. Async 202 spawn of gpu-l4 Linux (auto -> aws-ec2) -> immediately reports $0.805/h!
      simulateSpotFallback = false;
      const gpuRes = await fetch(`${url}/api/v1/workers?async=true`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-gpu-l4-od',
          agentProfile: 'claude-code',
          machineSpec: {
            os: 'linux',
            compute: 'gpu-l4',
            display: 'headless',
            vcpu: 4,
            memory_gb: 16,
            pricing: 'on-demand',
            ttl_max_minutes: 240,
          },
          objective: '',
          async: true,
        }),
      });
      assert.equal(gpuRes.status, 202);
      const gpuBody = (await gpuRes.json()) as { worker: WorkerRecord };
      assert.equal(gpuBody.worker.state, 'booting');
      assert.equal(gpuBody.worker.actual_provider, 'aws-ec2');
      assert.equal(gpuBody.worker.hourly_rate_usd, 0.805);

      // Let background spawn complete so Spot->OD fallback updates wrk-8c16g-spot pricing to on-demand ($0.357)
      releaseSpawn?.();
      await new Promise((r) => setTimeout(r, 80));
      const afterFallback = coordinator.getWorker('ten-w30', 'wrk-8c16g-spot');
      assert.ok(afterFallback);
      assert.equal(afterFallback.machineSpec.pricing, 'on-demand');
      assert.equal(afterFallback.hourly_rate_usd, 0.357);
    } finally {
      await coordinator.emergencyStopAll('ten-w30').catch(() => undefined);
      await server.close();
    }
  });
});
