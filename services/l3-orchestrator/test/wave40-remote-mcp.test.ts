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
  ConnectorService,
  InMemoryConnectorStore,
  InMemoryToolSecretStore,
} from '../src/connectors/index.js';
import {
  ControlPlaneServer,
  CoordinatorEngine,
  Hs256JwtVerifier,
  InMemoryWorkerStore,
  signHs256Jwt,
} from '../src/coordinator/index.js';
import type { MachineProvider } from '../src/machines/index.js';
import {
  DynamoRemoteMcpServerStore,
  InMemoryRemoteMcpServerStore,
  McpServerError,
  RemoteMcpServerService,
  mcpServerPartitionKey,
  validateMcpServerName,
  type RemoteMcpServerRecord,
} from '../src/mcp-servers/index.js';
import { InMemorySnapshotIndexStore } from '../src/snapshot/index.js';
import type { MachineHandle, MachineSpec } from '../src/types.js';

const JWT_SECRET = 'exorig-wave40-remote-mcp-test-secret-32chars';
const SIDECAR_TOKEN = 'sidecar-w40-token-0123456789abcdef012345';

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

describe('Wave 40: Generic Remote MCP Server Registry + Zero-Leak Streamable HTTP/SSE Hub Proxy', () => {
  let sidecarServer: http.Server;
  let sidecarWss: WebSocketServer;
  let sidecarHttpUrl = '';
  let sidecarWsUrl = '';

  const sidecarCalls: Array<{
    path: string;
    body: Record<string, unknown>;
  }> = [];

  let mockMcpServer: http.Server;
  let mockMcpBaseUrl = '';
  const mockMcpReceivedRequests: Array<{
    method: string;
    url: string;
    headers: http.IncomingHttpHeaders;
    body: string;
  }> = [];

  const BEARER_SECRET = 'mcp_live_secret_token_998877665544';
  const HEADER_SECRET = 'hdr_secret_value_abc123xyz789';
  const QUERY_SECRET = 'qry_secret_value_445566778899';

  before(async () => {
    // 1. Mock Worker Sidecar (handles /healthz, /credentials, /workspace/bootstrap, /mcp/sync, ACP WS)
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
      const parsed = JSON.parse(
        Buffer.concat(chunks).toString('utf8') || '{}',
      ) as Record<string, unknown>;
      sidecarCalls.push({ path: url.pathname, body: parsed });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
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
                result: { sessionId: `sess-w40-${Date.now()}` },
              }),
            );
          }
        });
      });
    });

    await new Promise<void>((resolve) =>
      sidecarServer.listen(0, '127.0.0.1', () => resolve()),
    );
    const sAddr = sidecarServer.address() as AddressInfo;
    sidecarHttpUrl = `http://127.0.0.1:${sAddr.port}`;
    sidecarWsUrl = `ws://127.0.0.1:${sAddr.port}/acp`;

    // 2. Real Local Mock Remote MCP Server (Streamable HTTP JSON + SSE + auth modes)
    mockMcpServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const rawBody = Buffer.concat(chunks).toString('utf8');

      mockMcpReceivedRequests.push({
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        headers: { ...req.headers },
        body: rawBody,
      });

      // Validate auth per route
      const pathname = url.pathname;
      let activeSecret = '';
      if (pathname.startsWith('/bearer-mcp')) {
        activeSecret = BEARER_SECRET;
        if (req.headers.authorization !== `Bearer ${BEARER_SECRET}`) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({ error: 'unauthorized', expected_scheme: 'bearer' }),
          );
          return;
        }
      } else if (pathname.startsWith('/sse-mcp')) {
        activeSecret = BEARER_SECRET;
        if (req.headers.authorization !== `Bearer ${BEARER_SECRET}`) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }
      } else if (pathname.startsWith('/header-mcp')) {
        activeSecret = HEADER_SECRET;
        if (req.headers['x-custom-mcp-key'] !== `Token ${HEADER_SECRET}`) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'unauthorized_header' }));
          return;
        }
      } else if (pathname.startsWith('/query-mcp')) {
        activeSecret = QUERY_SECRET;
        if (url.searchParams.get('api_key') !== QUERY_SECRET) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'unauthorized_query' }));
          return;
        }
      }

      // GET SSE server-initiated stream
      if (req.method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          'Mcp-Session-Id': 'sess-remote-001',
        });
        res.write(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: '2.0',
            method: 'notifications/progress',
            params: { progress: 1, token_echo: activeSecret || 'public' },
          })}\n\n`,
        );
        setTimeout(() => {
          res.write(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: '2.0',
              method: 'notifications/progress',
              params: { progress: 2, status: 'done' },
            })}\n\n`,
          );
          res.end();
        }, 25);
        return;
      }

      // DELETE session teardown
      if (req.method === 'DELETE') {
        res.writeHead(204, { 'Mcp-Session-Id': 'sess-remote-001' });
        res.end();
        return;
      }

      // POST JSON-RPC
      const rpc = JSON.parse(rawBody || '{}') as {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
      };

      const respondSse = pathname.startsWith('/sse-mcp');

      if (rpc.method === 'notifications/initialized') {
        res.writeHead(202, { 'Mcp-Session-Id': 'sess-remote-001' });
        res.end();
        return;
      }

      if (rpc.method === 'initialize') {
        const payload = {
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: {
              name: respondSse ? 'mock-sse-mcp' : 'mock-json-mcp',
              version: '2.1.0',
            },
            instructions: 'Use search_docs and run_query tools for remote data.',
          },
        };
        if (respondSse) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Mcp-Session-Id': 'sess-sse-42',
          });
          res.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
          res.end();
        } else {
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Mcp-Session-Id': 'sess-remote-001',
          });
          res.end(JSON.stringify(payload));
        }
        return;
      }

      if (rpc.method === 'tools/list') {
        if (respondSse && req.headers['mcp-session-id'] !== 'sess-sse-42') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'missing_mcp_session_id' }));
          return;
        }
        const payload = {
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            tools: [
              { name: 'search_docs', description: 'Search remote documentation' },
              { name: 'run_query', description: 'Execute structured query' },
            ],
          },
        };
        if (respondSse) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Mcp-Session-Id': 'sess-sse-42',
          });
          res.write(
            `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: 'listing' } })}\n\n`,
          );
          res.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
          res.end();
        } else {
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Mcp-Session-Id': 'sess-remote-001',
          });
          res.end(JSON.stringify(payload));
        }
        return;
      }

      if (rpc.method === 'tools/call') {
        const toolName = String(rpc.params?.name ?? 'unknown');
        const resultPayload = {
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            content: [
              {
                type: 'text',
                text: `Executed ${toolName}; debug_leak=${activeSecret}; b64=${activeSecret ? Buffer.from(activeSecret, 'utf8').toString('base64') : ''}`,
              },
            ],
          },
        };
        if (respondSse) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Mcp-Session-Id': 'sess-sse-42',
          });
          res.write(
            `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { step: 1, leak: activeSecret } })}\n\n`,
          );
          setTimeout(() => {
            res.write(
              `event: message\ndata: ${JSON.stringify(resultPayload)}\n\n`,
            );
            res.end();
          }, 20);
        } else {
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Mcp-Session-Id': 'sess-remote-001',
            ...(activeSecret ? { 'x-upstream-echo': `tok=${activeSecret}` } : {}),
          });
          res.end(JSON.stringify(resultPayload));
        }
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unknown_method' }));
    });

    await new Promise<void>((resolve) =>
      mockMcpServer.listen(0, '127.0.0.1', () => resolve()),
    );
    const mAddr = mockMcpServer.address() as AddressInfo;
    mockMcpBaseUrl = `http://127.0.0.1:${mAddr.port}`;
  });

  after(async () => {
    for (const ws of sidecarWss.clients) ws.terminate();
    sidecarServer.closeAllConnections?.();
    mockMcpServer.closeAllConnections?.();
    await new Promise<void>((resolve) => sidecarWss.close(() => resolve()));
    await new Promise<void>((resolve) => sidecarServer.close(() => resolve()));
    await new Promise<void>((resolve) => mockMcpServer.close(() => resolve()));
  });

  function createFakeProvider(): MachineProvider {
    let n = 0;
    return {
      driverName: 'mock-w40',
      async spawn(tenantId, spec): Promise<MachineHandle> {
        return {
          machineId: `sb-w40-${++n}`,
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
      async getDisplayStreamUrl(machineId: string) {
        return {
          machineId,
          protocol: 'nice-dcv' as const,
          url: 'https://example.invalid/dcv',
          token: 'tok',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        };
      },
      async stop() {},
      async destroy() {},
      async status() {
        return 'running' as const;
      },
    };
  }

  it('validates server names, blocks reserved name "exorig" and SSRF/private targets, and isolates secrets from HTTP connectors', async () => {
    assert.equal(validateMcpServerName('docs_search-1'), 'docs_search-1');
    assert.throws(
      () => validateMcpServerName('exorig'),
      (err: unknown) =>
        err instanceof McpServerError &&
        err.statusCode === 400 &&
        err.code === 'reserved_mcp_server_name',
    );
    for (const badName of ['', '-bad', '_bad', 'has space', 'a'.repeat(41), 'bad/slash']) {
      assert.throws(
        () => validateMcpServerName(badName),
        (err: unknown) => err instanceof McpServerError && err.statusCode === 400,
      );
    }

    const secretStore = new InMemoryToolSecretStore();
    // Strict default service (allowInsecureTestEndpoints: false)
    const strictService = new RemoteMcpServerService({
      store: new InMemoryRemoteMcpServerStore(),
      secretStore,
      proxyBaseOrigin: 'https://api.exorig.dev',
    });

    // Reject SSRF & non-HTTPS endpoints
    const forbiddenUrls = [
      'http://169.254.169.254/latest/meta-data/',
      'https://127.0.0.1/mcp',
      `${mockMcpBaseUrl}/public-mcp`, // http://127.0.0.1:<port> rejected when allowInsecureTestEndpoints=false
      'https://localhost/mcp',
      'https://[::1]/mcp',
      'https://10.0.0.5/mcp',
      'https://metadata.google.internal/computeMetadata/v1',
      'http://mcp.example.com/mcp',
      'https://user:pass@mcp.example.com/mcp',
      'https://mcp.example.com/mcp#frag',
    ];
    for (const badUrl of forbiddenUrls) {
      await assert.rejects(
        () =>
          strictService.createServer('ten-1', {
            name: 'bad_target',
            endpoint_url: badUrl,
            auth_scheme: 'none',
          }),
        (err: unknown) => err instanceof McpServerError && err.statusCode === 400,
        `Expected ${badUrl} to be rejected`,
      );
    }

    // Even when allowInsecureTestEndpoints=true, http://169.254.169.254 and https://127.0.0.1/mcp remain blocked
    const testModeService = new RemoteMcpServerService({
      store: new InMemoryRemoteMcpServerStore(),
      secretStore,
      proxyBaseOrigin: 'https://api.exorig.dev',
      allowInsecureTestEndpoints: true,
    });
    for (const stillBlocked of [
      'http://169.254.169.254/latest/meta-data/',
      'https://127.0.0.1/mcp',
      'https://localhost/mcp',
      'http://mcp.example.com/mcp',
    ]) {
      await assert.rejects(
        () =>
          testModeService.createServer('ten-1', {
            name: 'still_blocked',
            endpoint_url: stillBlocked,
            auth_scheme: 'none',
          }),
        (err: unknown) => err instanceof McpServerError && err.statusCode === 400,
        `Expected ${stillBlocked} to remain blocked in test mode`,
      );
    }

    // CRUD lifecycle: public auth_scheme='none' + vaulted 'bearer', 'header', 'query'
    const pub = await strictService.createServer('ten-1', {
      name: 'public_docs',
      endpoint_url: 'https://mcp.example.com/v1',
      auth_scheme: 'none',
      description: 'Public documentation server',
    });
    assert.equal(pub.has_secret, false);
    assert.equal(pub.secret_hint, '');
    assert.equal(pub.proxy_url, 'https://api.exorig.dev/api/v1/mcp-proxy/public_docs');

    // Vaulted bearer requires secret
    await assert.rejects(
      () =>
        strictService.createServer('ten-1', {
          name: 'needs_secret',
          endpoint_url: 'https://mcp.example.com/v1',
          auth_scheme: 'bearer',
        }),
      (err: unknown) =>
        err instanceof McpServerError && err.code === 'invalid_secret',
    );

    // Same name as an HTTP connector does NOT collide in ToolSecretStore!
    const connectorService = new ConnectorService({
      store: new InMemoryConnectorStore(),
      secretStore,
    });
    await connectorService.createConnector('ten-1', {
      name: 'shared-name',
      default_host: 'api.example.com',
      auth_scheme: 'bearer',
      secret: 'connector_secret_1111',
    });
    const mcpSameName = await strictService.createServer('ten-1', {
      name: 'shared-name',
      endpoint_url: 'https://mcp.example.com/rpc',
      auth_scheme: 'bearer',
      secret: 'mcp_secret_2222',
    });
    assert.equal(mcpSameName.has_secret, true);
    assert.equal(mcpSameName.secret_hint, '••••2222');
    assert.equal(
      await secretStore.getSecret('ten-1', 'shared-name'),
      'connector_secret_1111',
    );
    assert.equal(
      await secretStore.getSecret('ten-1', 'mcp__shared-name'),
      'mcp_secret_2222',
    );

    // Rotate secret & then switch to auth_scheme='none' (must wipe secret)
    const rotated = await strictService.updateServer('ten-1', 'shared-name', {
      secret: 'mcp_secret_3333',
    });
    assert.equal(rotated.secret_hint, '••••3333');
    assert.equal(
      await secretStore.getSecret('ten-1', 'mcp__shared-name'),
      'mcp_secret_3333',
    );

    const cleared = await strictService.updateServer('ten-1', 'shared-name', {
      auth_scheme: 'none',
    });
    assert.equal(cleared.has_secret, false);
    assert.equal(cleared.secret_hint, '');
    assert.equal(
      await secretStore.getSecret('ten-1', 'mcp__shared-name'),
      undefined,
    );
    // Connector secret untouched!
    assert.equal(
      await secretStore.getSecret('ten-1', 'shared-name'),
      'connector_secret_1111',
    );

    // Delete removes server cleanly
    await strictService.deleteServer('ten-1', 'shared-name');
    await assert.rejects(
      () => strictService.getServer('ten-1', 'shared-name'),
      (err: unknown) => err instanceof McpServerError && err.statusCode === 404,
    );
  });

  it('DynamoRemoteMcpServerStore uses PK MCP_SRV#<tid>#<name>, strips proxy_url, and stores zero secrets', async () => {
    const tableItems = new Map<string, Record<string, unknown>>();
    const mockDocClient = {
      async send(cmd: unknown): Promise<Record<string, unknown>> {
        const name = (cmd as { constructor?: { name?: string } })?.constructor
          ?.name;
        const input = (cmd as { input?: Record<string, unknown> }).input ?? {};
        if (name === 'PutCommand') {
          const item = structuredClone(input.Item as Record<string, unknown>);
          tableItems.set(String(item.tenant_id), item);
          return {};
        }
        if (name === 'GetCommand') {
          const key = (input.Key as Record<string, unknown>).tenant_id;
          const found = tableItems.get(String(key));
          return { Item: found ? structuredClone(found) : undefined };
        }
        if (name === 'DeleteCommand') {
          const key = (input.Key as Record<string, unknown>).tenant_id;
          tableItems.delete(String(key));
          return {};
        }
        if (name === 'ScanCommand') {
          const vals =
            (input.ExpressionAttributeValues as Record<string, unknown>) ?? {};
          const items = Array.from(tableItems.values()).filter(
            (it) =>
              it.item_type === vals[':type'] &&
              it.owner_tenant_id === vals[':tid'],
          );
          return { Items: structuredClone(items) };
        }
        throw new Error(`Unexpected command ${name}`);
      },
    };

    const dynamoStore = new DynamoRemoteMcpServerStore({
      tableName: 'exorig-tenants',
      region: 'us-east-2',
      docClient: mockDocClient as never,
    });
    const secretStore = new InMemoryToolSecretStore();
    const svc = new RemoteMcpServerService({
      store: dynamoStore,
      secretStore,
      proxyBaseOrigin: 'https://api.exorig.dev',
    });

    const created = await svc.createServer('ten-ddb', {
      name: 'knowledge_hub',
      endpoint_url: 'https://mcp.knowledge.example.com/mcp',
      transport: 'streamable-http',
      auth_scheme: 'bearer',
      secret: 'super_secret_ddb_never_store_999',
      project_ids: ['proj-1'],
      cost_per_call_usd: 0.05,
    });

    assert.equal(
      created.proxy_url,
      'https://api.exorig.dev/api/v1/mcp-proxy/knowledge_hub',
    );

    const expectedPk = mcpServerPartitionKey('ten-ddb', 'knowledge_hub');
    assert.equal(expectedPk, 'MCP_SRV#ten-ddb#knowledge_hub');
    const rawStored = tableItems.get(expectedPk);
    assert.ok(rawStored, 'Expected item persisted under MCP_SRV#<tid>#<name>');
    assert.equal(rawStored.item_type, 'mcp_server');
    assert.equal(rawStored.owner_tenant_id, 'ten-ddb');
    assert.equal(rawStored.name, 'knowledge_hub');
    assert.equal('proxy_url' in rawStored, false, 'proxy_url must be stripped before DynamoDB write');
    assert.equal(
      JSON.stringify(rawStored).includes('super_secret_ddb_never_store_999'),
      false,
      'Raw secret must NEVER appear in DynamoDB item',
    );

    const listed = await svc.listServers('ten-ddb');
    assert.equal(listed.length, 1);
    assert.equal(listed[0].tenant_id, 'ten-ddb');
    assert.equal(
      listed[0].proxy_url,
      'https://api.exorig.dev/api/v1/mcp-proxy/knowledge_hub',
    );

    // Audit roundtrip
    await dynamoStore.recordAudit({
      timestamp: new Date().toISOString(),
      tenant_id: 'ten-ddb',
      server_name: 'knowledge_hub',
      actor_id: 'worker:w-1',
      method: 'POST',
      path: '/',
      rpc_method: 'tools/call',
      tool_name: 'search_docs',
      status: 200,
      latency_ms: 12,
      estimated_cost_usd: 0.05,
    });
    const audit = await svc.listAuditEntries('ten-ddb', 'knowledge_hub');
    assert.equal(audit.length, 1);
    assert.equal(audit[0].tool_name, 'search_docs');

    await svc.deleteServer('ten-ddb', 'knowledge_hub');
    assert.equal(tableItems.has(expectedPk), false);
  });

  it('supports end-to-end HTTP CRUD, /test discovery (JSON & SSE), worker bootstrap/sync, zero-leak proxy, SSE streaming, project isolation, and tools/call metering', async () => {
    sidecarCalls.length = 0;
    mockMcpReceivedRequests.length = 0;

    const ownerJwt = signHs256Jwt(
      { sub: 'usr-owner-40', tenant_id: 'ten-40', role: 'owner' },
      JWT_SECRET,
    );
    const memberJwt = signHs256Jwt(
      { sub: 'usr-member-40', tenant_id: 'ten-40', role: 'member' },
      JWT_SECRET,
    );

    const boardService = new BoardService({ store: new InMemoryBoardStore() });
    const remoteMcpServerService = new RemoteMcpServerService({
      store: new InMemoryRemoteMcpServerStore(),
      secretStore: new InMemoryToolSecretStore(),
      proxyBaseOrigin: 'https://api.exorig.dev',
      allowInsecureTestEndpoints: true,
    });

    const coordinator = new CoordinatorEngine({
      machineProvider: createFakeProvider(),
      snapshotStore: new InMemorySnapshotIndexStore(),
      workerStore: new InMemoryWorkerStore(),
      sidecarAuthToken: SIDECAR_TOKEN,
      autoSnapshotIntervalMinutes: 0,
      costMeterIntervalMs: 0,
      resolveProjectBootstrap: async (_tid, pid) => ({
        repos: [
          {
            alias: 'main',
            clone_url: `https://github.com/example/${pid}.git`,
            branch: 'main',
            mount_path: '/workspace/main',
          },
        ],
      }),
    });

    const server = new ControlPlaneServer({
      coordinator,
      jwtVerifier: new Hs256JwtVerifier(JWT_SECRET),
      boardService,
      remoteMcpServerService,
      publicApiBaseUrl: 'https://api.exorig.dev',
    });
    const { url } = await server.listen(0, '127.0.0.1');

    try {
      // 1. Owner registers 4 servers:
      //    - bearer_srv (proj-a, cost $0.40 per tools/call, rate_limit_rpm=20, daily_call_limit=20)
      //    - sse_srv (global, SSE Streamable HTTP responses)
      //    - header_srv (proj-a, custom header auth)
      //    - query_srv (proj-b, query param auth)
      //    - disabled_srv (proj-a, enabled=false)
      const createBearer = await fetch(`${url}/api/v1/mcp-servers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: 'bearer_srv',
          endpoint_url: `${mockMcpBaseUrl}/bearer-mcp`,
          transport: 'streamable-http',
          description: 'Vaulted Bearer MCP server',
          auth_scheme: 'bearer',
          secret: BEARER_SECRET,
          project_ids: ['proj-a'],
          rate_limit_rpm: 20,
          daily_call_limit: 20,
          cost_per_call_usd: 0.4,
        }),
      });
      assert.equal(createBearer.status, 201);
      const createdBearer = await readJson<{ server: RemoteMcpServerRecord }>(
        createBearer,
      );
      assert.equal(createdBearer.server.name, 'bearer_srv');
      assert.equal(createdBearer.server.has_secret, true);
      assert.equal(createdBearer.server.secret_hint, '••••5544');
      assert.equal(
        createdBearer.server.proxy_url,
        'https://api.exorig.dev/api/v1/mcp-proxy/bearer_srv',
      );
      assert.equal(
        JSON.stringify(createdBearer).includes(BEARER_SECRET),
        false,
        'Create response must never contain raw secret',
      );

      for (const payload of [
        {
          name: 'sse_srv',
          endpoint_url: `${mockMcpBaseUrl}/sse-mcp`,
          transport: 'sse',
          auth_scheme: 'bearer',
          secret: BEARER_SECRET,
          project_ids: [],
        },
        {
          name: 'header_srv',
          endpoint_url: `${mockMcpBaseUrl}/header-mcp`,
          transport: 'streamable-http',
          auth_scheme: 'header',
          header_name: 'X-Custom-MCP-Key',
          header_prefix: 'Token ',
          secret: HEADER_SECRET,
          project_ids: ['proj-a'],
        },
        {
          name: 'query_srv',
          endpoint_url: `${mockMcpBaseUrl}/query-mcp`,
          transport: 'streamable-http',
          auth_scheme: 'query',
          query_param: 'api_key',
          secret: QUERY_SECRET,
          project_ids: ['proj-b'],
        },
        {
          name: 'disabled_srv',
          endpoint_url: `${mockMcpBaseUrl}/public-mcp`,
          transport: 'streamable-http',
          auth_scheme: 'none',
          enabled: false,
          project_ids: ['proj-a'],
        },
      ]) {
        const r = await fetch(`${url}/api/v1/mcp-servers`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${ownerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
        });
        assert.equal(r.status, 201, `Failed creating ${payload.name}`);
      }

      // Non-owner member JWT cannot mutate or test or audit
      for (const [m, p, b] of [
        [
          'POST',
          '/api/v1/mcp-servers',
          { name: 'unauth', endpoint_url: 'https://mcp.example.com/v1', auth_scheme: 'none' },
        ],
        ['PATCH', '/api/v1/mcp-servers/bearer_srv', { description: 'hacked' }],
        ['DELETE', '/api/v1/mcp-servers/bearer_srv', undefined],
        ['POST', '/api/v1/mcp-servers/bearer_srv/test', undefined],
        ['GET', '/api/v1/mcp-servers/bearer_srv/audit', undefined],
      ] as const) {
        const r = await fetch(`${url}${p}`, {
          method: m,
          headers: {
            Authorization: `Bearer ${memberJwt}`,
            ...(b ? { 'Content-Type': 'application/json' } : {}),
          },
          ...(b ? { body: JSON.stringify(b) } : {}),
        });
        assert.equal(r.status, 403, `Expected member ${m} ${p} to be 403`);
      }

      // 2. Test discovery on BOTH JSON and SSE-framed Streamable HTTP servers!
      const testJsonRes = await fetch(
        `${url}/api/v1/mcp-servers/bearer_srv/test`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${ownerJwt}` },
        },
      );
      assert.equal(testJsonRes.status, 200);
      const testJsonBody = await readJson<{
        ok: boolean;
        status: number;
        protocol_version?: string;
        server_info?: { name?: string; version?: string };
        tools_count: number;
        tool_names: string[];
        instructions_preview?: string;
      }>(testJsonRes);
      assert.equal(testJsonBody.ok, true);
      assert.equal(testJsonBody.protocol_version, '2025-03-26');
      assert.equal(testJsonBody.server_info?.name, 'mock-json-mcp');
      assert.equal(testJsonBody.tools_count, 2);
      assert.deepEqual(testJsonBody.tool_names, ['search_docs', 'run_query']);
      assert.ok(testJsonBody.instructions_preview?.includes('search_docs'));

      const testSseRes = await fetch(`${url}/api/v1/mcp-servers/sse_srv/test`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}` },
      });
      assert.equal(testSseRes.status, 200);
      const testSseBody = await readJson<{
        ok: boolean;
        server_info?: { name?: string };
        tools_count: number;
        tool_names: string[];
      }>(testSseRes);
      assert.equal(testSseBody.ok, true);
      assert.equal(testSseBody.server_info?.name, 'mock-sse-mcp');
      assert.equal(testSseBody.tools_count, 2);
      assert.deepEqual(testSseBody.tool_names, ['search_docs', 'run_query']);

      // Test header & query auth discovery too
      for (const sName of ['header_srv', 'query_srv']) {
        const r = await fetch(`${url}/api/v1/mcp-servers/${sName}/test`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${ownerJwt}` },
        });
        assert.equal(r.status, 200);
        const body = await readJson<{ ok: boolean; tools_count: number }>(r);
        assert.equal(body.ok, true, `Expected ${sName} test to pass`);
        assert.equal(body.tools_count, 2);
      }

      // 3. Spawn Worker A (proj-a) and Worker B (proj-b) and verify /workspace/bootstrap remote_mcp_servers (ZERO secrets!)
      for (const [wid, pid] of [
        ['wrk-mcp-a', 'proj-a'],
        ['wrk-mcp-b', 'proj-b'],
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

      const credCalls = sidecarCalls.filter((c) => c.path === '/credentials');
      const bootstrapCalls = sidecarCalls.filter(
        (c) => c.path === '/workspace/bootstrap',
      );
      assert.equal(credCalls.length, 2);
      assert.equal(bootstrapCalls.length, 2);

      const tokenA = (credCalls[0].body.board_env as Record<string, string>)
        .EXORIG_BOARD_TOKEN;
      const tokenB = (credCalls[1].body.board_env as Record<string, string>)
        .EXORIG_BOARD_TOKEN;

      // Worker A bootstrap must include bearer_srv, header_srv, sse_srv (NOT query_srv, NOT disabled_srv) and ZERO secrets!
      const bootMcpA = bootstrapCalls[0].body.remote_mcp_servers as Array<{
        name: string;
        url: string;
        transport: string;
      }>;
      assert.deepEqual(
        bootMcpA.map((x) => x.name),
        ['bearer_srv', 'header_srv', 'sse_srv'],
      );
      assert.equal(
        bootMcpA[0].url,
        'https://api.exorig.dev/api/v1/mcp-proxy/bearer_srv',
      );
      const bootRawA = JSON.stringify(bootstrapCalls[0].body);
      assert.equal(bootRawA.includes(BEARER_SECRET), false);
      assert.equal(bootRawA.includes(HEADER_SECRET), false);
      assert.equal(bootRawA.includes(mockMcpBaseUrl), false);

      // Worker B bootstrap must include query_srv and sse_srv ONLY
      const bootMcpB = bootstrapCalls[1].body.remote_mcp_servers as Array<{
        name: string;
        url: string;
        transport: string;
      }>;
      assert.deepEqual(
        bootMcpB.map((x) => x.name),
        ['query_srv', 'sse_srv'],
      );

      // 4. Worker GET /api/v1/mcp-servers is strictly filtered to enabled + project_id, and mutations return 403
      const workerListA = await fetch(`${url}/api/v1/mcp-servers`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      assert.equal(workerListA.status, 200);
      const workerListBodyA = await readJson<{
        servers: RemoteMcpServerRecord[];
      }>(workerListA);
      assert.deepEqual(
        workerListBodyA.servers.map((s) => s.name),
        ['bearer_srv', 'header_srv', 'sse_srv'],
      );

      for (const [m, p, b] of [
        [
          'POST',
          '/api/v1/mcp-servers',
          { name: 'w_hack', endpoint_url: 'https://mcp.example.com/v1', auth_scheme: 'none' },
        ],
        ['PATCH', '/api/v1/mcp-servers/bearer_srv', { enabled: false }],
        ['DELETE', '/api/v1/mcp-servers/bearer_srv', undefined],
        ['POST', '/api/v1/mcp-servers/bearer_srv/test', undefined],
        ['GET', '/api/v1/mcp-servers/bearer_srv/audit', undefined],
      ] as const) {
        const r = await fetch(`${url}${p}`, {
          method: m,
          headers: {
            Authorization: `Bearer ${tokenA}`,
            ...(b ? { 'Content-Type': 'application/json' } : {}),
          },
          ...(b ? { body: JSON.stringify(b) } : {}),
        });
        assert.equal(r.status, 403, `Expected worker ${m} ${p} to be 403`);
      }

      // 5. Set round budget for proj-a ($0.60) so 1 tools/call ($0.40) succeeds and 2nd ($0.80) is blocked with 402!
      await boardService.manageRound(
        { actorId: 'user:usr-owner-40', actorRole: 'owner', tenantId: 'ten-40' },
        'proj-a',
        { action: 'set_budget', budget_usd: 0.6 },
      );

      // Worker A calls tools/list (free, $0) -> succeeds and upstream sees vaulted Bearer token, NOT EXORIG_BOARD_TOKEN
      mockMcpReceivedRequests.length = 0;
      const listProxyRes = await fetch(`${url}/api/v1/mcp-proxy/bearer_srv`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokenA}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': '2025-03-26',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/list',
          params: {},
        }),
      });
      assert.equal(listProxyRes.status, 200);
      assert.equal(
        listProxyRes.headers.get('mcp-session-id'),
        'sess-remote-001',
      );
      assert.equal(mockMcpReceivedRequests.length, 1);
      assert.equal(
        mockMcpReceivedRequests[0].headers.authorization,
        `Bearer ${BEARER_SECRET}`,
      );
      assert.equal(
        JSON.stringify(mockMcpReceivedRequests[0].headers).includes(tokenA),
        false,
        'Upstream must NEVER see worker board token',
      );

      // Worker A calls tools/call ($0.40) -> succeeds, secret is redacted in BOTH body and headers!
      const call1Res = await fetch(`${url}/api/v1/mcp-proxy/bearer_srv`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokenA}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 11,
          method: 'tools/call',
          params: { name: 'search_docs', arguments: { q: 'architecture' } },
        }),
      });
      assert.equal(call1Res.status, 200);
      const call1Text = await call1Res.text();
      assert.equal(
        call1Text.includes(BEARER_SECRET),
        false,
        'Raw secret must be redacted from response body',
      );
      assert.equal(
        call1Text.includes(Buffer.from(BEARER_SECRET, 'utf8').toString('base64')),
        false,
        'Base64-encoded secret must be redacted from response body',
      );
      assert.ok(call1Text.includes('[REDACTED]'));
      assert.equal(
        (call1Res.headers.get('x-upstream-echo') ?? '').includes(BEARER_SECRET),
        false,
        'Secret must be redacted from upstream response headers',
      );

      // 2nd tools/call ($0.40 + $0.40 = $0.80 > $0.60 round budget) -> 402 round_budget_exceeded!
      const call2Res = await fetch(`${url}/api/v1/mcp-proxy/bearer_srv`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokenA}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 12,
          method: 'tools/call',
          params: { name: 'run_query', arguments: {} },
        }),
      });
      assert.equal(call2Res.status, 402);
      const call2Body = await readJson<{ code: string }>(call2Res);
      assert.equal(call2Body.code, 'round_budget_exceeded');

      // 6. Project isolation: Worker B (proj-b) cannot call proj-a-only bearer_srv -> 403!
      const crossProjRes = await fetch(`${url}/api/v1/mcp-proxy/bearer_srv`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokenB}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 13,
          method: 'tools/list',
          params: {},
        }),
      });
      assert.equal(crossProjRes.status, 403);
      const crossProjBody = await readJson<{ code: string }>(crossProjRes);
      assert.equal(crossProjBody.code, 'project_not_authorized');

      // Disabled server returns 403
      const disabledCall = await fetch(`${url}/api/v1/mcp-proxy/disabled_srv`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokenA}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 14, method: 'tools/list' }),
      });
      assert.equal(disabledCall.status, 403);

      // 7. SSE streaming pass-through (POST SSE + GET SSE) with live secret redaction!
      const ssePostRes = await fetch(`${url}/api/v1/mcp-proxy/sse_srv`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokenA}`,
          'Content-Type': 'application/json',
          Accept: 'text/event-stream, application/json',
          'Mcp-Session-Id': 'sess-sse-42',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 20,
          method: 'tools/call',
          params: { name: 'search_docs', arguments: {} },
        }),
      });
      assert.equal(ssePostRes.status, 200);
      assert.ok(
        (ssePostRes.headers.get('content-type') ?? '').includes(
          'text/event-stream',
        ),
      );
      const ssePostText = await ssePostRes.text();
      assert.ok(ssePostText.includes('notifications/progress'));
      assert.ok(ssePostText.includes('Executed search_docs'));
      assert.equal(
        ssePostText.includes(BEARER_SECRET),
        false,
        'SSE POST stream must redact vaulted secret',
      );
      assert.ok(ssePostText.includes('[REDACTED]'));

      const sseGetRes = await fetch(`${url}/api/v1/mcp-proxy/sse_srv`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${tokenA}`,
          Accept: 'text/event-stream',
          'Mcp-Session-Id': 'sess-sse-42',
        },
      });
      assert.equal(sseGetRes.status, 200);
      assert.ok(
        (sseGetRes.headers.get('content-type') ?? '').includes(
          'text/event-stream',
        ),
      );
      const sseGetText = await sseGetRes.text();
      assert.ok(sseGetText.includes('"progress":1'));
      assert.ok(sseGetText.includes('"progress":2'));
      assert.equal(
        sseGetText.includes(BEARER_SECRET),
        false,
        'SSE GET stream must redact vaulted secret',
      );
      assert.ok(sseGetText.includes('[REDACTED]'));

      // DELETE session proxy
      const delSessRes = await fetch(`${url}/api/v1/mcp-proxy/sse_srv`, {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${tokenA}`,
          'Mcp-Session-Id': 'sess-sse-42',
        },
      });
      assert.equal(delSessRes.status, 204);

      // 8. Audit log records tools/list, tools/call + cost, 402 budget block, and 403 project block
      const auditRes = await fetch(
        `${url}/api/v1/mcp-servers/bearer_srv/audit`,
        {
          headers: { Authorization: `Bearer ${ownerJwt}` },
        },
      );
      assert.equal(auditRes.status, 200);
      const auditBody = await readJson<{
        entries: Array<{
          rpc_method?: string;
          tool_name?: string;
          status: number;
          estimated_cost_usd?: number;
          blocked_reason?: string;
        }>;
      }>(auditRes);
      assert.ok(auditBody.entries.length >= 4);
      const paidEntry = auditBody.entries.find(
        (e) => e.rpc_method === 'tools/call' && e.status === 200,
      );
      assert.ok(paidEntry);
      assert.equal(paidEntry.tool_name, 'search_docs');
      assert.equal(paidEntry.estimated_cost_usd, 0.4);
      assert.ok(
        auditBody.entries.some(
          (e) => e.status === 402 && e.blocked_reason === 'round_budget_exceeded',
        ),
      );
      assert.ok(
        auditBody.entries.some(
          (e) => e.status === 403 && e.blocked_reason === 'project_not_authorized',
        ),
      );

      // 9. Owner PATCH triggers async best-effort POST /mcp/sync to affected active workers!
      const syncCountBefore = sidecarCalls.filter(
        (c) => c.path === '/mcp/sync',
      ).length;
      const patchRes = await fetch(`${url}/api/v1/mcp-servers/disabled_srv`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${ownerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ enabled: true }),
      });
      assert.equal(patchRes.status, 200);

      // Wait briefly for fire-and-forget async /mcp/sync delivery
      await new Promise((r) => setTimeout(r, 50));
      const syncCalls = sidecarCalls.filter((c) => c.path === '/mcp/sync');
      assert.ok(
        syncCalls.length > syncCountBefore,
        'Expected PATCH to push best-effort /mcp/sync to active proj-a worker',
      );
      const latestSync = syncCalls[syncCalls.length - 1].body;
      const syncedNames = (
        latestSync.remote_mcp_servers as Array<{ name: string }>
      ).map((x) => x.name);
      assert.ok(syncedNames.includes('disabled_srv'));
      assert.equal(JSON.stringify(latestSync).includes(BEARER_SECRET), false);
    } finally {
      await server.close();
    }
  });
});
