import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import {
  ControlPlaneServer,
  CoordinatorEngine,
  Hs256JwtVerifier,
  signHs256Jwt,
} from '../src/coordinator/index.js';
import {
  BudgetExceededError,
  HybridMachineRouter,
  InMemoryBudgetGate,
  MODAL_COMPUTE_PROFILES,
  MockMachineProvider,
  ModalMachineProvider,
  type ModalSandboxLike,
  type ModalSdkClientLike,
} from '../src/machines/index.js';
import { InMemorySnapshotIndexStore } from '../src/snapshot/index.js';
import {
  InMemoryByokVault,
  InMemoryTenantStore,
  NoopIdentityAdmin,
  TenantService,
} from '../src/tenants/index.js';
import type { MachineSpec, WorkerRecord } from '../src/types.js';
import { MockAcpServer } from './mock-acp-server.js';

const JWT_SECRET = 'exorig-wave9-hybrid-router-secret-32chars!';

const linuxGpuLongSpec: MachineSpec = {
  os: 'linux',
  compute: 'gpu-l4',
  display: 'headless',
  scratchNvme: true,
  pricing: 'spot',
  imageId: 'ami-0123456789abcdef0',
  ttlIdleMinutes: 20,
  ttlMaxMinutes: 120,
};

const linuxGpuShortBurstSpec: MachineSpec = {
  ...linuxGpuLongSpec,
  ttlMaxMinutes: 15,
};

const windowsGuiGpuSpec: MachineSpec = {
  os: 'windows',
  compute: 'gpu-l4',
  display: 'virtual-gui',
  scratchNvme: true,
  pricing: 'on-demand',
  imageId: 'ami-windows-vgui-001',
  ttlIdleMinutes: 20,
  ttlMaxMinutes: 120,
};

