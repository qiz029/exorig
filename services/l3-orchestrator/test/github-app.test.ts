import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import {
  CreateSecretCommand,
  DeleteSecretCommand,
  GetSecretValueCommand,
  PutSecretValueCommand,
} from '@aws-sdk/client-secrets-manager';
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
import {
  GitHubAppClient,
  GitHubService,
  InMemoryGitHubPatVault,
  SecretsManagerGitHubPatVault,
  buildGitHubPatSecretName,
  parseGitHubOwnerRepo,
} from '../src/github/index.js';
import { MockMachineProvider } from '../src/machines/index.js';
import { InMemoryProjectStore, ProjectService } from '../src/projects/index.js';
import { InMemorySnapshotIndexStore } from '../src/snapshot/index.js';
import {
  DynamoDbTenantStore,
  InMemoryByokVault,
  InMemoryTenantStore,
  NoopIdentityAdmin,
  TenantService,
  githubInstallationPartitionKey,
} from '../src/tenants/index.js';

const JWT_SECRET = 'exorig-wave11-github-app-secret-32chars!';

function b64urlDecode(input: string): Buffer {
  const norm = input.replaceAll('-', '+').replaceAll('_', '/');
  const pad = norm.length % 4 === 0 ? '' : '='.repeat(4 - (norm.length % 4));
  return Buffer.from(norm + pad, 'base64');
}

