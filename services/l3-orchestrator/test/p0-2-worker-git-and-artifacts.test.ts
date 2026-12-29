import assert from 'node:assert/strict';
import crypto from 'node:crypto';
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
import {
  GitHubAppClient,
  GitHubService,
  InMemoryGitHubPatVault,
} from '../src/github/index.js';
import type { MachineProvider } from '../src/machines/index.js';
import { InMemoryProjectStore, ProjectService } from '../src/projects/index.js';
import { InMemorySnapshotIndexStore } from '../src/snapshot/index.js';
import { InMemoryTenantStore } from '../src/tenants/index.js';
import type { MachineHandle, MachineSpec } from '../src/types.js';

const JWT_SECRET = 'exorig-p0-2-worker-git-artifacts-32chars';
const SIDECAR_TOKEN = 'sidecar-p02-token-0123456789abcdef01234';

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

async function readJson<T = Record<string, unknown>>(
  res: Response,
): Promise<T> {
  return (await res.json()) as T;
}

describe('P0-2: Worker-Internal Zero-Leak git-credential (Read-Only Fetch), Branch-Scoped Push & Self-Scoped Artifacts', () => {
  let sidecarServer: http.Server;
  let sidecarWss: WebSocketServer;
  let sidecarHttpUrl = '';
  let sidecarWsUrl = '';

  const credentialsByWorker = new Map<string, Record<string, string>>();
  const pushedBranches: string[] = [];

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
        const branch = String(body.branch ?? '');
        pushedBranches.push(branch);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'pushed',
            branch,
            commit_sha: 'p02deadbeef1234',
            files_changed: 2,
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
            return;
          }
          if (msg.method === ACP_METHODS.SESSION_NEW) {
            ws.send(
              JSON.stringify({
                jsonrpc: JSONRPC_VERSION,
                id: msg.id,
                result: { sessionId: `sess-p02-${++sessSeq}` },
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
      driverName: 'mock-p02',
      async spawn(tenantId, spec): Promise<MachineHandle> {
        return {
          machineId: `sb-p02-${++seq}`,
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

  it('enforces read-only project-mounted git-credential, branch-scoped non-force worker push, and self-scoped artifact list/presign', async () => {
    credentialsByWorker.clear();
    pushedBranches.length = 0;

    const tenantId = 'ten-p02';
    const ownerJwt = signHs256Jwt(
      { sub: 'owner-p02', tenant_id: tenantId, role: 'admin' },
      JWT_SECRET,
    );

    const { privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });

    const mintedRequests: Array<{ url: string; body?: Record<string, unknown> }> = [];
    const appClient = new GitHubAppClient({
      region: 'us-east-2',
      secretId: 'exorig/platform/github-app',
      secretsManagerClient: {
        async send() {
          return {
            SecretString: JSON.stringify({
              app_id: '12345',
              app_slug: 'exorig-test',
              client_id: 'Iv1.test',
              client_secret: 'secret-test',
              private_key_pem: privateKey,
            }),
          };
        },
      } as never,
      fetchFn: async (input, init) => {
        const urlStr = typeof input === 'string' ? input : input.toString();
        const body =
          typeof init?.body === 'string'
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : undefined;
        mintedRequests.push({ url: urlStr, body });
        return new Response(
          JSON.stringify({
            token: 'ghs_readonly_ephemeral_token_1234',
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
          }),
          {
            status: 201,
            headers: { 'content-type': 'application/json' },
          },
        );
      },
    });

    const tenantStore = new InMemoryTenantStore();
    await tenantStore.putGitHubInstallation({
      installation_id: 777,
      tenant_id: tenantId,
      account_login: 'acme',
      account_type: 'Organization',
      repository_selection: 'selected',
      installed_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    const githubService = new GitHubService({
      appClient,
      tenantStore,
      patVault: new InMemoryGitHubPatVault(),
    });

    const projectService = new ProjectService({
      store: new InMemoryProjectStore(),
    });
    const proj = await projectService.createProject(tenantId, {
      name: 'Alpha Repo Project',
    });
    await projectService.addRepo(tenantId, proj.project_id, {
      alias: 'alpha-app',
      git_url: 'https://github.com/acme/alpha-app.git',
      default_branch: 'develop',
      mount_path: '/workspace/alpha-app',
    });

    const coordinator = new CoordinatorEngine({
      machineProvider: createFakeProvider(),
      snapshotStore: new InMemorySnapshotIndexStore(),
      workerStore: new InMemoryWorkerStore(),
      sidecarAuthToken: SIDECAR_TOKEN,
      autoSnapshotIntervalMinutes: 0,
      costMeterIntervalMs: 0,
    });

    const server = new ControlPlaneServer({
      coordinator,
      jwtVerifier: new Hs256JwtVerifier(JWT_SECRET),
      projectService,
      githubService,
    });
    const { url } = await server.listen(0, '127.0.0.1');

    try {
      // Spawn worker A (assigned auto_push_branch) & worker B (no assigned branch)
      const rA = await fetch(`${url}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-a',
          project_id: proj.project_id,
          auto_push_branch: 'exorig/feat-assigned',
          agentProfile: 'claude-code',
          machineSpec: LINUX_SPEC,
          objective: '',
        }),
      });
      assert.equal(rA.status, 201);

      const rB = await fetch(`${url}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-b',
          project_id: proj.project_id,
          agentProfile: 'codex',
          machineSpec: LINUX_SPEC,
          objective: '',
        }),
      });
      assert.equal(rB.status, 201);

      const tokenA = credentialsByWorker.get('wrk-a')!.EXORIG_BOARD_TOKEN;
      const tokenB = credentialsByWorker.get('wrk-b')!.EXORIG_BOARD_TOKEN;

      // 1. Read-only git-credential: own worker + mounted repo + fetch -> 200 with Cache-Control: no-store & contents:read!
      const credOkRes = await fetch(
        `${url}/api/v1/workers/wrk-a/git-credential`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            host: 'github.com',
            path: 'acme/alpha-app.git',
            operation: 'fetch',
          }),
        },
      );
      assert.equal(credOkRes.status, 200);
      assert.equal(credOkRes.headers.get('cache-control'), 'no-store');
      const credOk = await readJson<{
        username: string;
        token: string;
        expires_in_sec: number;
      }>(credOkRes);
      assert.equal(credOk.username, 'x-access-token');
      assert.equal(credOk.token, 'ghs_readonly_ephemeral_token_1234');
      assert.equal(credOk.expires_in_sec, 300);

      // Verify minted GitHub App token requested read-only contents permission scoped to alpha-app!
      assert.equal(mintedRequests.length, 1);
      assert.deepEqual(mintedRequests[0].body, {
        repositories: ['alpha-app'],
        permissions: { contents: 'read' },
      });

      // Non-fetch operation -> 403 read_only_fetch_only
      const credPushRes = await fetch(
        `${url}/api/v1/workers/wrk-a/git-credential`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            repo_url: 'https://github.com/acme/alpha-app.git',
            operation: 'push',
          }),
        },
      );
      assert.equal(credPushRes.status, 403);
      assert.equal(
        (await readJson<{ code: string }>(credPushRes)).code,
        'read_only_fetch_only',
      );

      // Cross-worker git-credential -> 403 forbidden
      const credCrossWorkerRes = await fetch(
        `${url}/api/v1/workers/wrk-b/git-credential`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ operation: 'fetch' }),
        },
      );
      assert.equal(credCrossWorkerRes.status, 403);

      // Unmounted repo -> 403 repo_not_mounted_on_project
      const credCrossRepoRes = await fetch(
        `${url}/api/v1/workers/wrk-a/git-credential`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            repo_url: 'https://github.com/acme/other-private-repo.git',
            operation: 'fetch',
          }),
        },
      );
      assert.equal(credCrossRepoRes.status, 403);
      assert.equal(
        (await readJson<{ code: string }>(credCrossRepoRes)).code,
        'repo_not_mounted_on_project',
      );

      // 2. Worker self-push guardrails
      // Worker A (assigned exorig/feat-assigned): matching branch succeeds (200)
      const pushAssignedOk = await fetch(`${url}/api/v1/workers/wrk-a/push`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokenA}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          branch: 'exorig/feat-assigned',
          create_pr: false,
        }),
      });
      assert.equal(pushAssignedOk.status, 200);
      assert.equal(pushedBranches[0], 'exorig/feat-assigned');

      // Worker A trying a different branch -> 403 branch_not_assigned
      const pushOtherBranch = await fetch(`${url}/api/v1/workers/wrk-a/push`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokenA}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ branch: 'exorig/hijack', create_pr: false }),
      });
      assert.equal(pushOtherBranch.status, 403);
      assert.equal(
        (await readJson<{ code: string }>(pushOtherBranch)).code,
        'branch_not_assigned',
      );

      // Force push & refspec syntax -> 403 force_push_forbidden
      for (const payload of [
        { branch: 'exorig/feat-assigned', force: true },
        { branch: '+exorig/feat-assigned' },
        { branch: 'HEAD:refs/heads/main' },
      ]) {
        const res = await fetch(`${url}/api/v1/workers/wrk-a/push`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
        });
        assert.equal(res.status, 403);
        assert.equal(
          (await readJson<{ code: string }>(res)).code,
          'force_push_forbidden',
        );
      }

      // Cross-worker push -> 403 forbidden
      const pushCrossWorker = await fetch(`${url}/api/v1/workers/wrk-b/push`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokenA}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ branch: 'exorig/wrk-b', create_pr: false }),
      });
      assert.equal(pushCrossWorker.status, 403);

      // Worker B (no assigned branch): feature branch allowed (200), protected branches denied (403)
      const pushBOk = await fetch(`${url}/api/v1/workers/wrk-b/push`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokenB}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ branch: 'exorig/wrk-b-feat', create_pr: false }),
      });
      assert.equal(pushBOk.status, 200);

      for (const badBranch of ['main', 'master', 'release/v1', 'develop']) {
        const res = await fetch(`${url}/api/v1/workers/wrk-b/push`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenB}`,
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

      // 3. Self-scoped artifacts: own worker 200 (presign + list), other worker 403
      const presignOwn = await fetch(
        `${url}/api/v1/workers/wrk-a/artifacts/presign`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            filename: 'output.png',
            content_type: 'image/png',
          }),
        },
      );
      assert.equal(presignOwn.status, 200);

      const listOwn = await fetch(`${url}/api/v1/workers/wrk-a/artifacts`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      assert.equal(listOwn.status, 200);

      const presignOther = await fetch(
        `${url}/api/v1/workers/wrk-b/artifacts/presign`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ filename: 'evil.png' }),
        },
      );
      assert.equal(presignOther.status, 403);

      const listOther = await fetch(`${url}/api/v1/workers/wrk-b/artifacts`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      assert.equal(listOther.status, 403);
    } finally {
      await coordinator.emergencyStopAll(tenantId).catch(() => undefined);
      await server.close();
    }
  });
});
