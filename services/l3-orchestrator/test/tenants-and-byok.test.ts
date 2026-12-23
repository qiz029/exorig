import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AdminUpdateUserAttributesCommand } from '@aws-sdk/client-cognito-identity-provider';
import {
  CreateSecretCommand,
  DeleteSecretCommand,
  GetSecretValueCommand,
  PutSecretValueCommand,
} from '@aws-sdk/client-secrets-manager';
import {
  ControlPlaneServer,
  CoordinatorEngine,
  Hs256JwtVerifier,
  signHs256Jwt,
} from '../src/coordinator/index.js';
import { MockMachineProvider } from '../src/machines/index.js';
import { InMemorySnapshotIndexStore } from '../src/snapshot/index.js';
import {
  CognitoIdentityAdmin,
  InMemoryByokVault,
  InMemoryIdentityAdmin,
  InMemoryTenantStore,
  SecretsManagerByokVault,
  TenantService,
  buildByokSecretName,
} from '../src/tenants/index.js';

const JWT_SECRET = 'exorig-wave3-tenant-test-secret-32chars!';

describe('Invite-Only Multi-Tenant Service, Cross-Tenant Isolation & BYOK Vault', () => {
  it('supports bootstrap admin invite creation, single-use redemption, Cognito attribute stamping, tenant updates, and non-plaintext BYOK', async () => {
    const tenantStore = new InMemoryTenantStore();
    const identityAdmin = new InMemoryIdentityAdmin();
    const byokVault = new InMemoryByokVault();

    const tenantService = new TenantService({
      store: tenantStore,
      identityAdmin,
      byokVault,
      bootstrapAdminEmail: 'founder@exorig.dev',
    });

    const coordinator = new CoordinatorEngine({
      machineProvider: new MockMachineProvider(),
      snapshotStore: new InMemorySnapshotIndexStore(),
    });

    const server = new ControlPlaneServer({
      coordinator,
      jwtVerifier: new Hs256JwtVerifier(JWT_SECRET),
      tenantService,
    });

    const { url } = await server.listen(0);

    try {
      // 1. Bootstrap admin (no tenant_id yet) checks /api/v1/me
      const founderToken = signHs256Jwt(
        { sub: 'sub-founder', email: 'founder@exorig.dev', username: 'founder' },
        JWT_SECRET,
      );
      const meFounderRes = await fetch(`${url}/api/v1/me`, {
        headers: { Authorization: `Bearer ${founderToken}` },
      });
      assert.equal(meFounderRes.status, 200);
      const meFounder = (await meFounderRes.json()) as {
        is_admin: boolean;
        needs_onboarding: boolean;
      };
      assert.equal(meFounder.is_admin, true);
      assert.equal(meFounder.needs_onboarding, true);

      // 2. Non-admin friend without tenant_id cannot create invites or access workers
      const friendTokenBefore = signHs256Jwt(
        { sub: 'sub-friend', email: 'friend@example.com', username: 'friend' },
        JWT_SECRET,
      );
      const forbidInvite = await fetch(`${url}/api/v1/tenant/invites`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${friendTokenBefore}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ budget_usd_monthly: 200 }),
      });
      assert.equal(forbidInvite.status, 403);

      const forbidWorkers = await fetch(`${url}/api/v1/workers`, {
        headers: { Authorization: `Bearer ${friendTokenBefore}` },
      });
      assert.equal(forbidWorkers.status, 403);

      // 3. Bootstrap admin mints a single-use invite code
      const createInvRes = await fetch(`${url}/api/v1/tenant/invites`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${founderToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          budget_usd_monthly: 220,
          max_concurrent_machines: 6,
          expires_in_hours: 24,
        }),
      });
      assert.equal(createInvRes.status, 201);
      const { invite } = (await createInvRes.json()) as {
        invite: { code: string; budget_usd_monthly: number };
      };
      assert.ok(invite.code.startsWith('EXOR-'));
      assert.equal(invite.budget_usd_monthly, 220);

      // 4. Friend redeems invite -> creates tenant & stamps Cognito custom:tenant_id + custom:role
      const redeemRes = await fetch(`${url}/api/v1/invites/redeem`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${friendTokenBefore}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ code: invite.code, tenant_name: 'friend-studio' }),
      });
      assert.equal(redeemRes.status, 200);
      const redeemed = (await redeemRes.json()) as {
        tenant_id: string;
        tenant: { tenant_id: string; name: string; budget_usd_monthly: number; max_concurrent_machines: number };
        role: string;
        token_refresh_required: boolean;
      };
      assert.equal(redeemed.tenant_id, redeemed.tenant.tenant_id);
      assert.equal(redeemed.tenant.name, 'friend-studio');
      assert.equal(redeemed.tenant.budget_usd_monthly, 220);
      assert.equal(redeemed.tenant.max_concurrent_machines, 6);
      assert.equal(redeemed.token_refresh_required, true);
      assert.equal(identityAdmin.assignments.length, 1);
      assert.equal(identityAdmin.assignments[0].username, 'friend');
      assert.equal(identityAdmin.assignments[0].tenantId, redeemed.tenant.tenant_id);

      // 5. Re-using the same single-use invite code MUST fail (409 Conflict)
      const secondUserToken = signHs256Jwt(
        { sub: 'sub-user2', email: 'u2@example.com' },
        JWT_SECRET,
      );
      const replayRes = await fetch(`${url}/api/v1/invites/redeem`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secondUserToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ code: invite.code }),
      });
      assert.equal(replayRes.status, 409);

      // 6. Friend refreshes JWT with stamped custom:tenant_id & custom:role
      const friendAdminToken = signHs256Jwt(
        {
          sub: 'sub-friend',
          email: 'friend@example.com',
          'custom:tenant_id': redeemed.tenant.tenant_id,
          'custom:role': 'admin',
        },
        JWT_SECRET,
      );

      // Admin updates tenant budget & concurrency
      const patchRes = await fetch(`${url}/api/v1/tenant`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${friendAdminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          budget_usd_monthly: 300,
          max_concurrent_machines: 8,
        }),
      });
      assert.equal(patchRes.status, 200);
      const patched = (await patchRes.json()) as {
        tenant: { budget_usd_monthly: number; max_concurrent_machines: number };
      };
      assert.equal(patched.tenant.budget_usd_monthly, 300);
      assert.equal(patched.tenant.max_concurrent_machines, 8);

      // Non-admin member of same tenant cannot PATCH tenant caps
      const memberToken = signHs256Jwt(
        {
          sub: 'sub-member',
          'custom:tenant_id': redeemed.tenant.tenant_id,
          'custom:role': 'member',
        },
        JWT_SECRET,
      );
      const forbidPatch = await fetch(`${url}/api/v1/tenant`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${memberToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ budget_usd_monthly: 9999 }),
      });
      assert.equal(forbidPatch.status, 403);

      // 7. BYOK Vault: PUT, GET, cross-tenant isolation, DELETE — NEVER returns plaintext!
      const secretKey = 'sk-ant-api03-very-secret-key-material-9876';
      const putByokRes = await fetch(`${url}/api/v1/tenant/byok/anthropic`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${friendAdminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ api_key: secretKey }),
      });
      assert.equal(putByokRes.status, 200);
      const putRawText = await putByokRes.text();
      assert.ok(!putRawText.includes('very-secret-key-material'));
      const putJson = JSON.parse(putRawText) as {
        provider: { provider: string; configured: boolean; last4: string; updated_at: string };
      };
      assert.equal(putJson.provider.provider, 'anthropic');
      assert.equal(putJson.provider.configured, true);
      assert.equal(putJson.provider.last4, '9876');
      assert.ok(putJson.provider.updated_at.length > 0);

      const listByokRes = await fetch(`${url}/api/v1/tenant/byok`, {
        headers: { Authorization: `Bearer ${friendAdminToken}` },
      });
      assert.equal(listByokRes.status, 200);
      const listRawText = await listByokRes.text();
      assert.ok(!listRawText.includes('very-secret-key-material'));
      const listJson = JSON.parse(listRawText) as {
        providers: Array<{ provider: string; configured: boolean; last4?: string }>;
      };
      const anthropicMeta = listJson.providers.find((p) => p.provider === 'anthropic');
      assert.equal(anthropicMeta?.configured, true);
      assert.equal(anthropicMeta?.last4, '9876');

      // Cross-tenant isolation: another tenant sees anthropic configured: false
      const otherTenantToken = signHs256Jwt(
        { sub: 'sub-other', 'custom:tenant_id': 'tnt-other', 'custom:role': 'admin' },
        JWT_SECRET,
      );
      const otherByokRes = await fetch(`${url}/api/v1/tenant/byok`, {
        headers: { Authorization: `Bearer ${otherTenantToken}` },
      });
      assert.equal(otherByokRes.status, 200);
      const otherJson = (await otherByokRes.json()) as {
        providers: Array<{ provider: string; configured: boolean }>;
      };
      assert.equal(
        otherJson.providers.find((p) => p.provider === 'anthropic')?.configured,
        false,
      );

      // Delete BYOK key
      const delByokRes = await fetch(`${url}/api/v1/tenant/byok/anthropic`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${friendAdminToken}` },
      });
      assert.equal(delByokRes.status, 200);
    } finally {
      await server.close();
    }
  });

  it('enforces Secrets Manager prefix boundary and Cognito AdminUpdateUserAttributes', async () => {
    // Reject path traversal tenant IDs
    assert.throws(() => buildByokSecretName('../other', 'openai'));
    assert.equal(
      buildByokSecretName('tnt-123', 'openai'),
      'exorig/tenants/tnt-123/llm/openai',
    );

    const stored = new Map<string, string>();
    const smCalls: unknown[] = [];
    const smVault = new SecretsManagerByokVault({
      region: 'us-east-2',
      client: {
        send: async (cmd: unknown) => {
          smCalls.push(cmd);
          if (cmd instanceof PutSecretValueCommand) {
            const id = cmd.input.SecretId!;
            if (!stored.has(id)) {
              const err = new Error('not found');
              err.name = 'ResourceNotFoundException';
              throw err;
            }
            stored.set(id, cmd.input.SecretString!);
            return {};
          }
          if (cmd instanceof CreateSecretCommand) {
            stored.set(cmd.input.Name!, cmd.input.SecretString!);
            return {};
          }
          if (cmd instanceof GetSecretValueCommand) {
            const val = stored.get(cmd.input.SecretId!);
            if (!val) {
              const err = new Error('not found');
              err.name = 'ResourceNotFoundException';
              throw err;
            }
            return { SecretString: val };
          }
          if (cmd instanceof DeleteSecretCommand) {
            stored.delete(cmd.input.SecretId!);
            return {};
          }
          return {};
        },
      } as never,
    });

    const meta = await smVault.set('tnt-abc', 'google', 'AIzaSyTestSecretKey1234');
    assert.equal(meta.configured, true);
    assert.equal(meta.last4, '1234');
    assert.ok(stored.has('exorig/tenants/tnt-abc/llm/google'));

    const listed = await smVault.list('tnt-abc');
    const serialized = JSON.stringify(listed);
    assert.ok(!serialized.includes('AIzaSyTestSecretKey'));
    assert.equal(listed.find((p) => p.provider === 'google')?.last4, '1234');

    await smVault.delete('tnt-abc', 'google');
    assert.equal(stored.has('exorig/tenants/tnt-abc/llm/google'), false);

    // Verify CognitoIdentityAdmin sends AdminUpdateUserAttributesCommand
    const cognitoCalls: unknown[] = [];
    const cognitoAdmin = new CognitoIdentityAdmin({
      region: 'us-east-2',
      userPoolId: 'us-east-2_TEST',
      client: {
        send: async (cmd: unknown) => {
          cognitoCalls.push(cmd);
          return {};
        },
      } as never,
    });

    await cognitoAdmin.assignTenantAttributes({
      username: 'alice',
      tenantId: 'tnt-abc',
      role: 'admin',
    });
    const cmd = cognitoCalls[0] as AdminUpdateUserAttributesCommand;
    assert.ok(cmd instanceof AdminUpdateUserAttributesCommand);
    assert.equal(cmd.input.UserPoolId, 'us-east-2_TEST');
    assert.equal(cmd.input.Username, 'alice');
    assert.deepEqual(cmd.input.UserAttributes, [
      { Name: 'custom:tenant_id', Value: 'tnt-abc' },
      { Name: 'custom:role', Value: 'admin' },
    ]);
  });
});
