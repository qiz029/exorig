import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { GetAuthorizationTokenCommand } from '@aws-sdk/client-ecr';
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
  signHs256Jwt,
} from '../src/coordinator/index.js';
import {
  InMemoryBudgetGate,
  ModalMachineProvider,
  parseEcrImageRegion,
  type MachineProvider,
  type ModalSandboxLike,
  type ModalSdkClientLike,
} from '../src/machines/index.js';
import { InMemoryProjectStore, ProjectService } from '../src/projects/index.js';
import {
  InMemorySnapshotIndexStore,
  type SnapshotIndexStore,
} from '../src/snapshot/index.js';
import {
  InMemoryByokVault,
  InMemoryTenantStore,
  NoopIdentityAdmin,
  TenantService,
} from '../src/tenants/index.js';
import type { MachineHandle, MachineSpec, WorkerRecord } from '../src/types.js';

const JWT_SECRET = 'exorig-wave13-modal-exec-secret-32chars!';

describe('Wave 13 Track B: Modal Private ECR Auth, Sidecar Readiness Wait & Real Worker Bootstrap Loop', () => {
  let sidecarServer: http.Server;
  let sidecarWss: WebSocketServer;
  let sidecarHttpUrl = '';
  let sidecarWsUrl = '';
  let expectedSidecarToken = 'sidecar-ephemeral-token-test-0123456789abcdef';

  const sidecarCalls: Array<{
    path: string;
    auth: string;
    body: Record<string, unknown>;
  }> = [];
  const acpCalls: Array<{ method: string; params: unknown }> = [];
  let healthzFailCount = 0;

  before(async () => {
    sidecarWss = new WebSocketServer({ noServer: true });
    sidecarServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/healthz') {
        if (healthzFailCount > 0) {
          healthzFailCount--;
          res.writeHead(503);
          res.end('starting');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', service: 'exorig-sidecar' }));
        return;
      }

      const auth = String(req.headers.authorization ?? '');
      if (auth !== `Bearer ${expectedSidecarToken}`) {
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

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });

    sidecarServer.on('upgrade', (req, socket, head) => {
      const auth = String(req.headers.authorization ?? '');
      if (auth !== `Bearer ${expectedSidecarToken}`) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      sidecarWss.handleUpgrade(req, socket, head, (ws) => {
        ws.on('message', (raw) => {
          const msg = JSON.parse(raw.toString('utf8')) as JsonRpcMessage;
          if (!isJsonRpcRequest(msg)) return;
          acpCalls.push({ method: msg.method, params: msg.params });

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
                result: { sessionId: 'sess-real-modal-01' },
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
    await new Promise<void>((resolve) => sidecarWss.close(() => resolve()));
    await new Promise<void>((resolve) => sidecarServer.close(() => resolve()));
  });

  it('mints short-lived ECR docker password via GetAuthorizationToken (cached), boots sidecar with ephemeral token, and waits for /healthz 200', async () => {
    assert.equal(
      parseEcrImageRegion(
        '123456789012.dkr.ecr.us-east-2.amazonaws.com/exorig/worker-linux:latest',
      ),
      'us-east-2',
    );
    assert.equal(parseEcrImageRegion('debian:bookworm-slim'), undefined);

    let ecrTokenCalls = 0;
    const secretObjects: Array<Record<string, string>> = [];
    let capturedImageSecret: Record<string, string> | undefined;
    let capturedCommand: string[] | undefined;
    let capturedTimeoutMs: number | undefined;
    let capturedIdleTimeoutMs: number | undefined;

    const fakeModalClient: ModalSdkClientLike = {
      apps: {
        fromName: async (name) => ({ appId: `ap-${name}` }) as never,
      },
      images: {
        fromRegistry: (tag, secret) => {
          capturedImageSecret = (
            secret as unknown as { entries?: Record<string, string> }
          )?.entries;
          return { tag } as never;
        },
      },
      secrets: {
        fromObject: async (entries) => {
          secretObjects.push({ ...entries });
          return { entries } as never;
        },
      },
      sandboxes: {
        create: async (_app, _image, params) => {
          capturedCommand = params?.command;
          capturedTimeoutMs = params?.timeoutMs;
          capturedIdleTimeoutMs = params?.idleTimeoutMs;
          const sb: ModalSandboxLike = {
            sandboxId: 'sb-ecr-boot-001',
            exec: async () => ({
              stdout: { readText: async () => '' },
              stderr: { readText: async () => '' },
              wait: async () => 0,
            }),
            tunnels: async () => ({
              9443: {
                url: sidecarHttpUrl,
                host: '127.0.0.1',
                port: 9443,
              },
            }),
            terminate: async () => undefined,
          };
          return sb;
        },
        fromId: async () => {
          throw new Error('not expected');
        },
      },
    };

    // Simulate 2 initial 503 responses before /healthz returns 200
    healthzFailCount = 2;

    const provider = new ModalMachineProvider({
      budgetGate: new InMemoryBudgetGate(),
      tokenId: 'ak-test-only',
      tokenSecret: 'as-test-only',
      bootSidecar: true,
      healthzPollIntervalMs: 15,
      healthzTimeoutMs: 5_000,
      ecrClientFactory: () =>
        ({
          send: async (cmd: unknown) => {
            if (cmd instanceof GetAuthorizationTokenCommand) {
              ecrTokenCalls++;
              return {
                authorizationData: [
                  {
                    authorizationToken: Buffer.from(
                      'AWS:short-lived-ecr-docker-pwd',
                    ).toString('base64'),
                    expiresAt: new Date(Date.now() + 6 * 3600_000),
                  },
                ],
              };
            }
            return {};
          },
        }) as never,
      clientFactory: () => fakeModalClient,
    });

    const ecrSpec: MachineSpec = {
      os: 'linux',
      compute: 'gpu-l4',
      display: 'headless',
      scratchNvme: false,
      pricing: 'on-demand',
      provider: 'modal',
      imageId:
        '123456789012.dkr.ecr.us-east-2.amazonaws.com/exorig/worker-linux:latest',
      workerId: 'wrk-ecr-1',
      ttlIdleMinutes: 15,
      ttlMaxMinutes: 60,
    };

    const handle = await provider.spawn('tnt-ecr', ecrSpec);

    // 1. ECR auth token fetched once and sent ONLY as REGISTRY_USERNAME/REGISTRY_PASSWORD (zero static AWS keys!)
    assert.equal(ecrTokenCalls, 1);
    assert.deepEqual(capturedImageSecret, {
      REGISTRY_USERNAME: 'AWS',
      REGISTRY_PASSWORD: 'short-lived-ecr-docker-pwd',
    });
    assert.equal(
      Object.keys(capturedImageSecret ?? {}).some((k) =>
        k.startsWith('AWS_'),
      ),
      false,
    );

    // 2. Sidecar command drops privileges to UID 1000 via setpriv when Modal boots as root
    assert.ok(capturedCommand);
    assert.equal(capturedCommand[0], 'sh');
    assert.equal(capturedCommand[1], '-lc');
    assert.ok(
      capturedCommand[2].includes(
        'setpriv --reuid=1000 --regid=1000 --init-groups -- exorig-sidecar serve --port 9443 --workspace /workspace --scratch /scratch',
      ),
    );
    assert.ok(
      capturedCommand[2].includes(
        'export HOME=/home/exorig USER=exorig LOGNAME=exorig',
      ),
    );
    assert.ok(
      capturedCommand[2].includes('command -v setpriv >/dev/null 2>&1'),
    );
    assert.ok(handle.sidecarAuthToken && /^[a-f0-9]{64}$/.test(handle.sidecarAuthToken));
    assert.equal(handle.sidecarHttpUrl, sidecarHttpUrl);
    assert.equal(handle.sidecarWsUrl, sidecarWsUrl);
    assert.equal(healthzFailCount, 0);

    const runtimeSecret = secretObjects.find(
      (s) => s.EXORIG_SIDECAR_TOKEN === handle.sidecarAuthToken,
    );
    assert.ok(runtimeSecret);
    assert.equal(runtimeSecret.EXORIG_WORKER_ID, 'wrk-ecr-1');
    assert.equal(runtimeSecret.EXORIG_TENANT_ID, 'tnt-ecr');

    // 3. Second spawn reuses cached ECR token (no extra GetAuthorizationToken call)
    //    AND guards missing/NaN TTL values so NaN can never reach Modal.
    await provider.spawn('tnt-ecr', {
      ...ecrSpec,
      ttlIdleMinutes: Number.NaN,
      ttlMaxMinutes: undefined as unknown as number,
    });
    assert.equal(ecrTokenCalls, 1);
    assert.equal(Number.isFinite(capturedTimeoutMs), true);
    assert.equal(Number.isFinite(capturedIdleTimeoutMs), true);
    assert.equal(capturedTimeoutMs, 240 * 60_000);
    assert.equal(capturedIdleTimeoutMs, 20 * 60_000);
  });

  it('executes full worker bootstrap (/credentials, /workspace/bootstrap, ACP objective, image_id passthrough, presigned snapshot upload/restore) with zero secret leakage', async () => {
    sidecarCalls.length = 0;
    acpCalls.length = 0;
    healthzFailCount = 0;

    let capturedSpawnSpec: MachineSpec | undefined;
    const liveSidecarMachineProvider: MachineProvider = {
      driverName: 'modal',
      async spawn(tenantId: string, spec: MachineSpec): Promise<MachineHandle> {
        capturedSpawnSpec = { ...spec };
        return {
          machineId: 'sb-live-loop-1',
          tenantId,
          spec: { ...spec },
          status: 'running',
          actualProvider: 'modal',
          actual_provider: 'modal',
          routingReason: 'explicit_modal',
          routing_reason: 'explicit_modal',
          sidecarHttpUrl,
          sidecarWsUrl,
          sidecarAuthToken: expectedSidecarToken,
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
      async start(machineId: string) {
        return {
          machineId,
          tenantId: 'tnt-live',
          spec: capturedSpawnSpec!,
          status: 'running',
          actualProvider: 'modal',
          actual_provider: 'modal',
          sidecarHttpUrl,
          sidecarWsUrl,
          sidecarAuthToken: expectedSidecarToken,
          createdAt: new Date().toISOString(),
        };
      },
      async destroy() {
        return;
      },
    };

    const tenantStore = new InMemoryTenantStore();
    const byokVault = new InMemoryByokVault();
    const tenantService = new TenantService({
      store: tenantStore,
      identityAdmin: new NoopIdentityAdmin(),
      byokVault,
    });
    const projectService = new ProjectService({
      store: new InMemoryProjectStore(),
    });

    const snapshotStore: SnapshotIndexStore = new InMemorySnapshotIndexStore();
    snapshotStore.createUploadUrl = async (t, w, seq) =>
      `https://s3.mock.local/${t}/workers/${w}/snapshots/${seq}/state.tar.zst?sig=put`;
    snapshotStore.createDownloadUrl = async (t, w, seq) =>
      `https://s3.mock.local/${t}/workers/${w}/snapshots/${seq}/state.tar.zst?sig=get`;

    // Seed tenant OAuth subscription credential & multi-repo project (using codex to verify non-default profile forwarding!)
    const tenantClaims = { sub: 'u1', tenantId: 'tnt-live', role: 'admin' };
    const cred = await tenantService.createCredential(tenantClaims, {
      provider: 'openai',
      label: 'Codex Pro Live',
      auth_mode: 'oauth_token',
      secret_value: 'sk-openai-oat01-top-secret-live-token-9988',
    });
    const project = await projectService.createProject('tnt-live', {
      name: 'Core Platform',
      repos: [
        {
          alias: 'app-repo',
          git_url: 'https://github.com/acme/app-repo.git',
          default_branch: 'main',
          mount_path: 'app-repo',
        },
      ],
    });

    const coordinator = new CoordinatorEngine({
      machineProvider: liveSidecarMachineProvider,
      snapshotStore,
      resolveCredentialPayload: (t, agent, cid) =>
        tenantService.resolveCredentialPayloadForWorker(t, agent, cid),
      resolveProjectBootstrap: async (t, pid) => {
        const p = await projectService.getProject(t, pid);
        return {
          repos: p.repos.map((r) => ({
            alias: r.alias,
            clone_url: r.git_url,
            branch: r.default_branch,
            mount_path: `/workspace/${r.mount_path}`,
            auth_token: 'ghs_transient_1hr_git_token',
          })),
          git_user_name: 'ExoRig Agent',
          git_user_email: 'agent@exorig.dev',
        };
      },
    });

    const server = new ControlPlaneServer({
      coordinator,
      jwtVerifier: new Hs256JwtVerifier(JWT_SECRET),
      tenantService,
      projectService,
    });
    const { url } = await server.listen(0);
    const jwt = signHs256Jwt(
      { sub: 'u1', tenant_id: 'tnt-live', role: 'admin' },
      JWT_SECRET,
    );

    try {
      const customImageTag =
        '123456789012.dkr.ecr.us-east-2.amazonaws.com/exorig/packs:env-custom-linux';
      const spawnRes = await fetch(`${url}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-live-1',
          project_id: project.project_id,
          credential_id: cred.credential_id,
          image_id: customImageTag,
          agentProfile: 'codex',
          machineSpec: {
            os: 'linux',
            compute: 'gpu-l4',
            display: 'headless',
            scratch_nvme: true,
            pricing: 'on-demand',
            image_id: '',
            ttl_idle_minutes: 15,
            ttl_max_minutes: 60,
          },
          objective: 'Run full test suite and report summary',
        }),
      });
      assert.equal(spawnRes.status, 201);
      const rawSpawnText = await spawnRes.text();

      // SECURITY: Neither the LLM OAuth token, GitHub token, nor sidecar Bearer token may EVER leak in Worker API response!
      assert.ok(!rawSpawnText.includes('top-secret-live-token'));
      assert.ok(!rawSpawnText.includes('ghs_transient_1hr_git_token'));
      assert.ok(!rawSpawnText.includes(expectedSidecarToken));

      const { worker } = JSON.parse(rawSpawnText) as { worker: WorkerRecord };
      assert.equal(worker.state, 'running');
      assert.equal(capturedSpawnSpec?.imageId, customImageTag);
      assert.equal(capturedSpawnSpec?.scratchNvme, true);
      assert.equal(capturedSpawnSpec?.ttlIdleMinutes, 15);
      assert.equal(capturedSpawnSpec?.ttlMaxMinutes, 60);

      // Verify /credentials called with Bearer token & decrypted secret
      const credCall = sidecarCalls.find((c) => c.path === '/credentials');
      assert.ok(credCall);
      assert.equal(credCall.auth, `Bearer ${expectedSidecarToken}`);
      assert.equal(credCall.body.provider, 'openai');
      assert.equal(credCall.body.auth_mode, 'oauth_subscription');
      assert.equal(
        credCall.body.secret_payload,
        'sk-openai-oat01-top-secret-live-token-9988',
      );

      // Verify /workspace/bootstrap called with Bearer token & transient GitHub token
      const bootCall = sidecarCalls.find(
        (c) => c.path === '/workspace/bootstrap',
      );
      assert.ok(bootCall);
      assert.equal(bootCall.auth, `Bearer ${expectedSidecarToken}`);
      const repos = bootCall.body.repos as Array<{
        alias: string;
        mount_path: string;
        auth_token?: string;
      }>;
      assert.equal(repos[0].alias, 'app-repo');
      assert.equal(repos[0].mount_path, '/workspace/app-repo');
      assert.equal(repos[0].auth_token, 'ghs_transient_1hr_git_token');

      // Verify ACP session/new & session/prompt received profile='codex' and cwd='/workspace/app-repo'
      const newCall = acpCalls.find((c) => c.method === ACP_METHODS.SESSION_NEW);
      assert.equal((newCall?.params as { cwd?: string })?.cwd, '/workspace/app-repo');
      assert.equal((newCall?.params as { profile?: string })?.profile, 'codex');
      const promptCall = acpCalls.find(
        (c) => c.method === ACP_METHODS.SESSION_PROMPT,
      );
      assert.ok(promptCall);
      assert.equal(
        (promptCall.params as { profile?: string })?.profile,
        'codex',
      );

      // Follow-up prompt via HTTP POST /api/v1/workers/:id/prompt also passes profile='codex'
      const followUpRes = await fetch(
        `${url}/api/v1/workers/wrk-live-1/prompt`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${jwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ prompt: 'Summarize diff' }),
        },
      );
      assert.equal(followUpRes.status, 200);
      const followUpPromptCall = acpCalls
        .filter((c) => c.method === ACP_METHODS.SESSION_PROMPT)
        .at(-1);
      assert.equal(
        (followUpPromptCall?.params as { profile?: string })?.profile,
        'codex',
      );

      // Stop worker -> triggers presigned /snapshot/upload
      const stopRes = await fetch(`${url}/api/v1/workers/wrk-live-1/stop`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${jwt}` },
      });
      assert.equal(stopRes.status, 200);
      const uploadCall = sidecarCalls.find(
        (c) => c.path === '/snapshot/upload',
      );
      assert.ok(uploadCall);
      assert.ok(
        String(uploadCall.body.upload_url).includes(
          'tnt-live/workers/wrk-live-1/snapshots/',
        ),
      );

      // Resume worker -> triggers presigned /snapshot/restore AND passes profile='codex' on session/load
      const resumeRes = await fetch(`${url}/api/v1/workers/wrk-live-1/resume`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      });
      assert.equal(resumeRes.status, 200);
      const restoreCall = sidecarCalls.find(
        (c) => c.path === '/snapshot/restore',
      );
      assert.ok(restoreCall);
      assert.ok(
        String(restoreCall.body.download_url).includes(
          'tnt-live/workers/wrk-live-1/snapshots/',
        ),
      );
      const loadCall = acpCalls.find(
        (c) => c.method === ACP_METHODS.SESSION_LOAD,
      );
      assert.ok(loadCall);
      assert.equal(
        (loadCall.params as { profile?: string })?.profile,
        'codex',
      );

      await coordinator.emergencyStopAll('tnt-live');
    } finally {
      await server.close();
    }
  });
});
