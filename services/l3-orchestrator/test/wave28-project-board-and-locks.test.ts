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
  BoardError,
  BoardService,
  DynamoDbBoardStore,
  InMemoryBoardStore,
  assertBoardPayloadSafe,
  type BoardActor,
  type BoardEvent,
} from '../src/board/index.js';
import {
  ControlPlaneServer,
  CoordinatorEngine,
  Hs256JwtVerifier,
  InMemoryWorkerStore,
  signHs256Jwt,
} from '../src/coordinator/index.js';
import type { MachineProvider } from '../src/machines/index.js';
import { InMemoryProjectStore, ProjectService } from '../src/projects/index.js';
import { InMemorySnapshotIndexStore } from '../src/snapshot/index.js';
import {
  InMemoryByokVault,
  InMemoryIdentityAdmin,
  InMemoryTenantStore,
  TenantService,
} from '../src/tenants/index.js';
import type { MachineHandle, MachineSpec } from '../src/types.js';

const JWT_SECRET = 'exorig-wave28-board-and-locks-secret-32c!';
const SIDECAR_TOKEN = 'sidecar-w28-token-0123456789abcdef012345';

const LINUX_SPEC: MachineSpec = {
  os: 'linux',
  compute: 'cpu-small',
  display: 'headless',
  scratchNvme: false,
  pricing: 'on-demand',
  imageId: '',
  ttlIdleMinutes: 20,
  ttlMaxMinutes: 240,
};

async function readJson<T = Record<string, unknown>>(
  res: Response,
): Promise<T> {
  return (await res.json()) as T;
}

