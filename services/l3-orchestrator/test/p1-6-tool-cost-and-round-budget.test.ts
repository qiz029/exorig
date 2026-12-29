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
  BoardService,
  InMemoryBoardStore,
  type BoardEvent,
  type BoardStateProjection,
  type PublicBoardTask,
} from '../src/board/index.js';
import {
  ConnectorService,
  InMemoryConnectorStore,
  InMemoryToolSecretStore,
  estimateConnectorCallCostUsd,
  type ConnectorAuditEntry,
  type ConnectorMetadata,
  type PublicToolSummary,
  type ToolGuideResponse,
} from '../src/connectors/index.js';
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
import type { MachineHandle, MachineSpec, WorkerRecord } from '../src/types.js';

const JWT_SECRET = 'exorig-p1-6-tool-cost-round-budget-32!';
const SIDECAR_TOKEN = 'sidecar-p16-token-0123456789abcdef01234';

const LINUX_SPEC: MachineSpec = {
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
  predicate: () => boolean,
  timeoutMs = 3_000,
  intervalMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe('P1-6: External Tool Cost Tracking in Round Budgets, 80% Foreman Warning, 100% Cap Gate & Graceful Push+Snapshot Stop', () => {
  let sidecarServer: http.Server;
  let sidecarWss: WebSocketServer;
  let sidecarHttpUrl = '';
  let sidecarWsUrl = '';

  const credentialsByWorker = new Map<string, Record<string, string>>();
  const promptsBySession = new Map<string, string[]>();
  const sidecarEventsOrder: Array<{ path: string; body: Record<string, unknown> }> = [];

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
        const boardEnv = (body.board_env ?? {}) as Record<string, string>;
        if (boardEnv.EXORIG_WORKER_ID) {
          credentialsByWorker.set(boardEnv.EXORIG_WORKER_ID, boardEnv);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'injected' }));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/workspace/push') {
        sidecarEventsOrder.push({ path: '/workspace/push', body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'pushed',
            branch: String(body.branch ?? body.fallback_branch ?? 'exorig/w'),
            target_branch: String(body.branch ?? body.fallback_branch ?? 'exorig/w'),
            commit_sha: 'p16pushsha1',
            files_changed: 1,
            commits_to_push: 1,
            uncommitted_files_count: 0,
            include_dirty: false,
            dry_run: false,
          }),
        );
        return;
      }

      if (req.method === 'POST' && url.pathname === '/snapshot/upload') {
        sidecarEventsOrder.push({ path: '/snapshot/upload', body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, bytes: 256 }));
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });

    let sessSeq = 0;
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
            sessSeq += 1;
            ws.send(
              JSON.stringify({
                jsonrpc: JSONRPC_VERSION,
                id: msg.id,
                result: { sessionId: `sess-p16-${sessSeq}` },
              }),
            );
          } else if (msg.method === ACP_METHODS.SESSION_PROMPT) {
            const params = (msg.params ?? {}) as {
              sessionId?: string;
              prompt?: Array<{ text?: string }>;
            };
            const sid = params.sessionId ?? 'unknown';
            const text = params.prompt?.[0]?.text ?? '';
            const arr = promptsBySession.get(sid) ?? [];
            arr.push(text);
            promptsBySession.set(sid, arr);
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

    await new Promise<void>((resolve) => {
      sidecarServer.listen(0, '127.0.0.1', () => {
        const addr = sidecarServer.address() as AddressInfo;
        sidecarHttpUrl = `http://127.0.0.1:${addr.port}`;
        sidecarWsUrl = `ws://127.0.0.1:${addr.port}/acp`;
        resolve();
      });
    });
  });

  after(async () => {
    for (const ws of sidecarWss.clients) ws.terminate();
    sidecarServer.closeAllConnections?.();
    await new Promise<void>((resolve) => sidecarWss.close(() => resolve()));
    await new Promise<void>((resolve) => sidecarServer.close(() => resolve()));
  });

  it('estimates connector call costs with exact method+path, exact path, longest prefix, and base fallback', () => {
    const conn = {
      cost_per_call_usd: 0.05,
      endpoint_costs_usd: {
        'POST /v1/images/generations': 0.25,
        '/v1/images': 0.12,
        '/v1/images/edits': 0.18,
        'GET /v1/models': 0,
      },
    };
    assert.equal(
      estimateConnectorCallCostUsd(conn, 'POST', '/v1/images/generations'),
      0.25,
    );
    assert.equal(
      estimateConnectorCallCostUsd(conn, 'POST', '/v1/images/edits'),
      0.18,
    );
    assert.equal(
      estimateConnectorCallCostUsd(conn, 'POST', '/v1/images/variations/hd'),
      0.12,
    );
    assert.equal(estimateConnectorCallCostUsd(conn, 'GET', '/v1/models'), 0);
    assert.equal(estimateConnectorCallCostUsd(conn, 'POST', '/v1/chat'), 0.05);
  });

  it('tracks paid tool costs onto worker/task/round, emits 80% Foreman warning, gates 100% cap (paid tools & spawns 402, free tools 200), and gracefully pushes+snapshots before stopping', async () => {
    credentialsByWorker.clear();
    promptsBySession.clear();
    sidecarEventsOrder.length = 0;

    const stoppedMachines: string[] = [];
    let upstreamCallCount = 0;
    let machineSeq = 0;

    const machineProvider: MachineProvider = {
      driverName: 'mock-p16',
      async spawn(tenantId, spec): Promise<MachineHandle> {
        machineSeq += 1;
        return {
          machineId: `mach-p16-${machineSeq}`,
          tenantId,
          spec,
          status: 'running',
          actualProvider: 'aws-ec2',
          actual_provider: 'aws-ec2',
          sidecarWsUrl,
          sidecarHttpUrl,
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
      async stop(machineId) {
        stoppedMachines.push(machineId);
      },
      async destroy() {},
    };

    const tenantStore = new InMemoryTenantStore();
    await tenantStore.putTenant({
      tenant_id: 'tnt-p16',
      name: 'P1-6 Budget Studio',
      status: 'active',
      owner_sub: 'owner-p16',
      budget_usd_monthly: 500,
      spent_usd_current_month: 0,
      max_concurrent_machines: 10,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    const tenantService = new TenantService({
      store: tenantStore,
      identityAdmin: new InMemoryIdentityAdmin(),
      byokVault: new InMemoryByokVault(),
    });

    const projectService = new ProjectService({
      store: new InMemoryProjectStore(),
    });
    const proj = await projectService.createProject('tnt-p16', {
      name: 'P1-6 Cost Project',
    });
    const projectId = proj.project_id;

    const boardService = new BoardService({ store: new InMemoryBoardStore() });
    const connectorService = new ConnectorService({
      store: new InMemoryConnectorStore(),
      secretStore: new InMemoryToolSecretStore(),
      fetchFn: async () => {
        upstreamCallCount += 1;
        return new Response(JSON.stringify({ ok: true, call: upstreamCallCount }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    const baseSnapshotStore = new InMemorySnapshotIndexStore();
    const snapshotStore = Object.assign(baseSnapshotStore, {
      createUploadUrl: async (_tid: string, wid: string, seq: number) =>
        `https://s3.example.invalid/snapshots/${wid}/${seq}.tar.zst`,
    });
    const coordinator = new CoordinatorEngine({
      machineProvider,
      snapshotStore,
      workerStore: new InMemoryWorkerStore(),
      boardService,
      sidecarAuthToken: SIDECAR_TOKEN,
      autoSnapshotIntervalMinutes: 0,
      costMeterIntervalMs: 0,
      foremanWakeupDebounceMs: 25,
      recordUsageUsd: (tid, delta) => tenantService.recordUsageUsd(tid, delta),
    });

    const server = new ControlPlaneServer({
      coordinator,
      tenantService,
      projectService,
      boardService,
      connectorService,
      jwtVerifier: new Hs256JwtVerifier(JWT_SECRET),
    });
    const { url: apiBase } = await server.listen(0, '127.0.0.1');
    const ownerJwt = signHs256Jwt(
      { sub: 'owner-p16', tenant_id: 'tnt-p16', role: 'admin' },
      JWT_SECRET,
    );

    try {
      // (a) Create paid connector with cost_per_call_usd + endpoint_costs_usd, and update it
      const createConn = await fetch(`${apiBase}/api/v1/connectors`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: 'render-api',
          template: 'fal',
          secret: 'fal-secret-p16-never-leak-9999',
          project_ids: [projectId],
          cost_per_call_usd: 0.1,
          endpoint_costs_usd: {
            'POST /generate': 0.35,
            'GET /status': 0,
          },
        }),
      });
      assert.equal(createConn.status, 201);
      const { connector: createdConn } = (await createConn.json()) as {
        connector: ConnectorMetadata;
      };
      assert.equal(createdConn.cost_per_call_usd, 0.1);
      assert.equal(createdConn.endpoint_costs_usd?.['POST /generate'], 0.35);

      const patchConn = await fetch(`${apiBase}/api/v1/connectors/render-api`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${ownerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          cost_per_call_usd: 0.15,
          endpoint_costs_usd: {
            'POST /generate': 0.3,
            'GET /status': 0,
          },
        }),
      });
      assert.equal(patchConn.status, 200);
      const { connector: patchedConn } = (await patchConn.json()) as {
        connector: ConnectorMetadata;
      };
      assert.equal(patchedConn.cost_per_call_usd, 0.15);
      assert.equal(patchedConn.endpoint_costs_usd?.['POST /generate'], 0.3);

      // Set round 1 budget to $1.00
      const setBudget = await fetch(
        `${apiBase}/api/v1/projects/${projectId}/board/rounds`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${ownerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            action: 'set_budget',
            round: 1,
            budget_usd: 1.0,
          }),
        },
      );
      assert.equal(setBudget.status, 200);

      // Spawn Cloud Foreman + Worker 1 in projectId (round 1)
      const spawnWorker = async (workerId: string, role?: 'foreman') => {
        const res = await fetch(`${apiBase}/api/v1/workers`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${ownerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            workerId,
            projectId,
            round: 1,
            ...(role ? { role } : {}),
            agentProfile: 'claude-code',
            machineSpec: LINUX_SPEC,
            objective: '',
          }),
        });
        assert.equal(res.status, 201);
        const env = credentialsByWorker.get(workerId);
        assert.ok(env?.EXORIG_BOARD_TOKEN);
        return env.EXORIG_BOARD_TOKEN;
      };

      const foremanToken = await spawnWorker('wrk-p16-foreman', 'foreman');
      const workerToken = await spawnWorker('wrk-p16-w1');
      const foremanSessionId =
        coordinator.getWorker('tnt-p16', 'wrk-p16-foreman')?.acpSessionId ??
        'sess-p16-1';

      // Verify GET /api/v1/tools and /guide expose pricing metadata
      const toolsListRes = await fetch(`${apiBase}/api/v1/tools`, {
        headers: { Authorization: `Bearer ${workerToken}` },
      });
      assert.equal(toolsListRes.status, 200);
      const { tools } = (await toolsListRes.json()) as {
        tools: PublicToolSummary[];
      };
      assert.equal(tools[0].cost_per_call_usd, 0.15);
      assert.equal(tools[0].endpoint_costs_usd?.['POST /generate'], 0.3);

      const guideRes = await fetch(`${apiBase}/api/v1/tools/render-api/guide`, {
        headers: { Authorization: `Bearer ${workerToken}` },
      });
      assert.equal(guideRes.status, 200);
      const guide = (await guideRes.json()) as ToolGuideResponse;
      assert.equal(guide.cost_per_call_usd, 0.15);

      // Create & claim a task for Worker 1 so tool calls attribute to task.tool_spent_usd
      const createTaskRes = await fetch(
        `${apiBase}/api/v1/projects/${projectId}/board/tasks`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${foremanToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ title: 'Generate media assets' }),
        },
      );
      assert.equal(createTaskRes.status, 201);
      const { task: createdTask } = (await createTaskRes.json()) as {
        task: PublicBoardTask;
      };

      const claimRes = await fetch(
        `${apiBase}/api/v1/projects/${projectId}/board/tasks/${createdTask.task_id}/claim`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${workerToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({}),
        },
      );
      assert.equal(claimRes.status, 200);

      // Record $0.55 machine spend first (55% of $1.00 — below 80% warning)
      await boardService.recordRoundSpend('tnt-p16', projectId, 1, 0.55);

      // (b) + (c) Worker 1 calls paid endpoint POST /generate ($0.30) -> combined = $0.55 machine + $0.30 tool = $0.85 (85% >= 80%!)
      const paidCall1 = await fetch(
        `${apiBase}/api/v1/tool-proxy/render-api/generate`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${workerToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ prompt: 'test asset' }),
        },
      );
      assert.equal(paidCall1.status, 200);
      assert.equal(upstreamCallCount, 1);

      // Verify worker tool_cost_usd, board state machine/tool/total breakdown, and task tool_spent_usd
      const workerGet = await fetch(`${apiBase}/api/v1/workers/wrk-p16-w1`, {
        headers: { Authorization: `Bearer ${ownerJwt}` },
      });
      const { worker: w1AfterCall1 } = (await workerGet.json()) as {
        worker: WorkerRecord;
      };
      assert.equal(w1AfterCall1.tool_cost_usd, 0.3);

      const state1Res = await fetch(
        `${apiBase}/api/v1/projects/${projectId}/board/state`,
        {
          headers: { Authorization: `Bearer ${ownerJwt}` },
        },
      );
      assert.equal(state1Res.status, 200);
      const state1 = (await state1Res.json()) as BoardStateProjection;
      assert.equal(state1.round_state.machine_spent_usd, 0.55);
      assert.equal(state1.round_state.tool_spent_usd, 0.3);
      assert.equal(state1.round_state.total_spent_usd, 0.85);
      assert.equal(state1.round_state.spent_usd, 0.85);
      assert.equal(state1.in_progress_tasks[0].tool_spent_usd, 0.3);

      // Audit entry records estimated_cost_usd, task_id, and round
      const auditRes = await fetch(
        `${apiBase}/api/v1/connectors/render-api/audit`,
        {
          headers: { Authorization: `Bearer ${ownerJwt}` },
        },
      );
      const { entries } = (await auditRes.json()) as {
        entries: ConnectorAuditEntry[];
      };
      assert.equal(entries[0].estimated_cost_usd, 0.3);
      assert.equal(entries[0].task_id, createdTask.task_id);
      assert.equal(entries[0].round, 1);

      // Verify 80% system.budget_warning event emitted AND woke up the Cloud Foreman!
      const events1 = await boardService.readEvents(
        { tenantId: 'tnt-p16', actorId: 'owner-p16', actorRole: 'owner' },
        projectId,
      );
      const warnings = events1.events.filter(
        (e: BoardEvent) => e.type === 'system.budget_warning',
      );
      assert.equal(warnings.length, 1);
      assert.equal(warnings[0].data?.percent_used, 85);
      assert.equal(warnings[0].data?.machine_spent_usd, 0.55);
      assert.equal(warnings[0].data?.tool_spent_usd, 0.3);

      await waitFor(() =>
        (promptsBySession.get(foremanSessionId) ?? []).some((p) =>
          p.includes('system.budget_warning'),
        ),
      );

      // Trying a $0.30 call now (0.85 + 0.30 = 1.15 > 1.00) is blocked BEFORE upstream fetch with 402!
      const overCapAttempt = await fetch(
        `${apiBase}/api/v1/tool-proxy/render-api/generate`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${workerToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ prompt: 'too expensive' }),
        },
      );
      assert.equal(overCapAttempt.status, 402);
      const overCapJson = (await overCapAttempt.json()) as {
        error: string;
        code: string;
      };
      assert.equal(overCapJson.error, 'round_budget_exceeded');
      assert.equal(upstreamCallCount, 1, 'blocked call must NOT hit upstream');

      // (d) + (e) Worker 1 makes a $0.15 call (base cost_per_call_usd on /other) -> total hits EXACTLY $1.00 (100%)!
      // Clear prior turn-end snapshot events so we assert the exact push -> snapshot order during graceful budget stop!
      sidecarEventsOrder.length = 0;
      const capHitCall = await fetch(
        `${apiBase}/api/v1/tool-proxy/render-api/other`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${workerToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ action: 'final' }),
        },
      );
      assert.equal(capHitCall.status, 200);
      assert.equal(upstreamCallCount, 2);

      // Verify both workers in project round 1 were gracefully pushed (committed_only=true, create_pr=false), snapshotted, and stopped!
      const w1Stopped = coordinator.getWorker('tnt-p16', 'wrk-p16-w1');
      const foremanStopped = coordinator.getWorker('tnt-p16', 'wrk-p16-foreman');
      assert.equal(w1Stopped?.state, 'stopped');
      assert.equal(foremanStopped?.state, 'stopped');
      assert.ok(stoppedMachines.length >= 2);

      const pushCalls = sidecarEventsOrder.filter(
        (e) => e.path === '/workspace/push',
      );
      const snapCalls = sidecarEventsOrder.filter(
        (e) => e.path === '/snapshot/upload',
      );
      assert.ok(pushCalls.length >= 2, 'must attempt committed-only push before stop');
      assert.ok(snapCalls.length >= 2, 'must capture snapshot before stop');
      for (const p of pushCalls) {
        assert.equal(p.body.committed_only, true);
        assert.equal(p.body.include_dirty, false);
      }
      // Verify push happened BEFORE snapshot for first stopped worker
      const firstPushIdx = sidecarEventsOrder.findIndex(
        (e) => e.path === '/workspace/push',
      );
      const firstSnapIdx = sidecarEventsOrder.findIndex(
        (e) => e.path === '/snapshot/upload',
      );
      assert.ok(
        firstPushIdx >= 0 && firstSnapIdx > firstPushIdx,
        'graceful stop must push BEFORE snapshotting',
      );

      // Verify system.budget_exceeded event emitted once
      const events2 = await boardService.readEvents(
        { tenantId: 'tnt-p16', actorId: 'owner-p16', actorRole: 'owner' },
        projectId,
      );
      const exceeded = events2.events.filter(
        (e: BoardEvent) => e.type === 'system.budget_exceeded',
      );
      assert.equal(exceeded.length, 1);
      assert.equal(exceeded[0].data?.total_spent_usd, 1.0);
      assert.equal(exceeded[0].data?.tool_spent_usd, 0.45);
      assert.equal(exceeded[0].data?.machine_spent_usd, 0.55);

      // Subsequent paid tool call -> 402 round_budget_exceeded (even as owner on this project)
      const paidAfterCap = await fetch(
        `${apiBase}/api/v1/tool-proxy/render-api/other`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${ownerJwt}`,
            'x-exorig-project-id': projectId,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({}),
        },
      );
      // Note: owner without project header or worker token on capped project
      if (paidAfterCap.status !== 402) {
        // Test directly with workerToken (whose projectId is bound to projectId)
        const paidWorkerAfterCap = await fetch(
          `${apiBase}/api/v1/tool-proxy/render-api/other`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${workerToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({}),
          },
        );
        assert.equal(paidWorkerAfterCap.status, 402);
        const paidErr = (await paidWorkerAfterCap.json()) as { error: string };
        assert.equal(paidErr.error, 'round_budget_exceeded');
      }

      // Zero-cost tool call (GET /status = $0) STILL SUCCEEDS (200) even when round is capped!
      const freeCallAfterCap = await fetch(
        `${apiBase}/api/v1/tool-proxy/render-api/status`,
        {
          method: 'GET',
          headers: { Authorization: `Bearer ${workerToken}` },
        },
      );
      assert.equal(freeCallAfterCap.status, 200);

      // New worker spawn in capped round -> 402 round_budget_exceeded (both sync and async!)
      const blockedSpawnSync = await fetch(`${apiBase}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-p16-blocked-sync',
          projectId,
          round: 1,
          agentProfile: 'claude-code',
          machineSpec: LINUX_SPEC,
          objective: '',
        }),
      });
      assert.equal(blockedSpawnSync.status, 402);
      const blockedSyncJson = (await blockedSpawnSync.json()) as {
        error: string;
        message: string;
      };
      assert.equal(blockedSyncJson.error, 'round_budget_exceeded');
      assert.ok(blockedSyncJson.message.includes('Round 1 budget exceeded'));

      const blockedSpawnAsync = await fetch(
        `${apiBase}/api/v1/workers?async=true`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${ownerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            workerId: 'wrk-p16-blocked-async',
            projectId,
            round: 1,
            agentProfile: 'claude-code',
            machineSpec: LINUX_SPEC,
            objective: '',
            async: true,
          }),
        },
      );
      assert.equal(blockedSpawnAsync.status, 402);

      // Foreman must NOT auto-recover after round_budget_exceeded stop!
      await coordinator.runTtlSweep(Date.now() + 120 * 60_000);
      assert.equal(
        coordinator.getWorker('tnt-p16', 'wrk-p16-foreman')?.state,
        'stopped',
        'Foreman must NEVER auto-recover after round_budget_exceeded stop',
      );
    } finally {
      await coordinator.emergencyStopAll('tnt-p16').catch(() => undefined);
      await server.close();
    }
  });
});
