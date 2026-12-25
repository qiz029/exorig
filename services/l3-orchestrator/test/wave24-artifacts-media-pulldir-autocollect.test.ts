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
  ArtifactService,
  inferArtifactContentType,
  inferContentType,
} from '../src/artifacts/index.js';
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
  WorkerLogsResponse,
  WorkerRecord,
} from '../src/types.js';

const JWT_SECRET = 'exorig-wave24-artifacts-secret-32chars!';
const SIDECAR_TOKEN = 'sidecar-w24-artifacts-token-0123456789abcd';

const DEFAULT_SPEC: MachineSpec = {
  os: 'linux',
  compute: 'cpu-small',
  display: 'headless',
  scratchNvme: false,
  pricing: 'on-demand',
  imageId: '',
  ttlIdleMinutes: 20,
  ttlMaxMinutes: 60,
};

describe('Wave 24 Track B: Rich Artifact MIME Types, Directory Pull & Auto-Collect', () => {
  let sidecarServer: http.Server;
  let sidecarWss: WebSocketServer;
  let sidecarHttpUrl = '';
  let sidecarWsUrl = '';

  const listDirCalls: Array<Record<string, unknown>> = [];
  const uploadCalls: Array<Record<string, unknown>> = [];
  let mockListDirFiles: Array<{
    path: string;
    filename: string;
    size_bytes: number;
    content_type?: string;
  }> = [];
  let listDirShouldFail404 = false;
  let failUploadForPath = '';

  before(async () => {
    sidecarWss = new WebSocketServer({ noServer: true });
    sidecarServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/healthz') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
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

      if (req.method === 'POST' && url.pathname === '/artifacts/list-dir') {
        listDirCalls.push(body);
        if (listDirShouldFail404) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'directory not found' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            dir: String(body.dir ?? ''),
            files: mockListDirFiles,
          }),
        );
        return;
      }

      if (req.method === 'POST' && url.pathname === '/artifacts/upload') {
        uploadCalls.push(body);
        const targetPath = String(body.path ?? '');
        if (failUploadForPath && targetPath === failUploadForPath) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'simulated upload failure' }));
          return;
        }
        const matched = mockListDirFiles.find((f) => f.path === targetPath);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'uploaded',
            path: targetPath,
            size_bytes: matched?.size_bytes ?? 1024,
            content_type:
              String(body.content_type ?? '') ||
              matched?.content_type ||
              'application/octet-stream',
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
          } else if (msg.method === ACP_METHODS.SESSION_NEW) {
            ws.send(
              JSON.stringify({
                jsonrpc: JSONRPC_VERSION,
                id: msg.id,
                result: { sessionId: 'sess-w24-01' },
              }),
            );
          } else if (msg.method === ACP_METHODS.SESSION_LOAD) {
            ws.send(
              JSON.stringify({
                jsonrpc: JSONRPC_VERSION,
                id: msg.id,
                result: { sessionId: 'sess-w24-01' },
              }),
            );
          } else if (msg.method === ACP_METHODS.SESSION_PROMPT) {
            const params = (msg.params ?? {}) as {
              prompt?: Array<{ text?: string }>;
            };
            const text = (params.prompt ?? [])
              .map((p) => p.text ?? '')
              .join('\n');
            if (text.includes('FAIL_TURN')) {
              ws.send(
                JSON.stringify({
                  jsonrpc: JSONRPC_VERSION,
                  id: msg.id,
                  result: { stopReason: 'error', exitCode: 1 },
                }),
              );
              return;
            }
            ws.send(
              JSON.stringify({
                jsonrpc: JSONRPC_VERSION,
                id: msg.id,
                result: { stopReason: 'end_turn', exitCode: 0 },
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
    for (const c of sidecarWss.clients) c.terminate();
    await new Promise<void>((resolve) => sidecarWss.close(() => resolve()));
    await new Promise<void>((resolve) => sidecarServer.close(() => resolve()));
  });

  async function buildHarness() {
    let seq = 0;
    const provider: MachineProvider = {
      driverName: 'modal',
      async spawn(tenantId: string, spec: MachineSpec): Promise<MachineHandle> {
        seq++;
        return {
          machineId: `sb-w24-${seq}`,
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
      async stop() {},
      async destroy() {},
    };

    const workerStore = new InMemoryWorkerStore();
    const artifactService = new ArtifactService();
    const coordinator = new CoordinatorEngine({
      machineProvider: provider,
      snapshotStore: new InMemorySnapshotIndexStore(),
      workerStore,
      artifactService,
    });
    const server = new ControlPlaneServer({
      coordinator,
      jwtVerifier: new Hs256JwtVerifier(JWT_SECRET),
      artifactService,
    });
    const { url } = await server.listen(0);
    const jwtA = signHs256Jwt(
      { sub: 'u-a', tenant_id: 'tnt-w24-a', role: 'admin' },
      JWT_SECRET,
    );
    const jwtB = signHs256Jwt(
      { sub: 'u-b', tenant_id: 'tnt-w24-b', role: 'admin' },
      JWT_SECRET,
    );
    return { url, jwtA, jwtB, workerStore, artifactService, coordinator, server };
  }

  it('infers rich media MIME types (.glb, .gltf, .mp4, .webm, .mov, images, json, text)', () => {
    assert.equal(inferArtifactContentType('mesh.glb'), 'model/gltf-binary');
    assert.equal(inferContentType('scene.GLTF'), 'model/gltf+json');
    assert.equal(inferArtifactContentType('capture.mp4'), 'video/mp4');
    assert.equal(inferArtifactContentType('clip.webm'), 'video/webm');
    assert.equal(inferArtifactContentType('preview.mov'), 'video/quicktime');
    assert.equal(inferArtifactContentType('shot.png'), 'image/png');
    assert.equal(inferArtifactContentType('photo.jpg'), 'image/jpeg');
    assert.equal(inferArtifactContentType('photo.jpeg'), 'image/jpeg');
    assert.equal(inferArtifactContentType('banner.webp'), 'image/webp');
    assert.equal(inferArtifactContentType('anim.gif'), 'image/gif');
    assert.equal(inferArtifactContentType('report.json'), 'application/json');
    assert.equal(
      inferArtifactContentType('notes.txt'),
      'text/plain; charset=utf-8',
    );
    assert.equal(
      inferArtifactContentType('readme.md'),
      'text/markdown; charset=utf-8',
    );
    assert.equal(
      inferArtifactContentType('metrics.csv'),
      'text/csv; charset=utf-8',
    );
  });

  it('supports POST /api/v1/workers/:id/artifacts/pull-dir with tenant isolation, traversal rejection, MIME preservation, and partial error resilience', async () => {
    listDirCalls.length = 0;
    uploadCalls.length = 0;
    listDirShouldFail404 = false;
    failUploadForPath = '/workspace/out/broken.png';
    mockListDirFiles = [
      {
        path: '/workspace/out/model.glb',
        filename: 'model.glb',
        size_bytes: 54321,
        content_type: 'model/gltf-binary',
      },
      {
        path: '/workspace/out/capture.mp4',
        filename: 'capture.mp4',
        size_bytes: 123456,
        content_type: 'video/mp4',
      },
      {
        path: '/workspace/out/broken.png',
        filename: 'broken.png',
        size_bytes: 512,
        content_type: 'image/png',
      },
      {
        path: '/workspace/out/qa-report.json',
        filename: 'qa-report.json',
        size_bytes: 768,
        content_type: 'application/json',
      },
    ];

    const h = await buildHarness();
    try {
      const spawnRes = await fetch(`${h.url}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${h.jwtA}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-w24-pulldir',
          agentProfile: 'claude-code',
          machineSpec: DEFAULT_SPEC,
          objective: '',
        }),
      });
      assert.equal(spawnRes.status, 201);

      // Cross-tenant isolation -> 404
      const crossRes = await fetch(
        `${h.url}/api/v1/workers/wrk-w24-pulldir/artifacts/pull-dir`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${h.jwtB}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ dir: '/workspace/out' }),
        },
      );
      assert.equal(crossRes.status, 404);

      // Traversal rejected -> 400
      const badDirRes = await fetch(
        `${h.url}/api/v1/workers/wrk-w24-pulldir/artifacts/pull-dir`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${h.jwtA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ dir: '/workspace/../etc' }),
        },
      );
      assert.equal(badDirRes.status, 400);

      // Happy path + partial error
      const pullRes = await fetch(
        `${h.url}/api/v1/workers/wrk-w24-pulldir/artifacts/pull-dir`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${h.jwtA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            dir: '/workspace/out',
            extensions: ['.glb', '.mp4', '.png', '.json'],
            max_files: 25,
          }),
        },
      );
      assert.equal(pullRes.status, 200);
      const data = (await pullRes.json()) as {
        worker_id: string;
        dir: string;
        uploaded: Array<{
          key: string;
          filename: string;
          size_bytes: number;
          content_type: string;
          preview_url: string;
        }>;
        errors: Array<{ path?: string; filename?: string; error: string }>;
      };

      assert.equal(data.worker_id, 'wrk-w24-pulldir');
      assert.equal(data.dir, '/workspace/out');
      assert.equal(data.uploaded.length, 3);
      assert.equal(data.errors.length, 1);
      assert.equal(data.errors[0].path, '/workspace/out/broken.png');

      assert.equal(listDirCalls.length, 1);
      assert.equal(listDirCalls[0].dir, '/workspace/out');
      assert.equal(listDirCalls[0].max_files, 25);

      const glb = data.uploaded.find((u) => u.filename === 'model.glb');
      const mp4 = data.uploaded.find((u) => u.filename === 'capture.mp4');
      assert.equal(glb?.content_type, 'model/gltf-binary');
      assert.equal(glb?.size_bytes, 54321);
      assert.ok(glb?.preview_url.includes('model.glb'));
      assert.equal(mp4?.content_type, 'video/mp4');
      assert.equal(mp4?.size_bytes, 123456);

      // Listed via GET /api/v1/workers/:id/artifacts
      const listRes = await fetch(
        `${h.url}/api/v1/workers/wrk-w24-pulldir/artifacts`,
        { headers: { Authorization: `Bearer ${h.jwtA}` } },
      );
      assert.equal(listRes.status, 200);
      const listed = (await listRes.json()) as {
        artifacts: Array<{ filename: string; content_type: string }>;
      };
      assert.ok(
        listed.artifacts.some(
          (a) => a.filename === 'model.glb' && a.content_type === 'model/gltf-binary',
        ),
      );
      assert.ok(
        listed.artifacts.some(
          (a) => a.filename === 'capture.mp4' && a.content_type === 'video/mp4',
        ),
      );
    } finally {
      failUploadForPath = '';
      await h.server.close();
    }
  });

  it('auto-collects artifacts after successful turns when auto_collect_artifacts_dir is set, never fails when dir is missing, and skips error turns', async () => {
    listDirCalls.length = 0;
    uploadCalls.length = 0;
    failUploadForPath = '';
    listDirShouldFail404 = true; // Dir doesn't exist yet on Turn 1!
    mockListDirFiles = [
      {
        path: '/workspace/qa-out/turntable.mp4',
        filename: 'turntable.mp4',
        size_bytes: 98765,
        content_type: 'video/mp4',
      },
      {
        path: '/workspace/qa-out/preview.glb',
        filename: 'preview.glb',
        size_bytes: 43210,
        content_type: 'model/gltf-binary',
      },
    ];

    const h = await buildHarness();
    try {
      // 1. Spawn with auto_collect_artifacts_dir while folder doesn't exist yet -> MUST NOT fail boot/turn!
      const spawnRes = await fetch(`${h.url}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${h.jwtA}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-w24-autocollect',
          agentProfile: 'claude-code',
          auto_collect_artifacts_dir: '/workspace/qa-out',
          machineSpec: DEFAULT_SPEC,
          objective: 'Turn 1 before qa-out exists',
        }),
      });
      assert.equal(spawnRes.status, 201);
      const { worker } = (await spawnRes.json()) as { worker: WorkerRecord };
      assert.equal(worker.state, 'running');
      assert.equal(worker.auto_collect_artifacts_dir, '/workspace/qa-out');
      assert.equal(listDirCalls.length, 1);
      assert.equal(uploadCalls.length, 0);

      // Persisted in WorkerStore
      const stored = await h.workerStore.getWorker(
        'tnt-w24-a',
        'wrk-w24-autocollect',
      );
      assert.equal(
        stored?.record.auto_collect_artifacts_dir,
        '/workspace/qa-out',
      );

      // 2. Turn 2 succeeds and folder now exists -> auto-collects 2 artifacts and logs count!
      listDirShouldFail404 = false;
      const promptRes = await fetch(
        `${h.url}/api/v1/workers/wrk-w24-autocollect/prompt`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${h.jwtA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ prompt: 'Render QA media into qa-out' }),
        },
      );
      assert.equal(promptRes.status, 200);
      assert.equal(listDirCalls.length, 2);
      assert.equal(uploadCalls.length, 2);

      const logsRes = await fetch(
        `${h.url}/api/v1/workers/wrk-w24-autocollect/logs`,
        { headers: { Authorization: `Bearer ${h.jwtA}` } },
      );
      const logsData = (await logsRes.json()) as WorkerLogsResponse;
      assert.ok(
        logsData.entries.some((e) =>
          e.message.includes('Auto-collected 2 artifact(s) from /workspace/qa-out'),
        ),
        'should log auto-collected artifact count',
      );

      // 3. Turn 3 ends in error -> auto-collect MUST BE SKIPPED!
      const errPromptRes = await fetch(
        `${h.url}/api/v1/workers/wrk-w24-autocollect/prompt`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${h.jwtA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ prompt: 'FAIL_TURN do not collect' }),
        },
      );
      assert.equal(errPromptRes.status, 200);
      assert.equal(listDirCalls.length, 2, 'must skip auto-collect on error turn');

      // 4. Stop & resume with updated auto_collect_artifacts_dir
      await fetch(`${h.url}/api/v1/workers/wrk-w24-autocollect/stop`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${h.jwtA}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      });
      const resumeRes = await fetch(
        `${h.url}/api/v1/workers/wrk-w24-autocollect/resume`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${h.jwtA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            auto_collect_artifacts_dir: '/scratch/renders',
          }),
        },
      );
      assert.equal(resumeRes.status, 200);
      const { worker: resumed } = (await resumeRes.json()) as {
        worker: WorkerRecord;
      };
      assert.equal(resumed.auto_collect_artifacts_dir, '/scratch/renders');
    } finally {
      listDirShouldFail404 = false;
      await h.server.close();
    }
  });
});
