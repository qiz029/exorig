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
  AwsSecretsManagerToolSecretStore,
  ConnectorError,
  ConnectorService,
  DynamoDbConnectorStore,
  InMemoryConnectorStore,
  InMemoryToolSecretStore,
  normalizeAndValidatePublicHost,
  validateConnectorName,
  type ConnectorAuditEntry,
  type ConnectorMetadata,
} from '../src/connectors/index.js';
import {
  ControlPlaneServer,
  CoordinatorEngine,
  Hs256JwtVerifier,
  InMemoryWorkerStore,
  signHs256Jwt,
} from '../src/coordinator/index.js';
import type { MachineProvider } from '../src/machines/index.js';
import { InMemorySnapshotIndexStore } from '../src/snapshot/index.js';
import type { MachineHandle, MachineSpec } from '../src/types.js';

const JWT_SECRET = 'exorig-wave29-secret-store-proxy-32chars';
const SIDECAR_TOKEN = 'sidecar-w29-token-0123456789abcdef012345';

const LINUX_SPEC: MachineSpec = {
  os: 'linux',
  compute: 'cpu-small',
  display: 'headless',
  scratchNvme: false,
  pricing: 'on-demand',
  imageId: '',
  ttlIdleMinutes: 20,
  ttlMaxMinutes: 240,
};

async function readJson<T = Record<string, unknown>>(
  res: Response,
): Promise<T> {
  return (await res.json()) as T;
}

