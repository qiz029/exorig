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
  ControlPlaneServer,
  CoordinatorEngine,
  Hs256JwtVerifier,
  InMemoryWorkerStore,
  signHs256Jwt,
} from '../src/coordinator/index.js';
import type { MachineProvider } from '../src/machines/index.js';
import { InMemoryProjectStore, ProjectService } from '../src/projects/index.js';
import { InMemorySnapshotIndexStore } from '../src/snapshot/index.js';
import type {
  MachineHandle,
  MachineSpec,
  MachineStatus,
  WorkerLifecycleEvent,
  WorkerRecord,
} from '../src/types.js';

const JWT_SECRET = 'exorig-wave42-spot-eviction-secret-32chars!';
const SIDECAR_TOKEN = 'sidecar-w42-token-0123456789abcdef012345';

const SPOT_SPEC: MachineSpec = {
  os: 'linux',
  compute: 'cpu-small',
  display: 'headless',
  scratchNvme: false,
  pricing: 'spot',
  imageId: '',
  ttlIdleMinutes: 20,
  ttlMaxMinutes: 120,
};

const ON_DEMAND_SPEC: MachineSpec = {
  ...SPOT_SPEC,
  pricing: 'on-demand',
};

class PresignedInMemorySnapshotStore extends InMemorySnapshotIndexStore {
  async createUploadUrl(
    tenantId: string,
    workerId: string,
    seq: number,
  ): Promise<string> {
    return `https://mock-s3.local/upload/${tenantId}/${workerId}/${seq}`;
  }

  async createDownloadUrl(
    tenantId: string,
    workerId: string,
    seq: number,
  ): Promise<string> {
    return `https://mock-s3.local/download/${tenantId}/${workerId}/${seq}`;
  }
}

async function readJson<T = Record<string, unknown>>(
  res: Response,
): Promise<T> {
  return (await res.json()) as T;
}

