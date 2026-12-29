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
import { BoardService, InMemoryBoardStore } from '../src/board/index.js';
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
  DynamoDbShowcaseStore,
  InMemoryShowcaseStore,
  ShowcaseService,
  deriveDefaultHandle,
  type ProjectShowcaseRecord,
  type PublicProjectResponse,
  type PublicSiteResponse,
  type TenantShowcaseProfile,
} from '../src/showcase/index.js';
import { InMemorySnapshotIndexStore } from '../src/snapshot/index.js';
import {
  InMemoryByokVault,
  InMemoryIdentityAdmin,
  InMemoryTenantStore,
  TenantService,
} from '../src/tenants/index.js';
import type { MachineHandle, MachineSpec } from '../src/types.js';

const JWT_SECRET = 'exorig-wave32-public-showcase-secret-32!';
const SIDECAR_TOKEN = 'sidecar-w32-token-0123456789abcdef01234';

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

describe('Wave 32: Per-Tenant Public Project Showcase, Dynamic Handles, Presigned Media/Releases & Strict Isolation', () => {
  let sidecarServer: http.Server;
  let sidecarWss: WebSocketServer;
  let sidecarHttpUrl = '';
  let sidecarWsUrl = '';
  const credentialsByWorker = new Map<string, Record<string, string>>();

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
                result: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
              }),
            );
          } else if (msg.method === ACP_METHODS.SESSION_NEW) {
            ws.send(
              JSON.stringify({
                jsonrpc: JSONRPC_VERSION,
                id: msg.id,
                result: { sessionId: `sess-w32-${++sessSeq}` },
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

  it('derives clean DNS-safe default handles dynamically with zero hardcoding and rejects reserved handles', () => {
    assert.equal(deriveDefaultHandle('Alice.Dev@example.com', 'ten-123456'), 'alice-dev');
    assert.equal(deriveDefaultHandle('Studio North', 'ten-abcdef'), 'studio-north');
    // Reserved handles fall back to u-<tenantSuffix>
    assert.equal(deriveDefaultHandle('admin@example.com', 'ten-987654'), 'u-en987654');
    assert.equal(deriveDefaultHandle('api', 'ten-555555'), 'u-en555555');
    // Too-short names fall back to u-<tenantSuffix>
    assert.equal(deriveDefaultHandle('ab@example.com', 'ten-xyz123'), 'u-enxyz123');
  });

  it('enforces atomic handle uniqueness in DynamoDbShowcaseStore via ConditionExpression', async () => {
    const items = new Map<string, Record<string, unknown>>();
    const store = new DynamoDbShowcaseStore({
      tableName: 'exorig-tenants',
      region: 'us-east-2',
      docClient: {
        send: async (cmd: unknown) => {
          const c = cmd as {
            constructor: { name: string };
            input: Record<string, unknown>;
          };
          const name = c.constructor.name;
          if (name === 'PutCommand') {
            const item = c.input.Item as Record<string, unknown>;
            const pk = String(item.tenant_id);
            const cond = String(c.input.ConditionExpression ?? '');
            if (cond.includes('attribute_not_exists(tenant_id)')) {
              const existing = items.get(pk);
              const vals = (c.input.ExpressionAttributeValues ?? {}) as Record<string, unknown>;
              if (existing && existing.owner_tenant_id !== vals[':tid']) {
                const err = new Error('Conditional check failed');
                err.name = 'ConditionalCheckFailedException';
                throw err;
              }
            }
            items.set(pk, structuredClone(item));
            return {};
          }
          if (name === 'GetCommand') {
            const key = c.input.Key as Record<string, unknown>;
            const found = items.get(String(key.tenant_id));
            return found ? { Item: structuredClone(found) } : {};
          }
          if (name === 'DeleteCommand') {
            const key = c.input.Key as Record<string, unknown>;
            items.delete(String(key.tenant_id));
            return {};
          }
          return {};
        },
      } as never,
    });

    await store.claimHandle('aurora', 'ten-a');
    assert.equal(await store.getTenantIdByHandle('aurora'), 'ten-a');

    // Second tenant attempting to claim the same handle MUST fail with 409 handle_taken
    await assert.rejects(
      () => store.claimHandle('aurora', 'ten-b'),
      (err: unknown) =>
        Boolean(
          err &&
            typeof err === 'object' &&
            (err as { statusCode?: number; code?: string }).statusCode === 409 &&
            (err as { code?: string }).code === 'handle_taken',
        ),
    );
  });

  it('runs full HTTP E2E: lazy handle materialization, owner-only RBAC, cross-tenant key isolation, media/release downloads, unpublish 404, and subdomain CORS', async () => {
    credentialsByWorker.clear();
    let machineSeq = 0;

    const machineProvider: MachineProvider = {
      driverName: 'mock-w32',
      async spawn(tenantId, spec): Promise<MachineHandle> {
        return {
          machineId: `mach-w32-${++machineSeq}`,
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

    const tenantStore = new InMemoryTenantStore();
    await tenantStore.putTenant({
      tenant_id: 'ten-alpha',
      name: 'Alpha Labs',
      status: 'active',
      owner_sub: 'owner-alpha',
      budget_usd_monthly: 500,
      spent_usd_current_month: 0,
      max_concurrent_machines: 10,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    await tenantStore.putTenant({
      tenant_id: 'ten-beta',
      name: 'Beta Works',
      status: 'active',
      owner_sub: 'owner-beta',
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
    const projPublic = await projectService.createProject('ten-alpha', {
      name: 'Nebula Studio',
      description: 'Internal secret description',
    });
    await projectService.addRepo('ten-alpha', projPublic.project_id, {
      alias: 'repo',
      git_url: 'https://github.com/private-org/secret-repo.git',
      default_branch: 'main',
      mount_path: '/workspace/repo',
    });
    const projPrivate = await projectService.createProject('ten-alpha', {
      name: 'Stealth Prototype',
    });

    const boardService = new BoardService({ store: new InMemoryBoardStore() });
    const showcaseService = new ShowcaseService({
      store: new InMemoryShowcaseStore(),
      publicDomain: 'exorig.dev',
      publicApiBaseUrl: 'https://api.exorig.dev',
      listTenants: () => tenantService.listTenants(),
      getTenant: (tid) => tenantService.getTenantRecordById(tid),
    });

    const coordinator = new CoordinatorEngine({
      machineProvider,
      snapshotStore: new InMemorySnapshotIndexStore(),
      workerStore: new InMemoryWorkerStore(),
      boardService,
      sidecarAuthToken: SIDECAR_TOKEN,
      autoSnapshotIntervalMinutes: 0,
      costMeterIntervalMs: 0,
    });

    const server = new ControlPlaneServer({
      coordinator,
      tenantService,
      projectService,
      boardService,
      showcaseService,
      jwtVerifier: new Hs256JwtVerifier(JWT_SECRET),
    });
    const { url } = await server.listen(0, '127.0.0.1');

    const alphaOwnerJwt = signHs256Jwt(
      { sub: 'owner-alpha', email: 'alice@alphalabs.dev', tenant_id: 'ten-alpha', role: 'admin' },
      JWT_SECRET,
    );
    const alphaMemberJwt = signHs256Jwt(
      { sub: 'member-alpha', email: 'bob@alphalabs.dev', tenant_id: 'ten-alpha', role: 'member' },
      JWT_SECRET,
    );
    const betaOwnerJwt = signHs256Jwt(
      { sub: 'owner-beta', email: 'carol@betaworks.dev', tenant_id: 'ten-beta', role: 'admin' },
      JWT_SECRET,
    );

    try {
      // 1. Lazy handle materialization on public endpoint BEFORE tenant-beta ever opens Showcase tab!
      const lazySiteRes = await fetch(`${url}/api/v1/public/sites/beta-works`, {
        headers: { Origin: 'https://beta-works.exorig.dev' },
      });
      assert.equal(lazySiteRes.status, 200);
      assert.equal(
        lazySiteRes.headers.get('access-control-allow-origin'),
        'https://beta-works.exorig.dev',
      );
      const lazySite = (await lazySiteRes.json()) as PublicSiteResponse;
      assert.equal(lazySite.profile.handle, 'beta-works');
      assert.equal(lazySite.profile.public_url, 'https://beta-works.exorig.dev');
      assert.equal(lazySite.projects.length, 0);

      // Public route allows wildcard CORS for arbitrary origins too
      const externalOriginRes = await fetch(`${url}/api/v1/public/sites/beta-works`, {
        headers: { Origin: 'https://thirdparty.example' },
      });
      assert.equal(externalOriginRes.headers.get('access-control-allow-origin'), '*');

      // 2. Owner-only RBAC: spawn worker & foreman, verify exb_ tokens AND non-owner member JWT get 403!
      const wSpawn = await fetch(`${url}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${alphaOwnerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-w32-1',
          projectId: projPublic.project_id,
          agentProfile: 'claude-code',
          machineSpec: LINUX_SPEC,
          objective: '',
        }),
      });
      assert.equal(wSpawn.status, 201);
      const workerBoardToken = credentialsByWorker.get('wrk-w32-1')?.EXORIG_BOARD_TOKEN;
      assert.ok(workerBoardToken);

      const workerDenied = await fetch(`${url}/api/v1/showcase`, {
        headers: { Authorization: `Bearer ${workerBoardToken}` },
      });
      assert.equal(workerDenied.status, 403);

      const memberDenied = await fetch(`${url}/api/v1/showcase/profile`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${alphaMemberJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ display_name: 'Hacked' }),
      });
      assert.equal(memberDenied.status, 403);

      // 3. Alpha owner gets default showcase profile & updates handle (rejecting reserved & taken handles)
      const getShowcase = await fetch(`${url}/api/v1/showcase`, {
        headers: { Authorization: `Bearer ${alphaOwnerJwt}` },
      });
      assert.equal(getShowcase.status, 200);
      const showcaseOverview = (await getShowcase.json()) as {
        profile: TenantShowcaseProfile;
        public_url: string;
        projects: Array<{ project_id: string; name: string }>;
      };
      assert.equal(showcaseOverview.profile.handle, 'alice');
      assert.equal(showcaseOverview.public_url, 'https://alice.exorig.dev');
      assert.equal(showcaseOverview.projects.length, 2);

      // Reserved handle rejected with 400 reserved_handle
      const reservedRes = await fetch(`${url}/api/v1/showcase/profile`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${alphaOwnerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ handle: 'app' }),
      });
      assert.equal(reservedRes.status, 400);
      assert.equal(((await reservedRes.json()) as { code: string }).code, 'reserved_handle');

      // Handle already claimed by beta-works rejected with 409 handle_taken
      const collisionRes = await fetch(`${url}/api/v1/showcase/profile`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${alphaOwnerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ handle: 'beta-works' }),
      });
      assert.equal(collisionRes.status, 409);
      assert.equal(((await collisionRes.json()) as { code: string }).code, 'handle_taken');

      // Valid rename releases old handle & claims new handle
      const renameRes = await fetch(`${url}/api/v1/showcase/profile`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${alphaOwnerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          handle: 'alpha-studio',
          display_name: 'Alpha Creative Labs',
          bio: 'Interactive cloud creations',
          website_url: 'https://alphalabs.dev',
        }),
      });
      assert.equal(renameRes.status, 200);
      const renamed = (await renameRes.json()) as {
        profile: TenantShowcaseProfile;
        public_url: string;
      };
      assert.equal(renamed.profile.handle, 'alpha-studio');
      assert.equal(renamed.public_url, 'https://alpha-studio.exorig.dev');

      // Beta owner can now claim released 'alice' handle (proves old handle was released!)
      const claimReleased = await fetch(`${url}/api/v1/showcase/profile`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${betaOwnerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ handle: 'alice' }),
      });
      assert.equal(claimReleased.status, 200);

      // 4. Configure & publish projPublic; keep projPrivate unpublished
      const putPub = await fetch(
        `${url}/api/v1/showcase/projects/${projPublic.project_id}`,
        {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${alphaOwnerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            slug: 'nebula-app',
            published: true,
            title: 'Nebula Interactive',
            tagline: 'Real-time cloud workspace showcase',
            description_markdown: '# Nebula\nBuilt autonomously in the cloud.',
            tags: ['3D', 'Desktop', 'macOS'],
          }),
        },
      );
      assert.equal(putPub.status, 200);

      const putPriv = await fetch(
        `${url}/api/v1/showcase/projects/${projPrivate.project_id}`,
        {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${alphaOwnerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            slug: 'stealth-draft',
            published: false,
            title: 'Stealth Draft',
          }),
        },
      );
      assert.equal(putPriv.status, 200);

      // 5. Presign + register media & release, plus reject cross-tenant s3_key with 403!
      const badKeyRes = await fetch(
        `${url}/api/v1/showcase/projects/${projPublic.project_id}/media`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${alphaOwnerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            s3_key: 'showcase/ten-beta/other/media/med_1-steal.png',
            kind: 'image',
          }),
        },
      );
      assert.equal(badKeyRes.status, 403);
      assert.equal(((await badKeyRes.json()) as { code: string }).code, 'invalid_storage_key');

      const presignMediaRes = await fetch(
        `${url}/api/v1/showcase/projects/${projPublic.project_id}/media/presign`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${alphaOwnerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ filename: 'hero-cover.png', content_type: 'image/png' }),
        },
      );
      assert.equal(presignMediaRes.status, 200);
      const presignedMedia = (await presignMediaRes.json()) as {
        media_id: string;
        s3_key: string;
        upload_url: string;
      };
      assert.ok(
        presignedMedia.s3_key.startsWith(
          `showcase/ten-alpha/${projPublic.project_id}/media/`,
        ),
      );

      const regMediaRes = await fetch(
        `${url}/api/v1/showcase/projects/${projPublic.project_id}/media`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${alphaOwnerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            media_id: presignedMedia.media_id,
            s3_key: presignedMedia.s3_key,
            kind: 'image',
            title: 'Hero Shot',
            size_bytes: 204800,
            set_as_cover: true,
          }),
        },
      );
      assert.equal(regMediaRes.status, 201);

      const presignRelRes = await fetch(
        `${url}/api/v1/showcase/projects/${projPublic.project_id}/releases/presign`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${alphaOwnerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            filename: 'Nebula-v1.0.0-arm64.dmg',
            content_type: 'application/octet-stream',
          }),
        },
      );
      assert.equal(presignRelRes.status, 200);
      const presignedRel = (await presignRelRes.json()) as {
        release_id: string;
        s3_key: string;
      };

      const regRelRes = await fetch(
        `${url}/api/v1/showcase/projects/${projPublic.project_id}/releases`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${alphaOwnerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            release_id: presignedRel.release_id,
            version: '1.0.0',
            platform: 'macos',
            label: 'macOS Apple Silicon',
            filename: 'Nebula-v1.0.0-arm64.dmg',
            s3_key: presignedRel.s3_key,
            size_bytes: 52428800,
            release_notes: 'Initial public release',
          }),
        },
      );
      assert.equal(regRelRes.status, 201);
      const regRelBody = (await regRelRes.json()) as {
        release: { release_id: string };
        showcase: ProjectShowcaseRecord;
      };

      // 6. Public site returns ONLY published projects with ZERO private fields leaked!
      const pubSiteRes = await fetch(`${url}/api/v1/public/sites/alpha-studio`, {
        headers: { Origin: 'https://alpha-studio.exorig.dev' },
      });
      assert.equal(pubSiteRes.status, 200);
      const pubSiteText = await pubSiteRes.text();
      const pubSite = JSON.parse(pubSiteText) as PublicSiteResponse;
      assert.equal('tenant_id' in pubSite.profile, false, 'tenant_id must NEVER appear in public profile');
      assert.equal(pubSite.projects.length, 1);
      assert.equal('tenant_id' in pubSite.projects[0], false, 'tenant_id must NEVER appear in public project card');
      assert.equal('project_id' in pubSite.projects[0], false, 'project_id must NEVER appear in public project card');
      assert.ok(!pubSiteText.includes('stealth-draft'), 'unpublished project must NEVER appear');
      assert.ok(!pubSiteText.includes('secret-repo.git'), 'git URL must NEVER leak');
      assert.equal(pubSite.projects[0].slug, 'nebula-app');
      assert.equal(pubSite.projects[0].latest_version, '1.0.0');
      assert.deepEqual(pubSite.projects[0].platforms, ['macos']);
      assert.ok(pubSite.projects[0].cover_url);

      // Unpublished project detail -> 404
      const privDetailRes = await fetch(
        `${url}/api/v1/public/sites/alpha-studio/projects/stealth-draft`,
      );
      assert.equal(privDetailRes.status, 404);

      // Published project detail -> full media URLs + release download URL (zero s3_key leaked!)
      const pubDetailRes = await fetch(
        `${url}/api/v1/public/sites/alpha-studio/projects/nebula-app`,
      );
      assert.equal(pubDetailRes.status, 200);
      const pubDetailText = await pubDetailRes.text();
      assert.ok(!pubDetailText.includes('s3_key'), 'raw s3_key must NOT leak on public project');
      const pubDetail = JSON.parse(pubDetailText) as PublicProjectResponse;
      assert.equal(pubDetail.project.media.length, 1);
      assert.ok(pubDetail.project.media[0].url);
      assert.equal(pubDetail.project.releases.length, 1);
      assert.equal(pubDetail.project.releases[0].download_count, 0);
      assert.ok(
        pubDetail.project.releases[0].download_url.includes(
          `/api/v1/public/sites/alpha-studio/projects/nebula-app/downloads/${regRelBody.release.release_id}`,
        ),
      );

      // 7. Public release download returns 302 redirect with attachment disposition & increments download_count!
      const dlRedirect = await fetch(
        `${url}/api/v1/public/sites/alpha-studio/projects/nebula-app/downloads/${regRelBody.release.release_id}`,
        { redirect: 'manual' },
      );
      assert.equal(dlRedirect.status, 302);
      const location = dlRedirect.headers.get('location') ?? '';
      assert.ok(location.includes('Nebula-v1.0.0-arm64.dmg'));
      assert.ok(location.includes('attachment'));

      // JSON format download increments again to 2
      const dlJsonRes = await fetch(
        `${url}/api/v1/public/sites/alpha-studio/projects/nebula-app/downloads/${regRelBody.release.release_id}?format=json`,
      );
      assert.equal(dlJsonRes.status, 200);
      const dlJson = (await dlJsonRes.json()) as {
        download_url: string;
        download_count: number;
      };
      assert.equal(dlJson.download_count, 2);
      assert.ok(dlJson.download_url);

      // 8. Unpublishing immediately returns 404 on project & download endpoints!
      const unpubRes = await fetch(
        `${url}/api/v1/showcase/projects/${projPublic.project_id}`,
        {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${alphaOwnerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ published: false }),
        },
      );
      assert.equal(unpubRes.status, 200);

      const afterUnpub = await fetch(
        `${url}/api/v1/public/sites/alpha-studio/projects/nebula-app`,
      );
      assert.equal(afterUnpub.status, 404);
      const afterUnpubDl = await fetch(
        `${url}/api/v1/public/sites/alpha-studio/projects/nebula-app/downloads/${regRelBody.release.release_id}`,
        { redirect: 'manual' },
      );
      assert.equal(afterUnpubDl.status, 404);
    } finally {
      await coordinator.emergencyStopAll('ten-alpha').catch(() => undefined);
      await server.close();
    }
  });
});