describe('Wave 29: Zero-Leak Secret Store + Agent Tool Proxy', () => {
  let sidecarServer: http.Server;
  let sidecarWss: WebSocketServer;
  let sidecarHttpUrl = '';
  let sidecarWsUrl = '';
  const receivedCredentials: Array<Record<string, unknown>> = [];

  before(async () => {
    sidecarWss = new WebSocketServer({ noServer: true });
    sidecarServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/healthz') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/credentials') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        receivedCredentials.push(
          JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<
            string,
            unknown
          >,
        );
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });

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
                result: {
                  protocolVersion: 1,
                  agentCapabilities: { loadSession: true },
                },
              }),
            );
            return;
          }
          if (msg.method === ACP_METHODS.SESSION_NEW) {
            ws.send(
              JSON.stringify({
                jsonrpc: JSONRPC_VERSION,
                id: msg.id,
                result: { sessionId: `sess-w29-${Date.now()}` },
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
    for (const ws of sidecarWss.clients) ws.terminate();
    sidecarServer.closeAllConnections?.();
    await new Promise<void>((resolve) => sidecarWss.close(() => resolve()));
    await new Promise<void>((resolve) => sidecarServer.close(() => resolve()));
  });

  function createFakeProvider(): MachineProvider {
    let n = 0;
    return {
      driverName: 'mock-w29',
      async spawn(tenantId, spec): Promise<MachineHandle> {
        return {
          machineId: `sb-w29-${++n}`,
          tenantId,
          spec,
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
        return 'https://example.invalid/video.mp4';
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
  }

  it('validates connector names and rejects private, loopback, metadata, and IP literal hostnames', () => {
    assert.equal(validateConnectorName('fal'), 'fal');
    assert.equal(validateConnectorName('my-custom-api-2'), 'my-custom-api-2');
    for (const badName of ['', '-bad', 'bad_name', 'has space', 'a'.repeat(33)]) {
      assert.throws(
        () => validateConnectorName(badName),
        (err: unknown) => err instanceof ConnectorError && err.statusCode === 400,
      );
    }

    assert.equal(normalizeAndValidatePublicHost('Queue.Fal.Run.'), 'queue.fal.run');
    const forbiddenHosts = [
      'localhost',
      'sub.localhost',
      '127.0.0.1',
      '10.0.0.1',
      '172.16.0.5',
      '192.168.1.10',
      '169.254.169.254',
      'metadata.google.internal',
      'hub.internal',
      'printer.local',
      '[::1]',
      '0x7f.0.0.1',
      '2130706433',
      'http://api.openai.com',
      'https://api.openai.com',
      'api.openai.com:443',
      'api.openai.com/v1',
    ];
    for (const host of forbiddenHosts) {
      assert.throws(
        () => normalizeAndValidatePublicHost(host),
        (err: unknown) => err instanceof ConnectorError && err.statusCode === 400,
        `Expected forbidden/invalid host rejection for "${host}"`,
      );
    }
  });

  it('AwsSecretsManagerToolSecretStore caches for 60s, handles ResourceExists & RestoreSecret, evicts immediately, and DynamoDbConnectorStore never stores secrets', async () => {
    const smSecrets = new Map<string, { value: string; deleted: boolean }>();
    const smCalls: string[] = [];

    const mockSmClient = {
      async send(cmd: { constructor: { name: string }; input: Record<string, unknown> }) {
        const name = cmd.constructor.name;
        smCalls.push(name);
        if (name === 'CreateSecretCommand') {
          const id = String(cmd.input.Name);
          assert.equal(id, 'exorig/tool-connectors/ten-aws/fal');
          const tags = cmd.input.Tags as Array<{ Key: string; Value: string }>;
          assert.ok(tags.some((t) => t.Key === 'TenantId' && t.Value === 'ten-aws'));
          assert.ok(tags.some((t) => t.Key === 'ManagedBy' && t.Value === 'exorig'));
          assert.ok(tags.some((t) => t.Key === 'Connector' && t.Value === 'fal'));
          if (smSecrets.has(id)) {
            const err = new Error('Already exists');
            err.name = 'ResourceExistsException';
            throw err;
          }
          smSecrets.set(id, {
            value: String(cmd.input.SecretString),
            deleted: false,
          });
          return {};
        }
        if (name === 'PutSecretValueCommand') {
          const id = String(cmd.input.SecretId);
          const cur = smSecrets.get(id);
          if (cur?.deleted) {
            const err = new Error('You cannot perform this operation on the secret because it was marked for deletion.');
            err.name = 'InvalidRequestException';
            throw err;
          }
          smSecrets.set(id, {
            value: String(cmd.input.SecretString),
            deleted: false,
          });
          return {};
        }
        if (name === 'RestoreSecretCommand') {
          const id = String(cmd.input.SecretId);
          const cur = smSecrets.get(id);
          if (cur) cur.deleted = false;
          return {};
        }
        if (name === 'GetSecretValueCommand') {
          const id = String(cmd.input.SecretId);
          const cur = smSecrets.get(id);
          if (!cur || cur.deleted) {
            const err = new Error('Not found');
            err.name = 'ResourceNotFoundException';
            throw err;
          }
          return { SecretString: cur.value };
        }
        if (name === 'DeleteSecretCommand') {
          const id = String(cmd.input.SecretId);
          smSecrets.delete(id);
          return {};
        }
        return {};
      },
    };

    const secretStore = new AwsSecretsManagerToolSecretStore({
      region: 'us-east-2',
      client: mockSmClient as unknown as never,
      cacheTtlMs: 60_000,
    });

    await secretStore.putSecret('ten-aws', 'fal', 'fal-key-v1-1111');
    assert.equal(await secretStore.getSecret('ten-aws', 'fal'), 'fal-key-v1-1111');
    assert.equal(await secretStore.getSecret('ten-aws', 'fal'), 'fal-key-v1-1111');
    assert.equal(
      smCalls.filter((c) => c === 'GetSecretValueCommand').length,
      1,
      'Second getSecret within 60s should hit cache',
    );

    // Simulate secret marked for deletion, then rotate -> RestoreSecret + PutSecretValue + cache evicted
    smSecrets.get('exorig/tool-connectors/ten-aws/fal')!.deleted = true;
    await secretStore.putSecret('ten-aws', 'fal', 'fal-key-v2-2222');
    assert.ok(smCalls.includes('RestoreSecretCommand'));
    assert.equal(await secretStore.getSecret('ten-aws', 'fal'), 'fal-key-v2-2222');
    assert.equal(
      smCalls.filter((c) => c === 'GetSecretValueCommand').length,
      2,
      'putSecret must immediately evict cache',
    );

    // Explicit evict (used on disable) forces fresh fetch
    secretStore.evict('ten-aws', 'fal');
    await secretStore.getSecret('ten-aws', 'fal');
    assert.equal(smCalls.filter((c) => c === 'GetSecretValueCommand').length, 3);

    // Delete evicts cache and deletes from Secrets Manager
    await secretStore.deleteSecret('ten-aws', 'fal');
    assert.equal(await secretStore.getSecret('ten-aws', 'fal'), undefined);

    // Verify DynamoDbConnectorStore writes PK CONN#<tenant>#<name> with ZERO raw secrets
    const ddbItems = new Map<string, Record<string, unknown>>();
    const mockDdb = {
      async send(cmd: { constructor: { name: string }; input: Record<string, unknown> }) {
        const name = cmd.constructor.name;
        if (name === 'PutCommand') {
          const item = cmd.input.Item as Record<string, unknown>;
          ddbItems.set(String(item.tenant_id), structuredClone(item));
          return {};
        }
        if (name === 'GetCommand') {
          const key = cmd.input.Key as { tenant_id: string };
          return { Item: ddbItems.get(key.tenant_id) };
        }
        if (name === 'ScanCommand') {
          return { Items: Array.from(ddbItems.values()) };
        }
        if (name === 'DeleteCommand') {
          const key = cmd.input.Key as { tenant_id: string };
          ddbItems.delete(key.tenant_id);
          return {};
        }
        return {};
      },
    };

    const ddbStore = new DynamoDbConnectorStore({
      tableName: 'exorig-tenants',
      region: 'us-east-2',
      docClient: mockDdb as unknown as never,
    });
    const svc = new ConnectorService({
      store: ddbStore,
      secretStore: new InMemoryToolSecretStore(),
    });
    const rawSecret = 'fal-ultra-secret-value-9876';
    await svc.createConnector('ten-aws', {
      name: 'fal',
      template: 'fal',
      secret: rawSecret,
    });
    const storedItem = ddbItems.get('CONN#ten-aws#fal');
    assert.ok(storedItem, 'Expected CONN#ten-aws#fal item in exorig-tenants');
    assert.equal(storedItem.item_type, 'tool_connector');
    assert.equal(storedItem.secret_hint, '••••9876');
    assert.equal(
      JSON.stringify(storedItem).includes(rawSecret),
      false,
      'Raw secret MUST NEVER be persisted in DynamoDB',
    );
  });

  it('enforces full zero-leak HTTP proxy: RBAC, project scope, host allowlist, header stripping, redirect safety, redaction, rate/daily limits, rotate/disable/delete, and audit', async () => {
    receivedCredentials.length = 0;
    const tenantId = 'ten-w29';
    const ownerJwt = signHs256Jwt(
      { sub: 'owner-29', tenant_id: tenantId, role: 'admin' },
      JWT_SECRET,
    );

    let fakeNowMs = Date.parse('2026-12-27T18:00:00.000Z');
    const upstreamRequests: Array<{
      url: string;
      method: string;
      headers: Record<string, string>;
      body?: string;
    }> = [];
    let upstreamMode:
      | 'echo_secret'
      | 'redirect_off_allowlist'
      | 'redirect_metadata'
      | 'ok' = 'echo_secret';

    const mockFetch: typeof fetch = async (input, init) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      const headers: Record<string, string> = {};
      if (init?.headers && typeof init.headers === 'object') {
        for (const [k, v] of Object.entries(
          init.headers as Record<string, string>,
        )) {
          headers[k.toLowerCase()] = String(v);
        }
      }
      const bodyStr = init?.body
        ? Buffer.from(init.body as Uint8Array).toString('utf8')
        : undefined;
      upstreamRequests.push({
        url: urlStr,
        method: init?.method ?? 'GET',
        headers,
        body: bodyStr,
      });

      if (
        upstreamMode === 'redirect_off_allowlist' &&
        urlStr.startsWith('https://queue.fal.run')
      ) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://cdn.external-storage.example/out.json' },
        });
      }
      if (
        upstreamMode === 'redirect_off_allowlist' &&
        urlStr.startsWith('https://cdn.external-storage.example')
      ) {
        return new Response(JSON.stringify({ ok: true, from: 'cdn' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (upstreamMode === 'redirect_metadata') {
        return new Response(null, {
          status: 302,
          headers: { location: 'http://169.254.169.254/latest/meta-data/' },
        });
      }
      if (upstreamMode === 'echo_secret') {
        const auth = headers['authorization'] ?? '';
        const rawKey = auth.replace(/^Key\s+/i, '');
        const b64 = Buffer.from(rawKey, 'utf8').toString('base64');
        const enc = encodeURIComponent(rawKey);
        return new Response(
          JSON.stringify({
            status: 'completed',
            leaked_raw: rawKey,
            leaked_encoded: enc,
            leaked_b64: b64,
          }),
          {
            status: 200,
            headers: {
              'content-type': 'application/json',
              'x-debug-echo': `key=${rawKey}`,
            },
          },
        );
      }
      return new Response(
        JSON.stringify({ status: 'ok', url: urlStr, auth_present: Boolean(headers['authorization']) }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      );
    };

    const connectorService = new ConnectorService({
      store: new InMemoryConnectorStore(),
      secretStore: new InMemoryToolSecretStore(),
      fetchFn: mockFetch,
      nowFn: () => fakeNowMs,
    });

    const coordinator = new CoordinatorEngine({
      machineProvider: createFakeProvider(),
      snapshotStore: new InMemorySnapshotIndexStore(),
      workerStore: new InMemoryWorkerStore(),
      sidecarAuthToken: SIDECAR_TOKEN,
      autoSnapshotIntervalMinutes: 0,
      costMeterIntervalMs: 0,
    });

    const server = new ControlPlaneServer({
      coordinator,
      jwtVerifier: new Hs256JwtVerifier(JWT_SECRET),
      connectorService,
      publicApiBaseUrl: 'https://api.exorig.dev',
    });
    const { url } = await server.listen(0, '127.0.0.1');

    try {
      // Spawn worker A in proj-a and worker B in proj-b
      for (const [wid, pid] of [
        ['wrk-a', 'proj-a'],
        ['wrk-b', 'proj-b'],
      ]) {
        const r = await fetch(`${url}/api/v1/workers`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${ownerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            workerId: wid,
            project_id: pid,
            agentProfile: 'claude-code',
            machineSpec: LINUX_SPEC,
            objective: '',
          }),
        });
        assert.equal(r.status, 201);
      }

      const tokenA = (receivedCredentials[0].board_env as Record<string, string>)
        .EXORIG_BOARD_TOKEN;
      const tokenB = (receivedCredentials[1].board_env as Record<string, string>)
        .EXORIG_BOARD_TOKEN;

      // 1. Operator templates & create fal connector scoped to proj-a
      const tplRes = await fetch(`${url}/api/v1/connectors/templates`, {
        headers: { Authorization: `Bearer ${ownerJwt}` },
      });
      assert.equal(tplRes.status, 200);
      const tplBody = await readJson<{
        templates: Array<{
          id: string;
          allowed_hosts: string[];
          usage_guide: string;
        }>;
      }>(tplRes);
      assert.deepEqual(
        tplBody.templates.map((t) => t.id),
        ['fal', 'openai', 'replicate', 'elevenlabs', 'custom'],
      );
      for (const t of tplBody.templates) {
        assert.ok(
          t.usage_guide && t.usage_guide.length > 20,
          `Expected non-empty usage_guide on template ${t.id}`,
        );
      }
      const falTpl = tplBody.templates.find((t) => t.id === 'fal')!;
      assert.ok(falTpl.allowed_hosts.includes('api.fal.ai'));
      assert.ok(falTpl.usage_guide.includes('/v1/models?q=flux'));
      assert.ok(falTpl.usage_guide.includes('/v1/models/pricing'));
      assert.ok(falTpl.usage_guide.includes('exorig tool run fal'));

      const secretV1 = 'fal-live-key:alpha-secret-9999';
      const createRes = await fetch(`${url}/api/v1/connectors`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: 'fal',
          template: 'fal',
          secret: secretV1,
          project_ids: ['proj-a'],
          rate_limit_rpm: 2,
          daily_call_limit: 3,
        }),
      });
      assert.equal(createRes.status, 201);
      const createdBody = await readJson<{ connector: ConnectorMetadata }>(
        createRes,
      );
      assert.equal(createdBody.connector.default_host, 'queue.fal.run');
      assert.deepEqual(createdBody.connector.allowed_hosts, [
        'queue.fal.run',
        'fal.run',
        'api.fal.ai',
        'rest.alpha.fal.ai',
      ]);
      assert.equal(createdBody.connector.secret_hint, '••••9999');
      assert.equal(JSON.stringify(createdBody).includes(secretV1), false);

      // 2. Worker exb_ token MUST get 403 on ALL connector management routes
      for (const [method, p] of [
        ['GET', '/api/v1/connectors/templates'],
        ['GET', '/api/v1/connectors'],
        ['POST', '/api/v1/connectors'],
        ['PATCH', '/api/v1/connectors/fal'],
        ['DELETE', '/api/v1/connectors/fal'],
        ['GET', '/api/v1/connectors/fal/audit'],
      ]) {
        const res = await fetch(`${url}${p}`, {
          method,
          headers: {
            Authorization: `Bearer ${tokenA}`,
            'Content-Type': 'application/json',
          },
          body: method === 'POST' || method === 'PATCH' ? '{}' : undefined,
        });
        assert.equal(res.status, 403, `Expected 403 for worker on ${method} ${p}`);
      }

      // 2b. Worker exb_ token CAN presign artifact uploads ONLY for its own worker_id (200), NEVER another worker (403)
      const ownPresignRes = await fetch(
        `${url}/api/v1/workers/wrk-a/artifacts/presign`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            filename: 'fal-render-01.png',
            content_type: 'image/png',
          }),
        },
      );
      assert.equal(ownPresignRes.status, 200);
      const ownPresignBody = await readJson<{
        key: string;
        upload_url: string;
        filename: string;
      }>(ownPresignRes);
      assert.equal(ownPresignBody.filename, 'fal-render-01.png');
      assert.ok(ownPresignBody.upload_url.length > 0);
      assert.ok(ownPresignBody.key.includes('wrk-a'));

      const otherPresignRes = await fetch(
        `${url}/api/v1/workers/wrk-b/artifacts/presign`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            filename: 'hijack.png',
            content_type: 'image/png',
          }),
        },
      );
      assert.equal(otherPresignRes.status, 403);

      // Other worker routes remain strictly 403 for exb_ token
      const otherWorkerGetRes = await fetch(`${url}/api/v1/workers/wrk-a`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      assert.equal(otherWorkerGetRes.status, 403);

      // 3. Tool discovery & dynamic usage guides: wrk-a sees fal + has_guide=true, wrk-b sees [] and gets 403 on guide
      const toolsARes = await fetch(`${url}/api/v1/tools`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      assert.equal(toolsARes.status, 200);
      const toolsABody = await readJson<{
        tools: Array<{
          name: string;
          proxy_base_url: string;
          has_guide: boolean;
        }>;
      }>(toolsARes);
      assert.equal(toolsABody.tools.length, 1);
      assert.equal(toolsABody.tools[0].name, 'fal');
      assert.equal(toolsABody.tools[0].has_guide, true);
      assert.equal(
        toolsABody.tools[0].proxy_base_url,
        'https://api.exorig.dev/api/v1/tool-proxy/fal',
      );
      assert.equal(JSON.stringify(toolsABody).includes(secretV1), false);

      const guideARes = await fetch(`${url}/api/v1/tools/fal/guide`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      assert.equal(guideARes.status, 200);
      const guideABody = await readJson<{
        name: string;
        allowed_hosts: string[];
        usage_guide: string;
      }>(guideARes);
      assert.equal(guideABody.name, 'fal');
      assert.ok(guideABody.allowed_hosts.includes('api.fal.ai'));
      assert.ok(guideABody.usage_guide.includes('FAL_KEY'));
      assert.ok(guideABody.usage_guide.includes('/v1/models?q=flux'));
      assert.equal(JSON.stringify(guideABody).includes(secretV1), false);

      const guideBRes = await fetch(`${url}/api/v1/tools/fal/guide`, {
        headers: { Authorization: `Bearer ${tokenB}` },
      });
      assert.equal(guideBRes.status, 403);
      assert.equal(
        (await readJson<{ code: string }>(guideBRes)).code,
        'project_not_authorized',
      );

      // Reject secret embedded in custom usage_guide (400 secret_detected)
      const secretGuidePatchRes = await fetch(`${url}/api/v1/connectors/fal`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${ownerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          usage_guide: 'Do not paste sk-ant-api03-abcdef1234567890abcdef here',
        }),
      });
      assert.equal(secretGuidePatchRes.status, 400);
      assert.equal(
        (await readJson<{ code: string }>(secretGuidePatchRes)).code,
        'secret_detected',
      );

      // Update custom usage_guide cleanly and verify operator + worker see it, then reset to default
      const customGuidePatchRes = await fetch(`${url}/api/v1/connectors/fal`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${ownerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          usage_guide: 'Custom studio guide: use api.fal.ai for model discovery.',
        }),
      });
      assert.equal(customGuidePatchRes.status, 200);
      const customGuideCheck = await readJson<{ usage_guide: string }>(
        await fetch(`${url}/api/v1/tools/fal/guide`, {
          headers: { Authorization: `Bearer ${tokenA}` },
        }),
      );
      assert.equal(
        customGuideCheck.usage_guide,
        'Custom studio guide: use api.fal.ai for model discovery.',
      );

      // Reset usage_guide back to template default via empty string
      await fetch(`${url}/api/v1/connectors/fal`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${ownerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ usage_guide: '' }),
      });

      const toolsBRes = await fetch(`${url}/api/v1/tools`, {
        headers: { Authorization: `Bearer ${tokenB}` },
      });
      assert.equal(toolsBRes.status, 200);
      assert.equal(
        (await readJson<{ tools: unknown[] }>(toolsBRes)).tools.length,
        0,
      );

      // 4. Unauthorized project worker gets 403 project_not_authorized
      const wrongProjRes = await fetch(
        `${url}/api/v1/tool-proxy/fal/fal-ai/flux/schnell`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenB}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ prompt: 'test' }),
        },
      );
      assert.equal(wrongProjRes.status, 403);
      assert.equal(
        (await readJson<{ code: string }>(wrongProjRes)).code,
        'project_not_authorized',
      );

      // 5. Disallowed host override gets 403 host_not_allowed
      for (const badHost of ['evil.example.com', '169.254.169.254', 'localhost']) {
        const badRes = await fetch(
          `${url}/api/v1/tool-proxy/fal/fal-ai/flux/schnell`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${tokenA}`,
              'X-Exorig-Target-Host': badHost,
              'Content-Type': 'application/json',
            },
            body: '{}',
          },
        );
        assert.equal(badRes.status, 403);
        assert.equal(
          (await readJson<{ code: string }>(badRes)).code,
          'host_not_allowed',
        );
      }

      // 6. Authorized call: strips caller headers, injects Key auth, redacts echoed raw/url/b64 secret!
      upstreamMode = 'echo_secret';
      const call1Res = await fetch(
        `${url}/api/v1/tool-proxy/fal/fal-ai/flux/schnell?_target_host=fal.run&step=1`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenA}`,
            Cookie: 'session=should-strip',
            'X-Forwarded-For': '1.2.3.4',
            'X-Exorig-Custom': 'should-strip',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ prompt: 'studio render' }),
        },
      );
      assert.equal(call1Res.status, 200);
      const call1Text = await call1Res.text();
      assert.equal(call1Text.includes(secretV1), false, 'Raw secret must be redacted');
      assert.equal(
        call1Text.includes(encodeURIComponent(secretV1)),
        false,
        'URL-encoded secret must be redacted',
      );
      assert.equal(
        call1Text.includes(Buffer.from(secretV1, 'utf8').toString('base64')),
        false,
        'Base64 secret must be redacted',
      );
      assert.equal(
        (call1Res.headers.get('x-debug-echo') ?? '').includes(secretV1),
        false,
        'Response headers must also redact secret',
      );
      assert.ok(call1Text.includes('[REDACTED]'));

      // Verify exact upstream request sanitization
      assert.equal(upstreamRequests.length, 1);
      assert.equal(
        upstreamRequests[0].url,
        'https://fal.run/fal-ai/flux/schnell?step=1',
      );
      assert.equal(upstreamRequests[0].headers['authorization'], `Key ${secretV1}`);
      assert.equal(upstreamRequests[0].headers['cookie'], undefined);
      assert.equal(upstreamRequests[0].headers['x-forwarded-for'], undefined);
      assert.equal(upstreamRequests[0].headers['x-exorig-custom'], undefined);

      // 7. Redirect off allowlist strips Authorization header on hop 2!
      upstreamMode = 'redirect_off_allowlist';
      const redirRes = await fetch(`${url}/api/v1/tool-proxy/fal/status/123`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      assert.equal(redirRes.status, 200);
      const hop1 = upstreamRequests[1];
      const hop2 = upstreamRequests[2];
      assert.equal(hop1.url, 'https://queue.fal.run/status/123');
      assert.equal(hop1.headers['authorization'], `Key ${secretV1}`);
      assert.equal(hop2.url, 'https://cdn.external-storage.example/out.json');
      assert.equal(
        hop2.headers['authorization'],
        undefined,
        'Authorization MUST be stripped when redirecting outside allowed_hosts',
      );

      // 8. 3rd call within 60s hits RPM limit (rate_limit_rpm = 2) -> 429 rate_limit_exceeded
      upstreamMode = 'ok';
      const rpmRes = await fetch(`${url}/api/v1/tool-proxy/fal/status/124`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      assert.equal(rpmRes.status, 429);
      assert.equal(
        (await readJson<{ code: string }>(rpmRes)).code,
        'rate_limit_exceeded',
      );

      // Advance clock 61s, rotate secret, verify new secret used immediately on call #3
      fakeNowMs += 61_000;
      const secretV2 = 'fal-live-key:rotated-secret-7777';
      const rotateRes = await fetch(`${url}/api/v1/connectors/fal`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${ownerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ secret: secretV2 }),
      });
      assert.equal(rotateRes.status, 200);
      assert.equal(
        (await readJson<{ connector: ConnectorMetadata }>(rotateRes)).connector
          .secret_hint,
        '••••7777',
      );

      const call3Res = await fetch(`${url}/api/v1/tool-proxy/fal/status/125`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      assert.equal(call3Res.status, 200);
      assert.equal(
        upstreamRequests[upstreamRequests.length - 1].headers['authorization'],
        `Key ${secretV2}`,
      );

      // 4th call same UTC day hits daily_call_limit = 3 -> 429 daily_limit_exceeded
      const dailyRes = await fetch(`${url}/api/v1/tool-proxy/fal/status/126`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      assert.equal(dailyRes.status, 429);
      assert.equal(
        (await readJson<{ code: string }>(dailyRes)).code,
        'daily_limit_exceeded',
      );

      // Advance to next UTC day & test redirect to AWS metadata IP -> 403 redirect_blocked
      fakeNowMs += 24 * 60 * 60 * 1000;
      upstreamMode = 'redirect_metadata';
      const ssrfRedirRes = await fetch(
        `${url}/api/v1/tool-proxy/fal/status/ssrf`,
        {
          method: 'GET',
          headers: { Authorization: `Bearer ${tokenA}` },
        },
      );
      assert.equal(ssrfRedirRes.status, 403);
      assert.equal(
        (await readJson<{ code: string }>(ssrfRedirRes)).code,
        'redirect_blocked',
      );

      // 9. Disable connector -> immediately returns 403 connector_disabled
      const disableRes = await fetch(`${url}/api/v1/connectors/fal`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${ownerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ enabled: false }),
      });
      assert.equal(disableRes.status, 200);

      const disabledCallRes = await fetch(
        `${url}/api/v1/tool-proxy/fal/status/127`,
        {
          method: 'GET',
          headers: { Authorization: `Bearer ${tokenA}` },
        },
      );
      assert.equal(disabledCallRes.status, 403);
      assert.equal(
        (await readJson<{ code: string }>(disabledCallRes)).code,
        'connector_disabled',
      );

      // Disabled connector also blocks GET /api/v1/tools/:name/guide -> 403 connector_disabled
      const disabledGuideRes = await fetch(`${url}/api/v1/tools/fal/guide`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      assert.equal(disabledGuideRes.status, 403);
      assert.equal(
        (await readJson<{ code: string }>(disabledGuideRes)).code,
        'connector_disabled',
      );

      // Re-enable briefly on next UTC day to verify api.fal.ai platform API proxy call
      fakeNowMs += 24 * 60 * 60 * 1000;
      await fetch(`${url}/api/v1/connectors/fal`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${ownerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ enabled: true }),
      });
      upstreamMode = 'ok';
      const platformApiRes = await fetch(
        `${url}/api/v1/tool-proxy/fal/v1/models?q=flux&expand=openapi-3.0`,
        {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${tokenA}`,
            'X-Exorig-Target-Host': 'api.fal.ai',
          },
        },
      );
      assert.equal(platformApiRes.status, 200);
      assert.equal(
        upstreamRequests[upstreamRequests.length - 1].url,
        'https://api.fal.ai/v1/models?q=flux&expand=openapi-3.0',
      );
      await fetch(`${url}/api/v1/connectors/fal`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${ownerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ enabled: false }),
      });

      // 10. Audit log contains both successful & blocked entries and ZERO secret substrings!
      const auditRes = await fetch(`${url}/api/v1/connectors/fal/audit?limit=50`, {
        headers: { Authorization: `Bearer ${ownerJwt}` },
      });
      assert.equal(auditRes.status, 200);
      const auditText = await auditRes.text();
      assert.equal(auditText.includes(secretV1), false);
      assert.equal(auditText.includes(secretV2), false);
      const auditBody = JSON.parse(auditText) as { entries: ConnectorAuditEntry[] };
      const reasons = auditBody.entries
        .map((e) => e.blocked_reason)
        .filter(Boolean);
      assert.ok(reasons.includes('project_not_authorized'));
      assert.ok(reasons.includes('host_not_allowed'));
      assert.ok(reasons.includes('rate_limit_exceeded'));
      assert.ok(reasons.includes('daily_limit_exceeded'));
      assert.ok(reasons.includes('redirect_blocked'));
      assert.ok(reasons.includes('connector_disabled'));
      assert.ok(auditBody.entries.some((e) => e.status === 200 && e.worker_id === 'wrk-a'));

      // 11. Custom query auth scheme injects query param on allowlisted host & never leaks
      const customSecret = 'qsecret-5555';
      const customCreateRes = await fetch(`${url}/api/v1/connectors`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: 'weather-api',
          template: 'custom',
          secret: customSecret,
          default_host: 'api.weather.example',
          allowed_hosts: ['api.weather.example'],
          auth_scheme: 'query',
          query_param: 'api_key',
        }),
      });
      assert.equal(customCreateRes.status, 201);
      upstreamMode = 'ok';
      const qRes = await fetch(
        `${url}/api/v1/tool-proxy/weather-api/v1/forecast?city=austin`,
        {
          method: 'GET',
          headers: { Authorization: `Bearer ${tokenA}` },
        },
      );
      assert.equal(qRes.status, 200);
      const qText = await qRes.text();
      assert.equal(qText.includes(customSecret), false, 'Query secret echoed in URL must be redacted');
      assert.ok(
        upstreamRequests[upstreamRequests.length - 1].url.includes(
          `api_key=${customSecret}`,
        ),
      );

      // 12. Delete connector cleans up metadata + secret
      const delRes = await fetch(`${url}/api/v1/connectors/fal`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${ownerJwt}` },
      });
      assert.equal(delRes.status, 200);

      const postDelRes = await fetch(`${url}/api/v1/tool-proxy/fal/status/128`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      assert.equal(postDelRes.status, 404);
    } finally {
      await coordinator.emergencyStopAll(tenantId).catch(() => undefined);
      await server.close();
    }
  });
});
