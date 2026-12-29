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
import { BoardService, InMemoryBoardStore } from '../src/board/index.js';
import type { MachineProvider } from '../src/machines/index.js';
import { InMemoryProjectStore, ProjectService } from '../src/projects/index.js';
import { InMemorySnapshotIndexStore } from '../src/snapshot/index.js';
import type { MachineHandle, MachineSpec, WorkerRecord } from '../src/types.js';

const JWT_SECRET = 'exorig-p0-3-safe-push-defaults-32chars!!';
const SIDECAR_TOKEN = 'sidecar-p03-token-0123456789abcdef01234';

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

describe('P0-3: Safe Push Defaults (committed_only=true, create_pr=false), Branch Resolution, auto_push_create_pr & Dry Run', () => {
  let sidecarServer: http.Server;
  let sidecarWss: WebSocketServer;
  let sidecarHttpUrl = '';
  let sidecarWsUrl = '';

  const sidecarPushPayloads: Array<Record<string, unknown>> = [];
  const credentialsByWorker = new Map<string, Record<string, string>>();
  let checkedOutBranch = 'feat/worker-local-branch';
  let simulatedCommitsToPush = 2;
  let simulatedUncommittedCount = 3;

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
        sidecarPushPayloads.push(body);
        const explicitBranch =
          typeof body.branch === 'string' ? body.branch.trim() : '';
        const fallbackBranch =
          typeof body.fallback_branch === 'string'
            ? body.fallback_branch.trim()
            : '';
        const targetBranch =
          explicitBranch || checkedOutBranch || fallbackBranch || 'exorig/default';
        const includeDirty =
          body.include_dirty === true || body.committed_only === false;
        const dryRun = body.dry_run === true;
        const commitsToPush =
          simulatedCommitsToPush +
          (includeDirty && simulatedUncommittedCount > 0 ? 1 : 0);

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: dryRun ? 'dry_run' : 'pushed',
            branch: targetBranch,
            target_branch: targetBranch,
            commit_sha: 'p03cafebabe0001',
            latest_commit_subject: 'feat: safe push default test commit',
            files_changed: includeDirty ? 5 : 2,
            commits_to_push: commitsToPush,
            uncommitted_files_count: simulatedUncommittedCount,
            include_dirty: includeDirty,
            dry_run: dryRun,
            remote_url: 'https://github.com/acme/demo-repo.git',
          }),
        );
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
                result: { sessionId: `sess-p03-${sessSeq}` },
              }),
            );
          } else if (msg.method === ACP_METHODS.SESSION_LOAD) {
            const params = (msg.params ?? {}) as { sessionId?: string };
            ws.send(
              JSON.stringify({
                jsonrpc: JSONRPC_VERSION,
                id: msg.id,
                result: {
                  sessionId: params.sessionId ?? `sess-p03-${++sessSeq}`,
                },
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

  async function buildHarness() {
    sidecarPushPayloads.length = 0;
    credentialsByWorker.clear();
    checkedOutBranch = 'feat/worker-local-branch';
    simulatedCommitsToPush = 2;
    simulatedUncommittedCount = 3;

    const prCalls: Array<Record<string, unknown>> = [];
    let prCounter = 0;
    let machineSeq = 0;

    const machineProvider: MachineProvider = {
      driverName: 'mock-p03',
      async spawn(tenantId, spec): Promise<MachineHandle> {
        machineSeq += 1;
        return {
          machineId: `mach-p03-${machineSeq}`,
          tenantId,
          spec,
          status: 'running',
          actualProvider: 'modal',
          actual_provider: 'modal',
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
      async stop() {},
      async destroy() {},
    };

    const projectStore = new InMemoryProjectStore();
    const projectService = new ProjectService({ store: projectStore });
    const proj = await projectService.createProject('tnt-p03', {
      name: 'P0-3 Safe Push Project',
    });
    await projectService.addRepo('tnt-p03', proj.project_id, {
      alias: 'demo',
      git_url: 'https://github.com/acme/demo-repo.git',
      default_branch: 'main',
      mount_path: '/workspace/demo',
    });
    const projectId = proj.project_id;
    const boardService = new BoardService({ store: new InMemoryBoardStore() });

    const workerStore = new InMemoryWorkerStore();
    const coordinator = new CoordinatorEngine({
      machineProvider,
      snapshotStore: new InMemorySnapshotIndexStore(),
      workerStore,
      boardService,
      sidecarAuthToken: SIDECAR_TOKEN,
      autoSnapshotIntervalMinutes: 0,
      costMeterIntervalMs: 0,
      resolveWorkerPushTarget: async () => ({
        alias: 'demo',
        gitUrl: 'https://github.com/acme/demo-repo.git',
        mountPath: '/workspace/demo',
        baseBranch: 'main',
        authToken: 'ghs_p03_transient_token',
      }),
      createPullRequest: async (_tenantId, input) => {
        prCounter += 1;
        prCalls.push(input as unknown as Record<string, unknown>);
        return {
          pr_number: prCounter,
          pr_url: `https://github.com/acme/demo-repo/pull/${prCounter}`,
          title: input.title,
        };
      },
    });

    const pushedLifecycleEvents: Array<Record<string, unknown>> = [];
    coordinator.on('worker_event', (evt) => {
      if (evt.type === 'worker_pushed') {
        pushedLifecycleEvents.push(evt as unknown as Record<string, unknown>);
      }
    });

    const server = new ControlPlaneServer({
      coordinator,
      projectService,
      boardService,
      jwtVerifier: new Hs256JwtVerifier(JWT_SECRET),
    });
    const { url: apiBase } = await server.listen(0, '127.0.0.1');
    const ownerJwt = signHs256Jwt(
      { sub: 'owner-p03', tenant_id: 'tnt-p03', role: 'admin' },
      JWT_SECRET,
    );

    return {
      apiBase,
      ownerJwt,
      projectId,
      coordinator,
      projectService,
      boardService,
      server,
      prCalls,
      pushedLifecycleEvents,
    };
  }

  it('defaults push to committed_only=true, create_pr=false, resolves checked-out branch, and supports explicit include_dirty/create_pr and dry_run', async () => {
    const h = await buildHarness();
    try {
      const spawnRes = await fetch(`${h.apiBase}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${h.ownerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-p03-manual',
          projectId: h.projectId,
          agentProfile: 'claude-code',
          machineSpec: LINUX_SPEC,
          objective: '',
        }),
      });
      assert.equal(spawnRes.status, 201);

      // 1. Default dry_run: true (no branch, no include_dirty, no create_pr) -> inspects without pushing or opening PR
      const dryRes = await fetch(
        `${h.apiBase}/api/v1/workers/wrk-p03-manual/push`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${h.ownerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ dry_run: true, create_pr: true }),
        },
      );
      assert.equal(dryRes.status, 200);
      const dryJson = (await dryRes.json()) as Record<string, unknown>;
      assert.equal(dryJson.worker_id, 'wrk-p03-manual');
      assert.equal(dryJson.status, 'dry_run');
      assert.equal(dryJson.dry_run, true);
      assert.equal(dryJson.target_branch, 'feat/worker-local-branch');
      assert.equal(dryJson.branch, 'feat/worker-local-branch');
      assert.equal(dryJson.commits_to_push, 2);
      assert.equal(dryJson.uncommitted_files_count, 3);
      assert.equal(dryJson.include_dirty, false);
      assert.equal(dryJson.create_pr, true);
      assert.equal(dryJson.pr_url, undefined);
      assert.equal(h.prCalls.length, 0, 'dry_run must NEVER create a PR');

      // Sidecar received omitted branch + fallback_branch + default_branch + committed_only=true + dry_run=true
      assert.equal(sidecarPushPayloads.length, 1);
      assert.equal(sidecarPushPayloads[0].branch, undefined);
      assert.equal(
        sidecarPushPayloads[0].fallback_branch,
        'exorig/wrk-p03-manual',
      );
      assert.equal(sidecarPushPayloads[0].default_branch, 'main');
      assert.equal(sidecarPushPayloads[0].committed_only, true);
      assert.equal(sidecarPushPayloads[0].include_dirty, false);
      assert.equal(sidecarPushPayloads[0].dry_run, true);

      // dry_run must NOT mutate worker push state or emit worker_pushed board event
      const afterDryWorker = h.coordinator.getWorker('tnt-p03', 'wrk-p03-manual');
      assert.equal(afterDryWorker?.lastPushStatus, undefined);
      assert.equal(afterDryWorker?.lastPushedBranch, undefined);
      const eventsAfterDry = await h.boardService.readEvents(
        { tenantId: 'tnt-p03', actorId: 'owner-p03', actorRole: 'owner' },
        h.projectId,
      );
      assert.equal(
        eventsAfterDry.events.filter((e) => e.type === 'system.worker_pushed')
          .length,
        0,
        'dry_run must NOT emit system.worker_pushed board event',
      );
      assert.equal(
        h.pushedLifecycleEvents.length,
        0,
        'dry_run must NOT emit worker_pushed lifecycle event',
      );

      // 2. Default real push (empty body {}) -> committed_only=true, include_dirty=false, create_pr=false, checked-out branch resolved
      const defaultPushRes = await fetch(
        `${h.apiBase}/api/v1/workers/wrk-p03-manual/push`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${h.ownerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({}),
        },
      );
      assert.equal(defaultPushRes.status, 200);
      const defaultPushJson = (await defaultPushRes.json()) as Record<
        string,
        unknown
      >;
      assert.equal(defaultPushJson.worker_id, 'wrk-p03-manual');
      assert.equal(defaultPushJson.status, 'pushed');
      assert.equal(defaultPushJson.dry_run, false);
      assert.equal(defaultPushJson.target_branch, 'feat/worker-local-branch');
      assert.equal(defaultPushJson.branch, 'feat/worker-local-branch');
      assert.equal(defaultPushJson.commits_to_push, 2);
      assert.equal(defaultPushJson.uncommitted_files_count, 3);
      assert.equal(defaultPushJson.include_dirty, false);
      assert.equal(defaultPushJson.create_pr, false);
      assert.equal(defaultPushJson.pr_url, undefined);
      assert.equal(h.prCalls.length, 0, 'default push must NOT open a PR');

      assert.equal(sidecarPushPayloads.length, 2);
      assert.equal(sidecarPushPayloads[1].committed_only, true);
      assert.equal(sidecarPushPayloads[1].include_dirty, false);
      assert.ok(!sidecarPushPayloads[1].dry_run);

      const afterDefaultWorker = h.coordinator.getWorker(
        'tnt-p03',
        'wrk-p03-manual',
      );
      assert.equal(
        afterDefaultWorker?.lastPushedBranch,
        'feat/worker-local-branch',
      );
      assert.equal(afterDefaultWorker?.lastPrUrl, undefined);

      // 3. Explicit include_dirty: true + create_pr: true -> stages dirty files & opens Draft PR
      const optInRes = await fetch(
        `${h.apiBase}/api/v1/workers/wrk-p03-manual/push`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${h.ownerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            branch: 'feat/explicit-pr',
            include_dirty: true,
            create_pr: true,
          }),
        },
      );
      assert.equal(optInRes.status, 200);
      const optInJson = (await optInRes.json()) as Record<string, unknown>;
      assert.equal(optInJson.status, 'pushed');
      assert.equal(optInJson.target_branch, 'feat/explicit-pr');
      assert.equal(optInJson.commits_to_push, 3);
      assert.equal(optInJson.include_dirty, true);
      assert.equal(optInJson.create_pr, true);
      assert.equal(optInJson.dry_run, false);
      assert.equal(
        optInJson.pr_url,
        'https://github.com/acme/demo-repo/pull/1',
      );
      assert.equal(h.prCalls.length, 1);
      assert.equal(h.prCalls[0].draft, true);
      assert.equal(h.prCalls[0].head, 'feat/explicit-pr');

      assert.equal(sidecarPushPayloads[2].committed_only, false);
      assert.equal(sidecarPushPayloads[2].include_dirty, true);
    } finally {
      await h.coordinator.emergencyStopAll('tnt-p03').catch(() => undefined);
      await h.server.close();
    }
  });

  it('defaults auto_push_committed_only=true and auto_push_create_pr=false across turn-end, periodic, and TTL sweeps, and supports opt-in via auto_push_create_pr=true', async () => {
    const h = await buildHarness();
    try {
      // 1. Spawn with auto_push_branch only (no auto_push_committed_only, no auto_push_create_pr)
      const spawnRes = await fetch(`${h.apiBase}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${h.ownerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-p03-auto',
          projectId: h.projectId,
          agentProfile: 'claude-code',
          machineSpec: LINUX_SPEC,
          auto_push_branch: 'feat/auto-safe',
          objective: 'Implement safe auto-push work',
        }),
      });
      assert.equal(spawnRes.status, 201);
      const { worker } = (await spawnRes.json()) as { worker: WorkerRecord };
      assert.equal(worker.auto_push_branch, 'feat/auto-safe');
      assert.equal(worker.auto_push_committed_only, true);
      assert.equal(worker.auto_push_create_pr, false);
      assert.equal(worker.last_pushed_branch, 'feat/auto-safe');
      assert.equal(worker.last_pr_url, undefined);

      // Turn-end auto-push ran with committed_only=true, include_dirty=false, and ZERO PRs!
      assert.equal(sidecarPushPayloads.length, 1);
      assert.equal(sidecarPushPayloads[0].branch, 'feat/auto-safe');
      assert.equal(sidecarPushPayloads[0].committed_only, true);
      assert.equal(sidecarPushPayloads[0].include_dirty, false);
      assert.equal(h.prCalls.length, 0, 'turn-end auto-push must NOT open unsolicited PR');

      // 2. Periodic auto-push sweep also respects auto_push_create_pr=false
      const swept = await h.coordinator.runPeriodicAutoPushSweep(
        Date.now() + 30 * 60_000,
      );
      assert.equal(swept, 1);
      assert.equal(sidecarPushPayloads.length, 2);
      assert.equal(sidecarPushPayloads[1].committed_only, true);
      assert.equal(h.prCalls.length, 0, 'periodic auto-push must NOT open unsolicited PR');

      // 3. Manual /push with omitted branch uses autoPushBranch as fallback_branch when sidecar has no non-protected checked-out branch
      checkedOutBranch = '';
      const manualOmitRes = await fetch(
        `${h.apiBase}/api/v1/workers/wrk-p03-auto/push`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${h.ownerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ dry_run: true }),
        },
      );
      assert.equal(manualOmitRes.status, 200);
      const manualOmitJson = (await manualOmitRes.json()) as Record<
        string,
        unknown
      >;
      assert.equal(manualOmitJson.target_branch, 'feat/auto-safe');
      assert.equal(sidecarPushPayloads[2].fallback_branch, 'feat/auto-safe');

      // 4. Stop + resume with auto_push_create_pr: true -> opts into Draft PR creation on next turn
      await fetch(`${h.apiBase}/api/v1/workers/wrk-p03-auto/stop`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${h.ownerJwt}` },
      });
      const resumeRes = await fetch(
        `${h.apiBase}/api/v1/workers/wrk-p03-auto/resume`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${h.ownerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            auto_push_create_pr: true,
          }),
        },
      );
      assert.equal(resumeRes.status, 200);
      const { worker: resumed } = (await resumeRes.json()) as {
        worker: WorkerRecord;
      };
      assert.equal(resumed.auto_push_create_pr, true);

      const postResumePrompt = await fetch(
        `${h.apiBase}/api/v1/workers/wrk-p03-auto/prompt`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${h.ownerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ prompt: 'Finalize PR delivery' }),
        },
      );
      assert.equal(postResumePrompt.status, 200);
      const afterPrWorker = h.coordinator.getWorker('tnt-p03', 'wrk-p03-auto');
      assert.equal(
        afterPrWorker?.last_pr_url,
        'https://github.com/acme/demo-repo/pull/1',
      );
      assert.equal(h.prCalls.length, 1);

      // 5. TTL sweep auto-push on a worker with auto_push_create_pr=false creates ZERO PRs
      const ttlSpawnRes = await fetch(`${h.apiBase}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${h.ownerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-p03-ttl',
          projectId: h.projectId,
          agentProfile: 'claude-code',
          machineSpec: { ...LINUX_SPEC, ttlIdleMinutes: 1, ttlMaxMinutes: 1 },
          auto_push_branch: 'feat/ttl-safe',
          objective: '',
        }),
      });
      assert.equal(ttlSpawnRes.status, 201);
      const ttlResult = await h.coordinator.runTtlSweep(
        Date.now() + 2 * 60_000,
      );
      assert.ok(ttlResult.stopped.includes('wrk-p03-ttl'));
      assert.equal(
        h.prCalls.length,
        1,
        'TTL sweep auto-push must NOT open PR when auto_push_create_pr is false',
      );
    } finally {
      await h.coordinator.emergencyStopAll('tnt-p03').catch(() => undefined);
      await h.server.close();
    }
  });

  it('supports dry_run and safe push defaults for worker self-push and foreman push', async () => {
    const h = await buildHarness();
    try {
      const foremanSpawn = await fetch(`${h.apiBase}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${h.ownerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-p03-foreman',
          projectId: h.projectId,
          role: 'foreman',
          agentProfile: 'claude-code',
          machineSpec: LINUX_SPEC,
          objective: '',
        }),
      });
      assert.equal(foremanSpawn.status, 201);
      const foremanEnv = credentialsByWorker.get('wrk-p03-foreman');
      assert.ok(foremanEnv?.EXORIG_BOARD_TOKEN);

      const workerSpawn = await fetch(`${h.apiBase}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${h.ownerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-p03-self',
          projectId: h.projectId,
          agentProfile: 'claude-code',
          machineSpec: LINUX_SPEC,
          objective: '',
        }),
      });
      assert.equal(workerSpawn.status, 201);
      const workerEnv = credentialsByWorker.get('wrk-p03-self');
      assert.ok(workerEnv?.EXORIG_BOARD_TOKEN);

      // Worker self-push with dry_run: true and omitted branch
      const selfDry = await fetch(
        `${h.apiBase}/api/v1/workers/wrk-p03-self/push`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${workerEnv.EXORIG_BOARD_TOKEN}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ dry_run: true }),
        },
      );
      assert.equal(selfDry.status, 200);
      const selfDryJson = (await selfDry.json()) as Record<string, unknown>;
      assert.equal(selfDryJson.status, 'dry_run');
      assert.equal(selfDryJson.target_branch, 'feat/worker-local-branch');
      assert.equal(selfDryJson.include_dirty, false);
      assert.equal(selfDryJson.create_pr, false);

      // Foreman push with dry_run: true and omitted branch
      const foremanDry = await fetch(
        `${h.apiBase}/api/v1/workers/wrk-p03-self/push`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${foremanEnv.EXORIG_BOARD_TOKEN}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ dry_run: true }),
        },
      );
      assert.equal(foremanDry.status, 200);
      const foremanDryJson = (await foremanDry.json()) as Record<
        string,
        unknown
      >;
      assert.equal(foremanDryJson.status, 'dry_run');
      assert.equal(foremanDryJson.target_branch, 'feat/worker-local-branch');
      assert.equal(foremanDryJson.include_dirty, false);
      assert.equal(foremanDryJson.create_pr, false);
      assert.equal(h.prCalls.length, 0);
    } finally {
      await h.coordinator.emergencyStopAll('tnt-p03').catch(() => undefined);
      await h.server.close();
    }
  });
});
