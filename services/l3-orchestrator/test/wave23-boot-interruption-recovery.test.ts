import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import {
  DescribeInstancesCommand,
  RunInstancesCommand,
} from '@aws-sdk/client-ec2';
import { WebSocketServer } from 'ws';
import {
  ACP_METHODS,
  JSONRPC_VERSION,
  isJsonRpcRequest,
  type JsonRpcMessage,
} from '../src/acp/protocol.js';
import {
  CoordinatorEngine,
  InMemoryWorkerStore,
} from '../src/coordinator/index.js';
import {
  AwsEc2MachineProvider,
  HybridMachineRouter,
  InMemoryBudgetGate,
  type AllocatedMachineInfo,
} from '../src/machines/index.js';
import { InMemorySnapshotIndexStore } from '../src/snapshot/index.js';
import type { MachineSpec } from '../src/types.js';

const SIDECAR_TOKEN = 'sidecar-w23-recovery-token-0123456789abcdef';

async function waitFor(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 5_000,
  intervalMs = 15,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe('Wave 23: Boot-Interruption Recovery & Early machineId Persistence', () => {
  let sidecarServer: http.Server;
  let sidecarWss: WebSocketServer;
  let sidecarPort = 0;

  let healthzFailuresRemaining = 0;
  let healthzGate: (() => void) | undefined;
  let healthzBlocked = false;
  const eventLog: string[] = [];
  const credInjections: Array<Record<string, unknown>> = [];
  const promptTexts: string[] = [];

  before(async () => {
    sidecarWss = new WebSocketServer({ noServer: true });
    sidecarServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/healthz') {
        eventLog.push('healthz');
        if (healthzBlocked) {
          await new Promise<void>((resolve) => {
            healthzGate = resolve;
          });
        }
        if (healthzFailuresRemaining > 0) {
          healthzFailuresRemaining--;
          res.writeHead(503);
          res.end('booting');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', service: 'exorig-sidecar' }));
        return;
      }

      const chunks: Buffer[] = [];
      for await (const c of req) {
        chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      }
      const body = JSON.parse(
        Buffer.concat(chunks).toString('utf8') || '{}',
      ) as Record<string, unknown>;
      if (req.method === 'POST' && url.pathname === '/credentials') {
        credInjections.push(body);
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });

    sidecarServer.on('upgrade', (req, socket, head) => {
      sidecarWss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('message', (raw) => {
          const msg = JSON.parse(raw.toString('utf8')) as JsonRpcMessage;
          if (!isJsonRpcRequest(msg)) return;
          if (msg.method === ACP_METHODS.INITIALIZE) {
            ws.send(
              JSON.stringify({
                jsonrpc: JSONRPC_VERSION,
                id: msg.id,
                result: {
                  protocolVersion: 1,
                  agentCapabilities: { loadSession: true },
                },
              }),
            );
          } else if (msg.method === ACP_METHODS.SESSION_NEW) {
            ws.send(
              JSON.stringify({
                jsonrpc: JSONRPC_VERSION,
                id: msg.id,
                result: { sessionId: 'sess-w23-recovered' },
              }),
            );
          } else if (msg.method === ACP_METHODS.SESSION_PROMPT) {
            const params = (msg.params ?? {}) as {
              prompt?: Array<{ text?: string }>;
            };
            const text = (params.prompt ?? [])
              .map((p) => p.text ?? '')
              .join('\n');
            promptTexts.push(text);
            ws.send(
              JSON.stringify({
                jsonrpc: JSONRPC_VERSION,
                id: msg.id,
                result: { stopReason: 'end_turn', exitCode: 0 },
              }),
            );
          }
        });
      });
    });

    await new Promise<void>((resolve) =>
      sidecarServer.listen(0, '127.0.0.1', () => resolve()),
    );
    sidecarPort = (sidecarServer.address() as AddressInfo).port;
  });

  after(async () => {
    healthzGate?.();
    for (const c of sidecarWss.clients) c.terminate();
    await new Promise<void>((resolve) => sidecarWss.close(() => resolve()));
    await new Promise<void>((resolve) => sidecarServer.close(() => resolve()));
  });

  const winSpec: MachineSpec = {
    os: 'windows',
    compute: 'gpu-l4',
    display: 'virtual-gui',
    scratchNvme: false,
    pricing: 'on-demand',
    imageId: '',
    ttlIdleMinutes: 20,
    ttlMaxMinutes: 240,
  };

  it('invokes onAllocated immediately after EC2 RunInstances (BEFORE /healthz finishes), tags WorkerId, and persists machineId/creds mid-boot', async () => {
    eventLog.length = 0;
    healthzFailuresRemaining = 2;
    healthzBlocked = false;

    let runInput: RunInstancesCommand['input'] | undefined;
    const allocatedPayloads: AllocatedMachineInfo[] = [];

    const ec2Provider = new AwsEc2MachineProvider({
      region: 'us-east-2',
      budgetGate: new InMemoryBudgetGate(),
      defaultWindowsAmiId: 'ami-0win2022w23',
      sidecarPort,
      waitForSidecarHealth: true,
      healthzPollIntervalMs: 10,
      describePollIntervalMs: 5,
      ec2Client: {
        send: async (cmd: unknown) => {
          if (cmd instanceof RunInstancesCommand) {
            runInput = cmd.input;
            eventLog.push('run_instances');
            return {
              Instances: [
                {
                  InstanceId: 'i-0earlyalloc01',
                  PrivateIpAddress: '127.0.0.1',
                },
              ],
            };
          }
          return {};
        },
      } as never,
      ssmClient: { send: async () => ({}) } as never,
    });

    const handle = await ec2Provider.spawn(
      'tnt-w23',
      { ...winSpec, workerId: 'wrk-early-alloc-1' },
      {
        onAllocated: (partial) => {
          eventLog.push('on_allocated');
          allocatedPayloads.push(partial);
        },
      },
    );

    // 1. WorkerId tag stamped on both instance and volume
    const instanceTags =
      runInput?.TagSpecifications?.find((t) => t.ResourceType === 'instance')
        ?.Tags ?? [];
    const volumeTags =
      runInput?.TagSpecifications?.find((t) => t.ResourceType === 'volume')
        ?.Tags ?? [];
    assert.deepEqual(
      instanceTags.find((t) => t.Key === 'WorkerId'),
      { Key: 'WorkerId', Value: 'wrk-early-alloc-1' },
    );
    assert.deepEqual(
      volumeTags.find((t) => t.Key === 'WorkerId'),
      { Key: 'WorkerId', Value: 'wrk-early-alloc-1' },
    );

    // 2. onAllocated fired IMMEDIATELY after RunInstances and BEFORE any /healthz call!
    assert.equal(eventLog[0], 'run_instances');
    assert.equal(eventLog[1], 'on_allocated');
    assert.equal(eventLog[2], 'healthz');
    assert.equal(allocatedPayloads.length, 1);
    assert.equal(allocatedPayloads[0].machineId, 'i-0earlyalloc01');
    assert.equal(allocatedPayloads[0].actualProvider, 'aws-ec2');
    assert.equal(allocatedPayloads[0].privateIp, '127.0.0.1');
    assert.equal(allocatedPayloads[0].sidecarAuthToken, handle.sidecarAuthToken);
    assert.equal(allocatedPayloads[0].desktopUser, 'Administrator');
    assert.equal(allocatedPayloads[0].desktopPassword, handle.desktopPassword);

    // 3. CoordinatorEngine + HybridMachineRouter persists machineId + creds WHILE /healthz is still blocked!
    healthzFailuresRemaining = 0;
    healthzBlocked = true;
    const workerStore = new InMemoryWorkerStore();
    const router = new HybridMachineRouter({
      awsProvider: ec2Provider,
      awsGpuQuotaVcpus: 8,
    });
    const coordinator = new CoordinatorEngine({
      machineProvider: router,
      snapshotStore: new InMemorySnapshotIndexStore(),
      workerStore,
    });

    const bootingWorker = await coordinator.createWorker({
      workerId: 'wrk-async-midboot',
      tenantId: 'tnt-w23',
      agentProfile: 'claude-code',
      machineSpec: winSpec,
      objective: '',
      async: true,
    });
    assert.equal(bootingWorker.state, 'booting');

    // While /healthz is blocked, WorkerStore MUST ALREADY have machineId & credentials persisted!
    await waitFor(async () => {
      const s = await workerStore.getWorker('tnt-w23', 'wrk-async-midboot');
      return Boolean(s?.record.machineId);
    });
    const persistedMidBoot = await workerStore.getWorker(
      'tnt-w23',
      'wrk-async-midboot',
    );
    assert.equal(persistedMidBoot?.record.state, 'booting');
    assert.equal(persistedMidBoot?.record.machineId, 'i-0earlyalloc01');
    assert.equal(persistedMidBoot?.record.actualProvider, 'aws-ec2');
    assert.ok(persistedMidBoot?.sidecarAuthToken);
    assert.equal(persistedMidBoot?.desktopUser, 'Administrator');
    assert.ok(persistedMidBoot?.desktopPassword);

    // Unblock /healthz -> worker completes boot cleanly into running!
    healthzBlocked = false;
    healthzGate?.();
    healthzGate = undefined;
    await waitFor(
      () => coordinator.getWorker('tnt-w23', 'wrk-async-midboot')?.state === 'running',
    );
  });

  it('hydrate() Case A: recovers a persisted booting worker WITH machineId into running in the background', async () => {
    healthzFailuresRemaining = 1;
    healthzBlocked = false;
    credInjections.length = 0;
    promptTexts.length = 0;

    const workerStore = new InMemoryWorkerStore();
    const now = new Date().toISOString();
    await workerStore.putWorker({
      record: {
        workerId: 'wrk-recover-boot-a',
        tenantId: 'tnt-w23',
        credentialId: 'cred-w23',
        credential_id: 'cred-w23',
        agentProfile: 'claude-code',
        machineSpec: winSpec,
        machineId: 'i-0recoverboot01',
        actualProvider: 'aws-ec2',
        actual_provider: 'aws-ec2',
        state: 'booting',
        bootPhase: 'provisioning_machine',
        boot_phase: 'provisioning_machine',
        latestSnapshotSeq: 0,
        pendingApprovals: [],
        objective: 'Finish recovered boot task',
        createdAt: now,
        updatedAt: now,
      },
      cwd: 'C:\\workspace',
      explicitCwd: false,
      vcsRevision: 'rev-initial',
      activeLeases: [],
      completedSteps: [],
      artifactUrls: [],
      // privateIp omitted on purpose so DescribeInstances + /healthz recovery path is exercised!
      sidecarAuthToken: SIDECAR_TOKEN,
      desktopUser: 'Administrator',
      desktopPassword: 'RecoveredPassword!123',
    });

    let describeCalled = 0;
    const ec2Provider = new AwsEc2MachineProvider({
      region: 'us-east-2',
      budgetGate: new InMemoryBudgetGate(),
      defaultWindowsAmiId: 'ami-0win2022w23',
      sidecarPort,
      waitForSidecarHealth: true,
      healthzPollIntervalMs: 10,
      describePollIntervalMs: 5,
      ec2Client: {
        send: async (cmd: unknown) => {
          if (cmd instanceof DescribeInstancesCommand) {
            describeCalled++;
            return {
              Reservations: [
                {
                  Instances: [
                    {
                      InstanceId: 'i-0recoverboot01',
                      ImageId: 'ami-0win2022w23',
                      PrivateIpAddress: '127.0.0.1',
                      State: { Name: 'running' },
                    },
                  ],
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
      awsGpuQuotaVcpus: 8,
    });

    const coordinator = new CoordinatorEngine({
      machineProvider: router,
      snapshotStore: new InMemorySnapshotIndexStore(),
      workerStore,
      resolveCredentialPayload: async () => ({
        provider: 'anthropic',
        auth_mode: 'oauth_token',
        secret_value: 'sk-ant-oat01-recovered-secret',
      }),
    });

    const loaded = await coordinator.hydrate();
    assert.equal(loaded, 1);

    // Wait for background boot recovery to resolve IP, poll /healthz, inject creds, connect ACP, and run objective
    await waitFor(async () => {
      const w = coordinator.getWorker('tnt-w23', 'wrk-recover-boot-a');
      return w?.state === 'running' && (w.latestSnapshotSeq ?? 0) >= 1;
    });

    assert.ok(describeCalled >= 1);
    assert.equal(credInjections.length, 1);
    assert.equal(credInjections[0].provider, 'anthropic');
    assert.deepEqual(promptTexts, ['Finish recovered boot task']);

    const recovered = coordinator.getWorker('tnt-w23', 'wrk-recover-boot-a');
    assert.equal(recovered?.state, 'running');
    assert.equal(recovered?.acpSessionId, 'sess-w23-recovered');
    assert.equal(recovered?.machineId, 'i-0recoverboot01');

    // Desktop target preserved across recovery!
    const desktop = coordinator.getDesktopTarget('tnt-w23', 'wrk-recover-boot-a');
    assert.equal(desktop.privateIp, '127.0.0.1');
    assert.equal(desktop.password, 'RecoveredPassword!123');
  });

  it('hydrate() Case B: transitions a persisted booting worker WITHOUT machineId cleanly to stopped with actionable errorMessage', async () => {
    const workerStore = new InMemoryWorkerStore();
    const now = new Date().toISOString();
    await workerStore.putWorker({
      record: {
        workerId: 'wrk-interrupted-no-mach',
        tenantId: 'tnt-w23',
        agentProfile: 'claude-code',
        machineSpec: winSpec,
        state: 'booting',
        bootPhase: 'provisioning_machine',
        boot_phase: 'provisioning_machine',
        latestSnapshotSeq: 0,
        pendingApprovals: [],
        objective: 'Never allocated machine',
        createdAt: now,
        updatedAt: now,
      },
      cwd: 'C:\\workspace',
      explicitCwd: false,
      vcsRevision: 'rev-initial',
      activeLeases: [],
      completedSteps: [],
      artifactUrls: [],
    });

    const ec2Provider = new AwsEc2MachineProvider({
      region: 'us-east-2',
      budgetGate: new InMemoryBudgetGate(),
      defaultWindowsAmiId: 'ami-0win2022w23',
      ec2Client: { send: async () => ({}) } as never,
      ssmClient: { send: async () => ({}) } as never,
    });

    const coordinator = new CoordinatorEngine({
      machineProvider: ec2Provider,
      snapshotStore: new InMemorySnapshotIndexStore(),
      workerStore,
    });

    const loaded = await coordinator.hydrate();
    assert.equal(loaded, 1);

    const w = coordinator.getWorker('tnt-w23', 'wrk-interrupted-no-mach');
    assert.equal(w?.state, 'stopped');
    assert.equal(
      w?.errorMessage,
      'Boot interrupted before cloud machine allocation; please launch a new agent.',
    );
    assert.equal(w?.error_message, w?.errorMessage);

    const stored = await workerStore.getWorker(
      'tnt-w23',
      'wrk-interrupted-no-mach',
    );
    assert.equal(stored?.record.state, 'stopped');
    assert.equal(stored?.record.errorMessage, w?.errorMessage);
  });
});
