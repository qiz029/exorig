import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  ScanCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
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
  DynamoDbWorkerStore,
  Hs256JwtVerifier,
  InMemoryWorkerStore,
  signHs256Jwt,
  toPublicWorkerRecord,
} from '../src/coordinator/index.js';
import {
  GitHubAppClient,
  GitHubService,
  InMemoryGitHubPatVault,
  parseGitHubOwnerRepo,
} from '../src/github/index.js';
import {
  HybridMachineRouter,
  InMemoryBudgetGate,
  MockMachineProvider,
  ModalMachineProvider,
  modalHourlyRateUsd,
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
  DynamoDbTenantStore,
  InMemoryByokVault,
  InMemoryTenantStore,
  NoopIdentityAdmin,
  TenantService,
} from '../src/tenants/index.js';
import type { MachineHandle, MachineSpec, WorkerRecord } from '../src/types.js';

const JWT_SECRET = 'exorig-wave14-hardening-test-secret-32chars!';
const SIDECAR_TOKEN = 'sidecar-w14-ephemeral-token-0123456789abcdef';
const TRANSIENT_GH_TOKEN = 'ghs_wave14_transient_install_token_secret';

describe('Wave 14 Track B: Push+PR, WorkerStore Persistence, Auto-Snapshot, Routing/Fallback & Cost Hard-Stop', () => {
  let sidecarServer: http.Server;
  let sidecarWss: WebSocketServer;
  let sidecarHttpUrl = '';
  let sidecarWsUrl = '';

  const sidecarCalls: Array<{
    path: string;
    auth: string;
    body: Record<string, unknown>;
  }> = [];
  let nextPushResponse: Record<string, unknown> = {
    status: 'pushed',
    branch: 'exorig/wrk-push-1',
    commit_sha: 'a1b2c3d4e5f6',
    files_changed: 3,
    remote_url: 'https://github.com/acme/platform-app.git',
  };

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
        res.end(JSON.stringify(nextPushResponse));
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
                result: { sessionId: 'sess-w14-01' },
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
    for (const client of sidecarWss.clients) {
      client.terminate();
    }
    await new Promise<void>((resolve) => sidecarWss.close(() => resolve()));
    await new Promise<void>((resolve) => sidecarServer.close(() => resolve()));
  });

  function makeLiveSidecarProvider(): MachineProvider {
    let seq = 1;
    const handles = new Map<string, MachineHandle>();
    return {
      driverName: 'modal',
      async spawn(tenantId: string, spec: MachineSpec): Promise<MachineHandle> {
        const machineId = `sb-w14-${seq++}`;
        const h: MachineHandle = {
          machineId,
          tenantId,
          spec: { ...spec },
          status: 'running',
          actualProvider: 'modal',
          actual_provider: 'modal',
          routingReason: 'explicit_modal',
          routing_reason: 'explicit_modal',
          sidecarHttpUrl,
          sidecarWsUrl,
          sidecarAuthToken: SIDECAR_TOKEN,
          createdAt: new Date().toISOString(),
        };
        handles.set(machineId, h);
        return { ...h };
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
      async stop(machineId: string) {
        const h = handles.get(machineId);
        if (h) h.status = 'stopped';
      },
      async start(machineId: string) {
        const h = handles.get(machineId);
        if (!h) throw new Error('missing');
        h.status = 'running';
        return { ...h };
      },
      async destroy(machineId: string) {
        handles.delete(machineId);
      },
    };
  }

  it('pushes worker branch via sidecar /workspace/push, opens real Draft PR via GitHubService, auto-snapshots after initial objective, and leaks zero secrets', async () => {
    sidecarCalls.length = 0;

    // Generate ephemeral RSA keypair for GitHubAppClient in-memory test
    const { privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });

    const prRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fakeGitHubFetch = (async (input: string | URL, init?: RequestInit) => {
      const urlStr = String(input);
      if (urlStr.includes('/access_tokens')) {
        return new Response(
          JSON.stringify({
            token: TRANSIENT_GH_TOKEN,
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
          }),
          { status: 201 },
        );
      }
      if (urlStr.includes('/pulls') && init?.method === 'POST') {
        prRequests.push({
          url: urlStr,
          body: JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>,
        });
        return new Response(
          JSON.stringify({
            number: 42,
            html_url: 'https://github.com/acme/platform-app/pull/42',
            title: '[ExoRig] Implement worker feature',
          }),
          { status: 201 },
        );
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;

    const tenantStore = new InMemoryTenantStore();
    await tenantStore.putGitHubInstallation({
      installation_id: 9001,
      tenant_id: 'tnt-push',
      account_login: 'acme',
      account_type: 'Organization',
      repository_selection: 'all',
      installed_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });

    const githubService = new GitHubService({
      appClient: new GitHubAppClient({
        staticConfig: {
          app_id: '12345',
          app_slug: 'exorig-test-app',
          client_id: 'Iv1.test',
          client_secret: 'secret-test',
          private_key_pem: privateKey,
        },
        fetchFn: fakeGitHubFetch,
      }),
      tenantStore,
      patVault: new InMemoryGitHubPatVault(),
    });

    const projectService = new ProjectService({
      store: new InMemoryProjectStore(),
    });
    const project = await projectService.createProject('tnt-push', {
      name: 'Platform App',
      repos: [
        {
          alias: 'platform-app',
          git_url: 'https://github.com/acme/platform-app.git',
          default_branch: 'main',
          mount_path: 'platform-app',
        },
      ],
    });

    const snapshotStore: SnapshotIndexStore = new InMemorySnapshotIndexStore();
    snapshotStore.createUploadUrl = async (t, w, seq) =>
      `https://s3.mock.local/${t}/workers/${w}/snapshots/${seq}/state.tar.zst?put=1`;
    const workerStore = new InMemoryWorkerStore();

    const coordinator = new CoordinatorEngine({
      machineProvider: makeLiveSidecarProvider(),
      snapshotStore,
      workerStore,
      resolveWorkerPushTarget: async (tid, pid, selector) => {
        const p = pid ? await projectService.getProject(tid, pid) : undefined;
        const repo =
          (selector.alias
            ? p?.repos.find((r) => r.alias === selector.alias)
            : undefined) ?? p?.repos[0];
        const parsed = repo ? parseGitHubOwnerRepo(repo.git_url) : undefined;
        const authToken = await githubService.resolveTransientGitToken(
          tid,
          parsed?.owner,
          parsed?.repo,
        );
        return {
          alias: repo?.alias,
          mountPath: repo ? `/workspace/${repo.mount_path}` : undefined,
          gitUrl: repo?.git_url,
          baseBranch: repo?.default_branch,
          authToken,
        };
      },
      createPullRequest: (tid, params) =>
        githubService.createPullRequestForRepo(tid, params),
    });

    const server = new ControlPlaneServer({
      coordinator,
      jwtVerifier: new Hs256JwtVerifier(JWT_SECRET),
      projectService,
      githubService,
    });
    const { url } = await server.listen(0);
    const jwt = signHs256Jwt(
      { sub: 'u1', tenant_id: 'tnt-push', role: 'admin' },
      JWT_SECRET,
    );

    try {
      const spawnRes = await fetch(`${url}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-push-1',
          project_id: project.project_id,
          agentProfile: 'claude-code',
          machineSpec: {
            os: 'linux',
            compute: 'cpu-large',
            display: 'headless',
            scratchNvme: false,
            pricing: 'on-demand',
            imageId: '',
            vcpu: 8,
            memoryGb: 16,
            ttlIdleMinutes: 20,
            ttlMaxMinutes: 120,
          },
          objective: 'Implement worker feature',
        }),
      });
      assert.equal(spawnRes.status, 201);
      const spawnRaw = await spawnRes.text();
      assert.ok(!spawnRaw.includes(SIDECAR_TOKEN));
      const { worker } = JSON.parse(spawnRaw) as { worker: WorkerRecord };
      assert.equal(worker.machineSpec.vcpu, 8);
      assert.equal(worker.machineSpec.memoryGb, 16);

      // Auto-snapshot MUST fire immediately after the initial objective turn!
      assert.equal(worker.latestSnapshotSeq, 1);
      const uploadAfterInit = sidecarCalls.filter(
        (c) => c.path === '/snapshot/upload',
      );
      assert.equal(uploadAfterInit.length, 1);

      // Periodic heartbeat sweep captures snapshot #2 while running
      const swept = await coordinator.runPeriodicSnapshotSweep();
      assert.equal(swept, 1);
      assert.equal(
        coordinator.getWorker('tnt-push', 'wrk-push-1')?.latestSnapshotSeq,
        2,
      );

      // Trigger POST /api/v1/workers/:id/push -> pushes branch & opens Draft PR #42
      nextPushResponse = {
        status: 'pushed',
        branch: 'feat/w14-delivery',
        commit_sha: 'deadbeef1234',
        files_changed: 4,
        remote_url: 'https://github.com/acme/platform-app.git',
      };
      const pushRes = await fetch(`${url}/api/v1/workers/wrk-push-1/push`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          branch: 'feat/w14-delivery',
          commit_message: 'feat: implement automated delivery',
          create_pr: true,
        }),
      });
      assert.equal(pushRes.status, 200);
      const pushRaw = await pushRes.text();
      assert.ok(!pushRaw.includes(TRANSIENT_GH_TOKEN));
      assert.ok(!pushRaw.includes(SIDECAR_TOKEN));

      const pushJson = JSON.parse(pushRaw) as {
        status: string;
        branch: string;
        commit_sha: string;
        files_changed: number;
        pr_url?: string;
        pr_number?: number;
      };
      assert.equal(pushJson.status, 'pushed');
      assert.equal(pushJson.branch, 'feat/w14-delivery');
      assert.equal(pushJson.commit_sha, 'deadbeef1234');
      assert.equal(pushJson.files_changed, 4);
      assert.equal(
        pushJson.pr_url,
        'https://github.com/acme/platform-app/pull/42',
      );
      assert.equal(pushJson.pr_number, 42);

      // Verify sidecar received Bearer token + transient GitHub token + mount_path
      const pushSidecarCall = sidecarCalls.find(
        (c) => c.path === '/workspace/push',
      );
      assert.ok(pushSidecarCall);
      assert.equal(pushSidecarCall.auth, `Bearer ${SIDECAR_TOKEN}`);
      assert.equal(pushSidecarCall.body.auth_token, TRANSIENT_GH_TOKEN);
      assert.equal(pushSidecarCall.body.branch, 'feat/w14-delivery');
      assert.equal(pushSidecarCall.body.mount_path, '/workspace/platform-app');

      // Verify GitHub PR API received draft: true
      assert.equal(prRequests.length, 1);
      assert.equal(prRequests[0].body.draft, true);
      assert.equal(prRequests[0].body.head, 'feat/w14-delivery');
      assert.equal(prRequests[0].body.base, 'main');

      await coordinator.emergencyStopAll('tnt-push');
    } finally {
      await server.close();
    }
  });

  it('persists workers in DynamoDbWorkerStore (PK tenant_id, SK worker_id, GSI machine_id), hydrates across Hub restart, and strips sidecarAuthToken from public API', async () => {
    const tableItems = new Map<string, Record<string, unknown>>();
    const mockDocClient = {
      send: async (cmd: unknown) => {
        if (cmd instanceof PutCommand) {
          const item = cmd.input.Item as Record<string, unknown>;
          assert.equal(cmd.input.TableName, 'exorig-workers');
          assert.ok(typeof item.tenant_id === 'string');
          assert.ok(typeof item.worker_id === 'string');
          tableItems.set(`${item.tenant_id}::${item.worker_id}`, structuredClone(item));
          return {};
        }
        if (cmd instanceof GetCommand) {
          const k = cmd.input.Key as Record<string, string>;
          return { Item: structuredClone(tableItems.get(`${k.tenant_id}::${k.worker_id}`)) };
        }
        if (cmd instanceof ScanCommand) {
          return { Items: Array.from(tableItems.values()).map((i) => structuredClone(i)) };
        }
        if (cmd instanceof DeleteCommand) {
          const k = cmd.input.Key as Record<string, string>;
          tableItems.delete(`${k.tenant_id}::${k.worker_id}`);
          return {};
        }
        return {};
      },
    };

    const workerStore = new DynamoDbWorkerStore({
      tableName: 'exorig-workers',
      region: 'us-east-2',
      docClient: mockDocClient as never,
    });

    const coordinator1 = new CoordinatorEngine({
      machineProvider: makeLiveSidecarProvider(),
      snapshotStore: new InMemorySnapshotIndexStore(),
      workerStore,
    });

    const created = await coordinator1.createWorker({
      workerId: 'wrk-persist-1',
      tenantId: 'tnt-ddb',
      agentProfile: 'codex',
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
      objective: 'Persist across Hub restart',
    });

    // Verify DynamoDB item has exact PK/SK/GSI attributes
    const rawItem = tableItems.get('tnt-ddb::wrk-persist-1');
    assert.ok(rawItem);
    assert.equal(rawItem.tenant_id, 'tnt-ddb');
    assert.equal(rawItem.worker_id, 'wrk-persist-1');
    assert.equal(rawItem.machine_id, created.machineId);
    assert.equal(rawItem.sidecar_auth_token, SIDECAR_TOKEN);

    // Public record MUST NOT leak sidecarAuthToken
    const rawPublic = JSON.stringify(
      toPublicWorkerRecord({
        ...created,
        sidecarAuthToken: SIDECAR_TOKEN,
      } as unknown as WorkerRecord),
    );
    assert.ok(!rawPublic.includes(SIDECAR_TOKEN));
    assert.ok(!JSON.stringify(created).includes(SIDECAR_TOKEN));

    // Simulate Hub restart: brand new CoordinatorEngine hydrates from DynamoDbWorkerStore
    const coordinator2 = new CoordinatorEngine({
      machineProvider: makeLiveSidecarProvider(),
      snapshotStore: new InMemorySnapshotIndexStore(),
      workerStore,
    });
    const hydratedCount = await coordinator2.hydrate();
    assert.equal(hydratedCount, 1);

    const hydrated = coordinator2.getWorker('tnt-ddb', 'wrk-persist-1');
    assert.ok(hydrated);
    assert.equal(hydrated.workerId, 'wrk-persist-1');
    assert.equal(hydrated.state, 'running');
    assert.ok(!JSON.stringify(hydrated).includes(SIDECAR_TOKEN));

    // Hydrated worker retains internal sidecar URL + Bearer token so push works immediately after restart!
    sidecarCalls.length = 0;
    const pushAfterRestart = await coordinator2.pushWorker(
      'tnt-ddb',
      'wrk-persist-1',
      { branch: 'exorig/post-restart', create_pr: false },
    );
    assert.equal(pushAfterRestart.status, 'pushed');
    assert.equal(
      sidecarCalls.find((c) => c.path === '/workspace/push')?.auth,
      `Bearer ${SIDECAR_TOKEN}`,
    );

    // Destroy deletes from DynamoDB store
    await coordinator2.destroyWorker('tnt-ddb', 'wrk-persist-1');
    assert.equal(tableItems.has('tnt-ddb::wrk-persist-1'), false);
    // Clean up coordinator1's live WS handle from the simulated pre-restart process
    await coordinator1.stopWorker('tnt-ddb', 'wrk-persist-1').catch(() => undefined);
  });

  it('keeps >20m Linux headless CPU workers on Modal when awsLinuxAmiReady=false, while Windows virtual-gui stays on AWS EC2', async () => {
    const awsMock = new MockMachineProvider();
    const modalMock = new MockMachineProvider();
    const router = new HybridMachineRouter({
      awsProvider: awsMock,
      modalProvider: modalMock,
      awsGpuQuotaVcpus: 8,
      awsLinuxAmiReady: false,
    });

    const longCpu = await router.spawn('tnt-route', {
      os: 'linux',
      compute: 'cpu-large',
      display: 'headless',
      scratchNvme: false,
      pricing: 'on-demand',
      imageId: '',
      vcpu: 8,
      ttlIdleMinutes: 30,
      ttlMaxMinutes: 240,
    });
    assert.equal(longCpu.actual_provider, 'modal');
    assert.equal(
      longCpu.routing_reason,
      'aws_linux_ami_not_configured_use_modal',
    );

    const winGui = await router.spawn('tnt-route', {
      os: 'windows',
      compute: 'gpu-l4',
      display: 'virtual-gui',
      scratchNvme: true,
      pricing: 'on-demand',
      imageId: 'ami-win',
      ttlIdleMinutes: 30,
      ttlMaxMinutes: 240,
    });
    assert.equal(winGui.actual_provider, 'aws-ec2');
    assert.equal(
      winGui.routing_reason,
      'windows_virtual_gui_requires_aws_ec2',
    );
  });

  it('clamps Modal multi-core vcpu/memoryGb, calls image.build(app) before bounded createTimeoutMs, and falls back to next GPU on timeout while terminating hung late sandbox', async () => {
    let buildCalls = 0;
    const gpuAttempts: string[] = [];
    const createdSpecs: Array<{ cpu?: number; memoryMiB?: number; gpu?: unknown }> = [];
    const terminatedIds: string[] = [];
    let releaseLateL4: (() => void) | undefined;

    const fakeModalClient: ModalSdkClientLike = {
      apps: {
        fromName: async (name) => ({ appId: `ap-${name}` }) as never,
      },
      images: {
        fromRegistry: (tag: string) =>
          ({
            tag,
            build: async () => {
              buildCalls++;
              return { tag, built: true };
            },
          }) as never,
      },
      secrets: {
        fromObject: async (entries) => ({ entries }) as never,
      },
      sandboxes: {
        create: async (_app, _image, params) => {
          createdSpecs.push({
            cpu: params?.cpu,
            memoryMiB: params?.memoryMiB,
            gpu: params?.gpu,
          });
          if (typeof params?.gpu === 'string') {
            gpuAttempts.push(params.gpu);
            if (params.gpu === 'L4') {
              // Simulate starved L4 pool hanging past createTimeoutMs
              return new Promise<ModalSandboxLike>((resolve) => {
                releaseLateL4 = () =>
                  resolve({
                    sandboxId: 'sb-late-l4-leaked',
                    exec: async () => ({
                      stdout: { readText: async () => '' },
                      stderr: { readText: async () => '' },
                      wait: async () => 0,
                    }),
                    tunnels: async () => ({}),
                    terminate: async () => {
                      terminatedIds.push('sb-late-l4-leaked');
                    },
                  });
              });
            }
          }
          return {
            sandboxId: `sb-ok-${gpuAttempts.at(-1) ?? 'cpu'}`,
            exec: async () => ({
              stdout: { readText: async () => '' },
              stderr: { readText: async () => '' },
              wait: async () => 0,
            }),
            tunnels: async () => ({
              9443: {
                url: 'https://fake.modal.run',
                host: 'fake.modal.run',
                port: 443,
              },
            }),
            terminate: async () => undefined,
          };
        },
        fromId: async () => {
          throw new Error('unexpected');
        },
      },
    };

    const provider = new ModalMachineProvider({
      budgetGate: new InMemoryBudgetGate(),
      tokenId: 'ak-test',
      tokenSecret: 'as-test',
      bootSidecar: false,
      gpuFallbackOrder: ['L4', 'A10G', 'T4'],
      createTimeoutMs: 40,
      clientFactory: () => fakeModalClient,
    });

    // 1. Multi-core CPU clamping: vcpu=32 -> 16, memoryGb=128 -> 64*1024 MiB
    const cpuSpec: MachineSpec = {
      os: 'linux',
      compute: 'cpu-small',
      display: 'headless',
      scratchNvme: false,
      pricing: 'on-demand',
      imageId: 'debian:bookworm-slim',
      vcpu: 32,
      memoryGb: 128,
      ttlIdleMinutes: 20,
      ttlMaxMinutes: 60,
    };
    await provider.spawn('tnt-m', cpuSpec);
    assert.equal(buildCalls, 1);
    assert.equal(createdSpecs[0].cpu, 16);
    assert.equal(createdSpecs[0].memoryMiB, 64 * 1024);
    assert.ok(modalHourlyRateUsd(cpuSpec) > modalHourlyRateUsd({ ...cpuSpec, vcpu: 4, memoryGb: 8 }));

    // 2. GPU fallback: L4 hangs past 40ms -> automatically falls back to A10G!
    const gpuHandle = await provider.spawn('tnt-m', {
      os: 'linux',
      compute: 'gpu-l4',
      display: 'headless',
      scratchNvme: false,
      pricing: 'on-demand',
      imageId: 'debian:bookworm-slim',
      ttlIdleMinutes: 20,
      ttlMaxMinutes: 60,
    });
    assert.deepEqual(gpuAttempts, ['L4', 'A10G']);
    assert.equal(gpuHandle.machineId, 'sb-ok-A10G');
    assert.equal(gpuHandle.routing_reason, 'modal_gpu_fallback_a10g');

    // If hung L4 resolves later, it must be terminated immediately so zero GPUs leak!
    releaseLateL4?.();
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(terminatedIds, ['sb-late-l4-leaked']);
  });

  it('accrues real-time Modal usage via TenantService.recordUsageUsd (and DynamoDB atomic UpdateCommand) and triggers emergencyStopAll at 100% monthly budget cap', async () => {
    // 1. Verify DynamoDbTenantStore.incrementTenantSpentUsd uses atomic UpdateCommand
    let capturedUpdateExpr = '';
    const ddbTenantStore = new DynamoDbTenantStore({
      tableName: 'exorig-tenants',
      region: 'us-east-2',
      docClient: {
        send: async (cmd: unknown) => {
          if (cmd instanceof UpdateCommand) {
            capturedUpdateExpr = String(cmd.input.UpdateExpression ?? '');
            return {
              Attributes: {
                tenant_id: 'tnt-ddb-meter',
                name: 'Metered Workspace',
                budget_usd_monthly: 5,
                spent_usd_current_month: 2.5,
                max_concurrent_machines: 4,
                status: 'active',
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
              },
            };
          }
          return {};
        },
      } as never,
    });
    const ddbUpdated = await ddbTenantStore.incrementTenantSpentUsd(
      'tnt-ddb-meter',
      1.25,
      new Date().toISOString(),
    );
    assert.equal(ddbUpdated?.spent_usd_current_month, 2.5);
    assert.ok(capturedUpdateExpr.includes('if_not_exists(spent_usd_current_month'));

    // 2. E2E metering loop triggers emergencyStopAll when spent_usd >= budget_usd_monthly
    const tenantStore = new InMemoryTenantStore();
    await tenantStore.putTenant({
      tenant_id: 'tnt-cap',
      name: 'Budget Cap Test',
      budget_usd_monthly: 1.0,
      spent_usd_current_month: 0.5,
      max_concurrent_machines: 4,
      status: 'active',
      owner_sub: 'u-cap',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    const tenantService = new TenantService({
      store: tenantStore,
      identityAdmin: new NoopIdentityAdmin(),
      byokVault: new InMemoryByokVault(),
    });

    const coordinator = new CoordinatorEngine({
      machineProvider: makeLiveSidecarProvider(),
      snapshotStore: new InMemorySnapshotIndexStore(),
      recordUsageUsd: (tid, delta) => tenantService.recordUsageUsd(tid, delta),
    });

    await coordinator.createWorker({
      workerId: 'wrk-cap-1',
      tenantId: 'tnt-cap',
      agentProfile: 'claude-code',
      machineSpec: {
        os: 'linux',
        compute: 'gpu-l4', // $1.05/hr -> 1 hour exceeds remaining $0.50 budget!
        display: 'headless',
        scratchNvme: false,
        pricing: 'on-demand',
        imageId: '',
        ttlIdleMinutes: 20,
        ttlMaxMinutes: 120,
      },
      objective: 'Run metered GPU job',
    });

    assert.equal(
      coordinator.getWorker('tnt-cap', 'wrk-cap-1')?.state,
      'running',
    );

    // Advance virtual clock by +1 hour -> $1.05 accrued -> $1.55 >= $1.00 cap -> emergencyStopAll!
    await coordinator.runCostMeteringTick(Date.now() + 3_600_000);

    assert.equal(
      coordinator.getWorker('tnt-cap', 'wrk-cap-1')?.state,
      'stopped',
    );
    const updatedTenant = await tenantStore.getTenant('tnt-cap');
    assert.ok(updatedTenant);
    assert.ok(updatedTenant.spent_usd_current_month >= 1.5);
  });
});