describe('Wave 42: 2-Minute Spot Emergency Save Webhook & Automatic Spot Worker Self-Healing', () => {
  let sidecarServer: http.Server;
  let sidecarWss: WebSocketServer;
  let sidecarHttpUrl = '';
  let sidecarWsUrl = '';

  const credentialsByWorker = new Map<string, Record<string, string>>();
  const promptsBySession = new Map<string, string[]>();
  const uploadedSnapshots: string[] = [];
  const restoredSnapshots: string[] = [];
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
      if (req.method === 'GET' && url.pathname.startsWith('/sessions/')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ running: false, events: [] }));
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
        const boardEnv = (body.board_env ?? {}) as Record<string, string>;
        if (boardEnv.EXORIG_WORKER_ID) {
          credentialsByWorker.set(boardEnv.EXORIG_WORKER_ID, boardEnv);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'injected' }));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/snapshot/upload') {
        if (typeof body.upload_url === 'string') {
          uploadedSnapshots.push(body.upload_url);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/snapshot/restore') {
        if (typeof body.download_url === 'string') {
          restoredSnapshots.push(body.download_url);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/workspace/push') {
        pushCalls.push(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'pushed',
            branch: String(body.branch ?? body.fallback_branch ?? 'exorig/spot'),
            commit_sha: `spotsha-${pushCalls.length}`,
            files_changed: 2,
            commits_to_push: 1,
            uncommitted_files_count: 0,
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
            const sid = `sess-w42-${++sessCounter}`;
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
                result: {
                  sessionId: params.sessionId ?? `sess-w42-${++sessCounter}`,
                },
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
    for (const ws of sidecarWss.clients) ws.terminate();
    sidecarServer.closeAllConnections?.();
    await new Promise<void>((resolve) => sidecarWss.close(() => resolve()));
    await new Promise<void>((resolve) => sidecarServer.close(() => resolve()));
  });

  async function buildHarness(opts?: { spotMaxAutoHealsPerHour?: number }) {
    const tenantId = 'tnt-wave42';
    const projectId = 'prj-wave42';
    const spawnedMachines: MachineHandle[] = [];
    const destroyedMachineIds: string[] = [];
    const machineStatuses = new Map<string, MachineStatus>();
    let seq = 0;

    const machineProvider: MachineProvider = {
      driverName: 'mock-wave42-spot',
      async spawn(tid, spec) {
        const machineId = `i-spot-${++seq}`;
        machineStatuses.set(machineId, 'running');
        const handle: MachineHandle = {
          machineId,
          tenantId: tid,
          spec,
          status: 'running',
          actualProvider: 'aws-ec2',
          actual_provider: 'aws-ec2',
          sidecarHttpUrl,
          sidecarWsUrl,
          sidecarAuthToken: SIDECAR_TOKEN,
          createdAt: new Date().toISOString(),
        };
        spawnedMachines.push(handle);
        return handle;
      },
      async stop(machineId) {
        machineStatuses.set(machineId, 'stopped');
      },
      async destroy(machineId) {
        destroyedMachineIds.push(machineId);
        machineStatuses.set(machineId, 'terminated');
        return {
          instanceState: 'terminated',
          verified: true,
          checkedVolumeIds: [],
          deletedVolumeIds: [],
        };
      },
      async status(machineId) {
        return machineStatuses.get(machineId) ?? 'terminated';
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
    };

    const boardService = new BoardService({ store: new InMemoryBoardStore() });
    const snapshotStore = new PresignedInMemorySnapshotStore();
    const projectService = new ProjectService({
      store: new InMemoryProjectStore(),
    });
    await projectService.createProject(tenantId, {
      name: 'wave42-spot-project',
    });

    const coordinator = new CoordinatorEngine({
      machineProvider,
      snapshotStore,
      workerStore: new InMemoryWorkerStore(),
      boardService,
      sidecarAuthToken: SIDECAR_TOKEN,
      foremanWakeupDebounceMs: 25,
      spotMaxAutoHealsPerHour: opts?.spotMaxAutoHealsPerHour ?? 3,
      resolveWorkerPushTarget: async () => ({
        alias: 'main-repo',
        mountPath: '/workspace/main-repo',
        baseBranch: 'main',
        authToken: 'ghs_mock_spot_token',
      }),
    });

    const server = new ControlPlaneServer({
      coordinator,
      jwtVerifier: new Hs256JwtVerifier(JWT_SECRET),
      boardService,
      projectService,
      publicApiBaseUrl: 'http://127.0.0.1:0',
    });
    const addr = await server.listen(0, '127.0.0.1');
    const ownerJwt = signHs256Jwt(
      { sub: 'usr-owner-w42', tenant_id: tenantId, role: 'admin' },
      JWT_SECRET,
    );

    const boardEvents: BoardEvent[] = [];
    boardService.on('board_event', (ev: BoardEvent) => boardEvents.push(ev));

    const workerEvents: WorkerLifecycleEvent[] = [];
    coordinator.on('worker_event', (ev: WorkerLifecycleEvent) =>
      workerEvents.push(ev),
    );

    return {
      tenantId,
      projectId,
      ownerJwt,
      baseUrl: addr.url,
      coordinator,
      boardService,
      snapshotStore,
      server,
      spawnedMachines,
      destroyedMachineIds,
      machineStatuses,
      boardEvents,
      workerEvents,
    };
  }

  it('Test 1: enforces strict self-scoped RBAC on POST /api/v1/workers/:workerId/spot-interruption', async () => {
    const h = await buildHarness();
    try {
      const workerA = await h.coordinator.createWorker({
        tenantId: h.tenantId,
        projectId: h.projectId,
        agentProfile: 'claude-code',
        machineSpec: SPOT_SPEC,
        objective: 'Worker A task',
      });
      const workerB = await h.coordinator.createWorker({
        tenantId: h.tenantId,
        projectId: h.projectId,
        agentProfile: 'claude-code',
        machineSpec: SPOT_SPEC,
        objective: 'Worker B task',
      });
      const foreman = await h.coordinator.createWorker({
        tenantId: h.tenantId,
        projectId: h.projectId,
        role: 'foreman',
        agentProfile: 'claude-code',
        machineSpec: SPOT_SPEC,
        objective: 'Foreman coordinator',
      });

      const tokenA = credentialsByWorker.get(workerA.workerId)?.EXORIG_BOARD_TOKEN;
      const foremanToken = credentialsByWorker.get(foreman.workerId)?.EXORIG_BOARD_TOKEN;
      assert.ok(tokenA, 'Worker A should receive a board token');
      assert.ok(foremanToken, 'Foreman should receive a board token');

      // Worker A calling Worker B's spot-interruption endpoint -> 403 Forbidden
      const crossRes = await fetch(
        `${h.baseUrl}/api/v1/workers/${workerB.workerId}/spot-interruption`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ action: 'terminate', autoHeal: false }),
        },
      );
      assert.equal(crossRes.status, 403);

      // Even Foreman board token is strictly self-scoped on /spot-interruption -> 403 for Worker B
      const foremanCrossRes = await fetch(
        `${h.baseUrl}/api/v1/workers/${workerB.workerId}/spot-interruption`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${foremanToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ action: 'terminate', autoHeal: false }),
        },
      );
      assert.equal(foremanCrossRes.status, 403);

      // Worker A calling its OWN spot-interruption endpoint -> 200 OK
      const selfRes = await fetch(
        `${h.baseUrl}/api/v1/workers/${workerA.workerId}/spot-interruption`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            action: 'terminate',
            noticeTime: '2026-12-30T20:00:00Z',
            autoHeal: false,
          }),
        },
      );
      assert.equal(selfRes.status, 200);
      const selfBody = await readJson(selfRes);
      assert.equal(selfBody.ok, true);
      assert.equal(selfBody.worker_id, workerA.workerId);
      assert.equal(selfBody.auto_heal_scheduled, false);

      // Owner JWT calling Worker B's spot-interruption endpoint -> 200 OK
      const ownerRes = await fetch(
        `${h.baseUrl}/api/v1/workers/${workerB.workerId}/spot-interruption`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${h.ownerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ action: 'terminate', autoHeal: false }),
        },
      );
      assert.equal(ownerRes.status, 200);
      const ownerBody = await readJson(ownerRes);
      assert.equal(ownerBody.ok, true);
      assert.equal(ownerBody.worker_id, workerB.workerId);
    } finally {
      await h.server.close();
    }
  });

  it('Test 2: proactive 2-minute Spot eviction webhook saves emergency S3 snapshot, pushes committed-only git, migrates machine, restores snapshot, emits Board/SSE events & dispatches continuation prompt', async () => {
    const h = await buildHarness();
    try {
      const uploadsBefore = uploadedSnapshots.length;
      const restoresBefore = restoredSnapshots.length;
      const pushesBefore = pushCalls.length;

      const worker = await h.coordinator.createWorker({
        tenantId: h.tenantId,
        projectId: h.projectId,
        agentProfile: 'claude-code',
        machineSpec: SPOT_SPEC,
        objective: 'Implement physics solver benchmarks',
      });
      const oldMachineId = worker.machineId!;
      const initialSeq = worker.latestSnapshotSeq;
      const workerToken =
        credentialsByWorker.get(worker.workerId)?.EXORIG_BOARD_TOKEN;
      assert.ok(workerToken);

      const res = await fetch(
        `${h.baseUrl}/api/v1/workers/${worker.workerId}/spot-interruption`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${workerToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            action: 'terminate',
            noticeTime: '2026-12-30T20:02:00Z',
            autoHeal: true,
            waitForHeal: true,
          }),
        },
      );
      assert.equal(res.status, 200);
      const body = await readJson<{
        ok: boolean;
        worker_id: string;
        snapshot_seq: number;
        git_pushed: boolean;
        auto_heal_scheduled: boolean;
      }>(res);
      assert.equal(body.ok, true);
      assert.equal(body.worker_id, worker.workerId);
      assert.equal(body.git_pushed, true);
      assert.equal(body.auto_heal_scheduled, true);
      assert.ok(
        body.snapshot_seq > initialSeq,
        `expected snapshot_seq (${body.snapshot_seq}) > initialSeq (${initialSeq})`,
      );

      // Verify committed-only git push was safe (include_dirty: false, committed_only: true)
      const newPushCalls = pushCalls.slice(pushesBefore);
      assert.ok(newPushCalls.length >= 1, 'expected emergency git push call');
      assert.equal(newPushCalls[0].committed_only, true);
      assert.equal(newPushCalls[0].include_dirty, false);

      // Verify emergency snapshot was uploaded to S3 and restored onto the replacement machine
      const emergencySeq = initialSeq + 1;
      const newUploads = uploadedSnapshots.slice(uploadsBefore);
      const newRestores = restoredSnapshots.slice(restoresBefore);
      assert.ok(
        newUploads.some((u) =>
          u.endsWith(`/${worker.workerId}/${emergencySeq}`),
        ),
        `expected emergency snapshot upload for seq ${emergencySeq}, got: ${JSON.stringify(newUploads)}`,
      );
      assert.ok(
        newRestores.some((u) =>
          u.endsWith(`/${worker.workerId}/${emergencySeq}`),
        ),
        `expected emergency snapshot restore for seq ${emergencySeq}, got: ${JSON.stringify(newRestores)}`,
      );

      // Verify doomed machine was destroyed and a fresh replacement machine was spawned
      assert.ok(
        h.destroyedMachineIds.includes(oldMachineId),
        `expected doomed machine ${oldMachineId} to be destroyed`,
      );
      const updated = h.coordinator.getWorker(h.tenantId, worker.workerId)!;
      assert.equal(updated.state, 'running');
      assert.ok(updated.machineId, 'replacement machineId should be set');
      assert.notEqual(
        updated.machineId,
        oldMachineId,
        'worker should have migrated to a fresh replacement machine',
      );

      // Verify Board system events emitted
      const spotInterruptEvt = h.boardEvents.find(
        (e) =>
          e.type === 'system.spot_interruption' &&
          e.data?.worker_id === worker.workerId,
      );
      const spotRecoveredEvt = h.boardEvents.find(
        (e) =>
          e.type === 'system.worker_spot_recovered' &&
          e.data?.worker_id === worker.workerId,
      );
      assert.ok(spotInterruptEvt, 'expected system.spot_interruption Board event');
      assert.ok(
        spotRecoveredEvt,
        'expected system.worker_spot_recovered Board event',
      );

      // Verify SSE lifecycle event emitted
      const sseRecovered = h.workerEvents.find(
        (e) =>
          e.type === 'worker_spot_recovered' &&
          e.workerId === worker.workerId,
      );
      assert.ok(sseRecovered, 'expected worker_spot_recovered SSE event');

      // Verify continuation prompt was automatically dispatched on the recovered session
      const sessionPrompts = promptsBySession.get(updated.acpSessionId!) ?? [];
      assert.ok(
        sessionPrompts.some((p) =>
          p.includes('Your AWS Spot machine was reclaimed and automatically migrated'),
        ),
        `expected continuation prompt in session prompts, got: ${JSON.stringify(sessionPrompts)}`,
      );
    } finally {
      await h.server.close();
    }
  });

  it('Test 3: reactive unreachable Spot worker auto-heal fallback after 3 failed health probes spawns replacement machine, restores snapshot & dispatches continuation prompt', async () => {
    const h = await buildHarness();
    try {
      const restoresBefore = restoredSnapshots.length;
      const worker = await h.coordinator.createWorker({
        tenantId: h.tenantId,
        projectId: h.projectId,
        agentProfile: 'claude-code',
        machineSpec: SPOT_SPEC,
        objective: 'Run long-running build job',
      });
      const oldMachineId = worker.machineId!;
      const seqBeforeCrash = worker.latestSnapshotSeq;
      assert.ok(seqBeforeCrash >= 1, 'initial objective turn should save snapshot');

      // Simulate abrupt Spot reclamation without webhook notice: backing EC2 instance terminated
      h.machineStatuses.set(oldMachineId, 'terminated');

      // 3 consecutive health probes trigger unreachable -> automatic Spot self-heal
      await h.coordinator.runCostMeteringTick(Date.now());
      assert.equal(
        h.coordinator.getWorker(h.tenantId, worker.workerId)?.state,
        'running',
      );
      await h.coordinator.runCostMeteringTick(Date.now() + 60_000);
      assert.equal(
        h.coordinator.getWorker(h.tenantId, worker.workerId)?.state,
        'running',
      );
      await h.coordinator.runCostMeteringTick(Date.now() + 120_000);

      const recovered = h.coordinator.getWorker(h.tenantId, worker.workerId)!;
      assert.equal(recovered.state, 'running');
      assert.ok(recovered.machineId);
      assert.notEqual(recovered.machineId, oldMachineId);
      assert.ok(h.destroyedMachineIds.includes(oldMachineId));

      // Verify snapshot was restored onto the fresh replacement machine
      const newRestores = restoredSnapshots.slice(restoresBefore);
      assert.ok(
        newRestores.some((u) =>
          u.endsWith(`/${worker.workerId}/${seqBeforeCrash}`),
        ),
        `expected restore of snapshot #${seqBeforeCrash}, got: ${JSON.stringify(newRestores)}`,
      );

      // Verify Board event & continuation prompt
      const recoveredEvt = h.boardEvents.find(
        (e) =>
          e.type === 'system.worker_spot_recovered' &&
          e.data?.worker_id === worker.workerId &&
          e.data?.cause === 'spot_unreachable',
      );
      assert.ok(
        recoveredEvt,
        'expected system.worker_spot_recovered event with cause=spot_unreachable',
      );

      const sessionPrompts =
        promptsBySession.get(recovered.acpSessionId!) ?? [];
      assert.ok(
        sessionPrompts.some((p) =>
          p.includes('Your AWS Spot machine was reclaimed and automatically migrated'),
        ),
        'expected continuation prompt after reactive unreachable recovery',
      );
    } finally {
      await h.server.close();
    }
  });

  it('Test 4: guardrails prevent auto-healing On-Demand workers on unreachable, intentionally stopped workers, and enforce the 3/hr rate limit', async () => {
    const h = await buildHarness({ spotMaxAutoHealsPerHour: 3 });
    try {
      // 4a. Non-Spot On-Demand regular worker MUST NOT auto-heal on unreachable
      const onDemandWorker = await h.coordinator.createWorker({
        tenantId: h.tenantId,
        projectId: h.projectId,
        agentProfile: 'claude-code',
        machineSpec: ON_DEMAND_SPEC,
        objective: 'On-demand regular worker',
      });
      const onDemandMachineId = onDemandWorker.machineId!;
      h.machineStatuses.set(onDemandMachineId, 'terminated');
      const spawnsBeforeOnDemandFail = h.spawnedMachines.length;

      await h.coordinator.runCostMeteringTick(Date.now());
      await h.coordinator.runCostMeteringTick(Date.now() + 60_000);
      await h.coordinator.runCostMeteringTick(Date.now() + 120_000);

      const afterOnDemand = h.coordinator.getWorker(
        h.tenantId,
        onDemandWorker.workerId,
      )!;
      assert.equal(
        afterOnDemand.state,
        'unreachable',
        'On-Demand regular worker must remain unreachable and not auto-heal',
      );
      assert.equal(h.spawnedMachines.length, spawnsBeforeOnDemandFail);

      // 4b. Intentionally stopped Spot worker MUST NEVER be revived by a stale webhook
      const stoppedSpot = await h.coordinator.createWorker({
        tenantId: h.tenantId,
        projectId: h.projectId,
        agentProfile: 'claude-code',
        machineSpec: SPOT_SPEC,
        objective: 'User-stopped Spot worker',
      });
      await h.coordinator.stopWorker(h.tenantId, stoppedSpot.workerId, {
        destroyMachine: true,
        reason: 'user_requested',
      });
      const spawnsBeforeStoppedWebhook = h.spawnedMachines.length;

      const stoppedWebhook = await h.coordinator.handleSpotInterruption(
        h.tenantId,
        stoppedSpot.workerId,
        { action: 'terminate', autoHeal: true, waitForHeal: true },
      );
      assert.equal(stoppedWebhook.ok, true);
      assert.equal(stoppedWebhook.auto_heal_scheduled, false);
      assert.equal(
        h.coordinator.getWorker(h.tenantId, stoppedSpot.workerId)?.state,
        'stopped',
      );
      assert.equal(h.spawnedMachines.length, spawnsBeforeStoppedWebhook);

      // 4c. Rate limit: max 3 automatic Spot self-heals per worker per 60 minutes
      const rateLimitedSpot = await h.coordinator.createWorker({
        tenantId: h.tenantId,
        projectId: h.projectId,
        agentProfile: 'claude-code',
        machineSpec: SPOT_SPEC,
        objective: 'Flaky Spot AZ worker',
      });
      const spawnsAfterCreate = h.spawnedMachines.length;

      for (let i = 1; i <= 3; i++) {
        const prevMachine = h.coordinator.getWorker(
          h.tenantId,
          rateLimitedSpot.workerId,
        )!.machineId;
        const healRes = await h.coordinator.handleSpotInterruption(
          h.tenantId,
          rateLimitedSpot.workerId,
          { action: 'terminate', autoHeal: true, waitForHeal: true },
        );
        assert.equal(healRes.auto_heal_scheduled, true, `heal #${i} should succeed`);
        const nextMachine = h.coordinator.getWorker(
          h.tenantId,
          rateLimitedSpot.workerId,
        )!.machineId;
        assert.notEqual(nextMachine, prevMachine, `heal #${i} should spawn a new machine`);
      }
      assert.equal(h.spawnedMachines.length, spawnsAfterCreate + 3);

      // 4th eviction within the same hour MUST be blocked by the 3/hr rate limit!
      const machineAfter3rdHeal = h.coordinator.getWorker(
        h.tenantId,
        rateLimitedSpot.workerId,
      )!.machineId;
      const fourthRes = await h.coordinator.handleSpotInterruption(
        h.tenantId,
        rateLimitedSpot.workerId,
        { action: 'terminate', autoHeal: true, waitForHeal: true },
      );
      assert.equal(
        fourthRes.auto_heal_scheduled,
        false,
        '4th Spot self-heal in 1 hour must be blocked by rate limit',
      );
      assert.equal(
        h.spawnedMachines.length,
        spawnsAfterCreate + 3,
        'no new machine should be spawned after hitting 3/hr rate limit',
      );
      assert.equal(
        h.coordinator.getWorker(h.tenantId, rateLimitedSpot.workerId)?.machineId,
        machineAfter3rdHeal,
      );
    } finally {
      await h.server.close();
    }
  });
});
