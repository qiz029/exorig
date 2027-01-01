import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { RunInstancesCommand } from '@aws-sdk/client-ec2';
import { WebSocketServer } from 'ws';
import {
  ACP_METHODS,
  JSONRPC_VERSION,
  isJsonRpcRequest,
  type JsonRpcMessage,
} from '../src/acp/protocol.js';
import {
  ControlPlaneServer,
  CoordinatorEngine,
  Hs256JwtVerifier,
  InMemoryWorkerStore,
  signHs256Jwt,
} from '../src/coordinator/index.js';
import {
  AwsEc2MachineProvider,
  HybridMachineRouter,
  InMemoryBudgetGate,
  awsEc2HourlyRateUsd,
  modalHourlyRateUsd,
  resolveModalResources,
  selectAwsInstanceType,
  type MachineProvider,
} from '../src/machines/index.js';
import {
  InMemorySnapshotIndexStore,
  type SnapshotIndexStore,
} from '../src/snapshot/index.js';
import type {
  MachineHandle,
  MachineSpec,
  WorkerLogsResponse,
  WorkerRecord,
} from '../src/types.js';

const JWT_SECRET = 'exorig-wave26-cost-reliability-32chars!';
const SIDECAR_TOKEN = 'sidecar-w26-token-0123456789abcdef012345';

const LINUX_BASE_SPEC: MachineSpec = {
  os: 'linux',
  compute: 'cpu-small',
  display: 'headless',
  scratchNvme: false,
  pricing: 'on-demand',
  imageId: '',
  ttlIdleMinutes: 20,
  ttlMaxMinutes: 60,
};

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