describe('Wave 11: GitHub App Multi-Tenant Auth, 1-Hour Installation Tokens, Real PR Creation & PAT Fallback', () => {
  const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const privateKeyPem = rsa.privateKey
    .export({ type: 'pkcs1', format: 'pem' })
    .toString();

  let mockServer: http.Server;
  let mockBaseUrl = '';
  const createdPrCalls: Array<{ path: string; body: Record<string, unknown>; auth: string }> = [];
  const l2ExportHeaders: Array<{ gitToken?: string; bodyAuthToken?: string }> = [];
  let prAlreadyExistsMode = false;

  before(async () => {
    mockServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) {
        chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      }
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const auth = String(req.headers.authorization ?? '');

      // OAuth code exchange
      if (req.method === 'POST' && url.pathname === '/login/oauth/access_token') {
        const body = JSON.parse(rawBody) as { code?: string };
        if (body.code === 'valid-oauth-code') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ access_token: 'ghu_mock_user_token_abc' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'bad_verification_code' }));
        return;
      }

      // User installations ownership verification
      if (req.method === 'GET' && url.pathname === '/user/installations') {
        if (auth !== 'Bearer ghu_mock_user_token_abc') {
          res.writeHead(401);
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            total_count: 1,
            installations: [
              {
                id: 55501,
                account: { login: 'acme-studio', type: 'Organization' },
                repository_selection: 'selected',
              },
            ],
          }),
        );
        return;
      }

      // Mint 1-hour installation access token (verifies RS256 App JWT!)
      if (
        req.method === 'POST' &&
        url.pathname === '/app/installations/55501/access_tokens'
      ) {
        const jwt = auth.replace(/^Bearer\s+/i, '');
        const [h, p, s] = jwt.split('.');
        const ok = crypto.verify(
          'RSA-SHA256',
          Buffer.from(`${h}.${p}`),
          rsa.publicKey,
          b64urlDecode(s),
        );
        if (!ok) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: 'Invalid App JWT signature' }));
          return;
        }
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            token: 'ghs_short_lived_1hr_token_xyz',
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
          }),
        );
        return;
      }

      // List installation repositories
      if (req.method === 'GET' && url.pathname === '/installation/repositories') {
        if (auth !== 'Bearer ghs_short_lived_1hr_token_xyz') {
          res.writeHead(401);
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            total_count: 2,
            repositories: [
              {
                id: 101,
                full_name: 'acme-studio/core-app',
                name: 'core-app',
                owner: { login: 'acme-studio' },
                private: true,
                default_branch: 'main',
                clone_url: 'https://github.com/acme-studio/core-app.git',
                html_url: 'https://github.com/acme-studio/core-app',
              },
              {
                id: 102,
                full_name: 'acme-studio/shared-lib',
                name: 'shared-lib',
                owner: { login: 'acme-studio' },
                private: true,
                default_branch: 'main',
                clone_url: 'https://github.com/acme-studio/shared-lib.git',
                html_url: 'https://github.com/acme-studio/shared-lib',
              },
            ],
          }),
        );
        return;
      }

      // Create Pull Request (with 422 idempotency branch)
      if (
        req.method === 'POST' &&
        url.pathname === '/repos/acme-studio/core-app/pulls'
      ) {
        const body = JSON.parse(rawBody) as Record<string, unknown>;
        createdPrCalls.push({ path: url.pathname, body, auth });
        if (prAlreadyExistsMode) {
          res.writeHead(422, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              message: 'Validation Failed',
              errors: [{ message: 'A pull request already exists' }],
            }),
          );
          return;
        }
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            number: 42,
            html_url: 'https://github.com/acme-studio/core-app/pull/42',
            title: body.title,
          }),
        );
        return;
      }

      // Idempotent lookup of existing open PR
      if (
        req.method === 'GET' &&
        url.pathname === '/repos/acme-studio/core-app/pulls'
      ) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify([
            {
              number: 42,
              html_url: 'https://github.com/acme-studio/core-app/pull/42',
              title: 'Existing PR for checkpoint',
            },
          ]),
        );
        return;
      }

      // Mock L2 multi-repo checkpoint export endpoint
      if (
        req.method === 'POST' &&
        /^\/v1\/projects\/[^/]+\/bridge\/export$/.test(url.pathname)
      ) {
        const body = JSON.parse(rawBody) as {
          checkpoint_id: string;
          auth_token?: string;
          repos: Array<{ repo_id: string; alias: string; git_url: string }>;
        };
        l2ExportHeaders.push({
          gitToken: req.headers['x-git-auth-token'] as string | undefined,
          bodyAuthToken: body.auth_token,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            checkpoint_id: body.checkpoint_id,
            exports: [
              {
                repo_id: body.repos[0].repo_id,
                alias: body.repos[0].alias,
                git_url: body.repos[0].git_url,
                skipped: false,
                branch: `exorig/cp-${body.checkpoint_id}`,
                pr_title: `Checkpoint ${body.checkpoint_id}: ${body.repos[0].alias}`,
                pr_body: 'Automated multi-repo export.',
              },
              {
                repo_id: body.repos[1].repo_id,
                alias: body.repos[1].alias,
                git_url: body.repos[1].git_url,
                skipped: true,
                reason: 'no changes in mounted subtree',
              },
            ],
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) =>
      mockServer.listen(0, '127.0.0.1', () => resolve()),
    );
    const addr = mockServer.address() as AddressInfo;
    mockBaseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  });

  it('signs valid RS256 GitHub App JWTs (iat - 60, exp + 540, iss = app_id)', async () => {
    const client = new GitHubAppClient({
      staticConfig: {
        app_id: '123456',
        app_slug: 'exorig-dev',
        client_id: 'Iv1.testclient',
        client_secret: 'test-client-secret',
        private_key_pem: privateKeyPem,
      },
      apiBaseUrl: mockBaseUrl,
      oauthBaseUrl: mockBaseUrl,
    });

    const fixedNow = 1_700_000_000;
    const jwt = await client.signAppJwt(fixedNow);
    const parts = jwt.split('.');
    assert.equal(parts.length, 3);

    const header = JSON.parse(b64urlDecode(parts[0]).toString('utf8')) as {
      alg: string;
      typ: string;
    };
    const payload = JSON.parse(b64urlDecode(parts[1]).toString('utf8')) as {
      iat: number;
      exp: number;
      iss: string;
    };
    assert.equal(header.alg, 'RS256');
    assert.equal(payload.iat, fixedNow - 60);
    assert.equal(payload.exp, fixedNow + 540);
    assert.equal(payload.iss, '123456');

    const verified = crypto.verify(
      'RSA-SHA256',
      Buffer.from(`${parts[0]}.${parts[1]}`),
      rsa.publicKey,
      b64urlDecode(parts[2]),
    );
    assert.equal(verified, true);

    assert.deepEqual(
      parseGitHubOwnerRepo('https://github.com/acme-studio/core-app.git'),
      { owner: 'acme-studio', repo: 'core-app' },
    );
    assert.deepEqual(
      parseGitHubOwnerRepo('git@github.com:acme-studio/core-app.git'),
      { owner: 'acme-studio', repo: 'core-app' },
    );
  });

  it('rejects hijacked installation_id with 403, connects verified installation, isolates tenants, protects PAT plaintext, and opens real PRs', async () => {
    const tenantStore = new InMemoryTenantStore();
    const patVault = new InMemoryGitHubPatVault();
    const projectStore = new InMemoryProjectStore();
    const projectService = new ProjectService({
      store: projectStore,
      l2GatewayUrl: mockBaseUrl,
    });
    const appClient = new GitHubAppClient({
      staticConfig: {
        app_id: '123456',
        app_slug: 'exorig-dev',
        client_id: 'Iv1.testclient',
        client_secret: 'test-client-secret',
        private_key_pem: privateKeyPem,
      },
      apiBaseUrl: mockBaseUrl,
      oauthBaseUrl: mockBaseUrl,
    });
    const githubService = new GitHubService({
      appClient,
      tenantStore,
      patVault,
      l2GatewayUrl: mockBaseUrl,
    });

    const server = new ControlPlaneServer({
      coordinator: new CoordinatorEngine({
        machineProvider: new MockMachineProvider(),
        snapshotStore: new InMemorySnapshotIndexStore(),
      }),
      jwtVerifier: new Hs256JwtVerifier(JWT_SECRET),
      tenantService: new TenantService({
        store: tenantStore,
        identityAdmin: new NoopIdentityAdmin(),
        byokVault: new InMemoryByokVault(),
      }),
      projectService,
      githubService,
      l2GatewayUrl: mockBaseUrl,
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
      // 1. CRITICAL SECURITY TEST: Hijacked installation_id (99999 not owned by user) MUST fail with 403!
      const hijackRes = await fetch(`${url}/api/v1/tenant/github/callback`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokenA}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          code: 'valid-oauth-code',
          installation_id: 99999,
          setup_action: 'install',
        }),
      });
      assert.equal(hijackRes.status, 403);

      // 2. Verified installation callback (55501 owned by user) succeeds and lists repos
      const cbRes = await fetch(`${url}/api/v1/tenant/github/callback`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokenA}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          code: 'valid-oauth-code',
          installation_id: 55501,
          setup_action: 'install',
        }),
      });
      assert.equal(cbRes.status, 200);
      const cbData = (await cbRes.json()) as {
        installation: { installation_id: number; account_login: string };
        repos: Array<{ full_name: string }>;
      };
      assert.equal(cbData.installation.installation_id, 55501);
      assert.equal(cbData.installation.account_login, 'acme-studio');
      assert.equal(cbData.repos.length, 2);

      // 3. Status endpoint reflects connected installation & install_url
      const statusA = (await (
        await fetch(`${url}/api/v1/tenant/github/status`, {
          headers: { Authorization: `Bearer ${tokenA}` },
        })
      ).json()) as {
        app_configured: boolean;
        app_slug: string;
        install_url: string;
        installations: Array<{ installation_id: number }>;
      };
      assert.equal(statusA.app_configured, true);
      assert.equal(statusA.app_slug, 'exorig-dev');
      assert.equal(
        statusA.install_url,
        'https://github.com/apps/exorig-dev/installations/new',
      );
      assert.equal(statusA.installations.length, 1);

      // Cross-tenant isolation: Tenant B sees 0 installations & cannot delete Tenant A's installation
      const statusB = (await (
        await fetch(`${url}/api/v1/tenant/github/status`, {
          headers: { Authorization: `Bearer ${tokenB}` },
        })
      ).json()) as { installations: unknown[] };
      assert.equal(statusB.installations.length, 0);

      const delCross = await fetch(
        `${url}/api/v1/tenant/github/installations/55501`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${tokenB}` },
        },
      );
      assert.equal(delCross.status, 404);

      // 4. List authorized repos via GET /api/v1/tenant/github/repos
      const reposRes = (await (
        await fetch(`${url}/api/v1/tenant/github/repos`, {
          headers: { Authorization: `Bearer ${tokenA}` },
        })
      ).json()) as { repos: Array<{ full_name: string }> };
      assert.equal(reposRes.repos.length, 2);
      assert.equal(reposRes.repos[0].full_name, 'acme-studio/core-app');

      // 5. Real multi-repo checkpoint export -> L2 bridge (transient 1-hr token) -> real GitHub PR!
      const project = await projectService.createProject('tnt-a', {
        name: 'Acme Platform',
        repos: [
          {
            alias: 'core-app',
            git_url: 'https://github.com/acme-studio/core-app.git',
            default_branch: 'main',
            mount_path: 'app',
          },
          {
            alias: 'shared-lib',
            git_url: 'https://github.com/acme-studio/shared-lib.git',
            default_branch: 'main',
            mount_path: 'lib',
          },
        ],
      });

      prAlreadyExistsMode = false;
      const exportRes = await fetch(
        `${url}/api/v1/projects/${project.project_id}/checkpoints/cp-001/export`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${tokenA}` },
        },
      );
      assert.equal(exportRes.status, 200);
      const exportBody = (await exportRes.json()) as {
        exports: Array<{
          alias: string;
          skipped: boolean;
          pr_number?: number;
          pr_url?: string;
        }>;
      };
      assert.equal(exportBody.exports.length, 2);
      assert.equal(exportBody.exports[0].skipped, false);
      assert.equal(exportBody.exports[0].pr_number, 42);
      assert.equal(
        exportBody.exports[0].pr_url,
        'https://github.com/acme-studio/core-app/pull/42',
      );
      assert.equal(exportBody.exports[1].skipped, true);

      // Verify L2 bridge received transient 1-hr installation token
      assert.equal(
        l2ExportHeaders[0].gitToken,
        'ghs_short_lived_1hr_token_xyz',
      );
      assert.equal(
        l2ExportHeaders[0].bodyAuthToken,
        'ghs_short_lived_1hr_token_xyz',
      );

      // Idempotent retry when PR already exists (422 -> GET existing PR)
      prAlreadyExistsMode = true;
      const exportRetryRes = await fetch(
        `${url}/api/v1/projects/${project.project_id}/checkpoints/cp-001/export`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${tokenA}` },
        },
      );
      assert.equal(exportRetryRes.status, 200);
      const exportRetry = (await exportRetryRes.json()) as {
        exports: Array<{ pr_number?: number; pr_url?: string }>;
      };
      assert.equal(exportRetry.exports[0].pr_number, 42);

      // 6. Fine-Grained PAT fallback: NEVER returns plaintext!
      const rawPat = 'github_pat_11ABCDEFG_super_secret_token_8765';
      const putPatRes = await fetch(`${url}/api/v1/tenant/github/pat`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${tokenA}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ token: rawPat }),
      });
      assert.equal(putPatRes.status, 200);
      const putPatText = await putPatRes.text();
      assert.ok(!putPatText.includes('super_secret_token'));
      const putPatJson = JSON.parse(putPatText) as {
        pat_configured: boolean;
        pat_last4: string;
      };
      assert.equal(putPatJson.pat_configured, true);
      assert.equal(putPatJson.pat_last4, '8765');

      const statusAfterPatText = await (
        await fetch(`${url}/api/v1/tenant/github/status`, {
          headers: { Authorization: `Bearer ${tokenA}` },
        })
      ).text();
      assert.ok(!statusAfterPatText.includes('super_secret_token'));
      assert.ok(statusAfterPatText.includes('"pat_last4":"8765"'));

      const delPatRes = await fetch(`${url}/api/v1/tenant/github/pat`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      assert.equal(delPatRes.status, 200);

      // 7. Disconnect installation
      const delInstRes = await fetch(
        `${url}/api/v1/tenant/github/installations/55501`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${tokenA}` },
        },
      );
      assert.equal(delInstRes.status, 200);
    } finally {
      await server.close();
    }
  });

  it('persists GHINST#<tid>#<id> in DynamoDbTenantStore and PAT under exorig/tenants/{tid}/git/github in Secrets Manager', async () => {
    assert.throws(() => buildGitHubPatSecretName('../evil'));
    assert.equal(
      buildGitHubPatSecretName('tnt-gh'),
      'exorig/tenants/tnt-gh/git/github',
    );

    const secrets = new Map<string, string>();
    const smPat = new SecretsManagerGitHubPatVault({
      region: 'us-east-2',
      client: {
        send: async (cmd: unknown) => {
          if (cmd instanceof PutSecretValueCommand) {
            if (!secrets.has(cmd.input.SecretId!)) {
              const e = new Error('not found');
              e.name = 'ResourceNotFoundException';
              throw e;
            }
            secrets.set(cmd.input.SecretId!, cmd.input.SecretString!);
            return {};
          }
          if (cmd instanceof CreateSecretCommand) {
            secrets.set(cmd.input.Name!, cmd.input.SecretString!);
            return {};
          }
          if (cmd instanceof GetSecretValueCommand) {
            const v = secrets.get(cmd.input.SecretId!);
            if (!v) {
              const e = new Error('not found');
              e.name = 'ResourceNotFoundException';
              throw e;
            }
            return { SecretString: v };
          }
          if (cmd instanceof DeleteSecretCommand) {
            secrets.delete(cmd.input.SecretId!);
            return {};
          }
          return {};
        },
      } as never,
    });

    const meta = await smPat.setPat('tnt-gh', 'github_pat_test_secret_4321');
    assert.equal(meta.configured, true);
    assert.equal(meta.last4, '4321');
    assert.ok(secrets.has('exorig/tenants/tnt-gh/git/github'));
    const readMeta = await smPat.getMetadata('tnt-gh');
    assert.ok(!JSON.stringify(readMeta).includes('test_secret'));
    await smPat.deletePat('tnt-gh');
    assert.equal(secrets.has('exorig/tenants/tnt-gh/git/github'), false);

    // DynamoDbTenantStore GHINST# persistence
    const table = new Map<string, Record<string, unknown>>();
    const ddbStore = new DynamoDbTenantStore({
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
            return {
              Items: Array.from(table.values()).filter(
                (it) => it.item_type === type && it.owner_tenant_id === tid,
              ),
            };
          }
          return {};
        },
      } as never,
    });

    const now = new Date().toISOString();
    await ddbStore.putGitHubInstallation({
      installation_id: 777,
      tenant_id: 'tnt-gh',
      account_login: 'org-test',
      account_type: 'Organization',
      repository_selection: 'all',
      installed_at: now,
      updated_at: now,
    });
    const pk = githubInstallationPartitionKey('tnt-gh', 777);
    assert.ok(table.has(pk));
    assert.equal(await ddbStore.getTenant(pk), undefined);
    assert.equal((await ddbStore.listGitHubInstallations('tnt-gh')).length, 1);
    assert.equal(await ddbStore.deleteGitHubInstallation('tnt-gh', 777), true);
  });
});
