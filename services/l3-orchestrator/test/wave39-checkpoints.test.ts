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
import { ArtifactError, ArtifactService } from '../src/artifacts/index.js';
import { BoardService, InMemoryBoardStore } from '../src/board/index.js';
import {
  CheckpointError,
  CheckpointService,
  DynamoCheckpointStore,
  InMemoryCheckpointStore,
  checkpointPolicyPk,
  checkpointRecordPk,
  type CheckpointActor,
  type CheckpointListResponse,
  type ProjectCheckpointRecord,
  type PromoteCheckpointShowcaseResult,
} from '../src/checkpoints/index.js';
import {
  ControlPlaneServer,
  CoordinatorEngine,
  Hs256JwtVerifier,
  InMemoryWorkerStore,
  signHs256Jwt,
} from '../src/coordinator/index.js';
import type { MachineProvider } from '../src/machines/index.js';
import { InMemoryProjectStore, ProjectService } from '../src/projects/index.js';
import {
  InMemoryShowcaseStore,
  ShowcaseService,
} from '../src/showcase/index.js';
import { InMemorySnapshotIndexStore } from '../src/snapshot/index.js';
import {
  InMemoryByokVault,
  InMemoryIdentityAdmin,
  InMemoryTenantStore,
  TenantService,
} from '../src/tenants/index.js';
import type { MachineHandle, MachineSpec } from '../src/types.js';

const JWT_SECRET = 'exorig-wave39-checkpoints-secret-32!!!!';
const SIDECAR_TOKEN = 'sidecar-w39-token-0123456789abcdef01234';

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

