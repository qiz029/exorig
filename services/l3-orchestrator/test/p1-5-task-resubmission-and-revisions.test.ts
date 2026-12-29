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
  type PublicBoardTask,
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
import type { MachineHandle, MachineSpec } from '../src/types.js';

const JWT_SECRET = 'exorig-p1-5-resubmission-revisions-32!';
const SIDECAR_TOKEN = 'sidecar-p15-token-0123456789abcdef01234';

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

describe('P1-5: Task Resubmission History, Revision-Pinned Approval & Direct Resume After Rejection', () => {
  let sidecarServer: http.Server;
  let sidecarWss: WebSocketServer;
  let sidecarHttpUrl = '';
  let sidecarWsUrl = '';

  const credentialsByWorker = new Map<string, Record<string, string>>();
  const promptsBySession = new Map<string, string[]>();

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
                result: { sessionId: `sess-p15-${sessSeq}` },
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

  it('tracks full submission history, wakes Foreman on resubmission, enforces revision/commit-pinned approval, rejects finalized/unauthorized submits, and supports direct resume after rejection', async () => {
    credentialsByWorker.clear();
    promptsBySession.clear();

    let machineSeq = 0;
    const machineProvider: MachineProvider = {
      driverName: 'mock-p15',
      async spawn(tenantId, spec): Promise<MachineHandle> {
        machineSeq += 1;
        return {
          machineId: `mach-p15-${machineSeq}`,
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
      async stop() {},
      async destroy() {},
    };

    const projectService = new ProjectService({
      store: new InMemoryProjectStore(),
    });
    const proj = await projectService.createProject('tnt-p15', {
      name: 'P1-5 Board Revisions Project',
    });
    const projectId = proj.project_id;
    const boardService = new BoardService({ store: new InMemoryBoardStore() });

    const coordinator = new CoordinatorEngine({
      machineProvider,
      snapshotStore: new InMemorySnapshotIndexStore(),
      workerStore: new InMemoryWorkerStore(),
      boardService,
      sidecarAuthToken: SIDECAR_TOKEN,
      autoSnapshotIntervalMinutes: 0,
      costMeterIntervalMs: 0,
      foremanWakeupDebounceMs: 25,
    });

    const server = new ControlPlaneServer({
      coordinator,
      projectService,
      boardService,
      jwtVerifier: new Hs256JwtVerifier(JWT_SECRET),
    });
    const { url: apiBase } = await server.listen(0, '127.0.0.1');
    const ownerJwt = signHs256Jwt(
      { sub: 'owner-p15', tenant_id: 'tnt-p15', role: 'admin' },
      JWT_SECRET,
    );

    try {
      // Spawn Cloud Foreman + Worker A + Worker B in projectId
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
            ...(role ? { role } : {}),
            agentProfile: 'claude-code',
            machineSpec: LINUX_SPEC,
            objective: '',
          }),
        });
        assert.equal(res.status, 201);
        const env = credentialsByWorker.get(workerId);
        assert.ok(env?.EXORIG_BOARD_TOKEN, `expected board token for ${workerId}`);
        return env.EXORIG_BOARD_TOKEN;
      };

      const foremanToken = await spawnWorker('wrk-p15-foreman', 'foreman');
      const workerAToken = await spawnWorker('wrk-p15-a');
      const workerBToken = await spawnWorker('wrk-p15-b');

      const foremanWorker = coordinator.getWorker('tnt-p15', 'wrk-p15-foreman');
      const foremanSessionId = foremanWorker?.acpSessionId ?? 'sess-p15-1';

      // Create Task 1 (for resubmission + revision-pinned approval)
      const create1 = await fetch(
        `${apiBase}/api/v1/projects/${projectId}/board/tasks`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${foremanToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            title: 'Implement core pipeline',
            description: 'Deliver feature with full tests',
          }),
        },
      );
      assert.equal(create1.status, 201);
      const { task: t1 } = (await create1.json()) as { task: PublicBoardTask };

      // (a) Worker A claims and submits rev 1 with lease_token
      const claim1 = await fetch(
        `${apiBase}/api/v1/projects/${projectId}/board/tasks/${t1.task_id}/claim`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${workerAToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({}),
        },
      );
      assert.equal(claim1.status, 200);
      const { lease_token: lease1 } = (await claim1.json()) as {
        lease_token: string;
      };

      const submit1 = await fetch(
        `${apiBase}/api/v1/projects/${projectId}/board/tasks/${t1.task_id}/submit`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${workerAToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            lease_token: lease1,
            summary: 'Initial draft implementation',
            branch: 'feat/p15-task1',
            commit: 'aaa1111',
          }),
        },
      );
      assert.equal(submit1.status, 200);
      const s1Body = (await submit1.json()) as {
        task: PublicBoardTask;
        event: BoardEvent;
      };
      assert.equal(s1Body.task.status, 'submitted');
      assert.equal(s1Body.task.latest_revision, 1);
      assert.equal(s1Body.task.submitted_by, 'wrk-p15-a');
      assert.equal(s1Body.task.submission_history?.length, 1);
      assert.equal(s1Body.task.submission_history?.[0].revision, 1);
      assert.equal(s1Body.task.submission_history?.[0].commit, 'aaa1111');
      assert.equal(s1Body.event.data?.revision, 1);
      assert.equal(s1Body.event.data?.resubmission, false);

      // Wait for initial Foreman wakeup on rev 1
      await waitFor(
        () => (promptsBySession.get(foremanSessionId)?.length ?? 0) >= 1,
      );
      const wakeupsAfterRev1 =
        promptsBySession.get(foremanSessionId)?.length ?? 0;

      // (b) Original worker A resubmits while status=submitted WITHOUT lease_token -> rev 2 + Foreman wakeup
      const submit2 = await fetch(
        `${apiBase}/api/v1/projects/${projectId}/board/tasks/${t1.task_id}/submit`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${workerAToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            summary: 'Fixed edge cases and added regression tests',
            branch: 'feat/p15-task1',
            commit: 'bbb2222',
          }),
        },
      );
      assert.equal(submit2.status, 200);
      const s2Body = (await submit2.json()) as {
        task: PublicBoardTask;
        event: BoardEvent;
      };
      assert.equal(s2Body.task.status, 'submitted');
      assert.equal(s2Body.task.latest_revision, 2);
      assert.equal(s2Body.task.submitted_by, 'wrk-p15-a');
      assert.equal(s2Body.task.commit, 'bbb2222');
      assert.equal(s2Body.task.submission_history?.length, 2);
      assert.equal(s2Body.task.submission_history?.[0].revision, 1);
      assert.equal(s2Body.task.submission_history?.[0].commit, 'aaa1111');
      assert.equal(s2Body.task.submission_history?.[1].revision, 2);
      assert.equal(s2Body.task.submission_history?.[1].commit, 'bbb2222');
      assert.equal(s2Body.event.data?.revision, 2);
      assert.equal(s2Body.event.data?.resubmission, true);

      // Resubmission must trigger a new Foreman wakeup!
      await waitFor(
        () =>
          (promptsBySession.get(foremanSessionId)?.length ?? 0) >
          wakeupsAfterRev1,
      );

      // (c) Different worker B trying to resubmit rev 2 -> 403 not_original_submitter
      const unauthorizedSubmit = await fetch(
        `${apiBase}/api/v1/projects/${projectId}/board/tasks/${t1.task_id}/submit`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${workerBToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            summary: 'Hijacked resubmission',
            commit: 'evil999',
          }),
        },
      );
      assert.equal(unauthorizedSubmit.status, 403);
      const unauthJson = (await unauthorizedSubmit.json()) as { code: string };
      assert.equal(unauthJson.code, 'not_original_submitter');

      // (d) Foreman trying to approve stale revision: 1 -> 409 revision_mismatch
      const staleApprove = await fetch(
        `${apiBase}/api/v1/projects/${projectId}/board/tasks/${t1.task_id}/review`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${foremanToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            decision: 'approved',
            revision: 1,
            note: 'Approving stale rev 1',
          }),
        },
      );
      assert.equal(staleApprove.status, 409);
      const staleJson = (await staleApprove.json()) as {
        code: string;
        expected_revision: number;
        latest_revision: number;
      };
      assert.equal(staleJson.code, 'revision_mismatch');
      assert.equal(staleJson.expected_revision, 1);
      assert.equal(staleJson.latest_revision, 2);

      // Wrong commit pin on rev 2 also fails with 409 revision_mismatch
      const wrongCommitApprove = await fetch(
        `${apiBase}/api/v1/projects/${projectId}/board/tasks/${t1.task_id}/review`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${foremanToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            decision: 'approved',
            revision: 2,
            commit: 'aaa1111',
          }),
        },
      );
      assert.equal(wrongCommitApprove.status, 409);
      const wrongCommitJson = (await wrongCommitApprove.json()) as {
        code: string;
      };
      assert.equal(wrongCommitJson.code, 'revision_mismatch');

      // (e) Foreman approves revision: 2 + matching commit: 'bbb2222' -> records approved_revision & approved_commit
      const approveRev2 = await fetch(
        `${apiBase}/api/v1/projects/${projectId}/board/tasks/${t1.task_id}/review`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${foremanToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            decision: 'approved',
            revision: 2,
            commit: 'bbb2222',
            note: 'LGTM on rev 2',
          }),
        },
      );
      assert.equal(approveRev2.status, 200);
      const approvedBody = (await approveRev2.json()) as {
        task: PublicBoardTask;
        event: BoardEvent;
      };
      assert.equal(approvedBody.task.status, 'approved');
      assert.equal(approvedBody.task.approved_revision, 2);
      assert.equal(approvedBody.task.approved_commit, 'bbb2222');
      assert.equal(approvedBody.event.data?.approved_revision, 2);
      assert.equal(approvedBody.event.data?.approved_commit, 'bbb2222');

      // (f) Submitting after approved -> 409 task_already_finalized
      const afterApproved = await fetch(
        `${apiBase}/api/v1/projects/${projectId}/board/tasks/${t1.task_id}/submit`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${workerAToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            summary: 'Late follow-up on approved task',
            commit: 'ccc3333',
          }),
        },
      );
      assert.equal(afterApproved.status, 409);
      const finalizedJson = (await afterApproved.json()) as { code: string };
      assert.equal(finalizedJson.code, 'task_already_finalized');

      // (g) Rejection flows: both reopen=false (status='rejected') AND reopen=true (status='open' + review_decision='rejected')
      const create2 = await fetch(
        `${apiBase}/api/v1/projects/${projectId}/board/tasks`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${foremanToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            title: 'Implement rejection recovery flow',
          }),
        },
      );
      assert.equal(create2.status, 201);
      const { task: t2 } = (await create2.json()) as { task: PublicBoardTask };

      // Worker A claims & submits rev 1
      const c2 = await fetch(
        `${apiBase}/api/v1/projects/${projectId}/board/tasks/${t2.task_id}/claim`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${workerAToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({}),
        },
      );
      const { lease_token: lease2 } = (await c2.json()) as {
        lease_token: string;
      };
      const t2Sub1 = await fetch(
        `${apiBase}/api/v1/projects/${projectId}/board/tasks/${t2.task_id}/submit`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${workerAToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            lease_token: lease2,
            summary: 'Attempt 1',
            branch: 'feat/p15-task2',
            commit: 'r1sha',
          }),
        },
      );
      assert.equal(t2Sub1.status, 200);

      // g1. Foreman rejects with reopen: false -> status='rejected', preserves submitted_by & history, records rejected_revision=1
      const rejNoReopen = await fetch(
        `${apiBase}/api/v1/projects/${projectId}/board/tasks/${t2.task_id}/review`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${foremanToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            decision: 'rejected',
            reopen: false,
            note: 'Missing null guard',
          }),
        },
      );
      assert.equal(rejNoReopen.status, 200);
      const rej1Body = (await rejNoReopen.json()) as {
        task: PublicBoardTask;
        event: BoardEvent;
      };
      assert.equal(rej1Body.task.status, 'rejected');
      assert.equal(rej1Body.task.submitted_by, 'wrk-p15-a');
      assert.equal(rej1Body.task.latest_revision, 1);
      assert.equal(rej1Body.task.submission_history?.length, 1);
      assert.equal(rej1Body.event.data?.rejected_revision, 1);

      // Worker B cannot directly resubmit OR claim a rejected (reopen: false) task -> 403
      const bDirectResub = await fetch(
        `${apiBase}/api/v1/projects/${projectId}/board/tasks/${t2.task_id}/submit`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${workerBToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ summary: 'Unauthorized fix' }),
        },
      );
      assert.equal(bDirectResub.status, 403);
      const bClaimRej = await fetch(
        `${apiBase}/api/v1/projects/${projectId}/board/tasks/${t2.task_id}/claim`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${workerBToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({}),
        },
      );
      assert.equal(bClaimRej.status, 403);

      // Original worker A directly resubmits rev 2 WITHOUT re-claiming or lease_token!
      const t2Sub2 = await fetch(
        `${apiBase}/api/v1/projects/${projectId}/board/tasks/${t2.task_id}/submit`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${workerAToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            summary: 'Attempt 2: added null guard',
            commit: 'r2sha',
          }),
        },
      );
      assert.equal(t2Sub2.status, 200);
      const t2s2 = (await t2Sub2.json()) as { task: PublicBoardTask };
      assert.equal(t2s2.task.status, 'submitted');
      assert.equal(t2s2.task.latest_revision, 2);
      assert.equal(t2s2.task.submission_history?.length, 2);

      // g2. Foreman rejects rev 2 with reopen: false again -> Worker A RE-CLAIMS rejected task & submits rev 3 with new lease!
      const rejAgain = await fetch(
        `${apiBase}/api/v1/projects/${projectId}/board/tasks/${t2.task_id}/review`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${foremanToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            decision: 'rejected',
            reopen: false,
            note: 'Also add unit test',
          }),
        },
      );
      assert.equal(rejAgain.status, 200);

      const reclaimRejected = await fetch(
        `${apiBase}/api/v1/projects/${projectId}/board/tasks/${t2.task_id}/claim`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${workerAToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({}),
        },
      );
      assert.equal(reclaimRejected.status, 200);
      const { lease_token: lease3, task: reclaimedTask } =
        (await reclaimRejected.json()) as {
          lease_token: string;
          task: PublicBoardTask;
        };
      assert.equal(reclaimedTask.status, 'claimed');
      assert.equal(reclaimedTask.latest_revision, 2);
      assert.equal(reclaimedTask.submission_history?.length, 2);

      const t2Sub3 = await fetch(
        `${apiBase}/api/v1/projects/${projectId}/board/tasks/${t2.task_id}/submit`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${workerAToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            lease_token: lease3,
            summary: 'Attempt 3: added unit test',
            commit: 'r3sha',
          }),
        },
      );
      assert.equal(t2Sub3.status, 200);
      const t2s3 = (await t2Sub3.json()) as { task: PublicBoardTask };
      assert.equal(t2s3.task.latest_revision, 3);
      assert.equal(t2s3.task.submission_history?.length, 3);

      // g3. Foreman rejects rev 3 with reopen: true (status='open', owner_worker_id cleared, submitted_by & history preserved!)
      const rejReopen = await fetch(
        `${apiBase}/api/v1/projects/${projectId}/board/tasks/${t2.task_id}/review`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${foremanToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            decision: 'rejected',
            reopen: true,
            note: 'Fix lint warning',
          }),
        },
      );
      assert.equal(rejReopen.status, 200);
      const rej3Body = (await rejReopen.json()) as {
        task: PublicBoardTask;
        event: BoardEvent;
      };
      assert.equal(rej3Body.task.status, 'open');
      assert.equal(rej3Body.task.review_decision, 'rejected');
      assert.equal(rej3Body.task.owner_worker_id, undefined);
      assert.equal(rej3Body.task.submitted_by, 'wrk-p15-a');
      assert.equal(rej3Body.task.latest_revision, 3);
      assert.equal(rej3Body.task.submission_history?.length, 3);
      assert.equal(rej3Body.event.data?.rejected_revision, 3);

      // Worker A can directly resubmit rev 4 even after reopen: true (without re-claiming), preserving all 4 revisions!
      const t2Sub4 = await fetch(
        `${apiBase}/api/v1/projects/${projectId}/board/tasks/${t2.task_id}/submit`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${workerAToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            summary: 'Attempt 4: lint clean',
            commit: 'r4sha',
          }),
        },
      );
      assert.equal(t2Sub4.status, 200);
      const t2s4 = (await t2Sub4.json()) as { task: PublicBoardTask };
      assert.equal(t2s4.task.status, 'submitted');
      assert.equal(t2s4.task.latest_revision, 4);
      assert.equal(t2s4.task.submission_history?.length, 4);
      assert.deepEqual(
        t2s4.task.submission_history?.map((s) => [s.revision, s.commit]),
        [
          [1, 'r1sha'],
          [2, 'r2sha'],
          [3, 'r3sha'],
          [4, 'r4sha'],
        ],
      );

      // Foreman approves pinned revision 4 + commit r4sha -> approved_revision=4, approved_commit='r4sha'
      const approveFinal = await fetch(
        `${apiBase}/api/v1/projects/${projectId}/board/tasks/${t2.task_id}/review`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${foremanToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            decision: 'approved',
            expected_revision: 4,
            expected_commit: 'r4sha',
            note: 'Verified rev 4',
          }),
        },
      );
      assert.equal(approveFinal.status, 200);
      const finalBody = (await approveFinal.json()) as {
        task: PublicBoardTask;
      };
      assert.equal(finalBody.task.status, 'approved');
      assert.equal(finalBody.task.approved_revision, 4);
      assert.equal(finalBody.task.approved_commit, 'r4sha');
      assert.equal(finalBody.task.submission_history?.length, 4);
    } finally {
      await coordinator.emergencyStopAll('tnt-p15').catch(() => undefined);
      await server.close();
    }
  });
});
