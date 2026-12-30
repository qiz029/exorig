import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { ListObjectsV2Command } from '@aws-sdk/client-s3';
import { WebSocketServer } from 'ws';
import {
  ACP_METHODS,
  JSONRPC_VERSION,
  isJsonRpcRequest,
  type JsonRpcMessage,
} from '../src/acp/protocol.js';
import {
  ArtifactService,
  sanitizeArtifactFilename,
} from '../src/artifacts/index.js';
import {
  ControlPlaneServer,
  CoordinatorEngine,
  Hs256JwtVerifier,
  InMemoryWorkerStore,
  signHs256Jwt,
} from '../src/coordinator/index.js';
import type { MachineProvider } from '../src/machines/index.js';
import {
  DynamoDbProjectStore,
  InMemoryProjectStore,
  ProjectService,
} from '../src/projects/index.js';
import { InMemorySnapshotIndexStore } from '../src/snapshot/index.js';
import {
  InMemoryByokVault,
  InMemoryTenantStore,
  NoopIdentityAdmin,
  TenantService,
} from '../src/tenants/index.js';
import type { MachineHandle, MachineSpec, WorkerRecord } from '../src/types.js';

const JWT_SECRET = 'exorig-wave17-artifacts-resume-secret-32chars!';
const SIDECAR_TOKEN = 'sidecar-w17-token-0123456789abcdef0123456789';