describe('Wave 26: AWS Linux EC2 Cost Optimization, Modal 3x Pricing/vCPU & Reliability Hardening', () => {
  let sidecarServer: http.Server;
  let sidecarWss: WebSocketServer;
  let sidecarHttpUrl = '';
  let sidecarWsUrl = '';

  let healthzOk = true;
  let sessionRunning = false;
  let return32009Count = 0;
  let failSnapshotUpload = false;
  const pushCalls: Array<Record<string, unknown>> = [];
  const syncCalls: Array<Record<string, unknown>> = [];
  const executedPrompts: string[] = [];
  let replayHistoricalEventOnNextPrompt = false;

  before(async () => {
    sidecarWss = new WebSocketServer({ noServer: true });
    sidecarServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/healthz') {
        if (!healthzOk) {
          res.writeHead(503);
          res.end('unhealthy');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', service: 'exorig-sidecar' }));
        return;
      }

      if (req.method === 'GET' && url.pathname.startsWith('/sessions/')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            session_id: url.pathname.replace('/sessions/', ''),
            running: sessionRunning,
            events: [],
          }),
        );
        return;
      }

      const chunks: Buffer[] = [];
      for await (const c of req) {
        chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      }
      const body = JSON.parse(
        Buffer.concat(chunks).toString('utf8') || '{}',
      ) as Record<string, unknown>;

      if (req.method === 'POST' && url.pathname === '/workspace/push') {
        pushCalls.push(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'pushed',
            branch: String(body.branch ?? 'exorig/default'),
            commit_sha: `sha-${pushCalls.length}`,
            files_changed: 3,
            remote_url: 'https://github.com/exorig/sample.git',
          }),
        );
        return;
      }

      if (req.method === 'POST' && url.pathname === '/workspace/sync') {
        syncCalls.push(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'synced',
            repo_dir: '/workspace/app',
            branch: 'main',
            head_sha: 'deadbeef1234567890',
            remote_url: 'https://github.com/exorig/sample.git',
            remote_refs_updated: true,
          }),
        );
        return;
      }

      if (req.method === 'POST' && url.pathname === '/snapshot/upload') {
        if (failSnapshotUpload) {
          res.writeHead(500);
          res.end('simulated snapshot storage failure');
          return;
        }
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
                result: { sessionId: 'sess-w26-01' },
              }),
            );
          } else if (msg.method === ACP_METHODS.SESSION_LOAD) {
            ws.send(
              JSON.stringify({
                jsonrpc: JSONRPC_VERSION,
                id: msg.id,
                result: { sessionId: 'sess-w26-01' },
              }),
            );
          } else if (msg.method === ACP_METHODS.SESSION_PROMPT) {
            if (return32009Count > 0) {
              return32009Count--;
              ws.send(
                JSON.stringify({
                  jsonrpc: JSONRPC_VERSION,
                  id: msg.id,
                  error: {
                    code: -32009,
                    message: 'session already has an active turn',
                  },
                }),
              );
              return;
            }
            const params = (msg.params ?? {}) as {
              prompt?: Array<{ text?: string }>;
            };
            const text = (params.prompt ?? [])
              .map((p) => p.text ?? '')
              .join('\n');
            executedPrompts.push(text);

            if (replayHistoricalEventOnNextPrompt) {
              replayHistoricalEventOnNextPrompt = false;
              ws.send(
                JSON.stringify({
                  jsonrpc: JSONRPC_VERSION,
                  method: ACP_METHODS.SESSION_UPDATE,
                  params: {
                    sessionId: 'sess-w26-01',
                    timestamp: '2026-01-02T03:04:05.000Z',
                    replayed: true,
                    update: {
                      sessionUpdate: 'agent_message_chunk',
                      timestamp: '2026-01-02T03:04:05.000Z',
                      replayed: true,
                      content: { type: 'text', text: 'historical line' },
                    },
                  },
                }),
              );
            }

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
    const addr = sidecarServer.address() as AddressInfo;
    sidecarHttpUrl = `http://127.0.0.1:${addr.port}`;
    sidecarWsUrl = `ws://127.0.0.1:${addr.port}/acp`;
  });

  after(async () => {
    for (const c of sidecarWss.clients) c.terminate();
    await new Promise<void>((resolve) => sidecarWss.close(() => resolve()));
    await new Promise<void>((resolve) => sidecarServer.close(() => resolve()));
  });

  it('selects AWS Linux c7i instance sizes, computes exact OD/Spot rates, generates Linux UserData, and auto-falls back Spot -> On-Demand', async () => {
    assert.equal(selectAwsInstanceType({ ...LINUX_BASE_SPEC, compute: 'cpu-small' }), 'c7i.large');
    assert.equal(selectAwsInstanceType({ ...LINUX_BASE_SPEC, vcpu: 4 }), 'c7i.xlarge');
    assert.equal(selectAwsInstanceType({ ...LINUX_BASE_SPEC, compute: 'cpu-large' }), 'c7i.2xlarge');
    assert.equal(selectAwsInstanceType({ ...LINUX_BASE_SPEC, vcpu: 8 }), 'c7i.2xlarge');
    assert.equal(selectAwsInstanceType({ ...LINUX_BASE_SPEC, vcpu: 16 }), 'c7i.4xlarge');

    assert.equal(awsEc2HourlyRateUsd({ ...LINUX_BASE_SPEC, compute: 'cpu-small' }), 0.0893);
    assert.equal(awsEc2HourlyRateUsd({ ...LINUX_BASE_SPEC, vcpu: 4 }), 0.1785);
    assert.equal(awsEc2HourlyRateUsd({ ...LINUX_BASE_SPEC, compute: 'cpu-large' }), 0.357);
    assert.equal(awsEc2HourlyRateUsd({ ...LINUX_BASE_SPEC, vcpu: 16 }), 0.714);
    assert.equal(
      awsEc2HourlyRateUsd({ ...LINUX_BASE_SPEC, compute: 'cpu-large', pricing: 'spot' }),
      0.1428,
    );

    // Spot -> On-Demand fallback + Linux cloud-init UserData
    const runInputs: Array<RunInstancesCommand['input']> = [];
    let attempt = 0;
    const ec2Provider = new AwsEc2MachineProvider({
      region: 'us-east-2',
      budgetGate: new InMemoryBudgetGate(),
      linuxAmiId: 'ami-0linuxworker2404',
      defaultLinuxContainerImage: '123456789012.dkr.ecr.us-east-2.amazonaws.com/exorig/worker-linux:latest',
      waitForSidecarHealth: false,
      ec2Client: {
        send: async (cmd: unknown) => {
          if (cmd instanceof RunInstancesCommand) {
            runInputs.push(cmd.input);
            attempt++;
            if (attempt === 1) {
              const err = new Error('InsufficientInstanceCapacity: no spot capacity');
              err.name = 'InsufficientInstanceCapacity';
              throw err;
            }
            return {
              Instances: [{ InstanceId: 'i-0linuxspotfallback1', PrivateIpAddress: '10.42.1.50' }],
            };
          }
          return {};
        },
      } as never,
      ssmClient: { send: async () => ({}) } as never,
    });

    const handle = await ec2Provider.spawn('tnt-w26', {
      ...LINUX_BASE_SPEC,
      compute: 'cpu-large',
      vcpu: 8,
      pricing: 'spot',
      workerId: 'wrk-linux-spot-fb',
    });

    assert.equal(runInputs.length, 2);
    assert.equal(runInputs[0].ImageId, 'ami-0linuxworker2404');
    assert.equal(runInputs[0].InstanceType, 'c7i.2xlarge');
    assert.equal(runInputs[0].InstanceMarketOptions?.MarketType, 'spot');
    assert.equal(runInputs[1].InstanceMarketOptions, undefined); // fell back to On-Demand!
    assert.equal(handle.spec.pricing, 'on-demand');
    assert.ok(handle.sidecarAuthToken && handle.sidecarAuthToken.length >= 32);

    const decodedUserData = Buffer.from(runInputs[0].UserData ?? '', 'base64').toString('utf8');
    assert.ok(decodedUserData.includes('/etc/exorig/worker.env'));
    assert.ok(decodedUserData.includes('EXORIG_IMAGE_ID=123456789012.dkr.ecr.us-east-2.amazonaws.com/exorig/worker-linux:latest'));
    assert.ok(decodedUserData.includes(`EXORIG_SIDECAR_TOKEN=${handle.sidecarAuthToken}`));
    assert.ok(decodedUserData.includes('EXORIG_WORKER_ID=wrk-linux-spot-fb'));
    assert.ok(decodedUserData.includes('exorig-worker.service'));
  });

  it('routes long-running / cpu-large Linux tasks to AWS EC2 when awsLinuxAmiReady=true and fixes Modal physical cores + 3x pricing', () => {
    const dummyProvider = {
      driverName: 'dummy',
      spawn: async () => { throw new Error('unused'); },
      exec: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
      screenshot: async () => Buffer.alloc(0),
      recordScreen: async () => '',
      getDisplayStreamUrl: async () => { throw new Error('unused'); },
      stop: async () => {},
      destroy: async () => {},
    } satisfies MachineProvider;

    const router = new HybridMachineRouter({
      awsProvider: dummyProvider,
      modalProvider: dummyProvider,
      awsGpuQuotaVcpus: 8,
      awsLinuxAmiReady: true,
    });

    // Long-running > 30m -> AWS EC2
    assert.equal(
      router.decideRoute({ ...LINUX_BASE_SPEC, ttlMaxMinutes: 60 }).target,
      'aws-ec2',
    );
    // cpu-large even with 30m TTL -> AWS EC2
    assert.equal(
      router.decideRoute({ ...LINUX_BASE_SPEC, compute: 'cpu-large', ttlMaxMinutes: 30 }).target,
      'aws-ec2',
    );
    // estimatedDurationMinutes >= 20 -> AWS EC2
    assert.equal(
      router.decideRoute({ ...LINUX_BASE_SPEC, ttlMaxMinutes: 30, estimatedDurationMinutes: 25 }).target,
      'aws-ec2',
    );
    // Short burst <= 30m cpu-small -> Modal
    assert.equal(
      router.decideRoute({ ...LINUX_BASE_SPEC, ttlMaxMinutes: 30 }).target,
      'modal',
    );
    // Explicit modal override -> Modal
    assert.equal(
      router.decideRoute({ ...LINUX_BASE_SPEC, provider: 'modal', ttlMaxMinutes: 240 }).target,
      'modal',
    );

    // Modal physical core conversion (1 physical core = 2 vCPUs) + 3x Sandbox pricing ($0.1419/core + $0.024/GiB)
    const res8 = resolveModalResources({ ...LINUX_BASE_SPEC, vcpu: 8, memoryGb: 16 });
    assert.equal(res8.cpu, 4);
    assert.equal(res8.memoryMiB, 16 * 1024);
    assert.equal(
      modalHourlyRateUsd({ ...LINUX_BASE_SPEC, vcpu: 8, memoryGb: 16 }),
      Number((4 * 0.1419 + 16 * 0.024).toFixed(4)),
    );

    const res1 = resolveModalResources({ ...LINUX_BASE_SPEC, vcpu: 1, memoryGb: 2 });
    assert.equal(res1.cpu, 0.5);
    assert.equal(
      modalHourlyRateUsd({ ...LINUX_BASE_SPEC, vcpu: 1, memoryGb: 2 }),
      Number((0.5 * 0.1419 + 2 * 0.024).toFixed(4)),
    );
  });

  it('marks worker unreachable after 3 failed health probes and stops phantom billing, logs periodic snapshot errors visibly, and runs 15m periodic committed-only auto-push', async () => {
    healthzOk = true;
    sessionRunning = false;
    failSnapshotUpload = false;
    pushCalls.length = 0;

    let billedUsd = 0;
    const provider: MachineProvider = {
      driverName: 'aws-ec2',
      async spawn(tenantId: string, spec: MachineSpec): Promise<MachineHandle> {
        return {
          machineId: 'i-0w26reliable1',
          tenantId,
          spec: { ...spec },
          status: 'running',
          actualProvider: 'aws-ec2',
          actual_provider: 'aws-ec2',
          sidecarHttpUrl,
          sidecarWsUrl,
          sidecarAuthToken: SIDECAR_TOKEN,
          createdAt: new Date().toISOString(),
        };
      },
      async exec() { return { exitCode: 0, stdout: '', stderr: '' }; },
      async screenshot() { return Buffer.alloc(0); },
      async recordScreen() { return ''; },
      async getDisplayStreamUrl() { throw new Error('headless'); },
      async stop() {},
      async destroy() {},
      async status() { return healthzOk ? 'running' : 'terminated'; },
    };

    const snapshotStore: SnapshotIndexStore = Object.assign(
      new InMemorySnapshotIndexStore(),
      {
        createUploadUrl: async () => 'https://s3.local.invalid/snap.tar.zst',
      },
    );

    const coordinator = new CoordinatorEngine({
      machineProvider: provider,
      snapshotStore,
      workerStore: new InMemoryWorkerStore(),
      recordUsageUsd: async (_tid, delta) => {
        billedUsd += delta;
        return { budget_usd_monthly: 500, spent_usd_current_month: billedUsd };
      },
    });

    const w = await coordinator.createWorker({
      workerId: 'wrk-w26-rel',
      tenantId: 'tnt-w26',
      agentProfile: 'claude-code',
      autoPushBranch: 'feat/w26-auto',
      machineSpec: { ...LINUX_BASE_SPEC, compute: 'cpu-large' },
      objective: '',
    });
    // Default autoPushIntervalMinutes is 15 when autoPushBranch is set
    assert.equal(w.auto_push_interval_minutes, 15);

    // 1. Periodic auto-push triggers after 16m with committed_only: true
    const pushedCount = await coordinator.runPeriodicAutoPushSweep(
      Date.now() + 16 * 60_000,
    );
    assert.equal(pushedCount, 1);
    assert.equal(pushCalls.length, 1);
    assert.equal(pushCalls[0].branch, 'feat/w26-auto');
    assert.equal(pushCalls[0].committed_only, true);

    // 2. Periodic snapshot failure logs visibly (no silent catch!)
    failSnapshotUpload = true;
    const snapCount = await coordinator.runPeriodicSnapshotSweep();
    assert.equal(snapCount, 0);
    const afterFailedSnap = coordinator.getWorker('tnt-w26', w.workerId);
    assert.equal(afterFailedSnap?.last_snapshot_saved, false);
    assert.ok(afterFailedSnap?.last_snapshot_error?.includes('500'));
    const snapLogs = await coordinator.getWorkerLogs('tnt-w26', w.workerId);
    assert.ok(
      snapLogs.entries.some(
        (e) => e.level === 'warn' && e.message.includes('Periodic snapshot failed'),
      ),
    );
    failSnapshotUpload = false;

    // 3. Unreachable detection after 3 failed health probes stops phantom billing!
    const t0 = Date.now();
    await coordinator.runCostMeteringTick(t0 + 60_000); // healthy tick accrues billing
    const billedBeforeDeath = billedUsd;
    assert.ok(billedBeforeDeath > 0);

    healthzOk = false;
    await coordinator.runCostMeteringTick(t0 + 120_000); // failure 1/3
    assert.equal(coordinator.getWorker('tnt-w26', w.workerId)?.state, 'running');
    await coordinator.runCostMeteringTick(t0 + 180_000); // failure 2/3
    assert.equal(coordinator.getWorker('tnt-w26', w.workerId)?.state, 'running');
    await coordinator.runCostMeteringTick(t0 + 240_000); // failure 3/3 -> unreachable!
    assert.equal(coordinator.getWorker('tnt-w26', w.workerId)?.state, 'unreachable');

    // Phantom billing MUST NOT accrue across unreachable probes or subsequent hours!
    await coordinator.runCostMeteringTick(t0 + 7_200_000);
    assert.equal(billedUsd, billedBeforeDeath);
    const unreachableLogs = await coordinator.getWorkerLogs('tnt-w26', w.workerId);
    assert.ok(
      unreachableLogs.entries.some(
        (e) => e.level === 'error' && e.message.includes('marked unreachable'),
      ),
    );

    healthzOk = true;
  });

  it('fixes Bug A (-32009 queue preservation), Bug C (replayed timestamps without turn-end trigger), and Bug D (POST /api/v1/workers/:id/sync)', async () => {
    healthzOk = true;
    sessionRunning = true;
    return32009Count = 1;
    executedPrompts.length = 0;
    pushCalls.length = 0;
    syncCalls.length = 0;
    replayHistoricalEventOnNextPrompt = true;

    const provider: MachineProvider = {
      driverName: 'modal',
      async spawn(tenantId: string, spec: MachineSpec): Promise<MachineHandle> {
        return {
          machineId: 'sb-w26-bugs',
          tenantId,
          spec: { ...spec },
          status: 'running',
          actualProvider: 'modal',
          actual_provider: 'modal',
          sidecarHttpUrl,
          sidecarWsUrl,
          sidecarAuthToken: SIDECAR_TOKEN,
          createdAt: new Date().toISOString(),
        };
      },
      async exec() { return { exitCode: 0, stdout: '', stderr: '' }; },
      async screenshot() { return Buffer.alloc(0); },
      async recordScreen() { return ''; },
      async getDisplayStreamUrl() { throw new Error('headless'); },
      async stop() {},
      async destroy() {},
    };

    const coordinator = new CoordinatorEngine({
      machineProvider: provider,
      snapshotStore: new InMemorySnapshotIndexStore(),
      workerStore: new InMemoryWorkerStore(),
      resolveWorkerPushTarget: async () => ({
        alias: 'app',
        mountPath: '/workspace/app',
        gitUrl: 'https://github.com/exorig/sample.git',
        baseBranch: 'main',
        authToken: 'ghs_sync_secret_token_never_leak',
      }),
    });
    const server = new ControlPlaneServer({
      coordinator,
      jwtVerifier: new Hs256JwtVerifier(JWT_SECRET),
    });
    const { url } = await server.listen(0);
    const jwtA = signHs256Jwt(
      { sub: 'u-a', tenant_id: 'tnt-w26-a', role: 'admin' },
      JWT_SECRET,
    );
    const jwtB = signHs256Jwt(
      { sub: 'u-b', tenant_id: 'tnt-w26-b', role: 'admin' },
      JWT_SECRET,
    );

    try {
      const spawnRes = await fetch(`${url}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${jwtA}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-w26-bugs',
          agentProfile: 'claude-code',
          machineSpec: LINUX_BASE_SPEC,
          objective: '',
        }),
      });
      assert.equal(spawnRes.status, 201);

      // Bug A: Enqueue prompt while sidecar returns -32009 (active turn) -> MUST stay in queue!
      const enqRes = await fetch(`${url}/api/v1/workers/wrk-w26-bugs/queue`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${jwtA}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ prompt: 'FOLLOWUP_AFTER_ACTIVE_TURN' }),
      });
      assert.equal(enqRes.status, 200);

      // Wait for -32009 attempt to complete and confirm prompt is STILL preserved at head of queue!
      await waitFor(() => return32009Count === 0);
      await new Promise((r) => setTimeout(r, 30));

      const qMidRes = await fetch(`${url}/api/v1/workers/wrk-w26-bugs/queue`, {
        headers: { Authorization: `Bearer ${jwtA}` },
      });
      const qMid = (await qMidRes.json()) as {
        active_turn: boolean;
        queue: Array<{ prompt: string }>;
      };
      assert.equal(qMid.active_turn, true);
      assert.equal(qMid.queue.length, 1);
      assert.equal(qMid.queue[0].prompt, 'FOLLOWUP_AFTER_ACTIVE_TURN');
      assert.equal(executedPrompts.length, 0);

      // Now active turn finishes on sidecar -> next sweep clears activeTurn and drains queue!
      sessionRunning = false;
      await coordinator.runReconnectSweep();

      await waitFor(() => executedPrompts.includes('FOLLOWUP_AFTER_ACTIVE_TURN'));
      await waitFor(async () => {
        const qDoneRes = await fetch(`${url}/api/v1/workers/wrk-w26-bugs/queue`, {
          headers: { Authorization: `Bearer ${jwtA}` },
        });
        const qDone = (await qDoneRes.json()) as { queue: unknown[] };
        return qDone.queue.length === 0;
      });

      // Bug C: Replayed historical event preserved original timestamp + [replay] tag!
      const logsRes = await fetch(`${url}/api/v1/workers/wrk-w26-bugs/logs`, {
        headers: { Authorization: `Bearer ${jwtA}` },
      });
      const logsData = (await logsRes.json()) as WorkerLogsResponse;
      const replayedEntry = logsData.entries.find((e) =>
        e.message.includes('historical line'),
      );
      assert.ok(replayedEntry, 'should record replayed log entry');
      assert.equal(replayedEntry.timestamp, '2026-01-02T03:04:05.000Z');
      assert.equal(replayedEntry.replayed, true);
      assert.ok(replayedEntry.message.startsWith('[replay] '));
      assert.equal(pushCalls.length, 0);

      // Bug D: POST /api/v1/workers/:id/sync (cross-tenant 404 + happy path + zero token leak)
      const crossSync = await fetch(`${url}/api/v1/workers/wrk-w26-bugs/sync`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${jwtB}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      });
      assert.equal(crossSync.status, 404);

      const syncRes = await fetch(`${url}/api/v1/workers/wrk-w26-bugs/sync`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${jwtA}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ alias: 'app' }),
      });
      assert.equal(syncRes.status, 200);
      const syncText = await syncRes.text();
      assert.ok(!syncText.includes('ghs_sync_secret_token_never_leak'));
      const syncBody = JSON.parse(syncText) as {
        status: string;
        branch: string;
        head_sha: string;
        remote_refs_updated: boolean;
      };
      assert.equal(syncBody.status, 'synced');
      assert.equal(syncBody.branch, 'main');
      assert.equal(syncBody.head_sha, 'deadbeef1234567890');
      assert.equal(syncBody.remote_refs_updated, true);
      assert.equal(syncCalls.length, 1);
      assert.equal(syncCalls[0].alias, 'app');
      assert.equal(syncCalls[0].auth_token, 'ghs_sync_secret_token_never_leak');
    } finally {
      await server.close();
    }
  });

  it('Wave 26.1: falls back Spot -> On-Demand on SCP/IAM UnauthorizedOperation deny, defaults Linux pricing to on-demand, and terminates stopped EC2 on destroyWorker', async () => {
    // 1. Spot -> On-Demand fallback on SCP/IAM deny stamps routingReason='aws_ec2_spot_fallback_on_demand'
    const runInputs: Array<RunInstancesCommand['input']> = [];
    let attempt = 0;
    const ec2Provider = new AwsEc2MachineProvider({
      region: 'us-east-2',
      budgetGate: new InMemoryBudgetGate(),
      linuxAmiId: 'ami-0linuxscp2404',
      waitForSidecarHealth: false,
      ec2Client: {
        send: async (cmd: unknown) => {
          if (cmd instanceof RunInstancesCommand) {
            runInputs.push(cmd.input);
            attempt++;
            if (attempt === 1) {
              const err = new Error(
                'UnauthorizedOperation: You are not authorized to perform this operation with an explicit deny in a service control policy',
              );
              err.name = 'UnauthorizedOperation';
              throw err;
            }
            return {
              Instances: [
                {
                  InstanceId: 'i-0scpfallback01',
                  PrivateIpAddress: '10.42.1.60',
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
      awsLinuxAmiReady: true,
    });

    const handle = await router.spawn('tnt-w261', {
      ...LINUX_BASE_SPEC,
      compute: 'cpu-large',
      pricing: 'spot',
      workerId: 'wrk-scp-spot',
    });
    assert.equal(runInputs.length, 2);
    assert.equal(runInputs[0].InstanceMarketOptions?.MarketType, 'spot');
    assert.equal(runInputs[1].InstanceMarketOptions, undefined);
    assert.equal(handle.spec.pricing, 'on-demand');
    assert.equal(handle.routingReason, 'aws_ec2_spot_fallback_on_demand');
    assert.equal(handle.routing_reason, 'aws_ec2_spot_fallback_on_demand');

    // 2. Default pricing to 'on-demand' when omitted on POST /api/v1/workers
    const spawnedSpecs: MachineSpec[] = [];
    const destroyedMachineIds: string[] = [];
    let throwNotFoundOnNextDestroy = false;
    const mockEc2Provider: MachineProvider = {
      driverName: 'aws-ec2',
      async spawn(tenantId: string, spec: MachineSpec): Promise<MachineHandle> {
        spawnedSpecs.push({ ...spec });
        return {
          machineId: `i-0stoppedcleanup${spawnedSpecs.length}`,
          tenantId,
          spec: { ...spec },
          status: 'running',
          actualProvider: 'aws-ec2',
          actual_provider: 'aws-ec2',
          sidecarHttpUrl,
          sidecarWsUrl,
          sidecarAuthToken: SIDECAR_TOKEN,
          createdAt: new Date().toISOString(),
        };
      },
      async exec() { return { exitCode: 0, stdout: '', stderr: '' }; },
      async screenshot() { return Buffer.alloc(0); },
      async recordScreen() { return ''; },
      async getDisplayStreamUrl() { throw new Error('headless'); },
      async stop() {},
      async destroy(machineId: string) {
        destroyedMachineIds.push(machineId);
        if (throwNotFoundOnNextDestroy) {
          throwNotFoundOnNextDestroy = false;
          throw new Error(`InvalidInstanceID.NotFound: The instance ID '${machineId}' does not exist`);
        }
      },
    };

    const coordinator = new CoordinatorEngine({
      machineProvider: mockEc2Provider,
      snapshotStore: new InMemorySnapshotIndexStore(),
      workerStore: new InMemoryWorkerStore(),
    });
    const server = new ControlPlaneServer({
      coordinator,
      jwtVerifier: new Hs256JwtVerifier(JWT_SECRET),
    });
    const { url } = await server.listen(0);
    const jwt = signHs256Jwt(
      { sub: 'u-w261', tenant_id: 'tnt-w261', role: 'admin' },
      JWT_SECRET,
    );

    try {
      // Spawn Linux without explicit pricing -> must default to 'spot'
      const defaultSpotRes = await fetch(`${url}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-default-spot',
          agentProfile: 'claude-code',
          machineSpec: {
            os: 'linux',
            compute: 'cpu-large',
            display: 'headless',
          },
          objective: '',
        }),
      });
      assert.equal(defaultSpotRes.status, 201);
      assert.equal(spawnedSpecs[0].pricing, 'spot');

      // Spawn On-Demand Linux worker so stop() preserves stopped EC2 + machineId until DELETE
      const spawnRes = await fetch(`${url}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-stopped-destroy',
          agentProfile: 'claude-code',
          machineSpec: {
            os: 'linux',
            compute: 'cpu-large',
            display: 'headless',
            pricing: 'on-demand',
          },
          objective: '',
        }),
      });
      assert.equal(spawnRes.status, 201);
      assert.equal(spawnedSpecs[1].pricing, 'on-demand');

      // Stop worker first (On-Demand EC2 stays stopped with EBS + machineId preserved)
      const stopRes = await fetch(
        `${url}/api/v1/workers/wrk-stopped-destroy/stop`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${jwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({}),
        },
      );
      assert.equal(stopRes.status, 200);
      assert.equal(destroyedMachineIds.length, 0);
      const stoppedWorker = coordinator.getWorker(
        'tnt-w261',
        'wrk-stopped-destroy',
      );
      assert.equal(stoppedWorker?.state, 'stopped');
      assert.equal(stoppedWorker?.machineId, 'i-0stoppedcleanup2');

      // 3. DELETE /api/v1/workers/:id on already-stopped worker MUST terminate the stopped EC2 instance!
      const delRes = await fetch(
        `${url}/api/v1/workers/wrk-stopped-destroy`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${jwt}` },
        },
      );
      assert.equal(delRes.status, 200);
      assert.deepEqual(destroyedMachineIds, ['i-0stoppedcleanup2']);
      assert.equal(
        coordinator.getWorker('tnt-w261', 'wrk-stopped-destroy'),
        undefined,
      );

      // 4. InvalidInstanceID.NotFound on destroyWorker of an already-terminated EC2 instance succeeds cleanly!
      await coordinator.createWorker({
        workerId: 'wrk-already-gone',
        tenantId: 'tnt-w261',
        agentProfile: 'claude-code',
        machineSpec: LINUX_BASE_SPEC,
        objective: '',
      });
      await coordinator.stopWorker('tnt-w261', 'wrk-already-gone');
      throwNotFoundOnNextDestroy = true;
      await coordinator.destroyWorker('tnt-w261', 'wrk-already-gone');
      assert.deepEqual(destroyedMachineIds, [
        'i-0stoppedcleanup2',
        'i-0stoppedcleanup3',
      ]);
      assert.equal(
        coordinator.getWorker('tnt-w261', 'wrk-already-gone'),
        undefined,
      );
    } finally {
      await server.close();
    }
  });
});
