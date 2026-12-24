import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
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
  HybridMachineRouter,
  InMemoryBudgetGate,
  MockMachineProvider,
  ModalMachineProvider,
  type ModalSandboxLike,
  type ModalSdkClientLike,
} from '../src/machines/index.js';
import {
  InMemorySnapshotIndexStore,
  type SnapshotIndexStore,
} from '../src/snapshot/index.js';
import {
  InMemoryByokVault,
  InMemoryTenantStore,
  NoopIdentityAdmin,
  TenantService,
} from '../src/tenants/index.js';
import type { MachineSpec } from '../src/types.js';

const SIDECAR_TOKEN = 'sidecar-w15-test-token-0123456789abcdef0123456789';

describe('Wave 15 Track B: Hub Restart Auto-Reconnect, Continuous Billing, Modal fromId Stop/Terminate & Resume Order', () => {
  let sidecarServer: http.Server;
  let sidecarWss: WebSocketServer;
  let sidecarHttpUrl = '';
  let sidecarWsUrl = '';

  const httpCallLog: Array<{ method: string; path: string; auth: string }> = [];
  const acpCallLog: Array<{ method: string; params: unknown }> = [];
  let healthzEnabled = true;
  let sessionRunning = false;
  let dropWsOnNextPrompt = false;
  let activeSessionId = 'sess-w15-live-01';

  before(async () => {
    sidecarWss = new WebSocketServer({ noServer: true });
    sidecarServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const auth = String(req.headers.authorization ?? '');
      httpCallLog.push({ method: req.method ?? 'GET', path: url.pathname, auth });

      if (req.method === 'GET' && url.pathname === '/healthz') {
        if (!healthzEnabled) {
          res.writeHead(503);
          res.end('down');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', service: 'exorig-sidecar' }));
        return;
      }

      if (!auth.startsWith('Bearer ') || auth.length < 20) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }

      if (req.method === 'GET' && url.pathname.startsWith('/sessions/')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            session_id: activeSessionId,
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
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });

    sidecarServer.on('upgrade', (req, socket, head) => {
      const auth = String(req.headers.authorization ?? '');
      if (!auth.startsWith('Bearer ') || auth.length < 20) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      sidecarWss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('message', (raw) => {
          const msg = JSON.parse(raw.toString('utf8')) as JsonRpcMessage;
          if (!isJsonRpcRequest(msg)) return;
          acpCallLog.push({ method: msg.method, params: msg.params });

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
                result: { sessionId: activeSessionId },
              }),
            );
          } else if (msg.method === ACP_METHODS.SESSION_LOAD) {
            const p = msg.params as { sessionId: string };
            // Replay a buffered update on reconnect to verify live event replay
            ws.send(
              JSON.stringify({
                jsonrpc: JSONRPC_VERSION,
                method: ACP_METHODS.SESSION_UPDATE,
                params: {
                  sessionId: p.sessionId,
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: 'replayed-after-hub-restart' },
                  },
                },
              }),
            );
            ws.send(
              JSON.stringify({
                jsonrpc: JSONRPC_VERSION,
                id: msg.id,
                result: { sessionId: p.sessionId, loaded: true },
              }),
            );
          } else if (msg.method === ACP_METHODS.SESSION_PROMPT) {
            if (dropWsOnNextPrompt) {
              dropWsOnNextPrompt = false;
              sessionRunning = true;
              // Abruptly terminate the WebSocket mid-turn while sidecar job stays running!
              ws.terminate();
              return;
            }
            ws.send(
              JSON.stringify({
                jsonrpc: JSONRPC_VERSION,
                id: msg.id,
                result: { stopReason: 'end_turn' },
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
    for (const c of sidecarWss.clients) {
      c.terminate();
    }
    await new Promise<void>((resolve) => sidecarWss.close(() => resolve()));
    await new Promise<void>((resolve) => sidecarServer.close(() => resolve()));
  });

  function makeModalFake(state: {
    fromIdCalls: string[];
    terminatedIds: string[];
    nextSandboxId?: string;
  }): ModalSdkClientLike {
    let seq = 1;
    const makeSb = (id: string): ModalSandboxLike => ({
      sandboxId: id,
      exec: async () => ({
        stdout: { readText: async () => '' },
        stderr: { readText: async () => '' },
        wait: async () => 0,
      }),
      tunnels: async () => ({
        9443: {
          url: sidecarHttpUrl,
          host: '127.0.0.1',
          port: 9443,
        },
      }),
      terminate: async () => {
        state.terminatedIds.push(id);
      },
    });

    return {
      apps: {
        fromName: async (name) => ({ appId: `ap-${name}` }) as never,
      },
      images: {
        fromRegistry: (tag) => ({ tag }) as never,
      },
      secrets: {
        fromObject: async (entries) => ({ entries }) as never,
      },
      sandboxes: {
        create: async () => {
          const id = state.nextSandboxId ?? `sb-w15-${seq++}`;
          return makeSb(id);
        },
        fromId: async (id: string) => {
          state.fromIdCalls.push(id);
          return makeSb(id);
        },
      },
    };
  }

  it('survives simulated Hub restart: hydrates worker, reconnects via /healthz + /sessions/{id} + session/load, accrues continuous billing across downtime, and terminates real Modal sandbox via sandboxes.fromId on stop', async () => {
    httpCallLog.length = 0;
    acpCallLog.length = 0;
    healthzEnabled = true;
    sessionRunning = true;
    dropWsOnNextPrompt = false;
    activeSessionId = 'sess-w15-restart-01';

    const sharedWorkerStore = new InMemoryWorkerStore();
    const sharedSnapshotStore = new InMemorySnapshotIndexStore();
    const sharedTenantStore = new InMemoryTenantStore();
    await sharedTenantStore.putTenant({
      tenant_id: 'tnt-w15',
      name: 'Restart Resilience Tenant',
      budget_usd_monthly: 200,
      spent_usd_current_month: 0,
      max_concurrent_machines: 4,
      status: 'active',
      owner_sub: 'u-w15',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    const tenantService = new TenantService({
      store: sharedTenantStore,
      identityAdmin: new NoopIdentityAdmin(),
      byokVault: new InMemoryByokVault(),
    });

    // --- Process 1 (Pre-Restart Hub) ---
    const modalState1 = {
      fromIdCalls: [] as string[],
      terminatedIds: [] as string[],
      nextSandboxId: 'sb-w15-survive-999',
    };
    const modalProvider1 = new ModalMachineProvider({
      budgetGate: new InMemoryBudgetGate(),
      tokenId: 'ak-test',
      tokenSecret: 'as-test',
      bootSidecar: true,
      healthzPollIntervalMs: 10,
      clientFactory: () => makeModalFake(modalState1),
    });
    const router1 = new HybridMachineRouter({
      awsProvider: new MockMachineProvider(),
      modalProvider: modalProvider1,
      awsGpuQuotaVcpus: 0,
      awsLinuxAmiReady: false,
    });
    const coordinator1 = new CoordinatorEngine({
      machineProvider: router1,
      snapshotStore: sharedSnapshotStore,
      workerStore: sharedWorkerStore,
      recordUsageUsd: (tid, delta) => tenantService.recordUsageUsd(tid, delta),
    });

    const spec: MachineSpec = {
      os: 'linux',
      compute: 'gpu-l4', // $1.05/hr
      display: 'headless',
      scratchNvme: false,
      pricing: 'on-demand',
      imageId: 'debian:bookworm-slim',
      ttlIdleMinutes: 30,
      ttlMaxMinutes: 240,
    };

    const created = await coordinator1.createWorker({
      workerId: 'wrk-restart-1',
      tenantId: 'tnt-w15',
      agentProfile: 'claude-code',
      machineSpec: spec,
      objective: 'Long-running autonomous build',
    });
    assert.equal(created.state, 'running');
    assert.equal(created.machineId, 'sb-w15-survive-999');
    assert.equal(created.acpSessionId, 'sess-w15-restart-01');

    // Simulate Hub process crash: close pre-restart WS without stopping worker or sandbox!
    for (const c of sidecarWss.clients) {
      c.terminate();
    }
    await new Promise((r) => setTimeout(r, 20));

    // Confirm persisted lastMeteredAt exists, then wind it back 30 minutes to simulate 30m Hub downtime
    const persistedBeforeRestart = await sharedWorkerStore.getWorker(
      'tnt-w15',
      'wrk-restart-1',
    );
    assert.ok(persistedBeforeRestart?.lastMeteredAt);
    assert.equal(persistedBeforeRestart?.sidecarWsUrl, sidecarWsUrl);
    const thirtyMinAgo = new Date(Date.now() - 30 * 60_000).toISOString();
    await sharedWorkerStore.putWorker({
      ...persistedBeforeRestart!,
      lastMeteredAt: thirtyMinAgo,
    });

    // --- Process 2 (Brand-New Hub: empty in-memory ModalMachineProvider & HybridMachineRouter!) ---
    httpCallLog.length = 0;
    acpCallLog.length = 0;

    const modalState2 = {
      fromIdCalls: [] as string[],
      terminatedIds: [] as string[],
    };
    const modalProvider2 = new ModalMachineProvider({
      budgetGate: new InMemoryBudgetGate(),
      tokenId: 'ak-test',
      tokenSecret: 'as-test',
      bootSidecar: true,
      healthzPollIntervalMs: 10,
      clientFactory: () => makeModalFake(modalState2),
    });
    const router2 = new HybridMachineRouter({
      awsProvider: new MockMachineProvider(),
      modalProvider: modalProvider2,
      awsGpuQuotaVcpus: 0,
      awsLinuxAmiReady: false,
    });
    const coordinator2 = new CoordinatorEngine({
      machineProvider: router2,
      snapshotStore: sharedSnapshotStore,
      workerStore: sharedWorkerStore,
      recordUsageUsd: (tid, delta) => tenantService.recordUsageUsd(tid, delta),
    });

    const replayedUpdates: string[] = [];
    coordinator2.on('acp_session_update', (evt) => {
      const content = evt.payload?.update?.content;
      if (content?.type === 'text') {
        replayedUpdates.push(content.text);
      }
    });

    const hydratedCount = await coordinator2.hydrate();
    assert.equal(hydratedCount, 1);

    // 1. Worker stayed 'running' and re-registered with HybridMachineRouter (1 active Modal GPU)
    const afterHydrate = coordinator2.getWorker('tnt-w15', 'wrk-restart-1');
    assert.equal(afterHydrate?.state, 'running');
    assert.equal(router2.getActiveModalGpus(), 1);

    // 2. Probed GET /healthz + GET /sessions/{id} and reconnected ACP via session/load (replaying buffered events!)
    assert.ok(httpCallLog.some((c) => c.method === 'GET' && c.path === '/healthz'));
    assert.ok(
      httpCallLog.some(
        (c) =>
          c.method === 'GET' && c.path === '/sessions/sess-w15-restart-01',
      ),
    );
    assert.ok(acpCallLog.some((c) => c.method === ACP_METHODS.SESSION_LOAD));
    assert.ok(replayedUpdates.includes('replayed-after-hub-restart'));

    // 3. Billing accrues CONTINUOUSLY across the 30-minute Hub restart gap (~$0.525 for 0.5h @ $1.05/hr)
    await coordinator2.runCostMeteringTick(Date.now());
    const tenantAfterTick = await sharedTenantStore.getTenant('tnt-w15');
    assert.ok(tenantAfterTick);
    assert.ok(
      tenantAfterTick.spent_usd_current_month >= 0.5,
      `Expected >= $0.50 continuous billing across 30m downtime, got ${tenantAfterTick.spent_usd_current_month}`,
    );
    const persistedAfterTick = await sharedWorkerStore.getWorker(
      'tnt-w15',
      'wrk-restart-1',
    );
    assert.ok((persistedAfterTick?.totalBilledSeconds ?? 0) >= 1790);

    // 4. Calling stopWorker on fresh post-restart Hub MUST call sandboxes.fromId('sb-w15-survive-999') AND terminate()!
    const stopped = await coordinator2.stopWorker('tnt-w15', 'wrk-restart-1');
    assert.equal(stopped.state, 'stopped');
    assert.deepEqual(modalState2.fromIdCalls, ['sb-w15-survive-999']);
    assert.deepEqual(modalState2.terminatedIds, ['sb-w15-survive-999']);
    assert.equal(router2.getActiveModalGpus(), 0);
  });

  it('protects against mid-turn WS disconnect on initial objective: keeps worker running when sidecar reports running=true and reconnects cleanly', async () => {
    httpCallLog.length = 0;
    acpCallLog.length = 0;
    healthzEnabled = true;
    sessionRunning = true;
    dropWsOnNextPrompt = true; // Drop WS immediately when initial objective session/prompt arrives!
    activeSessionId = 'sess-w15-midturn-02';

    const workerStore = new InMemoryWorkerStore();
    const modalState = {
      fromIdCalls: [] as string[],
      terminatedIds: [] as string[],
      nextSandboxId: 'sb-w15-midturn-02',
    };
    const modalProvider = new ModalMachineProvider({
      budgetGate: new InMemoryBudgetGate(),
      tokenId: 'ak-test',
      tokenSecret: 'as-test',
      bootSidecar: true,
      healthzPollIntervalMs: 10,
      clientFactory: () => makeModalFake(modalState),
    });

    const coordinator = new CoordinatorEngine({
      machineProvider: modalProvider,
      snapshotStore: new InMemorySnapshotIndexStore(),
      workerStore,
    });

    const reconnectingEvents: unknown[] = [];
    const reconnectedPromise = new Promise<void>((resolve) => {
      coordinator.once('worker_reconnected', () => resolve());
    });
    coordinator.on('worker_reconnecting', (evt) => reconnectingEvents.push(evt));

    const worker = await coordinator.createWorker({
      workerId: 'wrk-midturn-1',
      tenantId: 'tnt-mid',
      agentProfile: 'claude-code',
      machineSpec: {
        os: 'linux',
        compute: 'cpu-small',
        display: 'headless',
        scratchNvme: false,
        pricing: 'on-demand',
        imageId: 'debian:bookworm-slim',
        ttlIdleMinutes: 20,
        ttlMaxMinutes: 120,
      },
      objective: 'Run long task that survives WS disconnect',
    });

    // MUST stay running (NOT stopped!), persist running state, emit worker_reconnecting, and auto-reconnect via session/load!
    assert.equal(worker.state, 'running');
    assert.equal(reconnectingEvents.length, 1);
    await reconnectedPromise;

    const current = coordinator.getWorker('tnt-mid', 'wrk-midturn-1');
    assert.equal(current?.state, 'running');
    assert.ok(acpCallLog.some((c) => c.method === ACP_METHODS.SESSION_LOAD));

    await coordinator.stopWorker('tnt-mid', 'wrk-midturn-1');
  });

  it('executes resumeWorker sidecar bootstrap in exact order: POST /credentials -> POST /workspace/bootstrap -> POST /snapshot/restore -> ACP connect', async () => {
    httpCallLog.length = 0;
    acpCallLog.length = 0;
    healthzEnabled = true;
    sessionRunning = false;
    dropWsOnNextPrompt = false;
    activeSessionId = 'sess-w15-order-03';

    const snapshotStore: SnapshotIndexStore = new InMemorySnapshotIndexStore();
    snapshotStore.createUploadUrl = async (t, w, seq) =>
      `https://s3.mock.local/${t}/${w}/${seq}/upload`;
    snapshotStore.createDownloadUrl = async (t, w, seq) =>
      `https://s3.mock.local/${t}/${w}/${seq}/download`;

    const modalState = {
      fromIdCalls: [] as string[],
      terminatedIds: [] as string[],
    };
    const modalProvider = new ModalMachineProvider({
      budgetGate: new InMemoryBudgetGate(),
      tokenId: 'ak-test',
      tokenSecret: 'as-test',
      bootSidecar: true,
      healthzPollIntervalMs: 10,
      clientFactory: () => makeModalFake(modalState),
    });

    const coordinator = new CoordinatorEngine({
      machineProvider: modalProvider,
      snapshotStore,
      resolveCredentialPayload: async () => ({
        provider: 'anthropic',
        auth_mode: 'oauth_token',
        secret_value: 'sk-ant-oat01-order-test-secret',
      }),
      resolveProjectBootstrap: async () => ({
        repos: [
          {
            alias: 'core-repo',
            clone_url: 'https://github.com/acme/core-repo.git',
            branch: 'main',
            mount_path: '/workspace/core-repo',
            auth_token: 'ghs_order_test_token',
          },
        ],
      }),
    });

    // 1. Create & stop worker so a snapshot manifest exists
    await coordinator.createWorker({
      workerId: 'wrk-order-1',
      tenantId: 'tnt-order',
      projectId: 'proj-order',
      credentialId: 'cred-order',
      agentProfile: 'claude-code',
      machineSpec: {
        os: 'linux',
        compute: 'cpu-small',
        display: 'headless',
        scratchNvme: false,
        pricing: 'on-demand',
        imageId: 'debian:bookworm-slim',
        ttlIdleMinutes: 20,
        ttlMaxMinutes: 60,
      },
      objective: 'Initial commit before stop',
    });
    await coordinator.stopWorker('tnt-order', 'wrk-order-1');

    // 2. Clear call logs and resumeWorker -> assert exact HTTP + ACP call order!
    const callSequence: string[] = [];
    httpCallLog.length = 0;
    acpCallLog.length = 0;

    await coordinator.resumeWorker({
      tenantId: 'tnt-order',
      workerId: 'wrk-order-1',
    });

    for (const c of httpCallLog) {
      if (
        c.path === '/credentials' ||
        c.path === '/workspace/bootstrap' ||
        c.path === '/snapshot/restore'
      ) {
        callSequence.push(c.path);
      }
    }
    assert.deepEqual(callSequence, [
      '/credentials',
      '/workspace/bootstrap',
      '/snapshot/restore',
    ]);

    // Verify ACP session/load ran after restore with cwd=/workspace/core-repo
    const loadCall = acpCallLog.find(
      (c) => c.method === ACP_METHODS.SESSION_LOAD,
    );
    assert.ok(loadCall);
    assert.equal(
      (loadCall.params as { cwd?: string })?.cwd,
      '/workspace/core-repo',
    );

    await coordinator.stopWorker('tnt-order', 'wrk-order-1');
  });

  it('marks hydrated worker stopped and accrues final billing when sidecar /healthz is unreachable after Hub restart', async () => {
    healthzEnabled = false;
    const workerStore = new InMemoryWorkerStore();
    const tenantStore = new InMemoryTenantStore();
    await tenantStore.putTenant({
      tenant_id: 'tnt-dead',
      name: 'Dead Sidecar Tenant',
      budget_usd_monthly: 100,
      spent_usd_current_month: 0,
      max_concurrent_machines: 4,
      status: 'active',
      owner_sub: 'u-dead',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    const tenantService = new TenantService({
      store: tenantStore,
      identityAdmin: new NoopIdentityAdmin(),
      byokVault: new InMemoryByokVault(),
    });

    const tenMinAgo = new Date(Date.now() - 10 * 60_000).toISOString();
    await workerStore.putWorker({
      record: {
        workerId: 'wrk-dead-1',
        tenantId: 'tnt-dead',
        agentProfile: 'claude-code',
        machineSpec: {
          os: 'linux',
          compute: 'gpu-l4',
          display: 'headless',
          scratchNvme: false,
          pricing: 'on-demand',
          imageId: '',
          ttlIdleMinutes: 20,
          ttlMaxMinutes: 60,
        },
        machineId: 'sb-dead-1',
        actualProvider: 'modal',
        actual_provider: 'modal',
        state: 'running',
        acpSessionId: 'sess-dead-1',
        latestSnapshotSeq: 1,
        pendingApprovals: [],
        objective: 'Terminated while Hub was down',
        createdAt: tenMinAgo,
        updatedAt: tenMinAgo,
      },
      cwd: '/workspace',
      explicitCwd: false,
      vcsRevision: 'rev-1',
      activeLeases: [],
      completedSteps: [],
      artifactUrls: [],
      sidecarHttpUrl,
      sidecarWsUrl,
      sidecarAuthToken: SIDECAR_TOKEN,
      lastMeteredAt: tenMinAgo,
    });

    const coordinator = new CoordinatorEngine({
      machineProvider: new MockMachineProvider(),
      snapshotStore: new InMemorySnapshotIndexStore(),
      workerStore,
      recordUsageUsd: (tid, delta) => tenantService.recordUsageUsd(tid, delta),
    });

    await coordinator.hydrate();
    assert.equal(
      coordinator.getWorker('tnt-dead', 'wrk-dead-1')?.state,
      'stopped',
    );
    const tenant = await tenantStore.getTenant('tnt-dead');
    assert.ok((tenant?.spent_usd_current_month ?? 0) >= 0.15);
  });
});