describe('Wave 17 Track A: Project Default Image, Async Resume, Per-Worker Telemetry & S3 Artifacts', () => {
  let sidecarServer: http.Server;
  let sidecarWss: WebSocketServer;
  let sidecarHttpUrl = '';
  let sidecarWsUrl = '';

  const sidecarCalls: Array<{
    path: string;
    auth: string;
    body: Record<string, unknown>;
  }> = [];

  before(async () => {
    sidecarWss = new WebSocketServer({ noServer: true });
    sidecarServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/healthz') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', service: 'exorig-sidecar' }));
        return;
      }

      const auth = String(req.headers.authorization ?? '');
      if (auth !== `Bearer ${SIDECAR_TOKEN}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }

      const chunks: Buffer[] = [];
      for await (const c of req) {
        chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      }
      const body = JSON.parse(
        Buffer.concat(chunks).toString('utf8') || '{}',
      ) as Record<string, unknown>;
      sidecarCalls.push({ path: url.pathname, auth, body });

      if (url.pathname === '/workspace/push') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'pushed',
            branch: body.branch ?? 'exorig/w17',
            commit_sha: 'abc123def456',
            files_changed: 2,
            remote_url: 'https://github.com/acme/demo-repo.git',
          }),
        );
        return;
      }

      if (url.pathname === '/artifacts/upload') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'uploaded',
            path: body.path,
            size_bytes: 42100,
            content_type: body.content_type || 'image/png',
          }),
        );
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });

    sidecarServer.on('upgrade', (req, socket, head) => {
      const auth = String(req.headers.authorization ?? '');
      if (auth !== `Bearer ${SIDECAR_TOKEN}`) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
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
          } else if (msg.method === ACP_METHODS.SESSION_NEW) {
            ws.send(
              JSON.stringify({
                jsonrpc: JSONRPC_VERSION,
                id: msg.id,
                result: { sessionId: 'sess-w17-01' },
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

  it('persists default_image_id on ProjectRecord (InMemory + DynamoDB) and inherits it automatically on POST /api/v1/workers', async () => {
    // 1. Verify DynamoDbProjectStore round-trips default_image_id cleanly
    const ddbItems = new Map<string, Record<string, unknown>>();
    const ddbProjectStore = new DynamoDbProjectStore({
      tableName: 'exorig-tenants',
      region: 'us-east-2',
      docClient: {
        send: async (cmd: unknown) => {
          if (cmd instanceof PutCommand) {
            const item = cmd.input.Item as Record<string, unknown>;
            ddbItems.set(String(item.tenant_id), structuredClone(item));
            return {};
          }
          if (cmd instanceof GetCommand) {
            const k = cmd.input.Key as Record<string, string>;
            return { Item: structuredClone(ddbItems.get(k.tenant_id)) };
          }
          return {};
        },
      } as never,
    });
    const ddbProjSvc = new ProjectService({ store: ddbProjectStore });
    const ddbCreated = await ddbProjSvc.createProject('tnt-ddb-proj', {
      name: 'Render Pipeline',
      default_image_id:
        '123456789012.dkr.ecr.us-east-2.amazonaws.com/exorig/packs:env-custom-linux',
    });
    const ddbLoaded = await ddbProjSvc.getProject(
      'tnt-ddb-proj',
      ddbCreated.project_id,
    );
    assert.equal(
      ddbLoaded.default_image_id,
      '123456789012.dkr.ecr.us-east-2.amazonaws.com/exorig/packs:env-custom-linux',
    );

    // 2. HTTP project create + PATCH default_image_id + automatic worker inheritance
    const spawnedSpecs: MachineSpec[] = [];
    const mockProvider: MachineProvider = {
      driverName: 'modal',
      async spawn(tenantId: string, spec: MachineSpec): Promise<MachineHandle> {
        spawnedSpecs.push({ ...spec });
        return {
          machineId: `sb-img-${spawnedSpecs.length}`,
          tenantId,
          spec: { ...spec },
          status: 'running',
          actualProvider: 'modal',
          actual_provider: 'modal',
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

    const projectService = new ProjectService({
      store: new InMemoryProjectStore(),
    });
    const coordinator = new CoordinatorEngine({
      machineProvider: mockProvider,
      snapshotStore: new InMemorySnapshotIndexStore(),
    });
    const server = new ControlPlaneServer({
      coordinator,
      jwtVerifier: new Hs256JwtVerifier(JWT_SECRET),
      projectService,
    });
    const { url } = await server.listen(0);
    const jwt = signHs256Jwt(
      { sub: 'u-w17', tenant_id: 'tnt-img', role: 'admin' },
      JWT_SECRET,
    );

    try {
      const createProjRes = await fetch(`${url}/api/v1/projects`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: 'Core Workspace',
          default_image_id: 'registry.example.com/exorig/base:v1',
        }),
      });
      assert.equal(createProjRes.status, 201);
      const { project } = (await createProjRes.json()) as {
        project: { project_id: string; default_image_id?: string };
      };
      assert.equal(
        project.default_image_id,
        'registry.example.com/exorig/base:v1',
      );

      // Update default_image_id via PATCH /api/v1/projects/:id
      const patchRes = await fetch(
        `${url}/api/v1/projects/${project.project_id}`,
        {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${jwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            default_image_id: 'registry.example.com/exorig/custom:v2',
          }),
        },
      );
      assert.equal(patchRes.status, 200);
      const patched = (await patchRes.json()) as {
        project: { default_image_id?: string };
      };
      assert.equal(
        patched.project.default_image_id,
        'registry.example.com/exorig/custom:v2',
      );

      // Spawn worker WITHOUT image_id -> inherits project.default_image_id automatically!
      const w1Res = await fetch(`${url}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-inherit-1',
          project_id: project.project_id,
          agentProfile: 'claude-code',
          machineSpec: {
            os: 'linux',
            compute: 'cpu-small',
            display: 'headless',
            scratchNvme: false,
            pricing: 'on-demand',
            imageId: '',
            ttlIdleMinutes: 20,
            ttlMaxMinutes: 60,
          },
          objective: '',
        }),
      });
      assert.equal(w1Res.status, 201);
      assert.equal(
        spawnedSpecs[0].imageId,
        'registry.example.com/exorig/custom:v2',
      );

      // Spawn worker WITH explicit image_id override -> honors override!
      const w2Res = await fetch(`${url}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-override-1',
          project_id: project.project_id,
          image_id: 'registry.example.com/exorig/oneoff:v9',
          agentProfile: 'claude-code',
          machineSpec: {
            os: 'linux',
            compute: 'cpu-small',
            display: 'headless',
            scratchNvme: false,
            pricing: 'on-demand',
            imageId: '',
            ttlIdleMinutes: 20,
            ttlMaxMinutes: 60,
          },
          objective: '',
        }),
      });
      assert.equal(w2Res.status, 201);
      assert.equal(
        spawnedSpecs[1].imageId,
        'registry.example.com/exorig/oneoff:v9',
      );

      await coordinator.emergencyStopAll('tnt-img');
    } finally {
      await server.close();
    }
  });

  it('supports async 202 resume (booting->running + error handling) and exposes live per-worker telemetry (total_billed_seconds, estimated_cost_usd, last_pushed_branch, last_pr_url)', async () => {
    let releaseResumeSpawn: (() => void) | undefined;
    let shouldHoldNextSpawn = false;
    let shouldFailNextSpawn = false;
    let spawnSeq = 0;

    const provider: MachineProvider = {
      driverName: 'modal',
      async spawn(tenantId: string, spec: MachineSpec): Promise<MachineHandle> {
        spawnSeq++;
        if (shouldFailNextSpawn) {
          shouldFailNextSpawn = false;
          throw new Error('Resume sandbox allocation failed');
        }
        if (shouldHoldNextSpawn) {
          shouldHoldNextSpawn = false;
          await new Promise<void>((resolve) => {
            releaseResumeSpawn = resolve;
          });
        }
        return {
          machineId: `sb-res-${spawnSeq}`,
          tenantId,
          spec: { ...spec },
          status: 'running',
          actualProvider: 'modal',
          actual_provider: 'modal',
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
      tenant_id: 'tnt-res',
      name: 'Resume Workspace',
      budget_usd_monthly: 100,
      spent_usd_current_month: 0,
      max_concurrent_machines: 2,
      status: 'active',
      owner_sub: 'u-res',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    const tenantService = new TenantService({
      store: tenantStore,
      identityAdmin: new NoopIdentityAdmin(),
      byokVault: new InMemoryByokVault(),
    });
    const workerStore = new InMemoryWorkerStore();

    const coordinator = new CoordinatorEngine({
      machineProvider: provider,
      snapshotStore: new InMemorySnapshotIndexStore(),
      workerStore,
      createPullRequest: async () => ({
        pr_number: 88,
        pr_url: 'https://github.com/acme/demo-repo/pull/88',
      }),
      recordUsageUsd: (tid, delta) => tenantService.recordUsageUsd(tid, delta),
    });

    const server = new ControlPlaneServer({
      coordinator,
      jwtVerifier: new Hs256JwtVerifier(JWT_SECRET),
      tenantService,
    });
    const { url } = await server.listen(0);
    const jwt = signHs256Jwt(
      { sub: 'u-res', tenant_id: 'tnt-res', role: 'admin' },
      JWT_SECRET,
    );

    try {
      // Spawn worker synchronously, push branch + PR, verify live telemetry fields!
      const wRes = await fetch(`${url}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-tel-1',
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
          objective: '',
        }),
      });
      assert.equal(wRes.status, 201);

      // Push branch -> populates last_pushed_branch & last_pr_url on WorkerRecord
      const pushRes = await fetch(`${url}/api/v1/workers/wrk-tel-1/push`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ branch: 'feat/w17-telemetry', create_pr: true }),
      });
      assert.equal(pushRes.status, 200);

      // Simulate 10 minutes of metered run time
      await coordinator.runCostMeteringTick(Date.now() + 10 * 60_000);

      const getRes = await fetch(`${url}/api/v1/workers/wrk-tel-1`, {
        headers: { Authorization: `Bearer ${jwt}` },
      });
      const { worker: liveW } = (await getRes.json()) as {
        worker: WorkerRecord;
      };
      assert.equal(liveW.lastPushedBranch, 'feat/w17-telemetry');
      assert.equal(liveW.last_pushed_branch, 'feat/w17-telemetry');
      assert.equal(liveW.lastPrUrl, 'https://github.com/acme/demo-repo/pull/88');
      assert.equal(liveW.last_pr_url, 'https://github.com/acme/demo-repo/pull/88');
      assert.ok((liveW.total_billed_seconds ?? 0) >= 590);
      assert.equal(liveW.totalBilledSeconds, liveW.total_billed_seconds);
      assert.ok((liveW.estimated_cost_usd ?? 0) >= 0.17);
      assert.equal(liveW.estimatedCostUsd, liveW.estimated_cost_usd);

      // Stop worker, then resume with async: true -> 202 booting immediately!
      await fetch(`${url}/api/v1/workers/wrk-tel-1/stop`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${jwt}` },
      });

      shouldHoldNextSpawn = true;
      const resumeRes = await fetch(`${url}/api/v1/workers/wrk-tel-1/resume`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ async: true }),
      });
      assert.equal(resumeRes.status, 202);
      const { worker: bootingW } = (await resumeRes.json()) as {
        worker: WorkerRecord;
      };
      assert.equal(bootingW.state, 'booting');
      assert.equal(bootingW.boot_phase, 'provisioning_machine');

      // Release spawn -> transitions booting -> running!
      releaseResumeSpawn?.();
      let resumedW: WorkerRecord | undefined;
      for (let i = 0; i < 40; i++) {
        const g = await fetch(`${url}/api/v1/workers/wrk-tel-1`, {
          headers: { Authorization: `Bearer ${jwt}` },
        });
        resumedW = ((await g.json()) as { worker: WorkerRecord }).worker;
        if (resumedW.state !== 'booting') break;
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(resumedW?.state, 'running');
      assert.equal(resumedW?.boot_phase, 'ready');

      // Stop again and test async resume error handling -> stopped + error_message
      await fetch(`${url}/api/v1/workers/wrk-tel-1/stop`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${jwt}` },
      });
      shouldFailNextSpawn = true;
      const failResume = await fetch(`${url}/api/v1/workers/wrk-tel-1/resume`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ async: true }),
      });
      assert.equal(failResume.status, 202);
      let failedW: WorkerRecord | undefined;
      for (let i = 0; i < 40; i++) {
        const g = await fetch(`${url}/api/v1/workers/wrk-tel-1`, {
          headers: { Authorization: `Bearer ${jwt}` },
        });
        failedW = ((await g.json()) as { worker: WorkerRecord }).worker;
        if (failedW.state !== 'booting') break;
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(failedW?.state, 'stopped');
      assert.ok(failedW?.error_message?.includes('Resume sandbox allocation failed'));
    } finally {
      await server.close();
    }
  });

  it('handles tenant-scoped artifacts presign, pull via sidecar, newest-first listing, S3 bucket mode, and path traversal rejection', async () => {
    sidecarCalls.length = 0;

    // 1. Direct filename traversal checks
    assert.throws(() => sanitizeArtifactFilename('../secret.png'), /forbidden/i);
    assert.throws(() => sanitizeArtifactFilename('/etc/passwd'), /forbidden/i);
    assert.throws(() => sanitizeArtifactFilename('a/b.png'), /forbidden/i);
    assert.throws(() => sanitizeArtifactFilename('.env'), /forbidden/i);
    assert.throws(() => sanitizeArtifactFilename('bad\0name.png'), /forbidden/i);
    assert.equal(sanitizeArtifactFilename('render_01.png'), 'render_01.png');

    // 2. Verify S3 mode ArtifactService constructs strictly tenant-scoped prefix & sorts newest first
    const s3ArtifactSvc = new ArtifactService({
      bucket: 'exorig-artifacts-test',
      region: 'us-east-2',
      s3Client: {
        send: async (cmd: unknown) => {
          if (cmd instanceof ListObjectsV2Command) {
            assert.equal(
              cmd.input.Prefix,
              'tnt-s3/workers/wrk-s3/artifacts/',
            );
            return {
              Contents: [
                {
                  Key: 'tnt-s3/workers/wrk-s3/artifacts/older.png',
                  Size: 100,
                  LastModified: new Date('2026-12-24T10:00:00Z'),
                },
                {
                  Key: 'tnt-s3/workers/wrk-s3/artifacts/newer.mp4',
                  Size: 9999,
                  LastModified: new Date('2026-12-24T12:00:00Z'),
                },
              ],
            };
          }
          return {};
        },
      } as never,
      presignUrlFn: async (_client, cmd, opts) =>
        `https://s3.signed.local/${encodeURI(String(cmd.input.Key))}?exp=${opts.expiresIn}`,
    });
    const s3List = await s3ArtifactSvc.listArtifacts('tnt-s3', 'wrk-s3');
    assert.equal(s3List.artifacts.length, 2);
    assert.equal(s3List.artifacts[0].filename, 'newer.mp4');
    assert.equal(s3List.artifacts[0].content_type, 'video/mp4');
    assert.ok(s3List.artifacts[0].preview_url.includes('exp=900'));
    assert.equal(s3List.artifacts[1].filename, 'older.png');

    // 3. Full HTTP endpoints: presign, pull via sidecar, list, traversal 400, cross-tenant 404
    const provider: MachineProvider = {
      driverName: 'modal',
      async spawn(tenantId: string, spec: MachineSpec): Promise<MachineHandle> {
        return {
          machineId: 'sb-art-1',
          tenantId,
          spec: { ...spec },
          status: 'running',
          actualProvider: 'modal',
          actual_provider: 'modal',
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

    const coordinator = new CoordinatorEngine({
      machineProvider: provider,
      snapshotStore: new InMemorySnapshotIndexStore(),
    });
    const server = new ControlPlaneServer({
      coordinator,
      jwtVerifier: new Hs256JwtVerifier(JWT_SECRET),
      artifactService: new ArtifactService(),
    });
    const { url } = await server.listen(0);
    const jwtA = signHs256Jwt(
      { sub: 'u-a', tenant_id: 'tnt-art-a', role: 'admin' },
      JWT_SECRET,
    );
    const jwtB = signHs256Jwt(
      { sub: 'u-b', tenant_id: 'tnt-art-b', role: 'admin' },
      JWT_SECRET,
    );

    try {
      await coordinator.createWorker({
        workerId: 'wrk-art-1',
        tenantId: 'tnt-art-a',
        agentProfile: 'claude-code',
        machineSpec: {
          os: 'linux',
          compute: 'cpu-small',
          display: 'headless',
          scratchNvme: false,
          pricing: 'on-demand',
          imageId: '',
          ttlIdleMinutes: 20,
          ttlMaxMinutes: 60,
        },
        objective: '',
      });

      // Presign rejects path traversal with 400
      const badPresign = await fetch(
        `${url}/api/v1/workers/wrk-art-1/artifacts/presign`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${jwtA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ filename: '../escape.png' }),
        },
      );
      assert.equal(badPresign.status, 400);

      // Presign succeeds with tenant-scoped key & 600s TTL
      const goodPresign = await fetch(
        `${url}/api/v1/workers/wrk-art-1/artifacts/presign`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${jwtA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ filename: 'report.txt' }),
        },
      );
      assert.equal(goodPresign.status, 200);
      const presignBody = (await goodPresign.json()) as {
        worker_id: string;
        key: string;
        filename: string;
        content_type: string;
        upload_url: string;
        expires_in_seconds: number;
      };
      assert.equal(
        presignBody.key,
        'tnt-art-a/workers/wrk-art-1/artifacts/report.txt',
      );
      assert.equal(presignBody.expires_in_seconds, 600);
      assert.ok(presignBody.upload_url.includes('report.txt'));

      // Pull rejects path traversal with 400
      const badPull = await fetch(
        `${url}/api/v1/workers/wrk-art-1/artifacts/pull`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${jwtA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ path: '/workspace/../../etc/passwd' }),
        },
      );
      assert.equal(badPull.status, 400);

      // Pull streams file via Bearer-protected sidecar POST /artifacts/upload
      const pullRes = await fetch(
        `${url}/api/v1/workers/wrk-art-1/artifacts/pull`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${jwtA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ path: '/workspace/out/frame_01.png' }),
        },
      );
      assert.equal(pullRes.status, 200);
      const pullBody = (await pullRes.json()) as {
        worker_id: string;
        key: string;
        filename: string;
        size_bytes: number;
        content_type: string;
        preview_url: string;
      };
      assert.equal(pullBody.filename, 'frame_01.png');
      assert.equal(pullBody.size_bytes, 42100);
      assert.equal(pullBody.content_type, 'image/png');
      assert.ok(pullBody.preview_url.includes('frame_01.png'));

      const sidecarUploadCall = sidecarCalls.find(
        (c) => c.path === '/artifacts/upload',
      );
      assert.ok(sidecarUploadCall);
      assert.equal(sidecarUploadCall.auth, `Bearer ${SIDECAR_TOKEN}`);
      assert.equal(sidecarUploadCall.body.path, '/workspace/out/frame_01.png');

      // List returns both artifacts with preview URLs
      const listRes = await fetch(`${url}/api/v1/workers/wrk-art-1/artifacts`, {
        headers: { Authorization: `Bearer ${jwtA}` },
      });
      assert.equal(listRes.status, 200);
      const listBody = (await listRes.json()) as {
        worker_id: string;
        artifacts: Array<{ filename: string; preview_url: string }>;
      };
      assert.equal(listBody.artifacts.length, 2);
      assert.ok(listBody.artifacts.some((a) => a.filename === 'frame_01.png'));

      // Cross-tenant isolation: tenant B gets 404 on tenant A's worker artifacts!
      const crossTenantRes = await fetch(
        `${url}/api/v1/workers/wrk-art-1/artifacts`,
        { headers: { Authorization: `Bearer ${jwtB}` } },
      );
      assert.equal(crossTenantRes.status, 404);

      await coordinator.emergencyStopAll('tnt-art-a');
    } finally {
      await server.close();
    }
  });
});