describe('Wave 39: Project Milestone Checkpoints', () => {
  describe('Unit: Cadence Policy, Cooldown, Tenant Isolation & DynamoCheckpointStore', () => {
    it('enforces default 5h/8h policy, clamps 1..72h, rejects min > target, and enforces owner-only updates', async () => {
      let nowMs = Date.parse('2026-12-29T00:00:00.000Z');
      const svc = new CheckpointService({
        store: new InMemoryCheckpointStore(),
        artifactService: new ArtifactService(),
        nowMs: () => nowMs,
      });

      const owner: CheckpointActor = {
        actor_id: 'user:owner-1',
        role: 'owner',
        tenant_id: 'ten-cp',
      };
      const foreman: CheckpointActor = {
        actor_id: 'worker:fm-1',
        role: 'foreman',
        tenant_id: 'ten-cp',
        project_id: 'proj-1',
        worker_id: 'fm-1',
      };

      // Default policy: 5h min, 8h target
      const def = await svc.getPolicy('ten-cp', 'proj-1');
      assert.equal(def.min_interval_hours, 5);
      assert.equal(def.target_interval_hours, 8);

      // Clamping 1..72h
      const clamped = await svc.updatePolicy(
        'ten-cp',
        'proj-1',
        { min_interval_hours: 0.25, target_interval_hours: 120 },
        owner,
      );
      assert.equal(clamped.min_interval_hours, 1);
      assert.equal(clamped.target_interval_hours, 72);

      // Rejects min > target
      await assert.rejects(
        () =>
          svc.updatePolicy(
            'ten-cp',
            'proj-1',
            { min_interval_hours: 12, target_interval_hours: 6 },
            owner,
          ),
        (err: unknown) =>
          err instanceof CheckpointError &&
          err.statusCode === 400 &&
          err.code === 'invalid_cadence_policy',
      );

      // Foreman cannot update policy
      await assert.rejects(
        () =>
          svc.updatePolicy(
            'ten-cp',
            'proj-1',
            { min_interval_hours: 4, target_interval_hours: 10 },
            foreman,
          ),
        (err: unknown) =>
          err instanceof CheckpointError &&
          err.statusCode === 403 &&
          err.code === 'owner_required',
      );

      // Restore valid custom policy
      nowMs += 60_000;
      const custom = await svc.updatePolicy(
        'ten-cp',
        'proj-1',
        { min_interval_hours: 5, target_interval_hours: 8 },
        owner,
      );
      assert.equal(custom.min_interval_hours, 5);
      assert.equal(custom.target_interval_hours, 8);
    });

    it('enforces cooldown (409 milestone_too_soon), blocks foreman force override, allows owner force override, and enforces tenant-scoped keys', async () => {
      let nowMs = Date.parse('2026-12-29T00:00:00.000Z');
      const artifactService = new ArtifactService();
      const svc = new CheckpointService({
        store: new InMemoryCheckpointStore(),
        artifactService,
        nowMs: () => nowMs,
      });

      const owner: CheckpointActor = {
        actor_id: 'user:owner-1',
        role: 'owner',
        tenant_id: 'ten-a',
      };
      const foreman: CheckpointActor = {
        actor_id: 'worker:fm-a',
        role: 'foreman',
        tenant_id: 'ten-a',
        project_id: 'proj-a',
        worker_id: 'fm-a',
      };
      const regularWorker: CheckpointActor = {
        actor_id: 'worker:w-a',
        role: 'worker',
        tenant_id: 'ten-a',
        project_id: 'proj-a',
        worker_id: 'w-a',
      };

      // Regular worker rejected
      await assert.rejects(
        () =>
          svc.createCheckpoint('ten-a', 'proj-a', regularWorker, {
            title: 'Should fail',
            explanation_md: 'Workers cannot create checkpoints.',
          }),
        (err: unknown) =>
          err instanceof CheckpointError && err.statusCode === 403,
      );

      // Cross-tenant artifact key rejected on both ArtifactService and CheckpointService
      await assert.rejects(
        () => artifactService.presignGetKey('ten-a', 'tenants/ten-b/secret.png'),
        (err: unknown) => err instanceof ArtifactError && err.statusCode === 403,
      );
      await assert.rejects(
        () =>
          artifactService.presignProjectKey(
            'ten-a',
            'tenants/ten-a/../ten-b/escape.png',
          ),
        (err: unknown) => err instanceof ArtifactError && err.statusCode === 403,
      );
      await assert.rejects(
        () =>
          svc.createCheckpoint('ten-a', 'proj-a', foreman, {
            title: 'Bad Artifact',
            explanation_md: 'Attempting cross-tenant bind',
            artifacts: [{ key: 'tenants/other-tenant/projects/p/img.png' }],
          }),
        (err: unknown) =>
          err instanceof CheckpointError &&
          err.statusCode === 403 &&
          err.code === 'invalid_artifact_key',
      );

      // First milestone created by Foreman with mixed artifact kinds
      const cp1 = await svc.createCheckpoint('ten-a', 'proj-a', foreman, {
        title: 'Milestone 1: Combat Prototype',
        explanation_md: '## Summary\nImplemented core combat loop and physics.',
        artifacts: [
          {
            key: 'tenants/ten-a/projects/proj-a/checkpoints/shot.png',
            caption: 'Main arena screenshot',
          },
          {
            key: 'tenants/ten-a/projects/proj-a/checkpoints/turntable.mp4',
          },
          {
            key: 'tenants/ten-a/projects/proj-a/checkpoints/hero.glb',
          },
          {
            key: 'tenants/ten-a/projects/proj-a/checkpoints/perf.md',
          },
          {
            key: 'tenants/ten-a/projects/proj-a/checkpoints/build.bin',
          },
        ],
      });
      assert.equal(cp1.created_by_role, 'foreman');
      assert.equal(cp1.artifacts.length, 5);
      assert.deepEqual(
        cp1.artifacts.map((a) => a.kind),
        ['image', 'video', 'model3d', 'report', 'file'],
      );
      assert.ok(
        cp1.artifacts.every(
          (a) => typeof a.preview_url === 'string' && a.preview_url.includes('op=get'),
        ),
      );

      // Advance 2 hours (< 5h min_interval_hours)
      nowMs += 2 * 3_600_000;

      // Foreman blocked with 409 milestone_too_soon even when passing force: true!
      await assert.rejects(
        () =>
          svc.createCheckpoint('ten-a', 'proj-a', foreman, {
            title: 'Too soon foreman',
            explanation_md: 'Trying to force early',
            force: true,
          }),
        (err: unknown) =>
          err instanceof CheckpointError &&
          err.statusCode === 409 &&
          err.code === 'milestone_too_soon' &&
          err.details?.min_interval_hours === 5 &&
          err.details?.remaining_hours === 3 &&
          typeof err.details?.next_allowed_at === 'string',
      );

      // Owner without force also blocked with 409 milestone_too_soon
      await assert.rejects(
        () =>
          svc.createCheckpoint('ten-a', 'proj-a', owner, {
            title: 'Too soon owner',
            explanation_md: 'No force flag',
          }),
        (err: unknown) =>
          err instanceof CheckpointError &&
          err.statusCode === 409 &&
          err.code === 'milestone_too_soon',
      );

      // Owner WITH force: true succeeds!
      const cp2 = await svc.createCheckpoint('ten-a', 'proj-a', owner, {
        title: 'Emergency Hotfix Milestone',
        explanation_md: 'Forced owner checkpoint for investor demo.',
        force: true,
      });
      assert.equal(cp2.forced, true);
      assert.equal(cp2.window_hours, 2);
      assert.equal(cp2.window_start_at, cp1.created_at);

      // Advance 8 hours -> milestone_due becomes true and Foreman can publish normally
      nowMs += 8 * 3_600_000;
      const listBefore = await svc.listCheckpoints('ten-a', 'proj-a');
      assert.equal(listBefore.hours_since_last, 8);
      assert.equal(listBefore.milestone_due, true);
      assert.equal(listBefore.checkpoints[0].checkpoint_id, cp2.checkpoint_id);

      const cp3 = await svc.createCheckpoint('ten-a', 'proj-a', foreman, {
        title: 'Scheduled 8h Milestone',
        explanation_md: 'Regular cadence checkpoint.',
      });
      assert.equal(cp3.window_hours, 8);
      assert.equal(cp3.forced, undefined);
    });

    it('DynamoCheckpointStore uses single-table PK pattern and strips transient preview_url before writes', async () => {
      const items = new Map<string, Record<string, unknown>>();
      const mockDocClient = {
        async send(cmd: {
          constructor: { name: string };
          input: Record<string, unknown>;
        }) {
          const op = cmd.constructor.name;
          if (op === 'PutCommand') {
            const item = structuredClone(
              cmd.input.Item as Record<string, unknown>,
            );
            items.set(String(item.tenant_id), item);
            return {};
          }
          if (op === 'GetCommand') {
            const key = (cmd.input.Key as Record<string, unknown>).tenant_id;
            const found = items.get(String(key));
            return { Item: found ? structuredClone(found) : undefined };
          }
          if (op === 'ScanCommand') {
            const vals = (cmd.input.ExpressionAttributeValues ?? {}) as Record<
              string,
              unknown
            >;
            const matched = Array.from(items.values()).filter(
              (it) =>
                it.item_type === vals[':type'] &&
                it.owner_tenant_id === vals[':tid'] &&
                it.project_id === vals[':pid'],
            );
            return { Items: structuredClone(matched) };
          }
          if (op === 'DeleteCommand') {
            const key = String(
              (cmd.input.Key as Record<string, unknown>).tenant_id,
            );
            const prev = items.get(key);
            items.delete(key);
            return { Attributes: prev };
          }
          throw new Error(`Unexpected Dynamo command: ${op}`);
        },
      };

      const store = new DynamoCheckpointStore({
        tableName: 'exorig-tenants-test',
        region: 'us-east-2',
        docClient: mockDocClient as never,
      });

      await store.putPolicy({
        tenant_id: 'ten-ddb',
        project_id: 'proj-ddb',
        min_interval_hours: 4,
        target_interval_hours: 10,
        updated_at: '2026-12-29T01:00:00.000Z',
        updated_by: 'user:admin',
      });

      const rawPolicy = items.get(checkpointPolicyPk('ten-ddb', 'proj-ddb'));
      assert.ok(rawPolicy);
      assert.equal(rawPolicy.tenant_id, 'CHECKPOINT_POLICY#ten-ddb#proj-ddb');
      assert.equal(rawPolicy.owner_tenant_id, 'ten-ddb');
      assert.equal(rawPolicy.item_type, 'checkpoint_policy');

      const loadedPolicy = await store.getPolicy('ten-ddb', 'proj-ddb');
      assert.equal(loadedPolicy?.min_interval_hours, 4);
      assert.equal(loadedPolicy?.target_interval_hours, 10);

      await store.putCheckpoint({
        checkpoint_id: 'cp_ddb1',
        tenant_id: 'ten-ddb',
        project_id: 'proj-ddb',
        title: 'DDB Milestone',
        explanation_md: 'Persisted to single table',
        task_ids: ['tsk-1'],
        artifacts: [
          {
            artifact_id: 'art_1',
            key: 'tenants/ten-ddb/projects/proj-ddb/checkpoints/frame.png',
            filename: 'frame.png',
            kind: 'image',
            content_type: 'image/png',
            preview_url: 'https://transient-should-be-stripped.example/get',
            attached_at: '2026-12-29T01:00:00.000Z',
          },
        ],
        window_start_at: '2026-12-28T20:00:00.000Z',
        window_end_at: '2026-12-29T01:00:00.000Z',
        window_hours: 5,
        created_by: 'worker:fm-ddb',
        created_by_role: 'foreman',
        created_at: '2026-12-29T01:00:00.000Z',
        updated_at: '2026-12-29T01:00:00.000Z',
      });

      const rawCp = items.get(
        checkpointRecordPk('ten-ddb', 'proj-ddb', 'cp_ddb1'),
      );
      assert.ok(rawCp);
      assert.equal(rawCp.tenant_id, 'CHECKPOINT#ten-ddb#proj-ddb#cp_ddb1');
      assert.equal(rawCp.owner_tenant_id, 'ten-ddb');
      assert.equal(rawCp.item_type, 'project_checkpoint');
      const storedArts = rawCp.artifacts as Array<Record<string, unknown>>;
      assert.equal(storedArts[0].preview_url, undefined);

      const listed = await store.listCheckpoints('ten-ddb', 'proj-ddb');
      assert.equal(listed.length, 1);
      assert.equal(listed[0].checkpoint_id, 'cp_ddb1');

      const deleted = await store.deleteCheckpoint(
        'ten-ddb',
        'proj-ddb',
        'cp_ddb1',
      );
      assert.equal(deleted, true);
      assert.equal(
        await store.getCheckpoint('ten-ddb', 'proj-ddb', 'cp_ddb1'),
        undefined,
      );
    });
  });

  describe('HTTP Integration: RBAC, Presign, Attach, Showcase Promotion & Milestone-Due Foreman Wakeup', () => {
    let sidecarServer: http.Server;
    let sidecarWss: WebSocketServer;
    let sidecarHttpUrl = '';
    let sidecarWsUrl = '';
    const credentialsByWorker = new Map<string, Record<string, string>>();
    const promptsBySession = new Map<string, string[]>();
    const sessionToWorker = new Map<string, string>();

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
              const sid = `sess-w39-${++sessSeq}`;
              promptsBySession.set(sid, []);
              ws.send(
                JSON.stringify({
                  jsonrpc: JSONRPC_VERSION,
                  id: msg.id,
                  result: { sessionId: sid },
                }),
              );
            } else if (msg.method === ACP_METHODS.SESSION_PROMPT) {
              const params = (msg.params ?? {}) as {
                sessionId?: string;
                prompt?: Array<{ text?: string }>;
              };
              const sid = params.sessionId ?? '';
              const text = (params.prompt ?? [])
                .map((p) => p.text ?? '')
                .join('\n');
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

    it('covers full HTTP lifecycle: RBAC, presign, attach, auto-enrichment, showcase draft promotion, delete, compat route, and milestone-due Foreman wakeup', async () => {
      credentialsByWorker.clear();
      promptsBySession.clear();
      sessionToWorker.clear();
      let machineSeq = 0;

      const machineProvider: MachineProvider = {
        driverName: 'mock-w39',
        async spawn(tenantId, spec): Promise<MachineHandle> {
          return {
            machineId: `mach-w39-${++machineSeq}`,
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
            url: 'https://dcv.local',
            expiresAt: new Date().toISOString(),
          };
        },
        async stop() {},
        async destroy() {},
      };

      const tenantId = 'ten-w39';
      const tenantStore = new InMemoryTenantStore();
      await tenantStore.putTenant({
        tenant_id: tenantId,
        name: 'Milestone Studio',
        status: 'active',
        owner_sub: 'owner-w39',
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
      const projA = await projectService.createProject(tenantId, {
        name: 'Alpha Game',
      });
      const projB = await projectService.createProject(tenantId, {
        name: 'Beta Game',
      });

      const artifactService = new ArtifactService();
      const boardService = new BoardService({ store: new InMemoryBoardStore() });
      const showcaseService = new ShowcaseService({
        store: new InMemoryShowcaseStore(),
        listTenants: () => tenantService.listTenants(),
        getTenant: (tid) => tenantService.getTenantRecordById(tid),
      });

      let clockMs = Date.now() + 50;
      const checkpointService = new CheckpointService({
        store: new InMemoryCheckpointStore(),
        artifactService,
        nowMs: () => clockMs,
      });

      const coordinator = new CoordinatorEngine({
        machineProvider,
        snapshotStore: new InMemorySnapshotIndexStore(),
        workerStore: new InMemoryWorkerStore(),
        sidecarAuthToken: SIDECAR_TOKEN,
        autoSnapshotIntervalMinutes: 0,
        costMeterIntervalMs: 0,
        foremanWakeupDebounceMs: 25,
      });

      const server = new ControlPlaneServer({
        coordinator,
        jwtVerifier: new Hs256JwtVerifier(JWT_SECRET),
        tenantService,
        projectService,
        artifactService,
        boardService,
        checkpointService,
        showcaseService,
      });
      const { url } = await server.listen(0, '127.0.0.1');

      const ownerJwt = signHs256Jwt(
        {
          sub: 'owner-w39',
          email: 'owner@milestonestudio.dev',
          tenant_id: tenantId,
          role: 'admin',
        },
        JWT_SECRET,
      );

      try {
        // Spawn a Foreman and a regular Worker bound to projA
        const spawnBound = async (workerId: string, role?: 'foreman') => {
          const res = await fetch(`${url}/api/v1/workers`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${ownerJwt}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              workerId,
              projectId: projA.project_id,
              ...(role ? { role } : {}),
              agentProfile: 'codex',
              machineSpec: LINUX_SPEC,
              objective: 'Work on Alpha Game',
            }),
          });
          const rawText = await res.text();
          assert.equal(res.status, 201, rawText);
          const data = JSON.parse(rawText) as {
            worker: { sessionId?: string };
          };
          if (data.worker.sessionId) {
            sessionToWorker.set(data.worker.sessionId, workerId);
          }
          const env = credentialsByWorker.get(workerId);
          assert.ok(env?.EXORIG_BOARD_TOKEN, `missing board token for ${workerId}`);
          return {
            token: env.EXORIG_BOARD_TOKEN,
            sessionId: data.worker.sessionId ?? '',
          };
        };

        const foreman = await spawnBound('fm-w39', 'foreman');
        const worker = await spawnBound('w-w39');

        // Create and approve a Board task on projA so checkpoint auto-enrichment picks it up
        const ownerBoardActor = {
          actorId: 'user:owner-w39',
          actorRole: 'owner' as const,
          tenantId,
        };
        const createdTask = await boardService.createTask(
          ownerBoardActor,
          projA.project_id,
          { title: 'Build lighting pipeline' },
        );
        const claimed = await boardService.claimTask(
          {
            actorId: 'worker:w-w39',
            actorRole: 'worker',
            tenantId,
            boundProjectId: projA.project_id,
            workerId: 'w-w39',
          },
          projA.project_id,
          createdTask.task.task_id,
        );
        await boardService.submitTask(
          {
            actorId: 'worker:w-w39',
            actorRole: 'worker',
            tenantId,
            boundProjectId: projA.project_id,
            workerId: 'w-w39',
          },
          projA.project_id,
          createdTask.task.task_id,
          {
            lease_token: claimed.lease_token,
            summary: 'Implemented volumetric lighting',
          },
        );
        await boardService.reviewTask(
          ownerBoardActor,
          projA.project_id,
          createdTask.task.task_id,
          { decision: 'approved', note: 'Looks crisp' },
        );

        // 1. Regular worker gets 403 on all checkpoint routes
        for (const [method, endpoint] of [
          ['GET', `/api/v1/projects/${projA.project_id}/checkpoints`],
          ['POST', `/api/v1/projects/${projA.project_id}/checkpoints`],
          ['POST', `/api/v1/projects/${projA.project_id}/checkpoints/presign`],
          ['PATCH', `/api/v1/projects/${projA.project_id}/checkpoints/policy`],
        ] as const) {
          const r = await fetch(`${url}${endpoint}`, {
            method,
            headers: {
              Authorization: `Bearer ${worker.token}`,
              'Content-Type': 'application/json',
            },
            ...(method !== 'GET' ? { body: JSON.stringify({}) } : {}),
          });
          assert.equal(r.status, 403, `worker should be rejected on ${method} ${endpoint}`);
        }

        // 2. Foreman gets 403 when trying to access projB checkpoints
        const wrongProjRes = await fetch(
          `${url}/api/v1/projects/${projB.project_id}/checkpoints`,
          {
            headers: { Authorization: `Bearer ${foreman.token}` },
          },
        );
        assert.equal(wrongProjRes.status, 403);

        // 3. Foreman presigns a checkpoint upload URL for projA
        const presignRes = await fetch(
          `${url}/api/v1/projects/${projA.project_id}/checkpoints/presign`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${foreman.token}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              filename: 'lighting-pass.png',
              content_type: 'image/png',
            }),
          },
        );
        assert.equal(presignRes.status, 200);
        const presigned = (await presignRes.json()) as {
          key: string;
          kind: string;
          upload_url: string;
        };
        assert.ok(
          presigned.key.startsWith(
            `tenants/${tenantId}/projects/${projA.project_id}/checkpoints/`,
          ),
        );
        assert.equal(presigned.kind, 'image');
        assert.ok(presigned.upload_url.includes('op=put'));

        // 4. Foreman creates milestone checkpoint (auto-enriched with board round & approved task)
        const createRes = await fetch(
          `${url}/api/v1/projects/${projA.project_id}/checkpoints`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${foreman.token}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              title: 'Lighting Milestone v1',
              summary: 'Completed volumetric pass',
              explanation_md:
                '## Lighting Milestone v1\nVolumetric fog and shadows verified.',
              artifacts: [
                {
                  key: presigned.key,
                  caption: 'Lighting comparison render',
                },
                {
                  key: `tenants/${tenantId}/projects/${projA.project_id}/checkpoints/report.md`,
                  caption: 'Benchmark report',
                },
              ],
            }),
          },
        );
        const createText = await createRes.text();
        assert.equal(createRes.status, 201, createText);
        const createdBody = JSON.parse(createText) as {
          checkpoint: ProjectCheckpointRecord;
          policy: { min_interval_hours: number; target_interval_hours: number };
        };
        const cp1 = createdBody.checkpoint;
        assert.equal(createdBody.policy.min_interval_hours, 5);
        assert.equal(createdBody.policy.target_interval_hours, 8);
        assert.equal(cp1.round, 1);
        assert.equal(cp1.author_role, 'foreman');
        assert.ok(cp1.task_ids.includes(createdTask.task.task_id));
        assert.equal(cp1.artifacts.length, 2);
        assert.ok(cp1.artifacts[0].preview_url);

        // 4b. Immediate second POST returns 409 milestone_too_soon with structured cadence metadata
        const tooSoonRes = await fetch(
          `${url}/api/v1/projects/${projA.project_id}/checkpoints`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${foreman.token}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              title: 'Too soon via HTTP',
              explanation_md: 'Should be rejected by 5h cooldown',
              force: true,
            }),
          },
        );
        assert.equal(tooSoonRes.status, 409);
        const tooSoonBody = (await tooSoonRes.json()) as {
          error: string;
          code: string;
          min_interval_hours: number;
          remaining_hours: number;
          next_allowed_at: string;
        };
        assert.equal(tooSoonBody.error, 'milestone_too_soon');
        assert.equal(tooSoonBody.code, 'milestone_too_soon');
        assert.equal(tooSoonBody.min_interval_hours, 5);
        assert.ok(tooSoonBody.remaining_hours > 0);
        assert.ok(typeof tooSoonBody.next_allowed_at === 'string');

        // 5. Foreman attaches an extra 3D model artifact to existing milestone
        const attachRes = await fetch(
          `${url}/api/v1/projects/${projA.project_id}/checkpoints/${cp1.checkpoint_id}/artifacts`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${foreman.token}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              artifacts: [
                {
                  key: `tenants/${tenantId}/projects/${projA.project_id}/checkpoints/lantern.glb`,
                  caption: 'Hero lantern mesh',
                },
              ],
            }),
          },
        );
        const attachText = await attachRes.text();
        assert.equal(attachRes.status, 200, attachText);
        const attached = JSON.parse(attachText) as {
          checkpoint: ProjectCheckpointRecord;
        };
        assert.equal(attached.checkpoint.artifacts.length, 3);
        assert.equal(attached.checkpoint.artifacts[2].kind, 'model3d');

        // 6. Cross-tenant attach rejected with 403
        const badAttachRes = await fetch(
          `${url}/api/v1/projects/${projA.project_id}/checkpoints/${cp1.checkpoint_id}/artifacts`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${foreman.token}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              artifacts: [{ key: 'tenants/other-ten/projects/p/leak.png' }],
            }),
          },
        );
        assert.equal(badAttachRes.status, 403);

        // 7. Foreman cannot PATCH policy (owner-only) or DELETE checkpoint (owner-only)
        const fmPolicyRes = await fetch(
          `${url}/api/v1/projects/${projA.project_id}/checkpoints/policy`,
          {
            method: 'PATCH',
            headers: {
              Authorization: `Bearer ${foreman.token}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              min_interval_hours: 4,
              target_interval_hours: 6,
            }),
          },
        );
        assert.equal(fmPolicyRes.status, 403);

        const fmDelRes = await fetch(
          `${url}/api/v1/projects/${projA.project_id}/checkpoints/${cp1.checkpoint_id}`,
          {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${foreman.token}` },
          },
        );
        assert.equal(fmDelRes.status, 403);

        // 8. Owner updates cadence policy (4h min, 6h target)
        const ownerPolicyRes = await fetch(
          `${url}/api/v1/projects/${projA.project_id}/checkpoints/policy`,
          {
            method: 'PATCH',
            headers: {
              Authorization: `Bearer ${ownerJwt}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              min_interval_hours: 4,
              target_interval_hours: 6,
            }),
          },
        );
        assert.equal(ownerPolicyRes.status, 200);

        // 9. Graceful compat GET /api/v1/checkpoints?project_id=...
        const compatRes = await fetch(
          `${url}/api/v1/checkpoints?project_id=${encodeURIComponent(projA.project_id)}`,
          { headers: { Authorization: `Bearer ${ownerJwt}` } },
        );
        assert.equal(compatRes.status, 200);
        const compatData = (await compatRes.json()) as CheckpointListResponse;
        assert.equal(compatData.checkpoints.length, 1);
        assert.equal(compatData.policy.min_interval_hours, 4);
        assert.equal(compatData.policy.target_interval_hours, 6);

        // 10. Promote milestone to Showcase draft (creates draft post + stages image & model3d, skips report)
        const promoteRes = await fetch(
          `${url}/api/v1/projects/${projA.project_id}/checkpoints/${cp1.checkpoint_id}/promote-showcase`,
          {
            method: 'POST',
            headers: { Authorization: `Bearer ${foreman.token}` },
          },
        );
        const promoteText = await promoteRes.text();
        assert.equal(promoteRes.status, 201, promoteText);
        const promoted = JSON.parse(
          promoteText,
        ) as PromoteCheckpointShowcaseResult;
        assert.equal(promoted.post.status, 'draft');
        assert.equal(promoted.post.title, cp1.title);
        assert.equal(promoted.post.body_markdown, cp1.explanation_md);
        // 2 media staged (1 image + 1 model3d); report.md skipped!
        assert.equal(promoted.staged_media_count, 2);
        assert.equal(
          promoted.checkpoint.promoted_showcase_post_id,
          promoted.post.post_id,
        );

        // Verify showcase media are strictly 'draft' and NOT exposed publicly even when project showcase is published
        await showcaseService.upsertProjectShowcase(tenantId, projA.project_id, {
          published: true,
          slug: 'alpha-game',
          title: 'Alpha Game',
        });
        const ownerShowcase = await showcaseService.getProjectShowcase(
          tenantId,
          projA.project_id,
        );
        assert.equal(ownerShowcase?.media.length, 2);
        assert.ok(ownerShowcase?.media.every((m) => m.status === 'draft'));
        assert.ok(ownerShowcase?.posts?.every((p) => p.status === 'draft'));

        const profile = await showcaseService.getOrCreateProfileForTenant(
          tenantId,
          'owner@milestonestudio.dev',
        );
        const pubProj = await showcaseService.getPublicProject(
          profile.handle,
          'alpha-game',
        );
        assert.equal(pubProj.project.media.length, 0);
        assert.equal(pubProj.project.posts.length, 0);

        // 11. Milestone-due sweep & Foreman wakeup (deduplicated per window!)
        // Advance 7 hours (>= 6h target), but NO approved tasks since cp1 yet -> should NOT remind
        const cp1CreatedMs = Date.parse(cp1.created_at);
        const sweepNoTasks = await coordinator.runMilestoneDueSweep(
          cp1CreatedMs + 7 * 3_600_000,
        );
        assert.deepEqual(sweepNoTasks, []);

        // Wait briefly so real wall-clock is strictly after cp1.created_at, then approve a new task
        await new Promise((r) => setTimeout(r, 80));
        const t2 = await boardService.createTask(
          ownerBoardActor,
          projA.project_id,
          { title: 'Add boss arena audio' },
        );
        const c2 = await boardService.claimTask(
          {
            actorId: 'worker:w-w39',
            actorRole: 'worker',
            tenantId,
            boundProjectId: projA.project_id,
            workerId: 'w-w39',
          },
          projA.project_id,
          t2.task.task_id,
        );
        await boardService.submitTask(
          {
            actorId: 'worker:w-w39',
            actorRole: 'worker',
            tenantId,
            boundProjectId: projA.project_id,
            workerId: 'w-w39',
          },
          projA.project_id,
          t2.task.task_id,
          { lease_token: c2.lease_token, summary: 'Audio cues wired' },
        );
        await boardService.reviewTask(
          ownerBoardActor,
          projA.project_id,
          t2.task.task_id,
          { decision: 'approved', note: 'Approved' },
        );

        // Before 6h target -> no reminder
        const sweepTooEarly = await coordinator.runMilestoneDueSweep(
          cp1CreatedMs + 3 * 3_600_000,
        );
        assert.deepEqual(sweepTooEarly, []);

        // After 6h target -> emits system.milestone_due ONCE and wakes Cloud Foreman!
        const sweepDue = await coordinator.runMilestoneDueSweep(
          cp1CreatedMs + 6.5 * 3_600_000,
        );
        assert.deepEqual(sweepDue, [projA.project_id]);

        // Second sweep in same window -> deduplicated, NO spam!
        const sweepDedup = await coordinator.runMilestoneDueSweep(
          cp1CreatedMs + 7 * 3_600_000,
        );
        assert.deepEqual(sweepDedup, []);

        // Verify Board received exactly ONE system.milestone_due event
        const events = await boardService.readEvents(
          ownerBoardActor,
          projA.project_id,
        );
        const dueEvents = events.events.filter(
          (e) => e.type === 'system.milestone_due',
        );
        assert.equal(dueEvents.length, 1);
        assert.equal(dueEvents[0].data?.approved_task_count, 1);

        // Wait briefly for debounced Foreman wakeup prompt to be delivered over ACP
        await new Promise((r) => setTimeout(r, 120));
        const foremanSessionId = coordinator.getWorker(
          tenantId,
          'fm-w39',
        )?.acpSessionId;
        assert.ok(foremanSessionId, 'expected active foreman acpSessionId');
        const foremanPrompts = promptsBySession.get(foremanSessionId) ?? [];
        assert.ok(
          foremanPrompts.some((p) => p.includes('system.milestone_due')),
          `Expected Cloud Foreman wakeup prompt with system.milestone_due, got: ${JSON.stringify(foremanPrompts)}`,
        );

        // 12. Owner can delete a checkpoint
        const delRes = await fetch(
          `${url}/api/v1/projects/${projA.project_id}/checkpoints/${cp1.checkpoint_id}`,
          {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${ownerJwt}` },
          },
        );
        assert.equal(delRes.status, 200);
        const delBody = (await delRes.json()) as {
          deleted: boolean;
          checkpoint_id: string;
        };
        assert.equal(delBody.deleted, true);
        assert.equal(delBody.checkpoint_id, cp1.checkpoint_id);
      } finally {
        await server.close();
      }
    });
  });
});
