import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  ScanCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  ControlPlaneServer,
  CoordinatorEngine,
  Hs256JwtVerifier,
  signHs256Jwt,
} from '../src/coordinator/index.js';
import { MockMachineProvider } from '../src/machines/index.js';
import {
  DynamoDbProjectStore,
  InMemoryProjectStore,
  ProjectService,
  normalizeMountPath,
  projectPartitionKey,
} from '../src/projects/index.js';
import { InMemorySnapshotIndexStore } from '../src/snapshot/index.js';
import {
  InMemoryByokVault,
  InMemoryTenantStore,
  NoopIdentityAdmin,
  TenantService,
} from '../src/tenants/index.js';
import type { MachineSpec, WorkerRecord } from '../src/types.js';
import { MockAcpServer } from './mock-acp-server.js';

const JWT_SECRET = 'exorig-wave7-projects-test-secret-32chars!';

const cpuSpec: MachineSpec = {
  os: 'linux',
  compute: 'cpu-small',
  display: 'headless',
  scratchNvme: false,
  pricing: 'spot',
  imageId: 'ami-linux-headless-001',
  ttlIdleMinutes: 20,
  ttlMaxMinutes: 240,
};

describe('Wave 7: Bootstrap Admin Workspace, Projects & Multi-Repo Mounts, Project-Scoped Workers, and Clean Workspace Endpoints', () => {
  const acpServer = new MockAcpServer({
    agentName: 'claude-code',
    loadSession: true,
  });
  let acpUrl = '';

  before(async () => {
    acpUrl = await acpServer.start();
  });

  after(async () => {
    await acpServer.stop();
  });

  it('allows Bootstrap Admin to create workspace via POST /api/v1/tenant/bootstrap and rejects non-admins with 403', async () => {
    const tenantStore = new InMemoryTenantStore();
    const tenantService = new TenantService({
      store: tenantStore,
      identityAdmin: new NoopIdentityAdmin(),
      byokVault: new InMemoryByokVault(),
      tenantMode: 'invite',
      bootstrapAdminEmail: 'owner@example.com',
    });
    const projectService = new ProjectService({
      store: new InMemoryProjectStore(),
    });
    const coordinator = new CoordinatorEngine({
      machineProvider: new MockMachineProvider({
        sidecarUrlFactory: () => acpUrl,
      }),
      snapshotStore: new InMemorySnapshotIndexStore(),
    });
    const server = new ControlPlaneServer({
      coordinator,
      jwtVerifier: new Hs256JwtVerifier(JWT_SECRET),
      tenantService,
      projectService,
    });
    const { url } = await server.listen(0);

    try {
      const nonAdminToken = signHs256Jwt(
        { sub: 'sub-regular', email: 'regular@example.com' },
        JWT_SECRET,
      );
      const forbidRes = await fetch(`${url}/api/v1/tenant/bootstrap`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${nonAdminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ workspace_name: 'unauthorized-ws' }),
      });
      assert.equal(forbidRes.status, 403);

      const ownerToken = signHs256Jwt(
        { sub: 'sub-owner', email: 'owner@example.com' },
        JWT_SECRET,
      );

      // Before bootstrap -> needs_onboarding: true, is_admin: true
      const meBefore = (await (
        await fetch(`${url}/api/v1/me`, {
          headers: { Authorization: `Bearer ${ownerToken}` },
        })
      ).json()) as { is_admin: boolean; needs_onboarding: boolean; tenant_id?: string };
      assert.equal(meBefore.is_admin, true);
      assert.equal(meBefore.needs_onboarding, true);

      // Bootstrap creates workspace + binds USER#<sub>
      const bootRes = await fetch(`${url}/api/v1/tenant/bootstrap`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workspace_name: 'Core Engineering',
          budget_usd_monthly: 250,
          max_concurrent_machines: 6,
        }),
      });
      assert.equal(bootRes.status, 201);
      const booted = (await bootRes.json()) as {
        tenant_id: string;
        tenant: { name: string; budget_usd_monthly: number; max_concurrent_machines: number };
        role: string;
        token_refresh_required: boolean;
      };
      assert.ok(booted.tenant_id.startsWith('tnt-'));
      assert.equal(booted.tenant.name, 'Core Engineering');
      assert.equal(booted.tenant.budget_usd_monthly, 250);
      assert.equal(booted.tenant.max_concurrent_machines, 6);
      assert.equal(booted.role, 'admin');
      assert.equal(booted.token_refresh_required, false);

      // Immediately after bootstrap, same token resolves tenant_id & needs_onboarding: false
      const meAfter = (await (
        await fetch(`${url}/api/v1/me`, {
          headers: { Authorization: `Bearer ${ownerToken}` },
        })
      ).json()) as { needs_onboarding: boolean; tenant_id: string; role: string };
      assert.equal(meAfter.needs_onboarding, false);
      assert.equal(meAfter.tenant_id, booted.tenant_id);
      assert.equal(meAfter.role, 'admin');

      // Second bootstrap attempt fails cleanly with 409 Conflict
      const dupRes = await fetch(`${url}/api/v1/tenant/bootstrap`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ workspace_name: 'Duplicate' }),
      });
      assert.equal(dupRes.status, 409);

      // Fresh workspace clean endpoints ALL return 200 (never 404)
      const budgetRes = await fetch(`${url}/api/v1/budget`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      assert.equal(budgetRes.status, 200);
      const budget = (await budgetRes.json()) as {
        budget_usd_monthly: number;
        spent_usd: number;
        running_machines: number;
        hourly_burn_rate_usd: number;
      };
      assert.equal(budget.budget_usd_monthly, 250);
      assert.equal(budget.spent_usd, 0);
      assert.equal(budget.running_machines, 0);
      assert.equal(budget.hourly_burn_rate_usd, 0);

      for (const [ep, field] of [
        ['/api/v1/approvals', 'approvals'],
        ['/api/v1/checkpoints', 'checkpoints'],
        ['/api/v1/leases', 'leases'],
        ['/api/v1/projects', 'projects'],
      ] as const) {
        const res = await fetch(`${url}${ep}`, {
          headers: { Authorization: `Bearer ${ownerToken}` },
        });
        assert.equal(res.status, 200, `Expected 200 on ${ep}`);
        const json = (await res.json()) as Record<string, unknown>;
        assert.deepEqual(json[field], []);
      }
    } finally {
      await server.close();
    }
  });

  it('supports Project & Multi-Repo CRUD, mount path validation, cross-tenant isolation, repo sync, and project-scoped workers', async () => {
    // Unit-check mount path normalization & traversal blocking
    assert.equal(normalizeMountPath('/workspace/services/api/'), 'services/api');
    assert.equal(normalizeMountPath('apps/web'), 'apps/web');
    assert.throws(() => normalizeMountPath('../escape'));
    assert.throws(() => normalizeMountPath('C:\\windows\\system32'));
    assert.throws(() => normalizeMountPath('/workspace'));

    const projectStore = new InMemoryProjectStore();
    let l2ImportCalled = false;
    const projectService = new ProjectService({
      store: projectStore,
      l2GatewayUrl: 'http://l2-mock.internal:8081',
      fetchFn: (async (input: string | URL) => {
        if (String(input).includes('/bridge/import')) {
          l2ImportCalled = true;
          return new Response(
            JSON.stringify({
              revision: 'rev-sync-001',
              repos: [],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response('{}', { status: 404 });
      }) as typeof fetch,
    });

    const coordinator = new CoordinatorEngine({
      machineProvider: new MockMachineProvider({
        sidecarUrlFactory: () => acpUrl,
      }),
      snapshotStore: new InMemorySnapshotIndexStore(),
    });
    const server = new ControlPlaneServer({
      coordinator,
      jwtVerifier: new Hs256JwtVerifier(JWT_SECRET),
      tenantService: new TenantService({
        store: new InMemoryTenantStore(),
        identityAdmin: new NoopIdentityAdmin(),
        byokVault: new InMemoryByokVault(),
      }),
      projectService,
    });
    const { url } = await server.listen(0);

    const tokenA = signHs256Jwt(
      { sub: 'u-a', tenant_id: 'tnt-a', role: 'admin' },
      JWT_SECRET,
    );
    const tokenB = signHs256Jwt(
      { sub: 'u-b', tenant_id: 'tnt-b', role: 'admin' },
      JWT_SECRET,
    );

    try {
      // 1. Create project with initial repo mount
      const createRes = await fetch(`${url}/api/v1/projects`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokenA}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: 'Platform Core',
          description: 'Multi-repo service stack',
          default_machine_preset: 'code-cpu',
          default_agent: 'claude-code',
          repos: [
            {
              alias: 'backend',
              git_url: 'https://github.com/example/backend.git',
              default_branch: 'main',
              mount_path: '/workspace/services/backend',
              large_file_policy: 'inline',
            },
          ],
        }),
      });
      assert.equal(createRes.status, 201);
      const { project } = (await createRes.json()) as {
        project: {
          project_id: string;
          slug: string;
          repos: Array<{ repo_id: string; mount_path: string; alias: string }>;
        };
      };
      assert.equal(project.slug, 'platform-core');
      assert.equal(project.repos.length, 1);
      assert.equal(project.repos[0].mount_path, 'services/backend');

      // 2. Cross-tenant isolation: Tenant B cannot access Tenant A's project
      const crossRes = await fetch(
        `${url}/api/v1/projects/${project.project_id}`,
        { headers: { Authorization: `Bearer ${tokenB}` } },
      );
      assert.equal(crossRes.status, 404);

      // 3. Reject overlapping mount path (services/backend/sub) with 409
      const overlapRes = await fetch(
        `${url}/api/v1/projects/${project.project_id}/repos`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            alias: 'sub',
            git_url: 'https://github.com/example/sub.git',
            mount_path: 'services/backend/sub',
          }),
        },
      );
      assert.equal(overlapRes.status, 409);

      // 4. Reject path traversal mount path with 400
      const traversalRes = await fetch(
        `${url}/api/v1/projects/${project.project_id}/repos`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            alias: 'evil',
            git_url: 'https://github.com/example/evil.git',
            mount_path: '../outside',
          }),
        },
      );
      assert.equal(traversalRes.status, 400);

      // 5. Add a second valid non-overlapping repo mount
      const addRepoRes = await fetch(
        `${url}/api/v1/projects/${project.project_id}/repos`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            alias: 'frontend',
            git_url: 'https://github.com/example/frontend.git',
            default_branch: 'main',
            mount_path: 'apps/web',
            large_file_policy: 'manifest-pointer',
          }),
        },
      );
      assert.equal(addRepoRes.status, 201);
      const added = (await addRepoRes.json()) as {
        repo: { repo_id: string; mount_path: string };
        project: { repos: unknown[] };
      };
      assert.equal(added.repo.mount_path, 'apps/web');
      assert.equal(added.project.repos.length, 2);

      // 6. Update repo branch and mount path
      const patchRepoRes = await fetch(
        `${url}/api/v1/projects/${project.project_id}/repos/${added.repo.repo_id}`,
        {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${tokenA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            default_branch: 'develop',
            mount_path: 'apps/console',
          }),
        },
      );
      assert.equal(patchRepoRes.status, 200);
      const patchedRepo = (await patchRepoRes.json()) as {
        repo: { default_branch: string; mount_path: string };
      };
      assert.equal(patchedRepo.repo.default_branch, 'develop');
      assert.equal(patchedRepo.repo.mount_path, 'apps/console');

      // 7. Sync repos -> delegates to L2 bridge import
      const syncRes = await fetch(
        `${url}/api/v1/projects/${project.project_id}/repos/sync`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${tokenA}` },
        },
      );
      assert.equal(syncRes.status, 200);
      const syncBody = (await syncRes.json()) as {
        status: string;
        repos: Array<{ synced_sha?: string }>;
      };
      assert.equal(l2ImportCalled, true);
      assert.equal(syncBody.status, 'synced');
      assert.equal(syncBody.repos[0].synced_sha, 'rev-sync-001');

      // 8. Project-scoped workers: create workers in 2 projects & filter via ?project_id=
      const p2Res = await fetch(`${url}/api/v1/projects`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokenA}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ name: 'Second Project' }),
      });
      const { project: project2 } = (await p2Res.json()) as {
        project: { project_id: string };
      };

      const w1Res = await fetch(`${url}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokenA}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-p1',
          project_id: project.project_id,
          agentProfile: 'claude-code',
          machineSpec: cpuSpec,
          objective: 'Work on project 1',
        }),
      });
      assert.equal(w1Res.status, 201);

      const w2Res = await fetch(`${url}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokenA}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-p2',
          project_id: project2.project_id,
          agentProfile: 'codex',
          machineSpec: cpuSpec,
          objective: 'Work on project 2',
        }),
      });
      assert.equal(w2Res.status, 201);

      const filtered = (await (
        await fetch(
          `${url}/api/v1/workers?project_id=${encodeURIComponent(project.project_id)}`,
          { headers: { Authorization: `Bearer ${tokenA}` } },
        )
      ).json()) as { workers: WorkerRecord[] };
      assert.equal(filtered.workers.length, 1);
      assert.equal(filtered.workers[0].workerId, 'wrk-p1');
      assert.equal(filtered.workers[0].project_id, project.project_id);

      // Verify /api/v1/budget reflects live running machines & burn rate
      const budgetLive = (await (
        await fetch(`${url}/api/v1/budget`, {
          headers: { Authorization: `Bearer ${tokenA}` },
        })
      ).json()) as { running_machines: number; hourly_burn_rate_usd: number };
      assert.equal(budgetLive.running_machines, 2);
      assert.ok(budgetLive.hourly_burn_rate_usd > 0);

      // 9. Remove repo & delete project
      const delRepoRes = await fetch(
        `${url}/api/v1/projects/${project.project_id}/repos/${added.repo.repo_id}`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${tokenA}` },
        },
      );
      assert.equal(delRepoRes.status, 200);

      const delProjRes = await fetch(
        `${url}/api/v1/projects/${project2.project_id}`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${tokenA}` },
        },
      );
      assert.equal(delProjRes.status, 200);

      await coordinator.emergencyStopAll('tnt-a');
    } finally {
      await server.close();
    }
  });

  it('persists projects cleanly in DynamoDbProjectStore reusing exorig-tenants table', async () => {
    const table = new Map<string, Record<string, unknown>>();
    const ddbProjectStore = new DynamoDbProjectStore({
      tableName: 'exorig-tenants',
      region: 'us-east-2',
      docClient: {
        send: async (cmd: unknown) => {
          if (cmd instanceof PutCommand) {
            const item = cmd.input.Item as Record<string, unknown>;
            table.set(String(item.tenant_id), { ...item });
            return {};
          }
          if (cmd instanceof GetCommand) {
            return { Item: table.get(String(cmd.input.Key?.tenant_id)) };
          }
          if (cmd instanceof DeleteCommand) {
            table.delete(String(cmd.input.Key?.tenant_id));
            return {};
          }
          if (cmd instanceof ScanCommand) {
            const tid = cmd.input.ExpressionAttributeValues?.[':tid'];
            const type = cmd.input.ExpressionAttributeValues?.[':type'];
            const items = Array.from(table.values()).filter(
              (it) => it.item_type === type && it.owner_tenant_id === tid,
            );
            return { Items: items };
          }
          return {};
        },
      } as never,
    });

    const svc = new ProjectService({ store: ddbProjectStore });
    const created = await svc.createProject('tnt-ddb', {
      name: 'Cloud Pipeline',
      default_machine_preset: 'gpu-render',
      default_agent: 'antigravity',
    });

    const pk = projectPartitionKey('tnt-ddb', created.project_id);
    assert.ok(table.has(pk));
    assert.equal(table.get(pk)?.item_type, 'project');

    const listed = await svc.listProjects('tnt-ddb');
    assert.equal(listed.length, 1);
    assert.equal(listed[0].project_id, created.project_id);
    assert.equal(listed[0].default_machine_preset, 'gpu-render');

    await svc.deleteProject('tnt-ddb', created.project_id);
    assert.equal((await svc.listProjects('tnt-ddb')).length, 0);
  });
});
