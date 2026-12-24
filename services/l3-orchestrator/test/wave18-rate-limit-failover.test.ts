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
import {
  ControlPlaneServer,
  CoordinatorEngine,
  Hs256JwtVerifier,
  InMemoryWorkerStore,
  isRateLimitError,
  signHs256Jwt,
  type CredentialFailoverEvent,
} from '../src/coordinator/index.js';
import type { MachineProvider } from '../src/machines/index.js';
import { InMemorySnapshotIndexStore } from '../src/snapshot/index.js';
import {
  InMemoryByokVault,
  InMemoryTenantStore,
  NoopIdentityAdmin,
  TenantService,
} from '../src/tenants/index.js';
import type {
  MachineHandle,
  MachineSpec,
  WorkerLogsResponse,
  WorkerRecord,
} from '../src/types.js';

const JWT_SECRET = 'exorig-wave18-rate-limit-failover-32chars!';
const SIDECAR_TOKEN = 'sidecar-w18-token-0123456789abcdef0123456789';
const SECRET_ACCT_1 = 'sk-ant-oat01-account-one-super-secret-1111';
const SECRET_ACCT_2 = 'sk-ant-oat01-account-two-super-secret-2222';

describe('Wave 18 Track A: Multi-Account 429 Rate-Limit Automatic Credential Failover', () => {
  let sidecarServer: http.Server;
  let sidecarWss: WebSocketServer;
  let sidecarHttpUrl = '';
  let sidecarWsUrl = '';

  const injectedCreds: Array<{
    provider: string;
    auth_mode: string;
    secret_payload: string;
  }> = [];
  let activeInjectedSecret = '';
  let rateLimitedSecrets = new Set<string>();
  let promptAttempts = 0;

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

      if (req.method === 'POST' && url.pathname === '/credentials') {
        const entry = {
          provider: String(body.provider ?? ''),
          auth_mode: String(body.auth_mode ?? ''),
          secret_payload: String(body.secret_payload ?? ''),
        };
        injectedCreds.push(entry);
        activeInjectedSecret = entry.secret_payload;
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
                result: { sessionId: 'sess-w18-01' },
              }),
            );
          } else if (msg.method === ACP_METHODS.SESSION_PROMPT) {
            promptAttempts++;
            if (rateLimitedSecrets.has(activeInjectedSecret)) {
              ws.send(
                JSON.stringify({
                  jsonrpc: JSONRPC_VERSION,
                  id: msg.id,
                  error: {
                    code: -32000,
                    message:
                      'API Error 429 Too Many Requests: rate_limit exceeded (you have hit your limit)',
                  },
                }),
              );
              return;
            }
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
    for (const c of sidecarWss.clients) {
      c.terminate();
    }
    await new Promise<void>((resolve) => sidecarWss.close(() => resolve()));
    await new Promise<void>((resolve) => sidecarServer.close(() => resolve()));
  });

  function makeLiveProvider(): MachineProvider {
    let seq = 1;
    return {
      driverName: 'modal',
      async spawn(tenantId: string, spec: MachineSpec): Promise<MachineHandle> {
        return {
          machineId: `sb-w18-${seq++}`,
          tenantId,
          spec: { ...spec },
          status: 'running',
          actualProvider: 'modal',
          actual_provider: 'modal',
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
      async getDisplayStreamUrl() {
        throw new Error('headless');
      },
      async stop() {
        return;
      },
      async destroy() {
        return;
      },
    };
  }

  it('detects all standard 429 / rate-limit / quota / overloaded error signals accurately', () => {
    assert.equal(isRateLimitError('HTTP 429 Too Many Requests'), true);
    assert.equal(isRateLimitError(new Error('Anthropic overloaded_error')), true);
    assert.equal(isRateLimitError(new Error('You have hit your limit for today')), true);
    assert.equal(isRateLimitError({ error: 'quota exceeded on subscription' }), true);
    assert.equal(isRateLimitError({ message: 'rate_limit_error' }), true);
    assert.equal(isRateLimitError({ message: 'usage limit reached' }), true);
    assert.equal(isRateLimitError({ stopReason: 'end_turn' }), false);
    assert.equal(isRateLimitError(new Error('SyntaxError: unexpected token')), false);
  });

  it('fails over automatically from Account #1 (429) to Account #2 via live POST /credentials, retries prompt cleanly, records logs/cooldown, and leaks zero secrets', async () => {
    injectedCreds.length = 0;
    activeInjectedSecret = '';
    promptAttempts = 0;
    rateLimitedSecrets = new Set([SECRET_ACCT_1]);

    const tenantStore = new InMemoryTenantStore();
    const tenantService = new TenantService({
      store: tenantStore,
      identityAdmin: new NoopIdentityAdmin(),
      byokVault: new InMemoryByokVault(),
    });
    const claims = { sub: 'u-w18', tenantId: 'tnt-w18', role: 'admin' };

    const cred1 = await tenantService.createCredential(claims, {
      provider: 'anthropic',
      label: 'Claude Max #1',
      auth_mode: 'oauth_token',
      secret_value: SECRET_ACCT_1,
      is_default: true,
    });
    const cred2 = await tenantService.createCredential(claims, {
      provider: 'anthropic',
      label: 'Claude Max #2',
      auth_mode: 'oauth_token',
      secret_value: SECRET_ACCT_2,
    });

    const workerStore = new InMemoryWorkerStore();
    let coordinator!: CoordinatorEngine;
    coordinator = new CoordinatorEngine({
      machineProvider: makeLiveProvider(),
      snapshotStore: new InMemorySnapshotIndexStore(),
      workerStore,
      resolveCredentialPayload: (t, agent, cid) =>
        tenantService.resolveCredentialPayloadForWorker(t, agent, cid),
      markCredentialRateLimited: (t, cid, ms) =>
        tenantService.markCredentialRateLimited(t, cid, ms),
      selectFailoverCredential: (t, agent, exclude) =>
        tenantService.selectCredentialForWorker(
          t,
          agent,
          'auto',
          coordinator.countActiveWorkersByCredential(t),
          exclude,
        ),
    });

    const failoverEvents: CredentialFailoverEvent[] = [];
    coordinator.on('worker_credential_failover', (evt: CredentialFailoverEvent) =>
      failoverEvents.push(evt),
    );

    const server = new ControlPlaneServer({
      coordinator,
      jwtVerifier: new Hs256JwtVerifier(JWT_SECRET),
      tenantService,
    });
    const { url } = await server.listen(0);
    const jwt = signHs256Jwt(
      { sub: 'u-w18', tenant_id: 'tnt-w18', role: 'admin' },
      JWT_SECRET,
    );

    try {
      // Spawn worker explicitly on Account #1, then trigger prompt that hits 429 on Account #1
      const spawnRes = await fetch(`${url}/api/v1/workers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          workerId: 'wrk-failover-1',
          credential_id: cred1.credential_id,
          agentProfile: 'claude-code',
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
          objective: '',
        }),
      });
      assert.equal(spawnRes.status, 201);
      assert.equal(injectedCreds.length, 1);
      assert.equal(injectedCreds[0].secret_payload, SECRET_ACCT_1);

      // Prompt triggers 429 on Account #1 -> auto-switches to Account #2 -> retry succeeds!
      const promptRes = await fetch(
        `${url}/api/v1/workers/wrk-failover-1/prompt`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${jwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ prompt: 'Finish feature implementation' }),
        },
      );
      assert.equal(promptRes.status, 200);
      const promptRaw = await promptRes.text();
      assert.ok(!promptRaw.includes(SECRET_ACCT_1));
      assert.ok(!promptRaw.includes(SECRET_ACCT_2));
      assert.equal(promptAttempts, 2);

      // Verify live POST /credentials injected Account #2
      assert.equal(injectedCreds.length, 2);
      assert.equal(injectedCreds[1].secret_payload, SECRET_ACCT_2);

      // Verify worker record switched to Account #2 (and leaks zero secrets)
      const getWRes = await fetch(`${url}/api/v1/workers/wrk-failover-1`, {
        headers: { Authorization: `Bearer ${jwt}` },
      });
      const getWRaw = await getWRes.text();
      assert.ok(!getWRaw.includes(SECRET_ACCT_1));
      assert.ok(!getWRaw.includes(SECRET_ACCT_2));
      const { worker } = JSON.parse(getWRaw) as { worker: WorkerRecord };
      assert.equal(worker.credential_id, cred2.credential_id);
      assert.equal(worker.credential_label, 'Claude Max #2');

      // Verify failover event + clear Hub worker log entry
      assert.equal(failoverEvents.length, 1);
      assert.equal(failoverEvents[0].previousCredentialId, cred1.credential_id);
      assert.equal(failoverEvents[0].newCredentialId, cred2.credential_id);

      const logsRes = await fetch(`${url}/api/v1/workers/wrk-failover-1/logs`, {
        headers: { Authorization: `Bearer ${jwt}` },
      });
      const logsRaw = await logsRes.text();
      assert.ok(!logsRaw.includes(SECRET_ACCT_1));
      assert.ok(!logsRaw.includes(SECRET_ACCT_2));
      const logs = JSON.parse(logsRaw) as WorkerLogsResponse;
      assert.ok(
        logs.entries.some((e) =>
          e.message.includes(
            'Rate limit hit on "Claude Max #1"; switched to "Claude Max #2" and retrying turn...',
          ),
        ),
      );

      // Verify Account #1 now exposes rate_limited_until on GET /api/v1/tenant/credentials
      const credsRes = await fetch(`${url}/api/v1/tenant/credentials`, {
        headers: { Authorization: `Bearer ${jwt}` },
      });
      const { credentials } = (await credsRes.json()) as {
        credentials: Array<{
          credential_id: string;
          rate_limited_until?: string;
        }>;
      };
      const listed1 = credentials.find(
        (c) => c.credential_id === cred1.credential_id,
      );
      const listed2 = credentials.find(
        (c) => c.credential_id === cred2.credential_id,
      );
      assert.ok(listed1?.rate_limited_until);
      assert.ok(Date.parse(listed1.rate_limited_until) > Date.now());
      assert.equal(listed2?.rate_limited_until, undefined);

      // Now rate-limit Account #2 as well -> all accounts exhausted -> clean actionable error, no infinite loop!
      rateLimitedSecrets.add(SECRET_ACCT_2);
      const exhaustedRes = await fetch(
        `${url}/api/v1/workers/wrk-failover-1/prompt`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${jwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ prompt: 'Another turn when all accounts limited' }),
        },
      );
      assert.equal(exhaustedRes.status, 400);
      const exhaustedText = await exhaustedRes.text();
      assert.ok(
        exhaustedText.includes(
          'All configured accounts for claude-code are currently rate-limited',
        ),
      );
      assert.ok(!exhaustedText.includes(SECRET_ACCT_1));
      assert.ok(!exhaustedText.includes(SECRET_ACCT_2));
      // Only 1 extra attempt (Account #2 tried -> marked limited -> no healthy backup left -> stopped cleanly)
      assert.equal(promptAttempts, 3);

      await coordinator.emergencyStopAll('tnt-w18');
    } finally {
      await server.close();
    }
  });
});
