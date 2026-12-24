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
  ControlPlaneServer,
  CoordinatorEngine,
  Hs256JwtVerifier,
  InMemoryWorkerStore,
  signHs256Jwt,
} from '../src/coordinator/index.js';
import {
  InMemoryBudgetGate,
  ModalMachineProvider,
  type MachineProvider,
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
import type { MachineHandle, MachineSpec, WorkerRecord } from '../src/types.js';

const JWT_SECRET = 'exorig-async-spawn-live-status-secret-32chars!';
const SIDECAR_TOKEN = 'sidecar-async-token-0123456789abcdef0123456789';

describe('Async Non-Blocking Worker Spawn, Idempotent Deduplication & Live Tenant/Status Usage', () => {
  let sidecarServer: http.Server;
  let sidecarWss: WebSocketServer;
  let sidecarHttpUrl = '';
  let sidecarWsUrl = '';

  before(async () => {
    sidecarWss = new WebSocketServer({ noServer: true });
    sidecarServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/healthz') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', service: 'exorig-sidecar' }));
        return;
      }
      for await (const _ of req) {
        // drain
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
                result: { sessionId: 'sess-async-01' },
              }),
            );
          } else if (msg.method === ACP_METHODS.SESSION_LOAD) {
            const p = msg.params as { sessionId: string };
            ws.send(
              JSON.stringify({
                jsonrpc: JSONRPC_VERSION,
                id: msg.id,
                result: { sessionId: p.sessionId, loaded: true },
              }),
            );
          } else if (msg.method === ACP_METHODS.SESSION_PROMPT) {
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

  it('returns 202 booting immediately on async:true, deduplicates repeat worker_id with 200 (0 duplicate spawns), transitions cleanly booting->running, and exposes errorMessage on boot failure', async () => {
    let spawnCount = 0;
    let releaseSpawn: (() => void) | undefined;
    let shouldFailNextSpawn = false;

    const slowProvider: MachineProvider = {
      driverName: 'modal',
      async spawn(tenantId: string, spec: MachineSpec): Promise<MachineHandle> {
        spawnCount++;
        if (shouldFailNextSpawn) {
          shouldFailNextSpawn = false;
          throw new Error('Modal image pull failed: 404 image not found');
        }
        await new Promise<void>((resolve) => {
          releaseSpawn = resolve;
        });
        return {
          machineId: `sb-async-${spawnCount}`,
          tenantId,
          spec: { ...spec },
          status: 'running',
          actualProvider: 'modal',
          actual_provider: 'modal',
          routingReason: 'explicit_modal',
          routing_reason: 'explicit_modal',
          sidecarHttpUrl,
          sidecarWsUrl,
          sidecarAuthToken: SIDECAR_TOKEN,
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
      async getDisplayStreamUrl() {
        throw new Error('headless');
      },
      async stop() {
        return;
      },
      async destroy() {
        return;
      },
    };

    const tenantStore = new InMemoryTenantStore();
    await tenantStore.putTenant({
      tenant_id: 'tnt-async',
      name: 'Async Workspace',
      budget_usd_monthly: 100,
      spent_usd_current_month: 0,
      max_concurrent_machines: 2,
      status: 'active',
      owner_sub: 'u-async',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    const tenantService = new TenantService({
      store: tenantStore,
      identityAdmin: new NoopIdentityAdmin(),
      byokVault: new InMemoryByokVault(),
    });

    const coordinator = new CoordinatorEngine({
      machineProvider: slowProvider,
      snapshotStore: new InMemorySnapshotIndexStore(),
      workerStore: new InMemoryWorkerStore(),
    });
    const server = new ControlPlaneServer({
      coordinator,
      jwtVerifier: new Hs256JwtVerifier(JWT_SECRET),
      tenantService,
    });
    const { url } = await server.listen(0);
    const jwt = signHs256Jwt(
      { sub: 'u-async', tenant_id: 'tnt-async', role: 'admin' },
      JWT_SECRET,
    );

    try {
      const payload = {
        worker_id: 'wrk-idem-1',
        async: true,
        agentProfile: 'claude-code',
        machineSpec: {
          os: 'linux',
          compute: 'gpu-l4',
          display: 'headless',
          scratchNvme: false,
          pricing: 'on-demand',
          imageId: '',
          ttlIdleMinutes: 20,
          ttlMaxMinutes: 120,
        },
        objective: 'Run async dogfood task',
      };

      // 1. First async spawn returns 202 IMMEDIATELY with state='booting'
      const t0 = Date.now();
      const res1 = await fetch(`${url}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
      assert.equal(res1.status, 202);
      assert.ok(Date.now() - t0 < 500);
      const body1 = (await res1.json()) as { worker: WorkerRecord };
      assert.equal(body1.worker.workerId, 'wrk-idem-1');
      assert.equal(body1.worker.state, 'booting');
      assert.equal(body1.worker.bootPhase, 'provisioning_machine');
      assert.equal(body1.worker.boot_phase, 'provisioning_machine');

      // 2. Retry with identical worker_id returns 200 idempotently and spawns ZERO duplicates!
      const res2 = await fetch(`${url}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
      assert.equal(res2.status, 200);
      const body2 = (await res2.json()) as { worker: WorkerRecord };
      assert.equal(body2.worker.workerId, 'wrk-idem-1');
      assert.equal(body2.worker.state, 'booting');
      assert.equal(spawnCount, 1);

      // 3. Complete background spawn -> transitions directly booting -> running
      const observedStates: string[] = [];
      coordinator.on('state_changed', (evt) => {
        if (evt.workerId === 'wrk-idem-1') observedStates.push(evt.to);
      });
      releaseSpawn?.();

      let polled: WorkerRecord | undefined;
      for (let i = 0; i < 40; i++) {
        const gRes = await fetch(`${url}/api/v1/workers/wrk-idem-1`, {
          headers: { Authorization: `Bearer ${jwt}` },
        });
        polled = ((await gRes.json()) as { worker: WorkerRecord }).worker;
        if (polled.state !== 'booting') break;
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(polled?.state, 'running');
      assert.equal(polled?.bootPhase, 'ready');
      assert.equal(polled?.boot_phase, 'ready');
      assert.deepEqual(observedStates, ['running']);

      // 4. Failed async boot transitions cleanly to stopped with errorMessage & error_message (no crash!)
      shouldFailNextSpawn = true;
      const failRes = await fetch(`${url}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          ...payload,
          worker_id: 'wrk-fail-1',
        }),
      });
      assert.equal(failRes.status, 202);
      let failedWorker: WorkerRecord | undefined;
      for (let i = 0; i < 40; i++) {
        const gRes = await fetch(`${url}/api/v1/workers/wrk-fail-1`, {
          headers: { Authorization: `Bearer ${jwt}` },
        });
        failedWorker = ((await gRes.json()) as { worker: WorkerRecord }).worker;
        if (failedWorker.state !== 'booting') break;
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(failedWorker?.state, 'stopped');
      assert.ok(failedWorker?.errorMessage?.includes('404 image not found'));
      assert.equal(failedWorker?.error_message, failedWorker?.errorMessage);

      await coordinator.emergencyStopAll('tnt-async');
    } finally {
      await server.close();
    }
  });

  it('enriches GET /api/v1/tenant and GET /api/v1/status with live running_machines and real-time un-flushed Modal spent_usd', async () => {
    const workerStore = new InMemoryWorkerStore();
    const tenantStore = new InMemoryTenantStore();
    await tenantStore.putTenant({
      tenant_id: 'tnt-live-cost',
      name: 'Live Cost Workspace',
      budget_usd_monthly: 150,
      spent_usd_current_month: 1.25,
      max_concurrent_machines: 4,
      status: 'active',
      owner_sub: 'u-cost',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    const tenantService = new TenantService({
      store: tenantStore,
      identityAdmin: new NoopIdentityAdmin(),
      byokVault: new InMemoryByokVault(),
    });

    // Seed an active Modal GPU worker whose lastMeteredAt was 6 minutes ago (0.1h * $1.05/h = $0.105 un-flushed!)
    const sixMinAgo = new Date(Date.now() - 6 * 60_000).toISOString();
    await workerStore.putWorker({
      record: {
        workerId: 'wrk-metered-1',
        tenantId: 'tnt-live-cost',
        agentProfile: 'claude-code',
        machineSpec: {
          os: 'linux',
          compute: 'gpu-l4',
          display: 'headless',
          scratchNvme: false,
          pricing: 'on-demand',
          imageId: '',
          ttlIdleMinutes: 20,
          ttlMaxMinutes: 120,
        },
        machineId: 'sb-metered-1',
        actualProvider: 'modal',
        actual_provider: 'modal',
        state: 'running',
        acpSessionId: 'sess-async-01',
        latestSnapshotSeq: 0,
        pendingApprovals: [],
        objective: 'Active Modal job',
        createdAt: sixMinAgo,
        updatedAt: sixMinAgo,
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
      lastMeteredAt: sixMinAgo,
    });

    const coordinator = new CoordinatorEngine({
      machineProvider: {
        driverName: 'modal',
        async spawn() {
          throw new Error('unused');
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
        async getDisplayStreamUrl() {
          throw new Error('headless');
        },
        async stop() {
          return;
        },
        async destroy() {
          return;
        },
      },
      snapshotStore: new InMemorySnapshotIndexStore(),
      workerStore,
    });
    await coordinator.hydrate();

    const server = new ControlPlaneServer({
      coordinator,
      jwtVerifier: new Hs256JwtVerifier(JWT_SECRET),
      tenantService,
    });
    const { url } = await server.listen(0);
    const jwt = signHs256Jwt(
      { sub: 'u-cost', tenant_id: 'tnt-live-cost', role: 'admin' },
      JWT_SECRET,
    );

    try {
      // 1. GET /api/v1/tenant includes live running_machines=1, active_workers=1, pending_accrued_usd (~$0.105), and spent_usd (~$1.355)
      const tenantRes = await fetch(`${url}/api/v1/tenant`, {
        headers: { Authorization: `Bearer ${jwt}` },
      });
      assert.equal(tenantRes.status, 200);
      const { tenant } = (await tenantRes.json()) as {
        tenant: {
          running_machines: number;
          active_workers: number;
          spent_usd: number;
          spent_usd_current_month: number;
          pending_accrued_usd: number;
        };
      };
      assert.equal(tenant.running_machines, 1);
      assert.equal(tenant.active_workers, 1);
      assert.ok(
        tenant.pending_accrued_usd >= 0.1,
        `Expected pending_accrued_usd >= 0.10, got ${tenant.pending_accrued_usd}`,
      );
      assert.ok(
        tenant.spent_usd >= 1.35,
        `Expected real-time spent_usd >= 1.35, got ${tenant.spent_usd}`,
      );
      assert.equal(tenant.spent_usd, tenant.spent_usd_current_month);

      // 2. GET /api/v1/status returns matching live usage + tenant envelope
      const statusRes = await fetch(`${url}/api/v1/status`, {
        headers: { Authorization: `Bearer ${jwt}` },
      });
      assert.equal(statusRes.status, 200);
      const statusBody = (await statusRes.json()) as {
        running_machines: number;
        active_workers: number;
        spent_usd: number;
        pending_accrued_usd: number;
        tenant?: { running_machines: number; spent_usd: number };
      };
      assert.equal(statusBody.running_machines, 1);
      assert.equal(statusBody.active_workers, 1);
      assert.ok(statusBody.spent_usd >= 1.35);
      assert.ok(statusBody.pending_accrued_usd >= 0.1);
      assert.equal(statusBody.tenant?.running_machines, 1);

      await coordinator.emergencyStopAll('tnt-live-cost');
    } finally {
      await server.close();
    }
  });

  it('ModalMachineProvider.status uses sandbox.poll() to detect terminated sandboxes on a fresh provider', async () => {
    let pollValue: number | null = null;
    const fakeClient: ModalSdkClientLike = {
      apps: { fromName: async (n) => ({ appId: n }) as never },
      images: { fromRegistry: (t) => ({ t }) as never },
      secrets: { fromObject: async (e) => ({ e }) as never },
      sandboxes: {
        create: async () => {
          throw new Error('unused');
        },
        fromId: async (id: string): Promise<ModalSandboxLike> => ({
          sandboxId: id,
          exec: async () => ({
            stdout: { readText: async () => '' },
            stderr: { readText: async () => '' },
            wait: async () => 0,
          }),
          tunnels: async () => ({}),
          poll: async () => pollValue,
          terminate: async () => {
            pollValue = 0;
          },
        }),
      },
    };

    const freshProvider = new ModalMachineProvider({
      budgetGate: new InMemoryBudgetGate(),
      tokenId: 'ak-test',
      tokenSecret: 'as-test',
      clientFactory: () => fakeClient,
    });

    assert.equal(await freshProvider.status('sb-poll-1'), 'running');
    await freshProvider.stop('sb-poll-1');
    assert.equal(await freshProvider.status('sb-poll-1'), 'terminated');
  });
});