function createFakeModalClient(
  wsUrl = 'wss://fake-modal-tunnel.modal.run',
) {
  let seq = 1;
  const createdParams: Array<{
    imageTag: string;
    params: Record<string, unknown>;
  }> = [];
  const terminatedIds: string[] = [];
  const execCalls: string[][] = [];

  const client: ModalSdkClientLike = {
    apps: {
      fromName: async (name: string) => ({ appId: `ap-${name}` }) as never,
    },
    images: {
      fromRegistry: (tag: string, secret?: unknown) =>
        ({ tag, secret }) as never,
    },
    secrets: {
      fromObject: async (entries: Record<string, string>) =>
        ({ entries }) as never,
    },
    sandboxes: {
      create: async (_app, image, params) => {
        const sandboxId = `sb-mock-${String(seq++).padStart(4, '0')}`;
        createdParams.push({
          imageTag: (image as unknown as { tag: string }).tag,
          params: (params ?? {}) as Record<string, unknown>,
        });
        const sb: ModalSandboxLike = {
          sandboxId,
          exec: async (command) => {
            execCalls.push(command);
            return {
              stdout: { readText: async () => 'Linux modal-sandbox x86_64\n' },
              stderr: { readText: async () => '' },
              wait: async () => 0,
            };
          },
          tunnels: async () => ({
            9443: {
              url: wsUrl.replace(/^wss:\/\//, 'https://'),
              host: 'fake-modal-tunnel.modal.run',
              port: 443,
            },
          }),
          terminate: async () => {
            terminatedIds.push(sandboxId);
          },
        };
        return sb;
      },
      fromId: async (sandboxId: string) =>
        ({
          sandboxId,
          exec: async () => ({
            stdout: { readText: async () => '' },
            stderr: { readText: async () => '' },
            wait: async () => 0,
          }),
          tunnels: async () => ({}),
          terminate: async () => {
            terminatedIds.push(sandboxId);
          },
        }) as ModalSandboxLike,
    },
  };

  return { client, createdParams, terminatedIds, execCalls };
}

describe('Wave 9: ModalMachineProvider & HybridMachineRouter', () => {
  const acpServer = new MockAcpServer({
    agentName: 'hybrid-acp',
    loadSession: true,
  });
  let acpUrl = '';

  before(async () => {
    acpUrl = await acpServer.start();
  });

  after(async () => {
    await acpServer.stop();
  });

  it('loads Modal credentials from AWS Secrets Manager, enforces L0 budget gate, spawns/execs/terminates Modal Sandbox', async () => {
    const budgetGate = new InMemoryBudgetGate();
    const fakeModal = createFakeModalClient();
    let capturedTokenId = '';
    let capturedSecretId = '';

    const provider = new ModalMachineProvider({
      budgetGate,
      secretId: 'exorig/platform/modal',
      region: 'us-east-2',
      bootSidecar: false,
      secretsManagerClient: {
        send: async (cmd: unknown) => {
          if (cmd instanceof GetSecretValueCommand) {
            capturedSecretId = cmd.input.SecretId ?? '';
            return {
              SecretString: JSON.stringify({
                token_id: 'ak-mock-id',
                token_secret: 'as-mock-secret',
              }),
            };
          }
          return {};
        },
      } as never,
      clientFactory: (creds) => {
        capturedTokenId = creds.tokenId;
        return fakeModal.client;
      },
    });

    // Reject Windows OS on Modal
    await assert.rejects(
      () => provider.spawn('tnt-1', windowsGuiGpuSpec),
      /only supports Linux/i,
    );

    // Spawn Linux L4 GPU Sandbox (AMI ID cleanly mapped to default Debian image)
    const handle = await provider.spawn('tnt-1', linuxGpuLongSpec);
    assert.equal(capturedSecretId, 'exorig/platform/modal');
    assert.equal(capturedTokenId, 'ak-mock-id');
    assert.equal(handle.machineId, 'sb-mock-0001');
    assert.equal(handle.actual_provider, 'modal');
    assert.equal(
      handle.sidecarWsUrl,
      'wss://fake-modal-tunnel.modal.run/acp',
    );
    assert.equal(fakeModal.createdParams[0].imageTag, 'debian:bookworm-slim');
    // Wave 14: GPU fallback prefers A10G first when L4 is requested (overridable via gpuFallbackOrder/EXORIG_MODAL_GPU_FALLBACK)
    assert.equal(fakeModal.createdParams[0].params.gpu, 'A10G');
    assert.equal(
      fakeModal.createdParams[0].params.cpu,
      MODAL_COMPUTE_PROFILES['gpu-l4'].cpu,
    );
    assert.equal(
      fakeModal.createdParams[0].params.memoryMiB,
      MODAL_COMPUTE_PROFILES['gpu-l4'].memoryMiB,
    );

    // Exec inside Modal Sandbox (wraps with non-root setpriv drop and passes cmd safely via positional $1)
    const execRes = await provider.exec(handle.machineId, "uname -a && echo 'quoted \"arg\"'");
    assert.equal(execRes.exitCode, 0);
    assert.ok(execRes.stdout.includes('Linux modal-sandbox'));
    assert.equal(fakeModal.execCalls.length, 1);
    assert.equal(fakeModal.execCalls[0][0], 'sh');
    assert.equal(fakeModal.execCalls[0][1], '-lc');
    assert.ok(
      fakeModal.execCalls[0][2].includes(
        'setpriv --reuid=1000 --regid=1000 --init-groups -- sh -lc "$1"',
      ),
    );
    assert.equal(fakeModal.execCalls[0][3], '--');
    assert.equal(fakeModal.execCalls[0][4], "uname -a && echo 'quoted \"arg\"'");

    // Stop terminates sandbox immediately to stop per-second billing
    await provider.stop(handle.machineId);
    assert.deepEqual(fakeModal.terminatedIds, ['sb-mock-0001']);

    // Budget gate blocks spawn when tenant exhausted
    budgetGate.setUsage({
      tenantId: 'tnt-broke',
      spentUsd: 150,
      budgetUsdMonthly: 150,
      runningMachines: 0,
      maxConcurrentMachines: 4,
      quotaRemainingUsd: 0,
      hardStopTriggered: true,
    });
    await assert.rejects(
      () => provider.spawn('tnt-broke', linuxGpuLongSpec),
      BudgetExceededError,
    );
  });

  it('routes Linux GPU to Modal when awsGpuQuotaVcpus=0, routes Windows virtual-gui to AWS EC2, and honors explicit overrides', async () => {
    const awsMock = new MockMachineProvider();
    const modalMock = new MockMachineProvider();

    const router = new HybridMachineRouter({
      awsProvider: awsMock,
      modalProvider: modalMock,
      awsGpuQuotaVcpus: 0,
      modalMaxConcurrentGpus: 10,
    });

    // 1. Quota = 0 -> Linux GPU spills over to Modal
    const gpuHandle = await router.spawn('tnt-1', linuxGpuLongSpec);
    assert.equal(gpuHandle.actual_provider, 'modal');
    assert.equal(
      gpuHandle.routing_reason,
      'aws_gpu_quota_zero_spillover_modal',
    );
    assert.equal(router.getActiveModalGpus(), 1);
    assert.equal(router.getActiveAwsGpuVcpus(), 0);

    // 2. Windows virtual-gui -> always routes to AWS EC2
    const winHandle = await router.spawn('tnt-1', windowsGuiGpuSpec);
    assert.equal(winHandle.actual_provider, 'aws-ec2');
    assert.equal(
      winHandle.routing_reason,
      'windows_virtual_gui_requires_aws_ec2',
    );

    // 3. Explicit aws-ec2 override honored even when quota=0
    const explicitAws = await router.spawn('tnt-1', {
      ...linuxGpuLongSpec,
      provider: 'aws-ec2',
    });
    assert.equal(explicitAws.actual_provider, 'aws-ec2');
    assert.equal(explicitAws.routing_reason, 'explicit_aws_ec2');

    // 4. Explicit modal override honored
    const explicitModal = await router.spawn('tnt-1', {
      ...linuxGpuLongSpec,
      provider: 'modal',
    });
    assert.equal(explicitModal.actual_provider, 'modal');
    assert.equal(explicitModal.routing_reason, 'explicit_modal');

    // Stopping Modal machine decrements active Modal GPU counter
    await router.stop(gpuHandle.machineId);
    assert.equal(router.getActiveModalGpus(), 1); // explicitModal still active
  });

  it('prefers AWS EC2 for long-running GPUs when quota=16, spills over to Modal on 5th GPU or AWS capacity error, and prefers Modal for short bursts', async () => {
    const awsMock = new MockMachineProvider();
    const modalMock = new MockMachineProvider();

    const router = new HybridMachineRouter({
      awsProvider: awsMock,
      modalProvider: modalMock,
      awsGpuQuotaVcpus: 16, // fits 4x gpu-l4 (4 vCPUs each)
      modalMaxConcurrentGpus: 10,
      shortBurstMaxMinutes: 20,
    });

    // Short burst (15m <= 20m) -> prefers Modal
    const burst = await router.spawn('tnt-1', linuxGpuShortBurstSpec);
    assert.equal(burst.actual_provider, 'modal');
    assert.equal(burst.routing_reason, 'short_burst_prefer_modal');

    // Long-running #1..#4 -> fit in AWS 16 vCPU quota
    for (let i = 1; i <= 4; i++) {
      const h = await router.spawn('tnt-1', linuxGpuLongSpec);
      assert.equal(h.actual_provider, 'aws-ec2', `GPU #${i} should use AWS`);
      assert.equal(h.routing_reason, 'long_running_prefer_aws_ec2');
    }
    assert.equal(router.getActiveAwsGpuVcpus(), 16);

    // Long-running #5 -> AWS quota saturated, spills over to Modal!
    const spillover = await router.spawn('tnt-1', linuxGpuLongSpec);
    assert.equal(spillover.actual_provider, 'modal');
    assert.equal(
      spillover.routing_reason,
      'aws_gpu_quota_saturated_spillover_modal',
    );

    // AWS runtime capacity error (InsufficientInstanceCapacity) -> automatic Modal spillover!
    const failingAws: typeof awsMock = Object.create(awsMock);
    failingAws.spawn = async () => {
      const err = new Error(
        'InsufficientInstanceCapacity: no g6.xlarge capacity in us-east-2',
      );
      err.name = 'InsufficientInstanceCapacity';
      throw err;
    };
    const failoverRouter = new HybridMachineRouter({
      awsProvider: failingAws,
      modalProvider: modalMock,
      awsGpuQuotaVcpus: 32,
      modalMaxConcurrentGpus: 10,
    });
    const failover = await failoverRouter.spawn('tnt-1', linuxGpuLongSpec);
    assert.equal(failover.actual_provider, 'modal');
    assert.equal(
      failover.routing_reason,
      'aws_capacity_error_spillover_modal',
    );
  });

  it('stamps actual_provider & routing_reason on WorkerRecord via POST /api/v1/workers and computes Modal burn rate in /api/v1/budget', async () => {
    const awsMock = new MockMachineProvider({
      sidecarUrlFactory: () => acpUrl,
    });
    const modalMock = new MockMachineProvider({
      sidecarUrlFactory: () => acpUrl,
    });
    const router = new HybridMachineRouter({
      awsProvider: awsMock,
      modalProvider: modalMock,
      awsGpuQuotaVcpus: 0,
      modalMaxConcurrentGpus: 10,
    });

    const coordinator = new CoordinatorEngine({
      machineProvider: router,
      snapshotStore: new InMemorySnapshotIndexStore(),
    });
    const server = new ControlPlaneServer({
      coordinator,
      jwtVerifier: new Hs256JwtVerifier(JWT_SECRET),
      tenantService: new TenantService({
        store: new InMemoryTenantStore(),
        identityAdmin: new NoopIdentityAdmin(),
        byokVault: new InMemoryByokVault(),
      }),
    });
    const { url } = await server.listen(0);
    const token = signHs256Jwt(
      { sub: 'u1', tenant_id: 'tnt-hybrid', role: 'admin' },
      JWT_SECRET,
    );

    try {
      const spawnRes = await fetch(`${url}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-modal-auto',
          provider: 'auto',
          agentProfile: 'claude-code',
          machineSpec: linuxGpuLongSpec,
          objective: 'Run GPU benchmark on hybrid pool',
        }),
      });
      assert.equal(spawnRes.status, 201);
      const { worker } = (await spawnRes.json()) as { worker: WorkerRecord };
      assert.equal(worker.actual_provider, 'modal');
      assert.equal(
        worker.routing_reason,
        'aws_gpu_quota_zero_spillover_modal',
      );

      // Verify /api/v1/budget uses Modal L4 hourly rate ($1.05/h)
      const budget = (await (
        await fetch(`${url}/api/v1/budget`, {
          headers: { Authorization: `Bearer ${token}` },
        })
      ).json()) as { hourly_burn_rate_usd: number; running_machines: number };
      assert.equal(budget.running_machines, 1);
      assert.equal(
        budget.hourly_burn_rate_usd,
        MODAL_COMPUTE_PROFILES['gpu-l4'].hourlyUsd,
      );

      await coordinator.emergencyStopAll('tnt-hybrid');
    } finally {
      await server.close();
    }
  });
});
