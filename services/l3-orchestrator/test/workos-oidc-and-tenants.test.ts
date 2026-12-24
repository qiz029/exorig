import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import {
  OidcJwtVerifier,
  defaultJwksUrlForProvider,
  detectAuthProvider,
} from '../src/auth/oidc-verifier.js';
import {
  ControlPlaneServer,
  CoordinatorEngine,
} from '../src/coordinator/index.js';
import { MockMachineProvider } from '../src/machines/index.js';
import { InMemorySnapshotIndexStore } from '../src/snapshot/index.js';
import {
  DynamoDbTenantStore,
  InMemoryByokVault,
  InMemoryTenantStore,
  NoopIdentityAdmin,
  TenantService,
} from '../src/tenants/index.js';

function b64url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
}

function signRs256(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  privateKey: crypto.KeyObject,
): string {
  const h = b64url(JSON.stringify(header));
  const p = b64url(JSON.stringify(payload));
  const sig = crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`), privateKey);
  return `${h}.${p}.${b64url(sig)}`;
}

describe('WorkOS AuthKit OIDC RS256 Verifier & Provider-Agnostic Tenant Modes', () => {
  const workosIssuer = 'https://example-studio.authkit.app';
  const workosClientId = 'client_01TESTWORKOSCLIENT';
  const keyPair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = {
    ...(keyPair.publicKey.export({ format: 'jwk' }) as Record<string, unknown>),
    kid: 'workos-kid-1',
    use: 'sig',
    alg: 'RS256',
  };

  let server: http.Server;
  let jwksUrl = '';

  before(async () => {
    server = http.createServer((req, res) => {
      if (req.url === '/oauth2/jwks') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ keys: [jwk] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve()),
    );
    const addr = server.address() as AddressInfo;
    jwksUrl = `http://127.0.0.1:${addr.port}/oauth2/jwks`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('auto-detects authProvider and default JWKS paths for WorkOS vs Cognito', () => {
    assert.equal(detectAuthProvider('https://demo.authkit.app'), 'workos');
    assert.equal(
      detectAuthProvider(
        'https://cognito-idp.us-east-2.amazonaws.com/us-east-2_TEST',
      ),
      'cognito',
    );
    assert.equal(
      defaultJwksUrlForProvider('https://demo.authkit.app/', 'workos'),
      'https://demo.authkit.app/oauth2/jwks',
    );
    assert.equal(
      defaultJwksUrlForProvider(
        'https://api.workos.com/user_management/client_test',
        'workos',
      ),
      'https://api.workos.com/sso/jwks/client_test',
    );
    assert.equal(
      defaultJwksUrlForProvider(
        'https://cognito-idp.us-east-2.amazonaws.com/us-east-2_TEST',
        'cognito',
      ),
      'https://cognito-idp.us-east-2.amazonaws.com/us-east-2_TEST/.well-known/jwks.json',
    );
  });

  it('verifies WorkOS RS256 JWTs without token_use (with aud/azp/org_id) and rejects HS256 downgrade', async () => {
    const verifier = new OidcJwtVerifier({
      issuer: workosIssuer,
      jwksUrl,
      allowedClientIds: [workosClientId],
    });
    assert.equal(verifier.authProvider, 'workos');

    const now = Math.floor(Date.now() / 1000);
    const workosTokenWithOrg = signRs256(
      { alg: 'RS256', kid: 'workos-kid-1', typ: 'JWT' },
      {
        iss: workosIssuer,
        sub: 'user_01WORKOS123',
        email: 'dev@example.com',
        org_id: 'org_01ALPHA',
        role: 'admin',
        azp: workosClientId,
        exp: now + 300,
      },
      keyPair.privateKey,
    );

    const claims = await verifier.verify(workosTokenWithOrg);
    assert.equal(claims.sub, 'user_01WORKOS123');
    assert.equal(claims.email, 'dev@example.com');
    assert.equal(claims.orgId, 'org_01ALPHA');
    assert.equal(claims.role, 'admin');
    assert.equal(claims.tokenUse, undefined);

    // Array aud also accepted for standard OIDC
    const workosTokenWithoutOrg = signRs256(
      { alg: 'RS256', kid: 'workos-kid-1', typ: 'JWT' },
      {
        iss: workosIssuer,
        sub: 'user_01PERSONAL',
        email: 'solo@example.com',
        aud: ['https://api.exorig.dev', workosClientId],
        exp: now + 300,
      },
      keyPair.privateKey,
    );
    const personalClaims = await verifier.verify(workosTokenWithoutOrg);
    assert.equal(personalClaims.sub, 'user_01PERSONAL');
    assert.equal(personalClaims.orgId, undefined);

    // Reject HS256 downgrade & unauthorized client
    const hsHeader = b64url(
      JSON.stringify({ alg: 'HS256', kid: 'workos-kid-1', typ: 'JWT' }),
    );
    const p = b64url(
      JSON.stringify({
        iss: workosIssuer,
        sub: 'user_01',
        aud: workosClientId,
        exp: now + 300,
      }),
    );
    await assert.rejects(() => verifier.verify(`${hsHeader}.${p}.sig`), /RS256/);

    const wrongClient = signRs256(
      { alg: 'RS256', kid: 'workos-kid-1', typ: 'JWT' },
      {
        iss: workosIssuer,
        sub: 'user_01',
        aud: 'client_WRONG',
        exp: now + 300,
      },
      keyPair.privateKey,
    );
    await assert.rejects(() => verifier.verify(wrongClient), /client ID/i);
  });

  it('verifies WorkOS User Management RS256 JWTs (iss=api.workos.com/user_management/<cid>, no aud/token_use) and rejects unknown client issuers', async () => {
    const verifier = new OidcJwtVerifier({
      issuer: workosIssuer,
      authProvider: 'workos',
      jwksUrl,
      allowedClientIds: ['client_test'],
    });
    const now = Math.floor(Date.now() / 1000);

    // Realistic WorkOS User Management access token: iss carries client_id, no aud, no token_use
    const umToken = signRs256(
      { alg: 'RS256', kid: 'workos-kid-1', typ: 'JWT' },
      {
        iss: 'https://api.workos.com/user_management/client_test',
        sub: 'user_01WORKOS_UM',
        sid: 'session_01TEST',
        org_id: 'org_01UM',
        exp: now + 300,
      },
      keyPair.privateKey,
    );

    const claims = await verifier.verify(umToken);
    assert.equal(claims.sub, 'user_01WORKOS_UM');
    assert.equal(claims.orgId, 'org_01UM');
    assert.equal(
      claims.iss,
      'https://api.workos.com/user_management/client_test',
    );

    // Reject WorkOS User Management issuer for an unauthorized client_id
    const evilUmToken = signRs256(
      { alg: 'RS256', kid: 'workos-kid-1', typ: 'JWT' },
      {
        iss: 'https://api.workos.com/user_management/client_EVIL',
        sub: 'user_01EVIL',
        exp: now + 300,
      },
      keyPair.privateKey,
    );
    await assert.rejects(() => verifier.verify(evilUmToken), /issuer mismatch/i);
  });

  it('supports WorkOS invite mode via USER#<sub> binding without Cognito AdminUpdateUserAttributes', async () => {
    const verifier = new OidcJwtVerifier({
      issuer: workosIssuer,
      authProvider: 'workos',
      jwksUrl,
      allowedClientIds: [workosClientId],
    });
    const store = new InMemoryTenantStore();
    const byokVault = new InMemoryByokVault();
    const tenantService = new TenantService({
      store,
      identityAdmin: new NoopIdentityAdmin(),
      byokVault,
      tenantMode: 'invite',
      bootstrapAdminEmail: 'owner@example.com',
    });

    const coordinator = new CoordinatorEngine({
      machineProvider: new MockMachineProvider(),
      snapshotStore: new InMemorySnapshotIndexStore(),
    });
    const api = new ControlPlaneServer({
      coordinator,
      jwtVerifier: verifier,
      tenantService,
    });
    const { url } = await api.listen(0);

    try {
      const now = Math.floor(Date.now() / 1000);
      const ownerJwt = signRs256(
        { alg: 'RS256', kid: 'workos-kid-1', typ: 'JWT' },
        {
          iss: workosIssuer,
          sub: 'user_01OWNER',
          email: 'owner@example.com',
          aud: workosClientId,
          exp: now + 300,
        },
        keyPair.privateKey,
      );
      const friendJwt = signRs256(
        { alg: 'RS256', kid: 'workos-kid-1', typ: 'JWT' },
        {
          iss: workosIssuer,
          sub: 'user_01FRIEND',
          email: 'friend@example.com',
          aud: workosClientId,
          exp: now + 300,
        },
        keyPair.privateKey,
      );

      // 1. Bootstrap admin creates an invite code
      const invRes = await fetch(`${url}/api/v1/tenant/invites`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          budget_usd_monthly: 180,
          max_concurrent_machines: 5,
          expires_in_hours: 48,
        }),
      });
      assert.equal(invRes.status, 201);
      const { invite } = (await invRes.json()) as { invite: { code: string } };

      // 2. Friend before redeem -> needs_onboarding: true, workers -> 403
      const meBefore = (await (
        await fetch(`${url}/api/v1/me`, {
          headers: { Authorization: `Bearer ${friendJwt}` },
        })
      ).json()) as { needs_onboarding: boolean; tenant_id?: string };
      assert.equal(meBefore.needs_onboarding, true);
      assert.equal(meBefore.tenant_id, undefined);

      // 3. Friend redeems invite -> stored in USER#<sub>, no Cognito refresh needed!
      const redeemRes = await fetch(`${url}/api/v1/invites/redeem`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${friendJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ code: invite.code, tenant_name: 'friend-rig' }),
      });
      assert.equal(redeemRes.status, 200);
      const redeemed = (await redeemRes.json()) as {
        tenant_id: string;
        token_refresh_required: boolean;
      };
      assert.equal(redeemed.token_refresh_required, false);

      // 4. Using the EXACT SAME WorkOS JWT (no token refresh), friend immediately accesses /me, /tenant, /workers, /byok!
      const meAfter = (await (
        await fetch(`${url}/api/v1/me`, {
          headers: { Authorization: `Bearer ${friendJwt}` },
        })
      ).json()) as { needs_onboarding: boolean; tenant_id?: string; role: string };
      assert.equal(meAfter.needs_onboarding, false);
      assert.equal(meAfter.tenant_id, redeemed.tenant_id);
      assert.equal(meAfter.role, 'admin');

      const tenantRes = await fetch(`${url}/api/v1/tenant`, {
        headers: { Authorization: `Bearer ${friendJwt}` },
      });
      assert.equal(tenantRes.status, 200);
      const { tenant } = (await tenantRes.json()) as {
        tenant: { tenant_id: string; budget_usd_monthly: number };
      };
      assert.equal(tenant.tenant_id, redeemed.tenant_id);
      assert.equal(tenant.budget_usd_monthly, 180);

      const workersRes = await fetch(`${url}/api/v1/workers`, {
        headers: { Authorization: `Bearer ${friendJwt}` },
      });
      assert.equal(workersRes.status, 200);
    } finally {
      await api.close();
    }
  });

  it('serves public unauthenticated GET /api/v1/auth/config with CORS headers for CLI/Web auto-discovery', async () => {
    const verifier = new OidcJwtVerifier({
      issuer: workosIssuer,
      authProvider: 'workos',
      jwksUrl,
      allowedClientIds: [workosClientId],
    });
    const api = new ControlPlaneServer({
      coordinator: new CoordinatorEngine({
        machineProvider: new MockMachineProvider(),
        snapshotStore: new InMemorySnapshotIndexStore(),
      }),
      jwtVerifier: verifier,
      authConfig: {
        auth_provider: 'workos',
        authority: workosIssuer,
        client_id: workosClientId,
        web_url: 'https://app.exorig.dev',
      },
    });
    const { url } = await api.listen(0);

    try {
      // Unauthenticated request (no Authorization header) must succeed with HTTP 200
      const res = await fetch(`${url}/api/v1/auth/config`, {
        headers: { Origin: 'https://app.exorig.dev' },
      });
      assert.equal(res.status, 200);
      assert.equal(
        res.headers.get('access-control-allow-origin'),
        'https://app.exorig.dev',
      );
      const body = (await res.json()) as {
        auth_provider: string;
        authority: string;
        client_id: string;
        web_url: string;
      };
      assert.deepEqual(body, {
        auth_provider: 'workos',
        authority: workosIssuer,
        client_id: workosClientId,
        web_url: 'https://app.exorig.dev',
      });
    } finally {
      await api.close();
    }
  });

  it('auto-maps WorkOS org_id directly to tenant_id in workos-org mode', async () => {
    const verifier = new OidcJwtVerifier({
      issuer: workosIssuer,
      authProvider: 'workos',
      jwksUrl,
      allowedClientIds: [workosClientId],
    });
    const store = new InMemoryTenantStore();
    const tenantService = new TenantService({
      store,
      identityAdmin: new NoopIdentityAdmin(),
      byokVault: new InMemoryByokVault(),
      tenantMode: 'workos-org',
      defaultBudgetUsdMonthly: 250,
      defaultMaxConcurrentMachines: 6,
    });
    const api = new ControlPlaneServer({
      coordinator: new CoordinatorEngine({
        machineProvider: new MockMachineProvider(),
        snapshotStore: new InMemorySnapshotIndexStore(),
      }),
      jwtVerifier: verifier,
      tenantService,
    });
    const { url } = await api.listen(0);

    try {
      const now = Math.floor(Date.now() / 1000);
      const orgJwt = signRs256(
        { alg: 'RS256', kid: 'workos-kid-1', typ: 'JWT' },
        {
          iss: workosIssuer,
          sub: 'user_01ORGUSER',
          email: 'member@org.example.com',
          org_id: 'org_01SHARED',
          aud: workosClientId,
          exp: now + 300,
        },
        keyPair.privateKey,
      );

      const meRes = await fetch(`${url}/api/v1/me`, {
        headers: { Authorization: `Bearer ${orgJwt}` },
      });
      assert.equal(meRes.status, 200);
      const me = (await meRes.json()) as {
        tenant_id: string;
        needs_onboarding: boolean;
      };
      assert.equal(me.tenant_id, 'org_01SHARED');
      assert.equal(me.needs_onboarding, false);

      const tenantRes = await fetch(`${url}/api/v1/tenant`, {
        headers: { Authorization: `Bearer ${orgJwt}` },
      });
      assert.equal(tenantRes.status, 200);
      const { tenant } = (await tenantRes.json()) as {
        tenant: {
          tenant_id: string;
          budget_usd_monthly: number;
          max_concurrent_machines: number;
        };
      };
      assert.equal(tenant.tenant_id, 'org_01SHARED');
      assert.equal(tenant.budget_usd_monthly, 250);
      assert.equal(tenant.max_concurrent_machines, 6);
    } finally {
      await api.close();
    }
  });

  it('persists USER#<sub> membership records cleanly in DynamoDbTenantStore', async () => {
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
            const key = String(cmd.input.Key?.tenant_id);
            return { Item: table.get(key) };
          }
          return {};
        },
      } as never,
    });

    const now = new Date().toISOString();
    await ddbStore.putUserMembership({
      sub: 'user_01DDB',
      tenant_id: 'tnt-ddb-1',
      role: 'admin',
      email: 'ddb@example.com',
      created_at: now,
      updated_at: now,
    });

    // Stored under USER#<sub> partition key and does not leak into getTenant
    assert.ok(table.has('USER#user_01DDB'));
    assert.equal(await ddbStore.getTenant('USER#user_01DDB'), undefined);

    const membership = await ddbStore.getUserMembership('user_01DDB');
    assert.ok(membership);
    assert.equal(membership.sub, 'user_01DDB');
    assert.equal(membership.tenant_id, 'tnt-ddb-1');
    assert.equal(membership.role, 'admin');
    assert.equal(membership.email, 'ddb@example.com');
  });
});
