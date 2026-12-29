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
  InMemoryShowcaseStore,
  ShowcaseService,
  type ProjectShowcaseRecord,
  type PublicPostResponse,
  type PublicProjectResponse,
  type PublicSiteResponse,
  type ShowcasePost,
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

const JWT_SECRET = 'exorig-wave33-cms-complete-secret-32!!!';
const SIDECAR_TOKEN = 'sidecar-w33-token-0123456789abcdef01234';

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

describe('Wave 33: Full Tenant CMS — Media Reorder, Profile Assets, Devlog Posts & Agent Draft-Safe Staging', () => {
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
                result: { sessionId: `sess-w33-${++sessSeq}` },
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

  it('covers (a) media reorder + owner thumbnail URLs, (b) profile avatar/banner assets, (c) devlog posts CRUD + public filtering, and (d) full agent_publish_mode RBAC matrix', async () => {
    credentialsByWorker.clear();
    let machineSeq = 0;

    const machineProvider: MachineProvider = {
      driverName: 'mock-w33',
      async spawn(tenantId, spec): Promise<MachineHandle> {
        return {
          machineId: `mach-w33-${++machineSeq}`,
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
      tenant_id: 'ten-cms',
      name: 'CMS Studio',
      status: 'active',
      owner_sub: 'owner-cms',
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
    const projA = await projectService.createProject('ten-cms', {
      name: 'Solaris Engine',
    });
    const projB = await projectService.createProject('ten-cms', {
      name: 'Other Project',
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

    const ownerJwt = signHs256Jwt(
      { sub: 'owner-cms', email: 'creator@cmsstudio.dev', tenant_id: 'ten-cms', role: 'admin' },
      JWT_SECRET,
    );

    try {
      // Spawn worker & foreman bound to projA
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
            agentProfile: 'claude-code',
            machineSpec: LINUX_SPEC,
            objective: '',
          }),
        });
        assert.equal(res.status, 201);
        const tok = credentialsByWorker.get(workerId)?.EXORIG_BOARD_TOKEN;
        assert.ok(tok);
        return tok;
      };
      const foremanToken = await spawnBound('wrk-cms-foreman', 'foreman');
      const workerToken = await spawnBound('wrk-cms-worker');

      // Publish projA with default agent_publish_mode ('disabled')
      const pubProjRes = await fetch(
        `${url}/api/v1/showcase/projects/${projA.project_id}`,
        {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${ownerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            slug: 'solaris',
            published: true,
            title: 'Solaris',
            tagline: 'Autonomous creative showcase',
          }),
        },
      );
      assert.equal(pubProjRes.status, 200);

      // Rename handle to 'cms-studio'
      const renameRes = await fetch(`${url}/api/v1/showcase/profile`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${ownerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ handle: 'cms-studio', display_name: 'CMS Studio' }),
      });
      assert.equal(renameRes.status, 200);

      // --- (a) Media Reorder + Owner Thumbnail URLs ---
      const addOwnerMedia = async (filename: string, title: string) => {
        const pRes = await fetch(
          `${url}/api/v1/showcase/projects/${projA.project_id}/media/presign`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${ownerJwt}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ filename, content_type: 'image/png' }),
          },
        );
        assert.equal(pRes.status, 200);
        const p = (await pRes.json()) as { media_id: string; s3_key: string };
        const rRes = await fetch(
          `${url}/api/v1/showcase/projects/${projA.project_id}/media`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${ownerJwt}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              media_id: p.media_id,
              s3_key: p.s3_key,
              kind: 'image',
              title,
              size_bytes: 1024,
            }),
          },
        );
        assert.equal(rRes.status, 201);
        return p.media_id;
      };

      const m1 = await addOwnerMedia('shot-1.png', 'First');
      const m2 = await addOwnerMedia('shot-2.png', 'Second');
      const m3 = await addOwnerMedia('shot-3.png', 'Third');

      // Invalid reorder (duplicate / missing) -> 400
      const badReorder = await fetch(
        `${url}/api/v1/showcase/projects/${projA.project_id}/media/order`,
        {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${ownerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ media_ids: [m1, m1, m2] }),
        },
      );
      assert.equal(badReorder.status, 400);

      // Valid reorder: [m3, m1, m2]
      const reorderRes = await fetch(
        `${url}/api/v1/showcase/projects/${projA.project_id}/media/order`,
        {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${ownerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ media_ids: [m3, m1, m2] }),
        },
      );
      assert.equal(reorderRes.status, 200);
      const { showcase: reordered } = (await reorderRes.json()) as {
        showcase: ProjectShowcaseRecord;
      };
      assert.deepEqual(
        reordered.media.map((m) => [m.media_id, m.order]),
        [
          [m3, 0],
          [m1, 1],
          [m2, 2],
        ],
      );
      // Owner CMS response attaches short-lived presigned preview url to every media item!
      for (const m of reordered.media) {
        assert.ok(m.url && m.url.startsWith('https://'), 'owner media must include presigned url');
      }

      // --- (b) Profile Avatar & Banner Direct S3 Upload + Cross-Tenant 403 + Public Resolution ---
      // Reject non-image content type
      const badAssetType = await fetch(
        `${url}/api/v1/showcase/profile/assets/presign`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${ownerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            slot: 'avatar',
            filename: 'script.js',
            content_type: 'application/javascript',
          }),
        },
      );
      assert.equal(badAssetType.status, 400);

      // Reject cross-tenant s3_key on register with 403
      const crossTenantAsset = await fetch(
        `${url}/api/v1/showcase/profile/assets`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${ownerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            slot: 'banner',
            s3_key: 'showcase/ten-other/profile/banner-steal.png',
            content_type: 'image/png',
          }),
        },
      );
      assert.equal(crossTenantAsset.status, 403);

      // Upload avatar & banner cleanly
      for (const slot of ['avatar', 'banner'] as const) {
        const pre = await fetch(
          `${url}/api/v1/showcase/profile/assets/presign`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${ownerJwt}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              slot,
              filename: `${slot}.webp`,
              content_type: 'image/webp',
              size_bytes: 50000,
            }),
          },
        );
        assert.equal(pre.status, 200);
        const preJson = (await pre.json()) as { s3_key: string; upload_url: string };
        assert.ok(preJson.s3_key.startsWith(`showcase/ten-cms/profile/${slot}-`));

        const reg = await fetch(`${url}/api/v1/showcase/profile/assets`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${ownerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            slot,
            s3_key: preJson.s3_key,
            content_type: 'image/webp',
            size_bytes: 50000,
          }),
        });
        assert.equal(reg.status, 200);
        const regBody = (await reg.json()) as { profile: TenantShowcaseProfile };
        if (slot === 'avatar') assert.ok(regBody.profile.avatar_url);
        if (slot === 'banner') assert.ok(regBody.profile.banner_url);
      }

      // Public site exposes resolved avatar_url & banner_url with ZERO raw s3_key fields!
      const pubSiteRes = await fetch(`${url}/api/v1/public/sites/cms-studio`);
      assert.equal(pubSiteRes.status, 200);
      const pubSite = (await pubSiteRes.json()) as PublicSiteResponse;
      assert.ok(pubSite.profile.avatar_url?.includes('avatar.webp'));
      assert.ok(pubSite.profile.banner_url?.includes('banner.webp'));
      assert.equal('avatar_s3_key' in pubSite.profile, false);
      assert.equal('banner_s3_key' in pubSite.profile, false);

      // Delete banner asset -> cleared from public profile
      const delBanner = await fetch(
        `${url}/api/v1/showcase/profile/assets/banner`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${ownerJwt}` },
        },
      );
      assert.equal(delBanner.status, 200);
      const afterDelSite = (await (
        await fetch(`${url}/api/v1/public/sites/cms-studio`)
      ).json()) as PublicSiteResponse;
      assert.equal(afterDelSite.profile.banner_url, undefined);

      // --- (c) Project Devlog / Updates Posts CRUD & Public Filtering ---
      const pDraftRes = await fetch(
        `${url}/api/v1/showcase/projects/${projA.project_id}/posts`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${ownerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            slug: 'secret-roadmap',
            title: 'Internal Draft',
            body_markdown: 'Not ready yet',
            status: 'draft',
          }),
        },
      );
      assert.equal(pDraftRes.status, 201);
      const { post: draftPost } = (await pDraftRes.json()) as {
        post: ShowcasePost;
      };

      const pPub1Res = await fetch(
        `${url}/api/v1/showcase/projects/${projA.project_id}/posts`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${ownerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            slug: 'milestone-1',
            title: 'Milestone 1 Launch',
            body_markdown: '## Milestone 1\nFirst public update.',
            status: 'published',
            cover_media_id: m1,
            tags: ['release'],
          }),
        },
      );
      assert.equal(pPub1Res.status, 201);

      // Duplicate post slug -> 409 post_slug_taken
      const dupSlug = await fetch(
        `${url}/api/v1/showcase/projects/${projA.project_id}/posts`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${ownerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            slug: 'milestone-1',
            title: 'Duplicate',
            body_markdown: 'Duplicate body',
          }),
        },
      );
      assert.equal(dupSlug.status, 409);

      // Small tick so post 2 has strictly newer published_at
      await new Promise((r) => setTimeout(r, 10));
      const pPub2Res = await fetch(
        `${url}/api/v1/showcase/projects/${projA.project_id}/posts`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${ownerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            slug: 'milestone-2',
            title: 'Milestone 2 Update',
            body_markdown: '## Milestone 2\nNewest update.',
            status: 'published',
          }),
        },
      );
      assert.equal(pPub2Res.status, 201);

      // Public project returns ONLY published posts newest-first with resolved cover_url!
      const pubProj = (await (
        await fetch(`${url}/api/v1/public/sites/cms-studio/projects/solaris`)
      ).json()) as PublicProjectResponse;
      assert.deepEqual(
        pubProj.project.posts.map((p) => p.slug),
        ['milestone-2', 'milestone-1'],
      );
      assert.ok(pubProj.project.posts[1].cover_url?.includes('shot-1.png'));

      // Draft post returns 404 on public post endpoint; published post returns 200
      const draftPubRes = await fetch(
        `${url}/api/v1/public/sites/cms-studio/projects/solaris/posts/secret-roadmap`,
      );
      assert.equal(draftPubRes.status, 404);

      const livePostRes = await fetch(
        `${url}/api/v1/public/sites/cms-studio/projects/solaris/posts/milestone-1`,
      );
      assert.equal(livePostRes.status, 200);
      const livePost = (await livePostRes.json()) as PublicPostResponse;
      assert.equal(livePost.post.title, 'Milestone 1 Launch');

      // Owner updates & deletes draft post cleanly
      const patchPost = await fetch(
        `${url}/api/v1/showcase/projects/${projA.project_id}/posts/${draftPost.post_id}`,
        {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${ownerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ title: 'Updated Draft' }),
        },
      );
      assert.equal(patchPost.status, 200);
      const delPost = await fetch(
        `${url}/api/v1/showcase/projects/${projA.project_id}/posts/${draftPost.post_id}`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${ownerJwt}` },
        },
      );
      assert.equal(delPost.status, 200);

      // --- (d) Full agent_publish_mode RBAC Matrix ---
      // 1. Default mode is 'disabled' -> agent staging rejected with 403 agent_showcase_disabled!
      const disabledPresign = await fetch(
        `${url}/api/v1/showcase/projects/${projA.project_id}/media/presign`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${workerToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ filename: 'agent.png' }),
        },
      );
      assert.equal(disabledPresign.status, 403);
      assert.equal(
        ((await disabledPresign.json()) as { code: string }).code,
        'agent_showcase_disabled',
      );

      // Agent CAN read own project showcase status, but NOT another project (403 project_scope_mismatch)
      const ownRead = await fetch(
        `${url}/api/v1/showcase/projects/${projA.project_id}`,
        { headers: { Authorization: `Bearer ${workerToken}` } },
      );
      assert.equal(ownRead.status, 200);
      const crossRead = await fetch(
        `${url}/api/v1/showcase/projects/${projB.project_id}`,
        { headers: { Authorization: `Bearer ${workerToken}` } },
      );
      assert.equal(crossRead.status, 403);
      assert.equal(
        ((await crossRead.json()) as { code: string }).code,
        'project_scope_mismatch',
      );

      // Agent CANNOT mutate profile, agent_publish_mode, or DELETE anything -> 403 owner_required
      const agentProfilePatch = await fetch(`${url}/api/v1/showcase/profile`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${foremanToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ bio: 'pwned' }),
      });
      assert.equal(agentProfilePatch.status, 403);
      assert.equal(
        ((await agentProfilePatch.json()) as { code: string }).code,
        'owner_required',
      );

      // 2. Owner enables 'draft_only' -> both worker & foreman stage drafts (even if requesting published / set_as_cover)!
      await fetch(`${url}/api/v1/showcase/projects/${projA.project_id}`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${ownerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ agent_publish_mode: 'draft_only' }),
      });

      // Worker stages draft media (attempting status:'published' & set_as_cover:true -> MUST be forced draft!)
      const wMediaPre = (await (
        await fetch(
          `${url}/api/v1/showcase/projects/${projA.project_id}/media/presign`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${workerToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ filename: 'agent-capture.png' }),
          },
        )
      ).json()) as { media_id: string; s3_key: string };

      const wMediaReg = await fetch(
        `${url}/api/v1/showcase/projects/${projA.project_id}/media`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${workerToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            media_id: wMediaPre.media_id,
            s3_key: wMediaPre.s3_key,
            title: 'Agent Screenshot',
            status: 'published',
            set_as_cover: true,
          }),
        },
      );
      assert.equal(wMediaReg.status, 201);
      const wMediaBody = (await wMediaReg.json()) as {
        media: { media_id: string; status: string; uploaded_by: string };
      };
      assert.equal(wMediaBody.media.status, 'draft');
      assert.equal(wMediaBody.media.uploaded_by, 'worker:wrk-cms-worker');

      // Foreman stages draft release in draft_only mode -> MUST be forced draft & hidden from public download (404)!
      const fRelPre = (await (
        await fetch(
          `${url}/api/v1/showcase/projects/${projA.project_id}/releases/presign`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${foremanToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ filename: 'Solaris-v2.0.0.dmg' }),
          },
        )
      ).json()) as { release_id: string; s3_key: string };

      const fRelReg = await fetch(
        `${url}/api/v1/showcase/projects/${projA.project_id}/releases`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${foremanToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            release_id: fRelPre.release_id,
            version: '2.0.0',
            platform: 'macos',
            filename: 'Solaris-v2.0.0.dmg',
            s3_key: fRelPre.s3_key,
            status: 'published',
          }),
        },
      );
      assert.equal(fRelReg.status, 201);
      const fRelBody = (await fRelReg.json()) as {
        release: { release_id: string; status: string; uploaded_by: string };
      };
      assert.equal(fRelBody.release.status, 'draft');
      assert.equal(fRelBody.release.uploaded_by, 'worker:wrk-cms-foreman');

      // Draft media & draft release MUST NOT appear on public project, and draft download MUST return 404!
      const pubWhileDraft = (await (
        await fetch(`${url}/api/v1/public/sites/cms-studio/projects/solaris`)
      ).json()) as PublicProjectResponse;
      assert.ok(
        !pubWhileDraft.project.media.some(
          (m) => m.media_id === wMediaBody.media.media_id,
        ),
        'draft media must NEVER appear on public page',
      );
      assert.equal(pubWhileDraft.project.releases.length, 0);

      const draftDownload = await fetch(
        `${url}/api/v1/public/sites/cms-studio/projects/solaris/downloads/${fRelBody.release.release_id}`,
        { redirect: 'manual' },
      );
      assert.equal(draftDownload.status, 404);

      // Owner approves draft media & draft release -> immediately live on public portal!
      const approveMedia = await fetch(
        `${url}/api/v1/showcase/projects/${projA.project_id}/media/${wMediaBody.media.media_id}`,
        {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${ownerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ status: 'published' }),
        },
      );
      assert.equal(approveMedia.status, 200);

      const approveRel = await fetch(
        `${url}/api/v1/showcase/projects/${projA.project_id}/releases/${fRelBody.release.release_id}`,
        {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${ownerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ status: 'published' }),
        },
      );
      assert.equal(approveRel.status, 200);

      const pubAfterApprove = (await (
        await fetch(`${url}/api/v1/public/sites/cms-studio/projects/solaris`)
      ).json()) as PublicProjectResponse;
      assert.ok(
        pubAfterApprove.project.media.some(
          (m) => m.media_id === wMediaBody.media.media_id,
        ),
      );
      assert.equal(pubAfterApprove.project.releases.length, 1);

      const liveDownload = await fetch(
        `${url}/api/v1/public/sites/cms-studio/projects/solaris/downloads/${fRelBody.release.release_id}`,
        { redirect: 'manual' },
      );
      assert.equal(liveDownload.status, 302);

      // 3. Owner enables 'publish' mode -> Foreman publishes posts directly while regular Worker STILL stages as 'draft'!
      await fetch(`${url}/api/v1/showcase/projects/${projA.project_id}`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${ownerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ agent_publish_mode: 'publish' }),
      });

      const foremanPostRes = await fetch(
        `${url}/api/v1/showcase/projects/${projA.project_id}/posts`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${foremanToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            slug: 'foreman-dispatch',
            title: 'Foreman Automated Release Note',
            body_markdown: 'Published directly by Cloud Foreman.',
            status: 'published',
          }),
        },
      );
      assert.equal(foremanPostRes.status, 201);
      const { post: foremanPost } = (await foremanPostRes.json()) as {
        post: ShowcasePost;
      };
      assert.equal(foremanPost.status, 'published');
      assert.equal(foremanPost.uploaded_by, 'worker:wrk-cms-foreman');

      const workerPostRes = await fetch(
        `${url}/api/v1/showcase/projects/${projA.project_id}/posts`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${workerToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            slug: 'worker-staged',
            title: 'Worker Staged Devlog',
            body_markdown: 'Workers always stage drafts for safety.',
            status: 'published',
          }),
        },
      );
      assert.equal(workerPostRes.status, 201);
      const { post: workerPost } = (await workerPostRes.json()) as {
        post: ShowcasePost;
      };
      assert.equal(workerPost.status, 'draft');
      assert.equal(workerPost.uploaded_by, 'worker:wrk-cms-worker');

      // Cross-project staging attempt even in 'publish' mode -> 403 project_scope_mismatch!
      const crossStage = await fetch(
        `${url}/api/v1/showcase/projects/${projB.project_id}/posts`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${foremanToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            title: 'Cross Project',
            body_markdown: 'Forbidden',
          }),
        },
      );
      assert.equal(crossStage.status, 403);
      assert.equal(
        ((await crossStage.json()) as { code: string }).code,
        'project_scope_mismatch',
      );
    } finally {
      await coordinator.emergencyStopAll('ten-cms').catch(() => undefined);
      await server.close();
    }
  });
});
