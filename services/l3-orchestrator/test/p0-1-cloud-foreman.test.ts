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
} from '../src/board/index.js';
import {
  ConnectorService,
  InMemoryConnectorStore,
  InMemoryToolSecretStore,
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
import type {
  MachineHandle,
  MachineSpec,
  WorkerLifecycleEvent,
  WorkerRecord,
} from '../src/types.js';

const JWT_SECRET = 'exorig-p0-1-cloud-foreman-secret-32chars';
const SIDECAR_TOKEN = 'sidecar-p01-token-0123456789abcdef01234';

const LINUX_SPEC: MachineSpec = {
  os: 'linux',
  compute: 'cpu-small',
  display: 'headless',
  scratchNvme: false,
  pricing: 'on-demand',
  imageId: '',
  ttlIdleMinutes: 10,
  ttlMaxMinutes: 20,
};

async function readJson<T = Record<string, unknown>>(
  res: Response,
): Promise<T> {
  return (await res.json()) as T;
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 3_000,
  intervalMs = 15,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting after ${timeoutMs}ms`);
}

describe('P0-1: Cloud Foreman Role, Strict RBAC, Auto-Recovery, Event-Driven Wakeups & Stall Watchdog', () => {
  let sidecarServer: http.Server;
  let sidecarWss: WebSocketServer;
  let sidecarHttpUrl = '';
  let sidecarWsUrl = '';

  let sidecarHealthy = true;
  let holdForemanNextPrompt = false;
  let releaseHeldPrompt: (() => void) | undefined;
  const credentialsByWorker = new Map<string, Record<string, string>>();
  const promptsBySession = new Map<string, string[]>();
  const pushedBranches: string[] = [];

  before(async () => {
    sidecarWss = new WebSocketServer({ noServer: true });
    sidecarServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/healthz') {
        res.writeHead(sidecarHealthy ? 200 : 503, {
          'Content-Type': 'application/json',
        });
        res.end(JSON.stringify({ status: sidecarHealthy ? 'ok' : 'down' }));
        return;
      }
      if (req.method === 'GET' && url.pathname.startsWith('/sessions/')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ running: false, events: [] }));
        return;
      }
      if (
        req.method === 'POST' &&
        url.pathname.startsWith('/sessions/') &&
        url.pathname.endsWith('/cancel')
      ) {
        releaseHeldPrompt?.();
        releaseHeldPrompt = undefined;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ cancelled: true }));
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
        const branch = String(body.branch ?? 'exorig/default');
        pushedBranches.push(branch);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'pushed',
            branch,
            commit_sha: 'p01deadbeef1234',
            files_changed: 1,
          }),
        );
        return;
      }
      if (req.method === 'POST' && url.pathname === '/workspace/sync') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            status: 'synced',
            branch: 'exorig/feat',
            head_sha: 'p01sync1234',
          }),
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });

    let sessCounter = 0;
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
            const sid = `sess-p01-${++sessCounter}`;
            ws.send(
              JSON.stringify({
                jsonrpc: JSONRPC_VERSION,
                id: msg.id,
                result: { sessionId: sid },
              }),
            );
            return;
          }
          if (msg.method === ACP_METHODS.SESSION_LOAD) {
            const params = msg.params as { sessionId?: string };
            ws.send(
              JSON.stringify({
                jsonrpc: JSONRPC_VERSION,
                id: msg.id,
                result: { sessionId: params.sessionId ?? `sess-p01-${++sessCounter}` },
              }),
            );
            return;
          }
          if (msg.method === ACP_METHODS.SESSION_PROMPT) {
            const params = msg.params as {
              sessionId: string;
              prompt: Array<{ text?: string }>;
            };
            const text = params.prompt?.[0]?.text ?? '';
            const arr = promptsBySession.get(params.sessionId) ?? [];
            arr.push(text);
            promptsBySession.set(params.sessionId, arr);

            if (holdForemanNextPrompt) {
              holdForemanNextPrompt = false;
              releaseHeldPrompt = () => {
                if (ws.readyState === ws.OPEN) {
                  ws.send(
                    JSON.stringify({
                      jsonrpc: JSONRPC_VERSION,
                      id: msg.id,
                      result: { stopReason: 'cancelled' },
                    }),
                  );
                }
              };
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
    releaseHeldPrompt?.();
    for (const ws of sidecarWss.clients) ws.terminate();
    sidecarServer.closeAllConnections?.();
    await new Promise<void>((resolve) => sidecarWss.close(() => resolve()));
    await new Promise<void>((resolve) => sidecarServer.close(() => resolve()));
  });

  function createFakeProvider(): MachineProvider {
    let seq = 0;
    return {
      driverName: 'mock-p01',
      async spawn(tenantId, spec): Promise<MachineHandle> {
        return {
          machineId: `sb-p01-${++seq}`,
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

  it('enforces owner-only foreman grant, complete Foreman RBAC allow/deny matrix, coalesced wakeups, TTL/crash auto-resume, stall watchdog, and manual stop no-resume', async () => {
    credentialsByWorker.clear();
    promptsBySession.clear();
    pushedBranches.length = 0;
    sidecarHealthy = true;
    holdForemanNextPrompt = false;

    const tenantId = 'ten-p01';
    const ownerJwt = signHs256Jwt(
      { sub: 'owner-p01', tenant_id: tenantId, role: 'admin' },
      JWT_SECRET,
    );
    const memberJwt = signHs256Jwt(
      { sub: 'member-p01', tenant_id: tenantId, role: 'member' },
      JWT_SECRET,
    );

    const tenantStore = new InMemoryTenantStore();
    await tenantStore.putTenant({
      tenant_id: tenantId,
      name: 'P01 Studio',
      status: 'active',
      owner_sub: 'owner-p01',
      budget_usd_monthly: 200,
      spent_usd_current_month: 5,
      max_concurrent_machines: 10,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    const tenantService = new TenantService({
      store: tenantStore,
      identityAdmin: new InMemoryIdentityAdmin(),
      byokVault: new InMemoryByokVault(),
    });

    const projectStore = new InMemoryProjectStore();
    const projectService = new ProjectService({ store: projectStore });
    const projA = await projectService.createProject(tenantId, {
      name: 'Project Alpha',
    });
    await projectService.addRepo(tenantId, projA.project_id, {
      alias: 'app',
      git_url: 'https://github.com/org/alpha.git',
      default_branch: 'develop',
      mount_path: '/workspace/app',
    });
    const projB = await projectService.createProject(tenantId, {
      name: 'Project Beta',
    });

    const boardService = new BoardService({ store: new InMemoryBoardStore() });
    const connectorService = new ConnectorService({
      store: new InMemoryConnectorStore(),
      secretStore: new InMemoryToolSecretStore(),
      fetchFn: async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });
    await connectorService.createConnector(tenantId, {
      name: 'fal',
      template: 'fal',
      secret: 'fal-secret-p01-1234',
      project_ids: [projA.project_id],
    });

    const coordinator = new CoordinatorEngine({
      machineProvider: createFakeProvider(),
      snapshotStore: new InMemorySnapshotIndexStore(),
      workerStore: new InMemoryWorkerStore(),
      boardService,
      sidecarAuthToken: SIDECAR_TOKEN,
      autoSnapshotIntervalMinutes: 0,
      costMeterIntervalMs: 0,
      foremanWakeupDebounceMs: 25,
      foremanStallTimeoutMs: 60_000,
      foremanMaxAutoRestartsPerHour: 3,
    });

    const alerts: WorkerLifecycleEvent[] = [];
    coordinator.on('worker_event', (evt: WorkerLifecycleEvent) => {
      if (evt.type === 'foreman_alert') alerts.push(evt);
    });

    const server = new ControlPlaneServer({
      coordinator,
      jwtVerifier: new Hs256JwtVerifier(JWT_SECRET),
      tenantService,
      projectService,
      boardService,
      connectorService,
    });
    const { url } = await server.listen(0, '127.0.0.1');

    try {
      // 1. Owner-only grant: member JWT cannot spawn role='foreman' (403); missing project_id -> 400
      const memberForemanRes = await fetch(`${url}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${memberJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'frm-denied',
          project_id: projA.project_id,
          role: 'foreman',
          agentProfile: 'claude-code',
          machineSpec: LINUX_SPEC,
          objective: '',
        }),
      });
      assert.equal(memberForemanRes.status, 403);
      assert.equal(
        (await readJson<{ code: string }>(memberForemanRes)).code,
        'cannot_grant_foreman_role',
      );

      const noProjForemanRes = await fetch(`${url}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'frm-noproj',
          role: 'foreman',
          agentProfile: 'claude-code',
          machineSpec: LINUX_SPEC,
          objective: '',
        }),
      });
      assert.equal(noProjForemanRes.status, 400);

      // Owner spawns Cloud Foreman in projA AND a worker in projB
      const spawnForemanRes = await fetch(`${url}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'frm-alpha',
          project_id: projA.project_id,
          role: 'foreman',
          agentProfile: 'claude-code',
          machineSpec: LINUX_SPEC,
          objective: '',
        }),
      });
      assert.equal(spawnForemanRes.status, 201);
      const foremanRec = (await readJson<{ worker: WorkerRecord }>(spawnForemanRes)).worker;
      assert.equal(foremanRec.role, 'foreman');
      const foremanEnv = credentialsByWorker.get('frm-alpha')!;
      assert.equal(foremanEnv.EXORIG_WORKER_ROLE, 'foreman');
      const foremanToken = foremanEnv.EXORIG_BOARD_TOKEN;
      assert.ok(foremanToken.startsWith('exb_'));

      await fetch(`${url}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-beta',
          project_id: projB.project_id,
          role: 'worker',
          agentProfile: 'codex',
          machineSpec: LINUX_SPEC,
          objective: '',
        }),
      });

      // 2. Foreman RBAC ALLOWED: spawn worker in projA, list ONLY projA workers, board tasks/rounds, tools
      const fSpawnWorkerRes = await fetch(`${url}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${foremanToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-alpha-1',
          agentProfile: 'codex',
          machineSpec: LINUX_SPEC,
          objective: '',
        }),
      });
      assert.equal(fSpawnWorkerRes.status, 201);
      const wrkAlpha1 = (await readJson<{ worker: WorkerRecord }>(fSpawnWorkerRes)).worker;
      assert.equal(wrkAlpha1.project_id, projA.project_id);
      assert.equal(wrkAlpha1.role, 'worker');
      const worker1Token = credentialsByWorker.get('wrk-alpha-1')!.EXORIG_BOARD_TOKEN;

      const fListWorkersRes = await fetch(`${url}/api/v1/workers`, {
        headers: { Authorization: `Bearer ${foremanToken}` },
      });
      assert.equal(fListWorkersRes.status, 200);
      const fWorkers = (await readJson<{ workers: WorkerRecord[] }>(fListWorkersRes)).workers;
      const fWorkerIds = fWorkers.map((w) => w.workerId);
      assert.ok(fWorkerIds.includes('frm-alpha'));
      assert.ok(fWorkerIds.includes('wrk-alpha-1'));
      assert.equal(fWorkerIds.includes('wrk-beta'), false, 'Foreman must NEVER see other projects');

      // Foreman can create tasks, set round budget <= tenant cap (200), call tools, prompt/extend/sync/push feature branch
      const fTaskRes = await fetch(
        `${url}/api/v1/projects/${projA.project_id}/board/tasks`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${foremanToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ title: 'Implement shader pass' }),
        },
      );
      assert.equal(fTaskRes.status, 201);
      const taskId = (await readJson<{ task: { task_id: string } }>(fTaskRes)).task.task_id;

      const fRoundOkRes = await fetch(
        `${url}/api/v1/projects/${projA.project_id}/board/rounds`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${foremanToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ action: 'set_budget', budget_usd: 50 }),
        },
      );
      assert.equal(fRoundOkRes.status, 200);

      const fRoundCapRes = await fetch(
        `${url}/api/v1/projects/${projA.project_id}/board/rounds`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${foremanToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ action: 'set_budget', budget_usd: 999 }),
        },
      );
      assert.equal(fRoundCapRes.status, 403);
      assert.equal(
        (await readJson<{ code: string }>(fRoundCapRes)).code,
        'budget_exceeds_tenant_cap',
      );

      const fToolsRes = await fetch(`${url}/api/v1/tools`, {
        headers: { Authorization: `Bearer ${foremanToken}` },
      });
      assert.equal(fToolsRes.status, 200);
      assert.equal((await readJson<{ tools: unknown[] }>(fToolsRes)).tools.length, 1);

      const fPushFeatRes = await fetch(`${url}/api/v1/workers/wrk-alpha-1/push`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${foremanToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ branch: 'exorig/feat-alpha', create_pr: false }),
      });
      assert.equal(fPushFeatRes.status, 200);

      // 3. Foreman RBAC FORBIDDEN matrix (every single prohibited action returns 403!)
      const fGrantForemanRes = await fetch(`${url}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${foremanToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'frm-escalate',
          role: 'foreman',
          agentProfile: 'claude-code',
          machineSpec: LINUX_SPEC,
          objective: '',
        }),
      });
      assert.equal(fGrantForemanRes.status, 403);
      assert.equal(
        (await readJson<{ code: string }>(fGrantForemanRes)).code,
        'cannot_grant_foreman_role',
      );

      for (const badBranch of ['main', 'master', 'release/v1.0', 'develop']) {
        const res = await fetch(`${url}/api/v1/workers/wrk-alpha-1/push`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${foremanToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ branch: badBranch, create_pr: false }),
        });
        assert.equal(res.status, 403, `Expected 403 for protected branch ${badBranch}`);
        assert.equal(
          (await readJson<{ code: string }>(res)).code,
          'protected_branch_forbidden',
        );
      }

      // Foreman cannot bypass protected-branch guard via auto_push_branch on spawn or resume
      for (const badAutoBranch of ['main', 'develop']) {
        const spawnProtectedRes = await fetch(`${url}/api/v1/workers`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${foremanToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            workerId: 'wrk-protected-bypass',
            auto_push_branch: badAutoBranch,
            agentProfile: 'codex',
            machineSpec: LINUX_SPEC,
            objective: '',
          }),
        });
        assert.equal(spawnProtectedRes.status, 403);
        assert.equal(
          (await readJson<{ code: string }>(spawnProtectedRes)).code,
          'protected_branch_forbidden',
        );
      }

      const resumeProtectedRes = await fetch(
        `${url}/api/v1/workers/wrk-alpha-1/resume`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${foremanToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ auto_push_branch: 'release/v2' }),
        },
      );
      assert.equal(resumeProtectedRes.status, 403);
      assert.equal(
        (await readJson<{ code: string }>(resumeProtectedRes)).code,
        'protected_branch_forbidden',
      );

      const forbiddenChecks: Array<[string, string, unknown?]> = [
        ['GET', `/api/v1/projects/${projB.project_id}/board/state`],
        ['GET', '/api/v1/workers/wrk-beta'],
        ['POST', '/api/v1/workers/wrk-beta/stop', {}],
        ['POST', '/api/v1/workers/frm-alpha/stop', {}],
        ['DELETE', '/api/v1/workers/frm-alpha'],
        ['PATCH', '/api/v1/tenant', { budget_usd_monthly: 99999 }],
        ['POST', '/api/v1/tenant/invites', {}],
        ['GET', '/api/v1/tenant/credentials'],
        ['GET', '/api/v1/tenant/byok'],
        ['GET', '/api/v1/tenant/github/status'],
        ['GET', '/api/v1/connectors'],
        ['POST', '/api/v1/connectors', { name: 'evil', secret: 'x' }],
        ['POST', '/api/v1/projects', { name: 'Rogue Project' }],
        ['GET', '/api/v1/account/overview'],
        ['POST', '/api/v1/emergency-stop', {}],
      ];
      for (const [m, p, body] of forbiddenChecks) {
        const res = await fetch(`${url}${p}`, {
          method: m,
          headers: {
            Authorization: `Bearer ${foremanToken}`,
            'Content-Type': 'application/json',
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        assert.equal(res.status, 403, `Expected 403 for Foreman on ${m} ${p}`);
      }

      // 4. Event-driven coalesced Foreman wakeups (board note + task.submitted + worker_idle -> 1 coalesced wakeup!)
      const foremanSessionId = coordinator.getWorker(tenantId, 'frm-alpha')!.acpSessionId!;
      const beforePrompts = (promptsBySession.get(foremanSessionId) ?? []).length;

      // Foreman's own note must NOT wake itself
      await fetch(`${url}/api/v1/projects/${projA.project_id}/board/events`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${foremanToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ type: 'note', message: 'Foreman self log' }),
      });
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(
        (promptsBySession.get(foremanSessionId) ?? []).length,
        beforePrompts,
        'Foreman must NOT wake on its own board notes',
      );

      // Worker claims & submits task + posts note + finishes turn -> coalesced into ONE wakeup!
      const claimRes = await fetch(
        `${url}/api/v1/projects/${projA.project_id}/board/tasks/${taskId}/claim`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${worker1Token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ lease_ttl_sec: 120 }),
        },
      );
      const leaseToken = (await readJson<{ lease_token: string }>(claimRes)).lease_token;

      await Promise.all([
        fetch(`${url}/api/v1/projects/${projA.project_id}/board/events`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${worker1Token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ type: 'note', message: 'Need review on shader pass' }),
        }),
        fetch(`${url}/api/v1/projects/${projA.project_id}/board/tasks/${taskId}/submit`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${worker1Token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            lease_token: leaseToken,
            summary: 'Shader pass complete',
          }),
        }),
        fetch(`${url}/api/v1/workers/wrk-alpha-1/prompt`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${foremanToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ prompt: 'Run quick check' }),
        }),
      ]);

      await waitFor(
        () => (promptsBySession.get(foremanSessionId) ?? []).length >= beforePrompts + 1,
      );
      await new Promise((r) => setTimeout(r, 60));
      const foremanPrompts = promptsBySession.get(foremanSessionId) ?? [];
      assert.equal(
        foremanPrompts.length,
        beforePrompts + 1,
        'Burst of note + submit + worker_idle must coalesce into 1 Foreman wakeup',
      );
      const wakeupText = foremanPrompts[foremanPrompts.length - 1];
      assert.ok(wakeupText.startsWith('[ExoRig Foreman Wakeup]'));
      assert.ok(wakeupText.includes('task.submitted'));
      assert.ok(wakeupText.includes('worker_idle'));

      // 5. Auto-recovery on TTL expiry (#1 of 3/hr) -> preserves boardToken & emits system.foreman_auto_resumed
      const deadlineMs = Date.parse(
        coordinator.getWorker(tenantId, 'frm-alpha')!.deadline_at!,
      );
      await coordinator.runTtlSweep(deadlineMs + 1_000);
      assert.equal(coordinator.getWorker(tenantId, 'frm-alpha')!.state, 'running');
      assert.ok(
        coordinator.resolveBoardToken(foremanToken),
        'Foreman boardToken must survive auto-resume',
      );

      // 6. Auto-recovery on crash/unreachable (#2 of 3/hr)
      sidecarHealthy = false;
      await coordinator.runCostMeteringTick(Date.now() + 100);
      await coordinator.runCostMeteringTick(Date.now() + 200);
      // Restore sidecar health for the auto-resume boot right as 3rd probe marks unreachable
      let probeCalls = 0;
      sidecarHealthy = false;
      const origTick = coordinator.runCostMeteringTick.bind(coordinator);
      // After 3rd probe detects unreachable, restore sidecarHealthy before resume connects
      setTimeout(() => {
        probeCalls++;
        sidecarHealthy = true;
      }, 10);
      await origTick(Date.now() + 300);
      sidecarHealthy = true;
      assert.equal(coordinator.getWorker(tenantId, 'frm-alpha')!.state, 'running');
      void probeCalls;

      // 7. Stall Watchdog (#3 of 3/hr): hold Foreman mid-turn, age lastActivityAt beyond timeout -> watchdog restarts & alerts!
      holdForemanNextPrompt = true;
      const stalledPrompt = coordinator
        .promptWorker(tenantId, 'frm-alpha', 'Long stalled work')
        .catch(() => undefined);
      await waitFor(() => Boolean(releaseHeldPrompt));

      const staleNow = Date.now() + 120_000;
      coordinator.setWorkerLastActivityForTest(
        tenantId,
        'frm-alpha',
        staleNow - 90_000,
      );
      const wdRes = await coordinator.runForemanWatchdog(staleNow);
      await stalledPrompt;
      assert.ok(wdRes.restarted.includes('frm-alpha'));
      assert.equal(coordinator.getWorker(tenantId, 'frm-alpha')!.state, 'running');

      // 8. 4th auto-restart within 1h hits rate limit (3/hr) -> emits system.foreman_alert & does NOT loop!
      const newDeadlineMs = Date.parse(
        coordinator.getWorker(tenantId, 'frm-alpha')!.deadline_at!,
      );
      await coordinator.runTtlSweep(newDeadlineMs + 1_000);
      assert.equal(
        coordinator.getWorker(tenantId, 'frm-alpha')!.state,
        'stopped',
        '4th auto-restart within 1h must stop and alert owner instead of looping',
      );

      const boardEvts = await readJson<{ events: BoardEvent[] }>(
        await fetch(
          `${url}/api/v1/projects/${projA.project_id}/board/events?since=0&limit=100`,
          { headers: { Authorization: `Bearer ${ownerJwt}` } },
        ),
      );
      const evtTypes = boardEvts.events.map((e) => e.type);
      assert.ok(evtTypes.includes('system.foreman_auto_resumed'));
      assert.ok(evtTypes.includes('system.foreman_stalled_restarted'));
      assert.ok(evtTypes.includes('system.foreman_alert'));
      assert.ok(alerts.some((a) => a.rate_limit_exceeded === true));

      // 9. Owner resumes & manually stops Foreman -> manual stop does NOT auto-resume!
      await coordinator.resumeWorker({
        tenantId,
        workerId: 'frm-alpha',
      });
      assert.equal(coordinator.getWorker(tenantId, 'frm-alpha')!.state, 'running');
      const ownerStopRes = await fetch(`${url}/api/v1/workers/frm-alpha/stop`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      });
      assert.equal(ownerStopRes.status, 200);
      assert.equal(coordinator.getWorker(tenantId, 'frm-alpha')!.state, 'stopped');
    } finally {
      await coordinator.emergencyStopAll(tenantId).catch(() => undefined);
      await server.close();
    }
  });
});