describe('Wave 28 + Addendum #12: Per-Project Event Board, Atomic Task Leases, Exclusive Path Locks & Worker Auth', () => {
  let sidecarServer: http.Server;
  let sidecarWss: WebSocketServer;
  let sidecarHttpUrl = '';
  let sidecarWsUrl = '';
  let sidecarHealthy = true;

  const receivedCredentialsPayloads: Array<Record<string, unknown>> = [];

  before(async () => {
    sidecarWss = new WebSocketServer({ noServer: true });
    sidecarServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/healthz') {
        res.writeHead(sidecarHealthy ? 200 : 503, {
          'Content-Type': 'application/json',
        });
        res.end(JSON.stringify({ status: sidecarHealthy ? 'ok' : 'unhealthy' }));
        return;
      }

      if (req.method === 'GET' && url.pathname.startsWith('/sessions/')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ running: false, events: [] }));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/credentials') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        receivedCredentialsPayloads.push(body as Record<string, unknown>);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/workspace/push') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as {
          branch?: string;
        };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'pushed',
            branch: body.branch ?? 'exorig/wrk',
            commit_sha: 'cafe1234567890',
            files_changed: 2,
          }),
        );
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });

    sidecarServer.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname !== '/acp') {
        socket.destroy();
        return;
      }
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
                result: { sessionId: `sess-w28-${Date.now()}` },
              }),
            );
            return;
          }
          if (msg.method === ACP_METHODS.SESSION_PROMPT) {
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
    for (const ws of sidecarWss.clients) {
      ws.terminate();
    }
    sidecarServer.closeAllConnections?.();
    await new Promise<void>((resolve) => sidecarWss.close(() => resolve()));
    await new Promise<void>((resolve) => sidecarServer.close(() => resolve()));
  });

  function createFakeProvider(): MachineProvider {
    let counter = 0;
    const handles = new Map<string, MachineHandle>();
    return {
      driverName: 'mock-w28',
      async spawn(tenantId, spec) {
        const machineId = `sb-w28-${++counter}`;
        const h: MachineHandle = {
          machineId,
          tenantId,
          spec,
          status: 'running',
          actualProvider: 'modal',
          actual_provider: 'modal',
          sidecarHttpUrl,
          sidecarWsUrl,
          sidecarAuthToken: SIDECAR_TOKEN,
          createdAt: new Date().toISOString(),
        };
        handles.set(machineId, h);
        return h;
      },
      async exec() {
        return { exitCode: 0, stdout: '', stderr: '' };
      },
      async screenshot() {
        return Buffer.alloc(0);
      },
      async recordScreen() {
        return 'https://example.invalid/recording.mp4';
      },
      async getDisplayStreamUrl(machineId) {
        return { machineId, protocol: 'nice-dcv', url: 'https://example.invalid', expiresAt: new Date().toISOString() };
      },
      async status(machineId) {
        return handles.get(machineId)?.status ?? 'stopped';
      },
      async stop(machineId) {
        const h = handles.get(machineId);
        if (h) h.status = 'stopped';
      },
      async destroy(machineId) {
        handles.delete(machineId);
      },
    };
  }

  function makeJwt(opts: {
    sub: string;
    tenantId: string;
    role?: string;
    email?: string;
  }): string {
    return signHs256Jwt(
      {
        sub: opts.sub,
        tenant_id: opts.tenantId,
        role: opts.role ?? 'admin',
        email: opts.email ?? `${opts.sub}@example.com`,
      },
      JWT_SECRET,
    );
  }

  it('enforces secret guard, inline binary guard, and 16 KB payload limit', () => {
    const forbiddenSecrets = [
      'sk-ant-api03-1234567890abcdefghijklmnop',
      'sk-proj-1234567890abcdefghijklmnop',
      'ghp_1234567890abcdefghijklmnopqrstuvwxyz',
      'AKIAIOSFODNN7EXAMPLE',
      'exb_0123456789abcdef0123456789abcdef',
      '-----BEGIN RSA PRIVATE KEY-----\nMIIEpA...',
      'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxIn0.abc',
    ];
    for (const secret of forbiddenSecrets) {
      assert.throws(
        () => assertBoardPayloadSafe({ message: `oops ${secret}` }),
        (err: unknown) =>
          err instanceof BoardError &&
          err.statusCode === 400 &&
          err.code === 'secret_detected',
        `Expected secret_detected for sample: ${secret.slice(0, 16)}`,
      );
    }

    assert.throws(
      () =>
        assertBoardPayloadSafe({
          message: 'screenshot data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==',
        }),
      (err: unknown) =>
        err instanceof BoardError &&
        err.statusCode === 400 &&
        err.code === 'inline_binary_not_allowed',
    );

    assert.throws(
      () => assertBoardPayloadSafe({ message: 'x'.repeat(17_000) }),
      (err: unknown) =>
        err instanceof BoardError &&
        err.statusCode === 400 &&
        err.code === 'inline_binary_not_allowed',
    );

    // Safe presigned/S3 artifact URL + normal message passes
    assert.doesNotThrow(() =>
      assertBoardPayloadSafe({
        message: 'Uploaded render verification artifact',
        artifact_urls: ['https://s3.us-east-2.amazonaws.com/exorig-artifacts/t1/w1/preview.png'],
      }),
    );
  });

  it('DynamoDbBoardStore writes atomic TransactWriteCommand items with expected PK/SK and version conditions', async () => {
    const items = new Map<string, Record<string, unknown>>();
    const capturedTransactions: Array<Record<string, unknown>> = [];

    const mockClient = {
      async send(cmd: { constructor: { name: string }; input: Record<string, unknown> }) {
        const name = cmd.constructor.name;
        const input = cmd.input;
        if (name === 'GetCommand') {
          const key = input.Key as { board_pk: string; sk: string };
          return { Item: items.get(`${key.board_pk}|${key.sk}`) };
        }
        if (name === 'QueryCommand') {
          const vals = input.ExpressionAttributeValues as Record<string, unknown>;
          const pk = String(vals[':pk']);
          const prefix = vals[':prefix'] ? String(vals[':prefix']) : undefined;
          const after = vals[':after'] ? String(vals[':after']) : undefined;
          const matched: Array<Record<string, unknown>> = [];
          for (const item of items.values()) {
            if (item.board_pk !== pk) continue;
            const sk = String(item.sk);
            if (prefix && !sk.startsWith(prefix)) continue;
            if (after && !(sk > after && sk.startsWith('EVENT#'))) continue;
            matched.push(structuredClone(item));
          }
          matched.sort((a, b) => String(a.sk).localeCompare(String(b.sk)));
          return { Items: matched };
        }
        if (name === 'TransactWriteCommand') {
          capturedTransactions.push(structuredClone(input));
          const transactItems = input.TransactItems as Array<{
            Put?: { TableName: string; Item: Record<string, unknown> };
            Delete?: { TableName: string; Key: { board_pk: string; sk: string } };
          }>;
          for (const ti of transactItems) {
            if (ti.Put) {
              assert.equal(ti.Put.TableName, 'exorig-board');
              const it = ti.Put.Item;
              items.set(`${String(it.board_pk)}|${String(it.sk)}`, structuredClone(it));
            }
            if (ti.Delete) {
              assert.equal(ti.Delete.TableName, 'exorig-board');
              items.delete(`${ti.Delete.Key.board_pk}|${ti.Delete.Key.sk}`);
            }
          }
          return {};
        }
        if (name === 'DeleteCommand') {
          const key = input.Key as { board_pk: string; sk: string };
          items.delete(`${key.board_pk}|${key.sk}`);
          return {};
        }
        return {};
      },
    };

    const store = new DynamoDbBoardStore({
      tableName: 'exorig-board',
      region: 'us-east-2',
      docClient: mockClient as unknown as never,
    });
    const svc = new BoardService({ store });
    const owner: BoardActor = {
      actorId: 'user:owner-1',
      actorRole: 'owner',
      tenantId: 'ten-ddb',
    };
    const worker: BoardActor = {
      actorId: 'worker:wrk-1',
      actorRole: 'worker',
      tenantId: 'ten-ddb',
      boundProjectId: 'proj-ddb',
      workerId: 'wrk-1',
    };

    const created = await svc.createTask(owner, 'proj-ddb', {
      title: 'Build lighting pass',
      base_revision: 'rev-base-1',
      lock_paths: ['assets/textures/panel.bin'],
      idempotency_key: 'idemp-create-1',
    });
    assert.equal(created.event.seq, 1);
    assert.equal(created.task.base_revision, 'rev-base-1');

    const claimed = await svc.claimTask(worker, 'proj-ddb', created.task.task_id, {
      lease_ttl_sec: 300,
    });
    assert.equal(claimed.event.seq, 2);
    assert.ok(claimed.lease_token.startsWith('lse_'));

    // Verify exact DynamoDB PK/SK & condition expressions in captured transactions
    assert.equal(capturedTransactions.length, 2);
    const createTxItems = capturedTransactions[0].TransactItems as Array<{
      Put?: { Item: Record<string, unknown>; ConditionExpression?: string };
    }>;
    const createSks = createTxItems.map((t) => t.Put?.Item.sk);
    assert.ok(createSks.includes('META'));
    assert.ok(createSks.includes('EVENT#000000000001'));
    assert.ok(createSks.includes('IDEMP#idemp-create-1'));
    assert.ok(createSks.some((s) => String(s).startsWith('TASK#')));

    const claimTxItems = capturedTransactions[1].TransactItems as Array<{
      Put?: { Item: Record<string, unknown>; ConditionExpression?: string };
    }>;
    const lockPut = claimTxItems.find(
      (t) => t.Put?.Item.sk === 'LOCK#assets/textures/panel.bin',
    );
    assert.ok(lockPut?.Put, 'Expected LOCK#<normalizedPath> put in claim transaction');
    assert.equal(lockPut?.Put?.ConditionExpression, 'attribute_not_exists(sk)');

    const taskPut = claimTxItems.find((t) =>
      String(t.Put?.Item.sk).startsWith('TASK#'),
    );
    assert.equal(taskPut?.Put?.ConditionExpression, 'lease_version = :expectedVer');

    const state = await svc.getState(owner, 'proj-ddb');
    assert.equal(state.head_seq, 2);
    assert.equal(state.active_locks.length, 1);
    assert.equal(state.active_locks[0].path, 'assets/textures/panel.bin');
    assert.equal(
      'lease_token' in (state.active_locks[0] as unknown as Record<string, unknown>),
      false,
    );
  });

  it('runs full HTTP end-to-end: worker exb_ token injection & scoping, atomic claim race, path locks, fencing, auto-reclaim, rounds, wait, SSE, system events & account overview', async () => {
    receivedCredentialsPayloads.length = 0;
    sidecarHealthy = true;

    const tenantId = 'ten-w28';
    const projectA = 'proj-alpha';
    const projectB = 'proj-beta';

    const tenantStore = new InMemoryTenantStore();
    const tenantService = new TenantService({
      store: tenantStore,
      identityAdmin: new InMemoryIdentityAdmin(),
      byokVault: new InMemoryByokVault(),
      bootstrapAdminEmail: 'owner@example.com',
    });
    const ownerJwt = makeJwt({
      sub: 'owner-sub',
      tenantId,
      role: 'admin',
      email: 'owner@example.com',
    });
    // Seed tenant directly in store
    await tenantStore.putTenant({
      tenant_id: tenantId,
      name: 'Studio W28',
      status: 'active',
      owner_sub: 'owner-sub',
      budget_usd_monthly: 500,
      spent_usd_current_month: 12.5,
      max_concurrent_machines: 6,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });

    const projectStore = new InMemoryProjectStore();
    const projectService = new ProjectService({ store: projectStore });
    await projectService.createProject(tenantId, {
      name: 'Alpha Project',
      description: 'Primary test project',
    });
    const createdProjects = await projectService.listProjects(tenantId);
    const seededProjectId = createdProjects[0].project_id;

    const workerStore = new InMemoryWorkerStore();
    const boardStore = new InMemoryBoardStore();
    const boardService = new BoardService({ store: boardStore });
    const coordinator = new CoordinatorEngine({
      machineProvider: createFakeProvider(),
      snapshotStore: new InMemorySnapshotIndexStore(),
      workerStore,
      boardService,
      sidecarAuthToken: SIDECAR_TOKEN,
      autoSnapshotIntervalMinutes: 0,
      costMeterIntervalMs: 0,
      recordUsageUsd: async (_t, delta) => {
        const cur = await tenantStore.getTenant(tenantId);
        const nextSpent = Number(
          ((cur?.spent_usd_current_month ?? 0) + delta).toFixed(4),
        );
        if (cur) {
          await tenantStore.putTenant({
            ...cur,
            spent_usd_current_month: nextSpent,
            updated_at: new Date().toISOString(),
          });
        }
        return {
          spent_usd_current_month: nextSpent,
          budget_usd_monthly: cur?.budget_usd_monthly ?? 500,
        };
      },
    });

    const server = new ControlPlaneServer({
      coordinator,
      jwtVerifier: new Hs256JwtVerifier(JWT_SECRET),
      tenantService,
      projectService,
      boardService,
      publicApiBaseUrl: 'https://api.exorig.dev',
    });
    const { url } = await server.listen(0, '127.0.0.1');

    try {
      // 1. Spawn two workers bound to projectA (round 1) -> verify board_env injected & boardToken NEVER leaked
      const spawn1Res = await fetch(`${url}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-a',
          project_id: projectA,
          round: 1,
          agentProfile: 'claude-code',
          machineSpec: LINUX_SPEC,
          objective: '',
        }),
      });
      assert.equal(spawn1Res.status, 201);
      const spawn1Body = await readJson<{ worker: Record<string, unknown> }>(
        spawn1Res,
      );
      assert.equal(spawn1Body.worker.workerId, 'wrk-a');
      assert.equal(spawn1Body.worker.round, 1);
      assert.equal('boardToken' in spawn1Body.worker, false);
      assert.equal('board_token' in spawn1Body.worker, false);

      const spawn2Res = await fetch(`${url}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-b',
          project_id: projectA,
          round: 1,
          agentProfile: 'codex',
          machineSpec: LINUX_SPEC,
          objective: '',
        }),
      });
      assert.equal(spawn2Res.status, 201);

      // Extract worker board tokens from sidecar /credentials injections
      assert.equal(receivedCredentialsPayloads.length, 2);
      const envA = receivedCredentialsPayloads[0].board_env as Record<
        string,
        string
      >;
      const envB = receivedCredentialsPayloads[1].board_env as Record<
        string,
        string
      >;
      assert.equal(envA.EXORIG_BOARD_API_URL, 'https://api.exorig.dev');
      assert.equal(envA.EXORIG_PROJECT_ID, projectA);
      assert.equal(envA.EXORIG_WORKER_ID, 'wrk-a');
      assert.ok(envA.EXORIG_BOARD_TOKEN.startsWith('exb_'));
      assert.ok(envB.EXORIG_BOARD_TOKEN.startsWith('exb_'));
      assert.notEqual(envA.EXORIG_BOARD_TOKEN, envB.EXORIG_BOARD_TOKEN);

      const tokenA = envA.EXORIG_BOARD_TOKEN;
      const tokenB = envB.EXORIG_BOARD_TOKEN;

      // Verify system.worker_started events were automatically appended (seq 1 & 2)
      const initEventsRes = await fetch(
        `${url}/api/v1/projects/${projectA}/board/events?since=0`,
        { headers: { Authorization: `Bearer ${tokenA}` } },
      );
      assert.equal(initEventsRes.status, 200);
      const initEvents = await readJson<{ events: BoardEvent[]; head_seq: number }>(
        initEventsRes,
      );
      assert.equal(initEvents.head_seq, 2);
      assert.deepEqual(
        initEvents.events.map((e) => e.type),
        ['system.worker_started', 'system.worker_started'],
      );
      assert.equal(initEvents.events[0].actor_id, 'system:exorig');
      assert.equal(initEvents.events[0].actor_role, 'system');

      // 2. Worker token authorization boundaries
      const crossProjRes = await fetch(
        `${url}/api/v1/projects/${projectB}/board/state`,
        { headers: { Authorization: `Bearer ${tokenA}` } },
      );
      assert.equal(crossProjRes.status, 403);

      const workerCreateTaskRes = await fetch(
        `${url}/api/v1/projects/${projectA}/board/tasks`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ title: 'Unauthorized task' }),
        },
      );
      assert.equal(workerCreateTaskRes.status, 403);

      const workerRoundRes = await fetch(
        `${url}/api/v1/projects/${projectA}/board/rounds`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ action: 'pause' }),
        },
      );
      assert.equal(workerRoundRes.status, 403);

      const workerOverviewRes = await fetch(`${url}/api/v1/account/overview`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      assert.equal(workerOverviewRes.status, 403);

      const workerListWorkersRes = await fetch(`${url}/api/v1/workers`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      assert.equal(workerListWorkersRes.status, 403);

      const invalidTokenRes = await fetch(
        `${url}/api/v1/projects/${projectA}/board/state`,
        { headers: { Authorization: 'Bearer exb_deadbeefdeadbeefdeadbeefdeadbeef' } },
      );
      assert.equal(invalidTokenRes.status, 401);

      // 3. Anti-impersonation + idempotency + event.corrected + secret guard via HTTP
      const noteRes = await fetch(
        `${url}/api/v1/projects/${projectA}/board/events`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            type: 'note',
            message: 'Starting initial analysis',
            actor_id: 'user:forged-admin',
            actor_role: 'owner',
            idempotency_key: 'note-1',
          }),
        },
      );
      assert.equal(noteRes.status, 201);
      const noteBody = await readJson<{ event: BoardEvent; deduplicated: boolean }>(
        noteRes,
      );
      assert.equal(noteBody.deduplicated, false);
      assert.equal(noteBody.event.actor_id, 'worker:wrk-a');
      assert.equal(noteBody.event.actor_role, 'worker');
      assert.equal(noteBody.event.seq, 3);

      // Retry with same idempotency_key -> 200, deduplicated, no seq increment
      const noteDupRes = await fetch(
        `${url}/api/v1/projects/${projectA}/board/events`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            type: 'note',
            message: 'Starting initial analysis',
            idempotency_key: 'note-1',
          }),
        },
      );
      assert.equal(noteDupRes.status, 200);
      const noteDupBody = await readJson<{ event: BoardEvent; deduplicated: boolean }>(
        noteDupRes,
      );
      assert.equal(noteDupBody.deduplicated, true);
      assert.equal(noteDupBody.event.seq, 3);

      // Append event.corrected referencing seq 3
      const corrRes = await fetch(
        `${url}/api/v1/projects/${projectA}/board/events`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            type: 'event.corrected',
            corrects_seq: 3,
            message: 'Clarification: analysis targets renderer module',
          }),
        },
      );
      assert.equal(corrRes.status, 201);
      const corrBody = await readJson<{ event: BoardEvent }>(corrRes);
      assert.equal(corrBody.event.seq, 4);
      assert.equal(corrBody.event.corrects_seq, 3);

      // Secret guard via HTTP -> 400 secret_detected
      const secretRes = await fetch(
        `${url}/api/v1/projects/${projectA}/board/events`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            message: 'leaked key sk-ant-api03-abcdef1234567890abcdef',
          }),
        },
      );
      assert.equal(secretRes.status, 400);
      const secretBody = await readJson<{ code: string }>(secretRes);
      assert.equal(secretBody.code, 'secret_detected');

      // 4. Owner creates Task 1 with base_revision & lock_paths, and Task 2 with overlapping lock_paths
      const t1Res = await fetch(
        `${url}/api/v1/projects/${projectA}/board/tasks`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${ownerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            title: 'Refactor shader pipeline',
            description: 'Update pipeline manifest and binary assets',
            base_revision: 'abc1111',
            lock_paths: ['assets/textures/panel.bin', 'config/manifest.json'],
          }),
        },
      );
      assert.equal(t1Res.status, 201);
      const t1Body = await readJson<{ task: { task_id: string; base_revision: string; lock_paths: string[] } }>(t1Res);
      const task1Id = t1Body.task.task_id;
      assert.equal(t1Body.task.base_revision, 'abc1111');
      assert.deepEqual(t1Body.task.lock_paths, [
        'assets/textures/panel.bin',
        'config/manifest.json',
      ]);

      const t2Res = await fetch(
        `${url}/api/v1/projects/${projectA}/board/tasks`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${ownerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            title: 'Edit shared panel binary',
            lock_paths: ['assets/textures/panel.bin'],
          }),
        },
      );
      assert.equal(t2Res.status, 201);
      const task2Id = (await readJson<{ task: { task_id: string } }>(t2Res)).task
        .task_id;

      // 5. Concurrent claim race on Task 1 -> exactly one wins, one gets 409 task_already_claimed
      const [claimA, claimB] = await Promise.all([
        fetch(`${url}/api/v1/projects/${projectA}/board/tasks/${task1Id}/claim`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ lease_ttl_sec: 120 }),
        }),
        fetch(`${url}/api/v1/projects/${projectA}/board/tasks/${task1Id}/claim`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenB}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ lease_ttl_sec: 120 }),
        }),
      ]);
      const claimStatuses = [claimA.status, claimB.status].sort();
      assert.deepEqual(claimStatuses, [200, 409]);

      const winnerIsA = claimA.status === 200;
      const winnerToken = winnerIsA ? tokenA : tokenB;
      const loserToken = winnerIsA ? tokenB : tokenA;
      const winnerWorkerId = winnerIsA ? 'wrk-a' : 'wrk-b';
      const winnerBody = await readJson<{
        lease_token: string;
        lease_expires_at: string;
      }>(winnerIsA ? claimA : claimB);
      const loserBody = await readJson<{ code: string }>(
        winnerIsA ? claimB : claimA,
      );
      assert.equal(loserBody.code, 'task_already_claimed');
      assert.ok(winnerBody.lease_token.startsWith('lse_'));

      // 6. Loser tries to claim Task 2 which shares lock_paths -> 409 lock_conflict with details
      const lockConflictRes = await fetch(
        `${url}/api/v1/projects/${projectA}/board/tasks/${task2Id}/claim`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${loserToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({}),
        },
      );
      assert.equal(lockConflictRes.status, 409);
      const lockConflictBody = await readJson<{
        code: string;
        conflicting_locks: Array<{ path: string; owner_worker_id: string }>;
      }>(lockConflictRes);
      assert.equal(lockConflictBody.code, 'lock_conflict');
      assert.equal(lockConflictBody.conflicting_locks.length, 1);
      assert.equal(
        lockConflictBody.conflicting_locks[0].path,
        'assets/textures/panel.bin',
      );
      assert.equal(
        lockConflictBody.conflicting_locks[0].owner_worker_id,
        winnerWorkerId,
      );

      // GET /board/state strips lease_token and shows active_locks + active_workers
      const stateRes = await fetch(
        `${url}/api/v1/projects/${projectA}/board/state`,
        { headers: { Authorization: `Bearer ${loserToken}` } },
      );
      assert.equal(stateRes.status, 200);
      const stateBody = await readJson<{
        in_progress_tasks: Array<Record<string, unknown>>;
        active_locks: Array<Record<string, unknown>>;
        active_workers: Array<{ worker_id: string }>;
      }>(stateRes);
      assert.equal(stateBody.in_progress_tasks.length, 1);
      assert.equal('lease_token' in stateBody.in_progress_tasks[0], false);
      assert.equal(stateBody.active_locks.length, 2);
      assert.equal('lease_token' in stateBody.active_locks[0], false);
      assert.equal(stateBody.active_workers.length, 2);

      // 7. Renew lease + Fencing check on submit
      const renewRes = await fetch(
        `${url}/api/v1/projects/${projectA}/board/tasks/${task1Id}/renew`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${winnerToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            lease_token: winnerBody.lease_token,
            lease_ttl_sec: 300,
          }),
        },
      );
      assert.equal(renewRes.status, 200);

      // Wrong lease_token submit is fenced -> 409 lease_mismatch
      const fencedSubmitRes = await fetch(
        `${url}/api/v1/projects/${projectA}/board/tasks/${task1Id}/submit`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${winnerToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            lease_token: 'lse_wrong_token',
            summary: 'Should be rejected',
          }),
        },
      );
      assert.equal(fencedSubmitRes.status, 409);
      assert.equal(
        (await readJson<{ code: string }>(fencedSubmitRes)).code,
        'lease_mismatch',
      );

      // Valid submit with submitted_revision -> releases Task 1 path locks!
      const submitRes = await fetch(
        `${url}/api/v1/projects/${projectA}/board/tasks/${task1Id}/submit`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${winnerToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            lease_token: winnerBody.lease_token,
            summary: 'Refactored pipeline cleanly',
            branch: `exorig/${winnerWorkerId}`,
            commit: 'def2222',
            submitted_revision: 'def2222',
          }),
        },
      );
      assert.equal(submitRes.status, 200);
      const submitBody = await readJson<{
        task: { status: string; submitted_revision: string };
      }>(submitRes);
      assert.equal(submitBody.task.status, 'submitted');
      assert.equal(submitBody.task.submitted_revision, 'def2222');

      // Now loser CAN claim Task 2 because Task 1's lock_paths were automatically released on submit!
      const claimT2Res = await fetch(
        `${url}/api/v1/projects/${projectA}/board/tasks/${task2Id}/claim`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${loserToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ lease_ttl_sec: 60 }),
        },
      );
      assert.equal(claimT2Res.status, 200);
      const claimT2Body = await readJson<{ lease_token: string }>(claimT2Res);

      // Worker cannot review Task 1 -> 403
      const workerReviewRes = await fetch(
        `${url}/api/v1/projects/${projectA}/board/tasks/${task1Id}/review`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${winnerToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ decision: 'approved' }),
        },
      );
      assert.equal(workerReviewRes.status, 403);

      // Owner rejects Task 1 -> automatically reopens to open
      const rejectRes = await fetch(
        `${url}/api/v1/projects/${projectA}/board/tasks/${task1Id}/review`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${ownerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            decision: 'rejected',
            note: 'Please add unit tests',
          }),
        },
      );
      assert.equal(rejectRes.status, 200);
      assert.equal(
        (await readJson<{ task: { status: string } }>(rejectRes)).task.status,
        'open',
      );

      // Re-claim & approve Task 1
      const reclaimRes = await fetch(
        `${url}/api/v1/projects/${projectA}/board/tasks/${task1Id}/claim`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${winnerToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            lease_ttl_sec: 120,
            lock_paths: ['config/manifest.json'],
          }),
        },
      );
      // Task 1's original lock_paths still include assets/textures/panel.bin which loser holds on Task 2 -> 409 lock_conflict!
      assert.equal(reclaimRes.status, 409);

      // 8. Standalone exclusive lock acquire/release + worker stop auto-release
      const standaloneLockRes = await fetch(
        `${url}/api/v1/projects/${projectA}/board/locks/acquire`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${winnerToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            paths: ['docs/spec.md'],
            lease_ttl_sec: 120,
          }),
        },
      );
      assert.equal(standaloneLockRes.status, 200);

      // Loser cannot release winner's lock -> 409 lease_mismatch
      const stealReleaseRes = await fetch(
        `${url}/api/v1/projects/${projectA}/board/locks/release`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${loserToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ paths: ['docs/spec.md'] }),
        },
      );
      assert.equal(stealReleaseRes.status, 409);

      // Push worker emits system.worker_pushed automatically
      const pushRes = await fetch(`${url}/api/v1/workers/wrk-a/push`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ branch: 'exorig/wrk-a', create_pr: false }),
      });
      assert.equal(pushRes.status, 200);

      // Stopping loser worker emits system.worker_stopped AND auto-releases Task 2 lease + assets/textures/panel.bin lock!
      const loserWorkerId = winnerIsA ? 'wrk-b' : 'wrk-a';
      const stopLoserRes = await fetch(
        `${url}/api/v1/workers/${loserWorkerId}/stop`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${ownerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({}),
        },
      );
      assert.equal(stopLoserRes.status, 200);

      // Task 2 is now open again and its stale lease_token is rejected on submit!
      const staleSubmitT2Res = await fetch(
        `${url}/api/v1/projects/${projectA}/board/tasks/${task2Id}/submit`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${loserToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            lease_token: claimT2Body.lease_token,
            summary: 'Late zombie submission',
          }),
        },
      );
      assert.equal(staleSubmitT2Res.status, 409);

      // Winner can now claim Task 1 because loser's stop released assets/textures/panel.bin!
      const claimT1AgainRes = await fetch(
        `${url}/api/v1/projects/${projectA}/board/tasks/${task1Id}/claim`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${winnerToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ lease_ttl_sec: 120 }),
        },
      );
      assert.equal(claimT1AgainRes.status, 200);
      const claimT1AgainBody = await readJson<{ lease_token: string }>(
        claimT1AgainRes,
      );

      // Approve Task 1 after re-submit
      await fetch(
        `${url}/api/v1/projects/${projectA}/board/tasks/${task1Id}/submit`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${winnerToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            lease_token: claimT1AgainBody.lease_token,
            summary: 'Added tests',
          }),
        },
      );
      const approveRes = await fetch(
        `${url}/api/v1/projects/${projectA}/board/tasks/${task1Id}/review`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${ownerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ decision: 'approved', note: 'LGTM' }),
        },
      );
      assert.equal(approveRes.status, 200);
      assert.equal(
        (await readJson<{ task: { status: string } }>(approveRes)).task.status,
        'approved',
      );

      // 9. Rounds: pause blocks claims, resume allows, budget cap emits system.budget_exceeded & blocks claims
      const pauseRes = await fetch(
        `${url}/api/v1/projects/${projectA}/board/rounds`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${ownerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ action: 'pause', note: 'Hold for review' }),
        },
      );
      assert.equal(pauseRes.status, 200);

      const pausedClaimRes = await fetch(
        `${url}/api/v1/projects/${projectA}/board/tasks/${task2Id}/claim`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${winnerToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({}),
        },
      );
      assert.equal(pausedClaimRes.status, 409);
      assert.equal(
        (await readJson<{ code: string }>(pausedClaimRes)).code,
        'round_paused',
      );

      await fetch(`${url}/api/v1/projects/${projectA}/board/rounds`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ action: 'resume' }),
      });

      await fetch(`${url}/api/v1/projects/${projectA}/board/rounds`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ action: 'set_budget', budget_usd: 1.0 }),
      });
      await boardService.recordRoundSpend(tenantId, projectA, 1, 1.25);

      const budgetBlockedRes = await fetch(
        `${url}/api/v1/projects/${projectA}/board/tasks/${task2Id}/claim`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${winnerToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({}),
        },
      );
      assert.equal(budgetBlockedRes.status, 409);
      assert.equal(
        (await readJson<{ code: string }>(budgetBlockedRes)).code,
        'round_budget_exceeded',
      );

      // Start Round 2 -> fresh budget, claims work again
      const startR2Res = await fetch(
        `${url}/api/v1/projects/${projectA}/board/rounds`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${ownerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ action: 'start', budget_usd: 25 }),
        },
      );
      assert.equal(startR2Res.status, 200);
      const startR2Body = await readJson<{ current_round: number }>(startR2Res);
      assert.equal(startR2Body.current_round, 2);

      // 10. Long-poll GET /board/wait wakes immediately when event is appended + SSE /board/stream receives live event
      const beforeEvents = await readJson<{ head_seq: number }>(
        await fetch(`${url}/api/v1/projects/${projectA}/board/events`, {
          headers: { Authorization: `Bearer ${ownerJwt}` },
        }),
      );
      const waitPromise = fetch(
        `${url}/api/v1/projects/${projectA}/board/wait?since=${beforeEvents.head_seq}&timeout_sec=5`,
        { headers: { Authorization: `Bearer ${winnerToken}` } },
      );

      const sseController = new AbortController();
      const sseRes = await fetch(
        `${url}/api/v1/projects/${projectA}/board/stream?since=${beforeEvents.head_seq}`,
        {
          headers: { Authorization: `Bearer ${ownerJwt}` },
          signal: sseController.signal,
        },
      );
      assert.equal(sseRes.status, 200);
      assert.ok(
        (sseRes.headers.get('content-type') ?? '').includes('text/event-stream'),
      );

      // Give wait & SSE listeners a moment to attach, then post an event
      await new Promise((r) => setTimeout(r, 40));
      await fetch(`${url}/api/v1/projects/${projectA}/board/events`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ message: 'Wakeup broadcast for round 2' }),
      });

      const waitRes = await waitPromise;
      assert.equal(waitRes.status, 200);
      const waitBody = await readJson<{
        events: BoardEvent[];
        timed_out: boolean;
      }>(waitRes);
      assert.equal(waitBody.timed_out, false);
      assert.equal(waitBody.events.length, 1);
      assert.equal(waitBody.events[0].message, 'Wakeup broadcast for round 2');

      const sseReader = sseRes.body!.getReader();
      let sseText = '';
      const sseDeadline = Date.now() + 2_000;
      while (Date.now() < sseDeadline && !sseText.includes('Wakeup broadcast for round 2')) {
        const chunk = await sseReader.read();
        if (chunk.done) break;
        sseText += new TextDecoder().decode(chunk.value);
      }
      sseController.abort();
      await sseReader.cancel().catch(() => undefined);
      assert.ok(sseText.includes('event: note'));
      assert.ok(sseText.includes('Wakeup broadcast for round 2'));

      // 11. Spawn a fresh round-2 worker (since P1-6 gracefully stopped round-1 workers on budget cap),
      // then health probe unreachable marks worker unreachable, emits system.worker_unreachable & auto-releases standalone lock
      const r2Spawn = await fetch(`${url}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-r2-probe',
          projectId: projectA,
          round: 2,
          agentProfile: 'claude-code',
          machineSpec: LINUX_SPEC,
          objective: '',
        }),
      });
      assert.equal(r2Spawn.status, 201);
      sidecarHealthy = false;
      await coordinator.runCostMeteringTick(Date.now() + 1_000);
      await coordinator.runCostMeteringTick(Date.now() + 2_000);
      await coordinator.runCostMeteringTick(Date.now() + 3_000);

      const postUnreachEvents = await readJson<{ events: BoardEvent[] }>(
        await fetch(`${url}/api/v1/projects/${projectA}/board/events?since=0&limit=100`, {
          headers: { Authorization: `Bearer ${ownerJwt}` },
        }),
      );
      const types = postUnreachEvents.events.map((e) => e.type);
      assert.ok(types.includes('system.worker_started'));
      assert.ok(types.includes('system.worker_pushed'));
      assert.ok(types.includes('system.worker_stopped'));
      assert.ok(types.includes('system.worker_unreachable'));
      assert.ok(types.includes('system.budget_exceeded'));
      assert.ok(types.includes('task.lease_expired'));
      assert.ok(types.includes('lock.released'));

      // 12. Proactive lease expiry auto-reclaim with explicit future timestamp
      const expTaskRes = await fetch(
        `${url}/api/v1/projects/${projectA}/board/tasks`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${ownerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ title: 'TTL expiry task', round: 2 }),
        },
      );
      const expTaskId = (await readJson<{ task: { task_id: string } }>(expTaskRes))
        .task.task_id;
      const expClaim = await boardService.claimTask(
        {
          actorId: 'worker:wrk-a',
          actorRole: 'worker',
          tenantId,
          boundProjectId: projectA,
          workerId: 'wrk-a',
        },
        projectA,
        expTaskId,
        { lease_ttl_sec: 60 },
        1_000_000,
      );
      // Attempting submit after lease expiry -> fenced 409 lease_expired & auto-reclaimed
      await assert.rejects(
        () =>
          boardService.submitTask(
            {
              actorId: 'worker:wrk-a',
              actorRole: 'worker',
              tenantId,
              boundProjectId: projectA,
              workerId: 'wrk-a',
            },
            projectA,
            expTaskId,
            { lease_token: expClaim.lease_token, summary: 'Too late' },
            1_000_000 + 61_000,
          ),
        (err: unknown) =>
          err instanceof BoardError &&
          err.statusCode === 409 &&
          err.code === 'lease_expired',
      );

      // 13. GET /api/v1/account/overview returns tenant totals + per-project rollups
      const overviewRes = await fetch(`${url}/api/v1/account/overview`, {
        headers: { Authorization: `Bearer ${ownerJwt}` },
      });
      assert.equal(overviewRes.status, 200);
      const overview = await readJson<{
        tenant_id: string;
        max_concurrent_machines: number;
        budget_usd_monthly: number;
        projects: Array<{
          project_id: string;
          current_round: number;
          head_seq: number;
        }>;
      }>(overviewRes);
      assert.equal(overview.tenant_id, tenantId);
      assert.equal(overview.max_concurrent_machines, 6);
      assert.equal(overview.budget_usd_monthly, 500);
      const projIds = overview.projects.map((p) => p.project_id);
      assert.ok(projIds.includes(projectA));
      assert.ok(projIds.includes(seededProjectId));
      const alphaSummary = overview.projects.find((p) => p.project_id === projectA)!;
      assert.equal(alphaSummary.current_round, 2);
      assert.ok(alphaSummary.head_seq > 10);

      // 14. Hydrate recovers persisted worker boardToken across Hub restart
      const coordinator2 = new CoordinatorEngine({
        machineProvider: createFakeProvider(),
        snapshotStore: new InMemorySnapshotIndexStore(),
        workerStore,
        boardService,
        autoSnapshotIntervalMinutes: 0,
        costMeterIntervalMs: 0,
      });
      await coordinator2.hydrate();
      const resolvedAfterRestart = coordinator2.resolveBoardToken(tokenA);
      assert.deepEqual(resolvedAfterRestart, {
        tenantId,
        projectId: projectA,
        workerId: 'wrk-a',
        role: 'worker',
      });
    } finally {
      await coordinator.emergencyStopAll(tenantId).catch(() => undefined);
      await server.close();
    }
  });
});
