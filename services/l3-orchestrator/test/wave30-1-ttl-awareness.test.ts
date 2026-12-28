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
import { BoardService, InMemoryBoardStore, type BoardEvent } from '../src/board/index.js';
import {
  ControlPlaneServer,
  CoordinatorEngine,
  Hs256JwtVerifier,
  InMemoryWorkerStore,
  signHs256Jwt,
} from '../src/coordinator/index.js';
import type { MachineProvider } from '../src/machines/index.js';
import { InMemorySnapshotIndexStore } from '../src/snapshot/index.js';
import type {
  MachineHandle,
  MachineSpec,
  WorkerLifecycleEvent,
  WorkerRecord,
  WorkerTtlInfo,
} from '../src/types.js';

const JWT_SECRET = 'exorig-wave30-1-ttl-awareness-secret-32c!';
const SIDECAR_TOKEN = 'sidecar-w301-token-0123456789abcdef01234';

const LINUX_TTL_SPEC: MachineSpec = {
  os: 'linux',
  compute: 'cpu-small',
  display: 'headless',
  scratchNvme: false,
  pricing: 'on-demand',
  imageId: '',
  ttlIdleMinutes: 20,
  ttlMaxMinutes: 60,
};

async function readJson<T = Record<string, unknown>>(
  res: Response,
): Promise<T> {
  return (await res.json()) as T;
}

