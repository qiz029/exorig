import assert from 'node:assert/strict';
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
import { MockMachineProvider } from '../src/machines/index.js';
import { InMemorySnapshotIndexStore } from '../src/snapshot/index.js';
import {
  DynamoDbTenantStore,
  InMemoryByokVault,
  InMemoryTenantStore,
  NoopIdentityAdmin,
  SecretsManagerByokVault,
  TenantService,
  buildCredentialSecretName,
  credentialPartitionKey,
} from '../src/tenants/index.js';
import type { MachineSpec, WorkerRecord } from '../src/types.js';
import { MockAcpServer } from './mock-acp-server.js';

const JWT_SECRET = 'exorig-wave8-cred-pool-secret-32chars!!';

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

describe('Wave 8: Multi-Account Subscription OAuth + API Key Credential Pool', () => {
  const acpServer = new MockAcpServer({
    agentName: 'multi-cred-mock',
    loadSession: true,
  });
  let acpUrl = '';

  before(async () => {
    acpUrl = await acpServer.start();
  });

  after(async () => {
    await acpServer.stop();
  });

  it('supports multi-account CRUD, JSON validation, zero plaintext leak, cross-tenant isolation, and least-loaded auto-selection across Claude/Codex/Antigravity', async () => {
    const tenantStore = new InMemoryTenantStore();
    const byokVault = new InMemoryByokVault();
    const tenantService = new TenantService({
      store: tenantStore,
      identityAdmin: new NoopIdentityAdmin(),
      byokVault,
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

    const postCred = async (
      token: string,
      body: Record<string, unknown>,
    ): Promise<Response> =>
      fetch(`${url}/api/v1/tenant/credentials`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });

    try {
      // 1. Reject invalid JSON for auth_bundle
      const badJsonRes = await postCred(tokenA, {
        provider: 'openai',
        label: 'Broken Codex',
        auth_mode: 'auth_bundle',
        auth_bundle_json: '{not-valid-json',
      });
      assert.equal(badJsonRes.status, 400);

      // 2. Add 2 Claude (anthropic) subscription OAuth accounts
      const claudeSecret1 = 'sk-ant-oat01-super-secret-claude-one-1111';
      const claudeSecret2 = 'sk-ant-oat01-super-secret-claude-two-2222';
      const c1Res = await postCred(tokenA, {
        provider: 'anthropic',
        label: 'Claude Max #1',
        auth_mode: 'oauth_token',
        secret_value: claudeSecret1,
      });
      assert.equal(c1Res.status, 201);
      const c1Raw = await c1Res.text();
      assert.ok(!c1Raw.includes('super-secret-claude-one'));
      const { credential: c1 } = JSON.parse(c1Raw) as {
        credential: { credential_id: string; is_default: boolean; last4: string };
      };
      assert.equal(c1.is_default, true);
      assert.equal(c1.last4, '1111');

      const c2Res = await postCred(tokenA, {
        provider: 'anthropic',
        label: 'Claude Max #2',
        auth_mode: 'oauth_token',
        secret_value: claudeSecret2,
      });
      assert.equal(c2Res.status, 201);
      const { credential: c2 } = (await c2Res.json()) as {
        credential: { credential_id: string; is_default: boolean; last4: string };
      };
      assert.equal(c2.is_default, false);
      assert.equal(c2.last4, '2222');

      // 3. Add 2 Codex (openai) auth_bundle accounts
      const codexBundle1 = JSON.stringify({
        access_token: 'codex-secret-token-alpha',
        refresh_token: 'codex-refresh-alpha',
      });
      const codexBundle2 = JSON.stringify({
        access_token: 'codex-secret-token-beta',
        refresh_token: 'codex-refresh-beta',
      });
      const o1Res = await postCred(tokenA, {
        provider: 'openai',
        label: 'Codex Pro #1',
        auth_mode: 'auth_bundle',
        auth_bundle_json: codexBundle1,
      });
      assert.equal(o1Res.status, 201);
      const o1Raw = await o1Res.text();
      assert.ok(!o1Raw.includes('codex-secret-token-alpha'));
      const { credential: o1 } = JSON.parse(o1Raw) as {
        credential: { credential_id: string; last4: string };
      };
      assert.equal(o1.last4.length, 4);

      const o2Res = await postCred(tokenA, {
        provider: 'openai',
        label: 'Codex Pro #2',
        auth_mode: 'auth_bundle',
        auth_bundle_json: codexBundle2,
      });
      assert.equal(o2Res.status, 201);
      const { credential: o2 } = (await o2Res.json()) as {
        credential: { credential_id: string };
      };

      // 4. Add 2 Antigravity (google) accounts (1 oauth_token, 1 auth_bundle)
      const g1Res = await postCred(tokenA, {
        provider: 'google',
        label: 'Antigravity Main',
        auth_mode: 'oauth_token',
        secret_value: 'ya29.antigravity-secret-token-7777',
      });
      assert.equal(g1Res.status, 201);
      const { credential: g1 } = (await g1Res.json()) as {
        credential: { credential_id: string };
      };

      const g2Res = await postCred(tokenA, {
        provider: 'google',
        label: 'Antigravity Team',
        auth_mode: 'auth_bundle',
        auth_bundle_json: JSON.stringify({
          access_token: 'google-bundle-secret-8888',
          token_type: 'Bearer',
        }),
      });
      assert.equal(g2Res.status, 201);
      const { credential: g2 } = (await g2Res.json()) as {
        credential: { credential_id: string };
      };

      // 5. List credentials -> NEVER exposes plaintext, respects provider filter
      const listRaw = await (
        await fetch(`${url}/api/v1/tenant/credentials`, {
          headers: { Authorization: `Bearer ${tokenA}` },
        })
      ).text();
      assert.ok(!listRaw.includes('super-secret-claude'));
      assert.ok(!listRaw.includes('codex-secret-token'));
      assert.ok(!listRaw.includes('antigravity-secret-token'));
      assert.ok(!listRaw.includes('google-bundle-secret'));

      const listedAnthropic = (await (
        await fetch(`${url}/api/v1/tenant/credentials?provider=anthropic`, {
          headers: { Authorization: `Bearer ${tokenA}` },
        })
      ).json()) as { credentials: Array<{ credential_id: string }> };
      assert.equal(listedAnthropic.credentials.length, 2);

      // 6. Cross-tenant isolation: Tenant B cannot list, patch, or delete Tenant A's credentials
      const listB = (await (
        await fetch(`${url}/api/v1/tenant/credentials`, {
          headers: { Authorization: `Bearer ${tokenB}` },
        })
      ).json()) as { credentials: unknown[] };
      assert.equal(listB.credentials.length, 0);

      const patchB = await fetch(
        `${url}/api/v1/tenant/credentials/${c1.credential_id}`,
        {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${tokenB}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ label: 'Hijacked' }),
        },
      );
      assert.equal(patchB.status, 404);

      // 7. Least-loaded auto-selection across 2 Claude accounts, 2 Codex accounts, and 2 Antigravity accounts
      const spawnWorker = async (
        workerId: string,
        agentProfile: 'claude-code' | 'codex' | 'antigravity',
        credentialId?: string,
      ) =>
        fetch(`${url}/api/v1/workers`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            workerId,
            agentProfile,
            credential_id: credentialId,
            machineSpec: cpuSpec,
            objective: `Test ${workerId}`,
          }),
        });

      // Claude #1 (auto -> picks default c1), Claude #2 (auto -> balances onto c2), Claude #3 (auto -> back to c1)
      const wC1 = (await (await spawnWorker('wrk-c1', 'claude-code', 'auto')).json()) as {
        worker: WorkerRecord;
      };
      const wC2 = (await (await spawnWorker('wrk-c2', 'claude-code', 'auto')).json()) as {
        worker: WorkerRecord;
      };
      const wC3 = (await (await spawnWorker('wrk-c3', 'claude-code')).json()) as {
        worker: WorkerRecord;
      };
      assert.equal(wC1.worker.credential_id, c1.credential_id);
      assert.equal(wC1.worker.credential_label, 'Claude Max #1');
      assert.equal(wC2.worker.credential_id, c2.credential_id);
      assert.equal(wC2.worker.credential_label, 'Claude Max #2');
      assert.equal(wC3.worker.credential_id, c1.credential_id);

      // Codex #1 (auto -> o1), Codex #2 (auto -> o2)
      const wO1 = (await (await spawnWorker('wrk-o1', 'codex', 'auto')).json()) as {
        worker: WorkerRecord;
      };
      const wO2 = (await (await spawnWorker('wrk-o2', 'codex', 'auto')).json()) as {
        worker: WorkerRecord;
      };
      assert.equal(wO1.worker.credential_id, o1.credential_id);
      assert.equal(wO2.worker.credential_id, o2.credential_id);

      // Antigravity #1 (auto -> g1), Antigravity #2 (auto -> g2)
      const wG1 = (await (await spawnWorker('wrk-g1', 'antigravity', 'auto')).json()) as {
        worker: WorkerRecord;
      };
      const wG2 = (await (await spawnWorker('wrk-g2', 'antigravity', 'auto')).json()) as {
        worker: WorkerRecord;
      };
      assert.equal(wG1.worker.credential_id, g1.credential_id);
      assert.equal(wG2.worker.credential_id, g2.credential_id);

      // Verify live active_workers count on GET /api/v1/tenant/credentials
      const withCounts = (await (
        await fetch(`${url}/api/v1/tenant/credentials?provider=anthropic`, {
          headers: { Authorization: `Bearer ${tokenA}` },
        })
      ).json()) as {
        credentials: Array<{ credential_id: string; active_workers: number }>;
      };
      assert.equal(
        withCounts.credentials.find((c) => c.credential_id === c1.credential_id)
          ?.active_workers,
        2,
      );
      assert.equal(
        withCounts.credentials.find((c) => c.credential_id === c2.credential_id)
          ?.active_workers,
        1,
      );

      // Explicit wrong-provider credential rejected with 400
      const mismatchRes = await spawnWorker('wrk-bad', 'codex', c1.credential_id);
      assert.equal(mismatchRes.status, 400);

      // 8. PATCH promote c2 to default, then delete c2 -> c1 promoted back to default
      const promoteRes = await fetch(
        `${url}/api/v1/tenant/credentials/${c2.credential_id}`,
        {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${tokenA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            is_default: true,
            label: 'Claude Max Primary',
            secret_value: 'sk-ant-oat01-rotated-secret-9999',
          }),
        },
      );
      assert.equal(promoteRes.status, 200);
      const promoteRaw = await promoteRes.text();
      assert.ok(!promoteRaw.includes('rotated-secret'));
      const { credential: promoted } = JSON.parse(promoteRaw) as {
        credential: { is_default: boolean; label: string; last4: string };
      };
      assert.equal(promoted.is_default, true);
      assert.equal(promoted.label, 'Claude Max Primary');
      assert.equal(promoted.last4, '9999');

      // Backwards-compatible GET /api/v1/tenant/byok reflects default credential
      const legacyByok = (await (
        await fetch(`${url}/api/v1/tenant/byok`, {
          headers: { Authorization: `Bearer ${tokenA}` },
        })
      ).json()) as {
        providers: Array<{ provider: string; configured: boolean; last4?: string }>;
      };
      assert.equal(
        legacyByok.providers.find((p) => p.provider === 'anthropic')?.last4,
        '9999',
      );

      // Delete promoted default c2 -> c1 auto-promoted back to default
      const delRes = await fetch(
        `${url}/api/v1/tenant/credentials/${c2.credential_id}`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${tokenA}` },
        },
      );
      assert.equal(delRes.status, 200);

      const afterDel = (await (
        await fetch(`${url}/api/v1/tenant/credentials?provider=anthropic`, {
          headers: { Authorization: `Bearer ${tokenA}` },
        })
      ).json()) as {
        credentials: Array<{ credential_id: string; is_default: boolean }>;
      };
      assert.equal(afterDel.credentials.length, 1);
      assert.equal(afterDel.credentials[0].credential_id, c1.credential_id);
      assert.equal(afterDel.credentials[0].is_default, true);

      await coordinator.emergencyStopAll('tnt-a');
    } finally {
      await server.close();
    }
  });

  it('stores multi-account secrets under exorig/tenants/{tid}/llm/{provider}/{cred_id} and metadata under CRED#<tid>#<cid>', async () => {
    assert.throws(() =>
      buildCredentialSecretName('tnt-1', 'anthropic', '../escape'),
    );
    assert.equal(
      buildCredentialSecretName('tnt-1', 'anthropic', 'cred-abc123'),
      'exorig/tenants/tnt-1/llm/anthropic/cred-abc123',
    );

    const secrets = new Map<string, string>();
    const smVault = new SecretsManagerByokVault({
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
            const prov = cmd.input.ExpressionAttributeValues?.[':prov'];
            const items = Array.from(table.values()).filter(
              (it) =>
                it.item_type === type &&
                it.owner_tenant_id === tid &&
                (!prov || it.provider === prov),
            );
            return { Items: items };
          }
          return {};
        },
      } as never,
    });

    const svc = new TenantService({
      store: ddbStore,
      identityAdmin: new NoopIdentityAdmin(),
      byokVault: smVault,
    });

    const claims = { sub: 'u1', tenantId: 'tnt-ddb', role: 'admin' };
    const created = await svc.createCredential(claims, {
      provider: 'openai',
      label: 'Codex Subscription',
      auth_mode: 'auth_bundle',
      auth_bundle_json: JSON.stringify({ access_token: 'secret-tok' }),
    });

    const secretKey = buildCredentialSecretName(
      'tnt-ddb',
      'openai',
      created.credential_id,
    );
    assert.ok(secrets.has(secretKey));

    const ddbKey = credentialPartitionKey('tnt-ddb', created.credential_id);
    assert.ok(table.has(ddbKey));
    // Metadata row in DynamoDB MUST NOT contain plaintext secret
    assert.ok(!JSON.stringify(table.get(ddbKey)).includes('secret-tok'));
    // Isolated from getTenant
    assert.equal(await ddbStore.getTenant(ddbKey), undefined);

    const listed = await svc.listCredentials(claims, 'openai');
    assert.equal(listed.length, 1);
    assert.equal(listed[0].credential_id, created.credential_id);

    await svc.deleteCredential(claims, created.credential_id);
    assert.equal(secrets.has(secretKey), false);
    assert.equal(table.has(ddbKey), false);
  });
});