describe('Wave 30.1: Worker TTL Awareness, 15-Min Graceful Wind-Down Warning & Dynamic Extend', () => {
  let sidecarServer: http.Server;
  let sidecarWss: WebSocketServer;
  let sidecarHttpUrl = '';
  let sidecarWsUrl = '';

  const credentialsPayloads: Array<Record<string, unknown>> = [];
  const ttlPayloads: Array<Record<string, unknown>> = [];
  const pushCalls: Array<Record<string, unknown>> = [];

  before(async () => {
    sidecarWss = new WebSocketServer({ noServer: true });
    sidecarServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/healthz') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = JSON.parse(
        Buffer.concat(chunks).toString('utf8') || '{}',
      ) as Record<string, unknown>;

      if (req.method === 'POST' && url.pathname === '/credentials') {
        credentialsPayloads.push(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'injected' }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/ttl') {
        ttlPayloads.push(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'updated' }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/workspace/push') {
        pushCalls.push(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'pushed',
            branch: String(body.branch ?? 'exorig/ttl'),
            commit_sha: 'ttl1234567890',
            files_changed: 1,
          }),
        );
        return;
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
            return;
          }
          if (msg.method === ACP_METHODS.SESSION_NEW) {
            ws.send(
              JSON.stringify({
                jsonrpc: JSONRPC_VERSION,
                id: msg.id,
                result: { sessionId: `sess-ttl-${Date.now()}` },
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
    for (const ws of sidecarWss.clients) ws.terminate();
    sidecarServer.closeAllConnections?.();
    await new Promise<void>((resolve) => sidecarWss.close(() => resolve()));
    await new Promise<void>((resolve) => sidecarServer.close(() => resolve()));
  });

  function createFakeProvider(): MachineProvider {
    let seq = 0;
    return {
      driverName: 'mock-w301',
      async spawn(tenantId, spec): Promise<MachineHandle> {
        return {
          machineId: `sb-w301-${++seq}`,
          tenantId,
          spec,
          status: 'running',
          actualProvider: 'aws-ec2',
          actual_provider: 'aws-ec2',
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
  }

  it('injects EXORIG_DEADLINE_AT, serves self-scoped GET /ttl, enforces RBAC on POST /extend, warns at <=15m without duplicating, extends cleanly, and auto-stops at deadline', async () => {
    credentialsPayloads.length = 0;
    ttlPayloads.length = 0;
    pushCalls.length = 0;

    const tenantId = 'ten-ttl';
    const projectId = 'proj-ttl';
    const ownerJwt = signHs256Jwt(
      { sub: 'owner-ttl', tenant_id: tenantId, role: 'admin' },
      JWT_SECRET,
    );

    const boardService = new BoardService({ store: new InMemoryBoardStore() });
    const workerStore = new InMemoryWorkerStore();
    const coordinator = new CoordinatorEngine({
      machineProvider: createFakeProvider(),
      snapshotStore: new InMemorySnapshotIndexStore(),
      workerStore,
      boardService,
      sidecarAuthToken: SIDECAR_TOKEN,
      autoSnapshotIntervalMinutes: 0,
      costMeterIntervalMs: 0,
      ttlWarningLeadMinutes: 15,
    });

    const lifecycleEvents: WorkerLifecycleEvent[] = [];
    coordinator.on('worker_event', (evt: WorkerLifecycleEvent) => {
      lifecycleEvents.push(evt);
    });

    const server = new ControlPlaneServer({
      coordinator,
      jwtVerifier: new Hs256JwtVerifier(JWT_SECRET),
      boardService,
    });
    const { url } = await server.listen(0, '127.0.0.1');

    try {
      // 1. Spawn two workers (60m TTL) with auto-push branch
      const spawn1 = await fetch(`${url}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-ttl-1',
          project_id: projectId,
          agentProfile: 'claude-code',
          auto_push_branch: 'exorig/wrk-ttl-1',
          machineSpec: LINUX_TTL_SPEC,
          objective: '',
        }),
      });
      assert.equal(spawn1.status, 201);
      const w1 = (await readJson<{ worker: WorkerRecord }>(spawn1)).worker;
      assert.ok(w1.deadline_at, 'Expected deadline_at on spawned WorkerRecord');

      const spawn2 = await fetch(`${url}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-ttl-2',
          project_id: projectId,
          agentProfile: 'codex',
          machineSpec: LINUX_TTL_SPEC,
          objective: '',
        }),
      });
      assert.equal(spawn2.status, 201);

      // Verify EXORIG_DEADLINE_AT & EXORIG_TTL_MAX_MINUTES injected in POST /credentials board_env
      const env1 = credentialsPayloads[0].board_env as Record<string, string>;
      assert.equal(env1.EXORIG_DEADLINE_AT, w1.deadline_at);
      assert.equal(env1.EXORIG_TTL_MAX_MINUTES, '60');
      const token1 = env1.EXORIG_BOARD_TOKEN;
      assert.ok(token1.startsWith('exb_'));

      // 2. Claim a board task with wrk-ttl-1, then verify GET /api/v1/workers/:id/ttl includes BOTH sandbox TTL AND active_task_leases (with lease_token stripped!)
      const taskCreateRes = await fetch(
        `${url}/api/v1/projects/${projectId}/board/tasks`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${ownerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            title: 'Compile shader library',
            round: 1,
          }),
        },
      );
      assert.equal(taskCreateRes.status, 201);
      const createdTaskId = (
        await readJson<{ task: { task_id: string } }>(taskCreateRes)
      ).task.task_id;
      const claimRes = await fetch(
        `${url}/api/v1/projects/${projectId}/board/tasks/${createdTaskId}/claim`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token1}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ lease_ttl_sec: 600 }),
        },
      );
      assert.equal(claimRes.status, 200);

      // GET /api/v1/workers/:id/ttl RBAC: own worker 200, other worker 403, operator 200
      const selfTtlRes = await fetch(`${url}/api/v1/workers/wrk-ttl-1/ttl`, {
        headers: { Authorization: `Bearer ${token1}` },
      });
      assert.equal(selfTtlRes.status, 200);
      const selfTtl = await readJson<WorkerTtlInfo>(selfTtlRes);
      assert.equal(selfTtl.worker_id, 'wrk-ttl-1');
      assert.equal(selfTtl.ttl_max_minutes, 60);
      assert.equal(selfTtl.ttl_idle_minutes, 20);
      assert.equal(selfTtl.warning_sent, false);
      assert.ok(selfTtl.remaining_minutes >= 59 && selfTtl.remaining_minutes <= 60);
      assert.equal(selfTtl.active_task_leases.length, 1);
      assert.equal(selfTtl.active_task_leases[0].task_id, createdTaskId);
      assert.equal(selfTtl.active_task_leases[0].title, 'Compile shader library');
      assert.equal(selfTtl.active_task_leases[0].round, 1);
      assert.ok(selfTtl.active_task_leases[0].remaining_seconds > 500);
      assert.equal(
        'lease_token' in
          (selfTtl.active_task_leases[0] as unknown as Record<string, unknown>),
        false,
        'lease_token MUST be stripped from active_task_leases',
      );

      const otherTtlRes = await fetch(`${url}/api/v1/workers/wrk-ttl-2/ttl`, {
        headers: { Authorization: `Bearer ${token1}` },
      });
      assert.equal(otherTtlRes.status, 403);

      const opTtlRes = await fetch(`${url}/api/v1/workers/wrk-ttl-1/ttl`, {
        headers: { Authorization: `Bearer ${ownerJwt}` },
      });
      assert.equal(opTtlRes.status, 200);

      // Worker exb_ token CANNOT call POST /extend -> 403
      const workerExtendRes = await fetch(
        `${url}/api/v1/workers/wrk-ttl-1/extend`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token1}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ add_minutes: 60 }),
        },
      );
      assert.equal(workerExtendRes.status, 403);

      // 3. Simulate T = deadline - 10 minutes -> runTtlSweep triggers 15-min warning ONCE
      const initialDeadlineMs = Date.parse(w1.deadline_at!);
      const warnSweep1 = await coordinator.runTtlSweep(
        initialDeadlineMs - 10 * 60_000,
      );
      assert.ok(warnSweep1.warned.includes('wrk-ttl-1'));
      assert.equal(warnSweep1.stopped.length, 0);

      // Verify sidecar POST /ttl received warning_active=true
      assert.ok(
        ttlPayloads.some(
          (p) =>
            p.warning_active === true &&
            p.deadline_at === w1.deadline_at &&
            p.remaining_minutes === 10,
        ),
      );

      // Verify [TTL WARNING] prepended to promptQueue and NOT duplicated on second sweep
      const afterWarn = coordinator.getWorker(tenantId, 'wrk-ttl-1')!;
      assert.ok(afterWarn.ttl_warning_sent_at);
      assert.equal(afterWarn.prompt_queue?.length, 1);
      assert.ok(afterWarn.prompt_queue![0].prompt.startsWith('[TTL WARNING]'));

      const warnSweep2 = await coordinator.runTtlSweep(
        initialDeadlineMs - 8 * 60_000,
      );
      assert.equal(warnSweep2.warned.length, 0);
      assert.equal(
        coordinator.getWorker(tenantId, 'wrk-ttl-1')!.prompt_queue?.length,
        1,
      );

      // Verify SSE worker_ttl_warning & board system.ttl_warning emitted
      assert.ok(
        lifecycleEvents.some(
          (e) => e.type === 'worker_ttl_warning' && e.workerId === 'wrk-ttl-1',
        ),
      );
      const boardEvents1 = await readJson<{ events: BoardEvent[] }>(
        await fetch(
          `${url}/api/v1/projects/${projectId}/board/events?since=0&limit=50`,
          { headers: { Authorization: `Bearer ${ownerJwt}` } },
        ),
      );
      assert.ok(boardEvents1.events.some((e) => e.type === 'system.ttl_warning'));

      // 4. Operator extends wrk-ttl-1 by +120m via POST /extend -> clears ttl_warning_sent_at, pushes POST /ttl, emits system.ttl_extended
      const extendRes = await fetch(`${url}/api/v1/workers/wrk-ttl-1/extend`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ add_minutes: 120 }),
      });
      assert.equal(extendRes.status, 200);
      const extendBody = await readJson<
        WorkerTtlInfo & { worker: WorkerRecord }
      >(extendRes);
      assert.equal(extendBody.warning_sent, false);
      assert.equal(extendBody.worker.ttl_warning_sent_at, undefined);
      assert.ok(Date.parse(extendBody.deadline_at) >= initialDeadlineMs + 120 * 60_000);
      assert.ok(extendBody.ttl_max_minutes >= 180);

      // Sidecar POST /ttl updated with new extended deadline and warning_active=false
      const lastTtlPush = ttlPayloads[ttlPayloads.length - 1];
      assert.equal(lastTtlPush.deadline_at, extendBody.deadline_at);
      assert.equal(lastTtlPush.warning_active, false);

      const boardEvents2 = await readJson<{ events: BoardEvent[] }>(
        await fetch(
          `${url}/api/v1/projects/${projectId}/board/events?since=0&limit=50`,
          { headers: { Authorization: `Bearer ${ownerJwt}` } },
        ),
      );
      assert.ok(boardEvents2.events.some((e) => e.type === 'system.ttl_extended'));

      // 5. Simulate T >= extended deadline -> runTtlSweep triggers auto-push + graceful auto-stop!
      const extendedDeadlineMs = Date.parse(extendBody.deadline_at);
      const stopSweep = await coordinator.runTtlSweep(
        extendedDeadlineMs + 1_000,
      );
      assert.ok(stopSweep.stopped.includes('wrk-ttl-1'));
      assert.equal(
        coordinator.getWorker(tenantId, 'wrk-ttl-1')!.state,
        'stopped',
      );
      assert.ok(
        pushCalls.some((p) => p.branch === 'exorig/wrk-ttl-1'),
        'Expected auto-push before TTL auto-shutdown',
      );
    } finally {
      await coordinator.emergencyStopAll(tenantId).catch(() => undefined);
      await server.close();
    }
  });
});
