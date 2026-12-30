import {
  computeSecretHint,
  normalizeAndValidatePublicHost,
} from '../connectors/presets.js';
import { redactSecretInText } from '../connectors/proxy.js';
import {
  InMemoryToolSecretStore,
  type ToolSecretStore,
} from '../connectors/secret-store.js';
import {
  ConnectorError,
  type ConnectorBudgetHooks,
  type ToolProxyCaller,
} from '../connectors/types.js';
import {
  InMemoryRemoteMcpServerStore,
  type RemoteMcpServerStore,
} from './store.js';
import {
  McpServerError,
  isMcpAuthScheme,
  isMcpTransport,
  validateMcpServerName,
  type CreateRemoteMcpServerInput,
  type McpAuthScheme,
  type McpProxyCaller,
  type McpProxyRequest,
  type McpProxyResponse,
  type McpServerAuditEntry,
  type McpServerInfo,
  type McpServerTestResult,
  type McpTransport,
  type RemoteMcpServerRecord,
  type UpdateRemoteMcpServerInput,
} from './types.js';

const DEFAULT_RATE_LIMIT_RPM = 60;
const MAX_REDIRECT_HOPS = 3;
const DEFAULT_TEST_TIMEOUT_MS = 15_000;
const MCP_PROTOCOL_VERSION = '2025-03-26';

const ALLOWED_FORWARD_REQUEST_HEADERS = new Set([
  'accept',
  'content-type',
  'mcp-protocol-version',
  'mcp-session-id',
  'last-event-id',
  'cache-control',
  'user-agent',
]);

const STRIPPED_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'content-encoding',
  'content-length',
  'te',
  'trailer',
  'upgrade',
]);

function utcDateKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function isTextualContentType(contentType: string | null): boolean {
  if (!contentType) return true;
  const ct = contentType.toLowerCase();
  return (
    ct.startsWith('text/') ||
    ct.includes('json') ||
    ct.includes('xml') ||
    ct.includes('javascript') ||
    ct.includes('x-www-form-urlencoded') ||
    ct.includes('event-stream')
  );
}

function isEventStreamContentType(contentType: string | null): boolean {
  return Boolean(contentType && contentType.toLowerCase().includes('text/event-stream'));
}

function normalizeProjectIds(ids?: string[]): string[] {
  if (!Array.isArray(ids)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function normalizeCostPerCallUsd(raw: number | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
    throw new McpServerError(
      'cost_per_call_usd must be a finite number >= 0',
      400,
      'invalid_cost_config',
    );
  }
  return Number(raw.toFixed(6));
}

function sanitizeHeaderName(raw: string | undefined): string {
  const name = (raw ?? 'Authorization').trim();
  if (!name || !/^[a-zA-Z0-9-]+$/.test(name)) {
    throw new McpServerError(
      'header_name must contain only HTTP token characters (letters, digits, hyphens)',
      400,
      'invalid_auth_scheme',
    );
  }
  return name;
}

function sanitizeQueryParam(raw: string | undefined): string {
  const param = (raw ?? '').trim();
  if (!param || /\s/.test(param) || param.includes('&') || param.includes('=')) {
    throw new McpServerError(
      'query_param is required and must be a valid query parameter name when auth_scheme is "query"',
      400,
      'invalid_auth_scheme',
    );
  }
  return param;
}

interface ParsedRpcInspection {
  rpcMethod?: string;
  toolName?: string;
  toolsCallCount: number;
}

function inspectJsonRpcBody(body?: Buffer): ParsedRpcInspection {
  if (!body || body.length === 0) {
    return { toolsCallCount: 0 };
  }
  try {
    const parsed = JSON.parse(body.toString('utf8')) as unknown;
    const items = Array.isArray(parsed) ? parsed : [parsed];
    let rpcMethod: string | undefined;
    let toolName: string | undefined;
    let toolsCallCount = 0;

    for (const item of items) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const obj = item as Record<string, unknown>;
      const method = typeof obj.method === 'string' ? obj.method : undefined;
      if (!rpcMethod && method) {
        rpcMethod = method;
      }
      if (method === 'tools/call') {
        toolsCallCount += 1;
        if (
          !toolName &&
          obj.params &&
          typeof obj.params === 'object' &&
          !Array.isArray(obj.params)
        ) {
          const pName = (obj.params as Record<string, unknown>).name;
          if (typeof pName === 'string' && pName.trim()) {
            toolName = pName.trim();
          }
        }
      }
    }
    return { rpcMethod, toolName, toolsCallCount };
  } catch {
    return { toolsCallCount: 0 };
  }
}

function parseJsonRpcFromResponseBody(
  rawText: string,
  contentType: string | null,
  expectedId?: number,
): Record<string, unknown> | undefined {
  const trimmed = rawText.trim();
  if (!trimmed) return undefined;

  if (isEventStreamContentType(contentType) || trimmed.startsWith('event:') || trimmed.startsWith('data:')) {
    const candidates: Record<string, unknown>[] = [];
    const blocks = trimmed.split(/\r?\n\r?\n/);
    for (const block of blocks) {
      const dataLines: string[] = [];
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
      if (dataLines.length === 0) continue;
      const joined = dataLines.join('\n').trim();
      if (!joined || joined === '[DONE]') continue;
      try {
        const parsed = JSON.parse(joined) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          candidates.push(parsed as Record<string, unknown>);
        }
      } catch {
        // Ignore non-JSON SSE data frames (e.g. endpoint notices)
      }
    }
    if (expectedId !== undefined) {
      const exact = candidates.find((c) => c.id === expectedId);
      if (exact) return exact;
    }
    const withResultOrError = [...candidates]
      .reverse()
      .find((c) => 'result' in c || 'error' in c);
    return withResultOrError ?? candidates[candidates.length - 1];
  }

  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (Array.isArray(parsed)) {
      const objects = parsed.filter(
        (x): x is Record<string, unknown> =>
          Boolean(x && typeof x === 'object' && !Array.isArray(x)),
      );
      if (expectedId !== undefined) {
        const exact = objects.find((c) => c.id === expectedId);
        if (exact) return exact;
      }
      return objects[0];
    }
    if (parsed && typeof parsed === 'object') {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Line-buffered SSE redaction transform so secrets cannot leak across stream chunks
 * while flushing every newline immediately without delaying SSE delivery.
 */
function createRedactingStream(
  source: ReadableStream<Uint8Array>,
  secret: string | undefined,
): ReadableStream<Uint8Array> {
  if (!secret) return source;
  const decoder = new TextDecoder('utf-8', { fatal: false });
  const encoder = new TextEncoder();
  let pending = '';

  const transform = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      pending += decoder.decode(chunk, { stream: true });
      const lastNewline = pending.lastIndexOf('\n');
      if (lastNewline !== -1) {
        const ready = pending.slice(0, lastNewline + 1);
        pending = pending.slice(lastNewline + 1);
        const safe = redactSecretInText(ready, secret);
        controller.enqueue(encoder.encode(safe));
      }
    },
    flush(controller) {
      pending += decoder.decode();
      if (pending.length > 0) {
        const safe = redactSecretInText(pending, secret);
        controller.enqueue(encoder.encode(safe));
        pending = '';
      }
    },
  });

  return source.pipeThrough(transform);
}

export interface RemoteMcpServerServiceConfig {
  store?: RemoteMcpServerStore;
  secretStore?: ToolSecretStore;
  budgetHooks?: ConnectorBudgetHooks;
  proxyBaseOrigin?: string;
  fetchFn?: typeof fetch;
  nowFn?: () => number;
  /**
   * Explicitly allow `http://127.0.0.1[:port]/...` endpoints ONLY in test suites.
   * Defaults to `false`. `https://127.0.0.1` and all other private/link-local/metadata
   * hosts remain strictly blocked even when enabled.
   */
  allowInsecureTestEndpoints?: boolean;
  testTimeoutMs?: number;
}

export class RemoteMcpServerService {
  private readonly store: RemoteMcpServerStore;
  private readonly secretStore: ToolSecretStore;
  private budgetHooks?: ConnectorBudgetHooks;
  private readonly proxyBaseOrigin: string;
  private readonly fetchFn: typeof fetch;
  private readonly nowFn: () => number;
  private readonly allowInsecureTestEndpoints: boolean;
  private readonly testTimeoutMs: number;
  private readonly rpmBuckets = new Map<string, number[]>();

  constructor(config: RemoteMcpServerServiceConfig = {}) {
    this.store = config.store ?? new InMemoryRemoteMcpServerStore();
    this.secretStore = config.secretStore ?? new InMemoryToolSecretStore();
    this.budgetHooks = config.budgetHooks;
    this.proxyBaseOrigin = (
      config.proxyBaseOrigin ??
      process.env.EXORIG_PUBLIC_API_URL ??
      'https://api.exorig.dev'
    )
      .trim()
      .replace(/\/+$/, '');
    this.fetchFn = config.fetchFn ?? fetch;
    this.nowFn = config.nowFn ?? (() => Date.now());
    this.allowInsecureTestEndpoints = Boolean(
      config.allowInsecureTestEndpoints,
    );
    this.testTimeoutMs = Math.max(
      1_000,
      config.testTimeoutMs ?? DEFAULT_TEST_TIMEOUT_MS,
    );
  }

  setBudgetHooks(hooks: ConnectorBudgetHooks): void {
    this.budgetHooks = hooks;
  }

  private secretKey(name: string): string {
    return `mcp__${name}`;
  }

  private buildProxyUrl(name: string, proxyBaseOrigin?: string): string {
    const origin = (proxyBaseOrigin ?? this.proxyBaseOrigin)
      .trim()
      .replace(/\/+$/, '');
    return `${origin}/api/v1/mcp-proxy/${encodeURIComponent(name)}`;
  }

  private hydrateRecord(
    record: RemoteMcpServerRecord,
    proxyBaseOrigin?: string,
  ): RemoteMcpServerRecord {
    const today = utcDateKey(this.nowFn());
    const rolled =
      record.calls_today_date === today
        ? record
        : { ...record, calls_today: 0, calls_today_date: today };
    return {
      ...rolled,
      proxy_url: this.buildProxyUrl(rolled.name, proxyBaseOrigin),
    };
  }

  validateEndpointUrl(rawUrl: string): string {
    const trimmed = (rawUrl ?? '').trim();
    if (!trimmed || trimmed.length > 2048) {
      throw new McpServerError(
        'endpoint_url is required and must be at most 2048 characters',
        400,
        'invalid_endpoint_url',
      );
    }

    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new McpServerError(
        `Invalid endpoint_url "${rawUrl}"`,
        400,
        'invalid_endpoint_url',
      );
    }

    if (parsed.username || parsed.password) {
      throw new McpServerError(
        'endpoint_url must not contain embedded credentials; configure auth_scheme and secret instead',
        400,
        'invalid_endpoint_url',
      );
    }

    if (parsed.hash) {
      throw new McpServerError(
        'endpoint_url must not contain a URL fragment',
        400,
        'invalid_endpoint_url',
      );
    }

    if (
      this.allowInsecureTestEndpoints &&
      parsed.protocol === 'http:' &&
      parsed.hostname === '127.0.0.1'
    ) {
      return parsed.toString();
    }

    if (parsed.protocol !== 'https:') {
      throw new McpServerError(
        `endpoint_url must use https:// (received "${parsed.protocol}")`,
        400,
        'insecure_endpoint_url',
      );
    }

    try {
      normalizeAndValidatePublicHost(parsed.hostname);
    } catch (err) {
      const msg =
        err instanceof ConnectorError
          ? err.message
          : `Hostname "${parsed.hostname}" is forbidden`;
      throw new McpServerError(msg, 400, 'forbidden_host');
    }

    return parsed.toString();
  }

  async listServers(
    tenantId: string,
    opts?: {
      projectId?: string;
      enabledOnly?: boolean;
      proxyBaseOrigin?: string;
    },
  ): Promise<RemoteMcpServerRecord[]> {
    const list = await this.store.listServers(tenantId);
    const out: RemoteMcpServerRecord[] = [];
    for (const s of list) {
      if (opts?.enabledOnly && !s.enabled) continue;
      if (opts?.projectId) {
        if (s.project_ids.length > 0 && !s.project_ids.includes(opts.projectId)) {
          continue;
        }
      }
      out.push(this.hydrateRecord(s, opts?.proxyBaseOrigin));
    }
    return out;
  }

  async getServer(
    tenantId: string,
    name: string,
    opts?: { proxyBaseOrigin?: string },
  ): Promise<RemoteMcpServerRecord> {
    const normalized = validateMcpServerName(name);
    const found = await this.store.getServer(tenantId, normalized);
    if (!found) {
      throw new McpServerError(
        `MCP server "${normalized}" not found`,
        404,
        'mcp_server_not_found',
      );
    }
    return this.hydrateRecord(found, opts?.proxyBaseOrigin);
  }

  async createServer(
    tenantId: string,
    input: CreateRemoteMcpServerInput,
    opts?: { proxyBaseOrigin?: string },
  ): Promise<RemoteMcpServerRecord> {
    const name = validateMcpServerName(input.name);
    const existing = await this.store.getServer(tenantId, name);
    if (existing) {
      throw new McpServerError(
        `MCP server "${name}" already exists`,
        409,
        'mcp_server_already_exists',
      );
    }

    const endpointUrl = this.validateEndpointUrl(input.endpoint_url);

    const transportRaw = (input.transport ?? 'streamable-http')
      .trim()
      .toLowerCase();
    if (!isMcpTransport(transportRaw)) {
      throw new McpServerError(
        `Unsupported transport "${String(input.transport)}" (expected "streamable-http" or "sse")`,
        400,
        'invalid_transport',
      );
    }
    const transport: McpTransport = transportRaw;

    const rawSecret = typeof input.secret === 'string' ? input.secret.trim() : '';
    const defaultScheme: McpAuthScheme = rawSecret ? 'bearer' : 'none';
    const authSchemeRaw = (input.auth_scheme ?? defaultScheme)
      .trim()
      .toLowerCase();
    if (!isMcpAuthScheme(authSchemeRaw)) {
      throw new McpServerError(
        `Unsupported auth_scheme "${String(input.auth_scheme)}" (expected "none", "bearer", "header", or "query")`,
        400,
        'invalid_auth_scheme',
      );
    }
    const authScheme: McpAuthScheme = authSchemeRaw;

    if (authScheme !== 'none' && !rawSecret) {
      throw new McpServerError(
        `secret is required when auth_scheme is "${authScheme}"`,
        400,
        'invalid_secret',
      );
    }

    const headerName =
      authScheme === 'header'
        ? sanitizeHeaderName(input.header_name)
        : undefined;
    const headerPrefix =
      authScheme === 'header' ? (input.header_prefix ?? '') : undefined;
    const queryParam =
      authScheme === 'query'
        ? sanitizeQueryParam(input.query_param)
        : undefined;

    const rateLimitRpm =
      typeof input.rate_limit_rpm === 'number' &&
      Number.isFinite(input.rate_limit_rpm) &&
      input.rate_limit_rpm >= 0
        ? Math.floor(input.rate_limit_rpm)
        : DEFAULT_RATE_LIMIT_RPM;
    const dailyCallLimit =
      typeof input.daily_call_limit === 'number' &&
      Number.isFinite(input.daily_call_limit) &&
      input.daily_call_limit >= 0
        ? Math.floor(input.daily_call_limit)
        : 0;
    const costPerCallUsd = normalizeCostPerCallUsd(input.cost_per_call_usd);

    const nowMs = this.nowFn();
    const nowIso = new Date(nowMs).toISOString();
    const hasSecret = authScheme !== 'none';

    const record: RemoteMcpServerRecord = {
      tenant_id: tenantId,
      name,
      endpoint_url: endpointUrl,
      transport,
      ...(input.description?.trim()
        ? { description: input.description.trim() }
        : {}),
      auth_scheme: authScheme,
      ...(headerName ? { header_name: headerName } : {}),
      ...(headerPrefix !== undefined ? { header_prefix: headerPrefix } : {}),
      ...(queryParam ? { query_param: queryParam } : {}),
      has_secret: hasSecret,
      secret_hint: hasSecret ? computeSecretHint(rawSecret) : '',
      enabled: input.enabled !== false,
      project_ids: normalizeProjectIds(input.project_ids),
      rate_limit_rpm: rateLimitRpm,
      daily_call_limit: dailyCallLimit,
      calls_today: 0,
      calls_today_date: utcDateKey(nowMs),
      ...(costPerCallUsd !== undefined
        ? { cost_per_call_usd: costPerCallUsd }
        : {}),
      created_at: nowIso,
      updated_at: nowIso,
    };

    if (hasSecret) {
      await this.secretStore.putSecret(tenantId, this.secretKey(name), rawSecret);
    }
    await this.store.putServer(record);
    return this.hydrateRecord(record, opts?.proxyBaseOrigin);
  }

  async updateServer(
    tenantId: string,
    name: string,
    input: UpdateRemoteMcpServerInput,
    opts?: { proxyBaseOrigin?: string },
  ): Promise<RemoteMcpServerRecord> {
    const normalized = validateMcpServerName(name);
    const existing = await this.store.getServer(tenantId, normalized);
    if (!existing) {
      throw new McpServerError(
        `MCP server "${normalized}" not found`,
        404,
        'mcp_server_not_found',
      );
    }

    const nextEndpointUrl =
      input.endpoint_url !== undefined
        ? this.validateEndpointUrl(input.endpoint_url)
        : existing.endpoint_url;

    let nextTransport: McpTransport = existing.transport;
    if (input.transport !== undefined) {
      const t = input.transport.trim().toLowerCase();
      if (!isMcpTransport(t)) {
        throw new McpServerError(
          `Unsupported transport "${String(input.transport)}"`,
          400,
          'invalid_transport',
        );
      }
      nextTransport = t;
    }

    let nextAuthScheme: McpAuthScheme = existing.auth_scheme;
    if (input.auth_scheme !== undefined) {
      const s = input.auth_scheme.trim().toLowerCase();
      if (!isMcpAuthScheme(s)) {
        throw new McpServerError(
          `Unsupported auth_scheme "${String(input.auth_scheme)}"`,
          400,
          'invalid_auth_scheme',
        );
      }
      nextAuthScheme = s;
    }

    const nextHeaderName =
      nextAuthScheme === 'header'
        ? sanitizeHeaderName(input.header_name ?? existing.header_name)
        : undefined;
    const nextHeaderPrefix =
      nextAuthScheme === 'header'
        ? (input.header_prefix ?? existing.header_prefix ?? '')
        : undefined;
    const nextQueryParam =
      nextAuthScheme === 'query'
        ? sanitizeQueryParam(input.query_param ?? existing.query_param)
        : undefined;

    let nextHasSecret = existing.has_secret;
    let nextSecretHint = existing.secret_hint;

    if (nextAuthScheme === 'none') {
      if (existing.has_secret) {
        this.secretStore.evict(tenantId, this.secretKey(normalized));
        await this.secretStore.deleteSecret(
          tenantId,
          this.secretKey(normalized),
        );
      }
      nextHasSecret = false;
      nextSecretHint = '';
    } else if (input.secret !== undefined) {
      const trimmed = input.secret.trim();
      if (!trimmed) {
        throw new McpServerError(
          'secret cannot be empty',
          400,
          'invalid_secret',
        );
      }
      await this.secretStore.putSecret(
        tenantId,
        this.secretKey(normalized),
        trimmed,
      );
      this.secretStore.evict(tenantId, this.secretKey(normalized));
      nextHasSecret = true;
      nextSecretHint = computeSecretHint(trimmed);
    } else if (!existing.has_secret) {
      throw new McpServerError(
        `secret is required when changing auth_scheme to "${nextAuthScheme}"`,
        400,
        'invalid_secret',
      );
    }

    const nextEnabled =
      input.enabled !== undefined ? Boolean(input.enabled) : existing.enabled;
    if (!nextEnabled) {
      this.secretStore.evict(tenantId, this.secretKey(normalized));
    }

    const nextRpm =
      input.rate_limit_rpm !== undefined &&
      Number.isFinite(input.rate_limit_rpm) &&
      input.rate_limit_rpm >= 0
        ? Math.floor(input.rate_limit_rpm)
        : existing.rate_limit_rpm;
    const nextDailyLimit =
      input.daily_call_limit !== undefined &&
      Number.isFinite(input.daily_call_limit) &&
      input.daily_call_limit >= 0
        ? Math.floor(input.daily_call_limit)
        : existing.daily_call_limit;
    const nextCostPerCall =
      input.cost_per_call_usd !== undefined
        ? normalizeCostPerCallUsd(input.cost_per_call_usd)
        : existing.cost_per_call_usd;

    const updated: RemoteMcpServerRecord = {
      ...existing,
      endpoint_url: nextEndpointUrl,
      transport: nextTransport,
      ...(input.description !== undefined
        ? { description: input.description.trim() || undefined }
        : {}),
      auth_scheme: nextAuthScheme,
      header_name: nextHeaderName,
      header_prefix: nextHeaderPrefix,
      query_param: nextQueryParam,
      has_secret: nextHasSecret,
      secret_hint: nextSecretHint,
      enabled: nextEnabled,
      project_ids:
        input.project_ids !== undefined
          ? normalizeProjectIds(input.project_ids)
          : existing.project_ids,
      rate_limit_rpm: nextRpm,
      daily_call_limit: nextDailyLimit,
      ...(nextCostPerCall !== undefined
        ? { cost_per_call_usd: nextCostPerCall }
        : {}),
      updated_at: new Date(this.nowFn()).toISOString(),
    };

    await this.store.putServer(updated);
    return this.hydrateRecord(updated, opts?.proxyBaseOrigin);
  }

  async deleteServer(tenantId: string, name: string): Promise<void> {
    const normalized = validateMcpServerName(name);
    const existing = await this.store.getServer(tenantId, normalized);
    if (!existing) {
      throw new McpServerError(
        `MCP server "${normalized}" not found`,
        404,
        'mcp_server_not_found',
      );
    }
    this.secretStore.evict(tenantId, this.secretKey(normalized));
    await this.secretStore.deleteSecret(tenantId, this.secretKey(normalized));
    await this.store.deleteServer(tenantId, normalized);
    this.rpmBuckets.delete(`${tenantId}::${normalized}`);
  }

  async listAuditEntries(
    tenantId: string,
    name: string,
    limit = 50,
  ): Promise<McpServerAuditEntry[]> {
    const normalized = validateMcpServerName(name);
    const existing = await this.store.getServer(tenantId, normalized);
    if (!existing) {
      throw new McpServerError(
        `MCP server "${normalized}" not found`,
        404,
        'mcp_server_not_found',
      );
    }
    return this.store.listAudit(tenantId, normalized, limit);
  }

  private applyServerAuth(
    server: RemoteMcpServerRecord,
    rawSecret: string | undefined,
    targetUrl: URL,
    headers: Record<string, string>,
  ): void {
    if (!rawSecret || server.auth_scheme === 'none') return;
    switch (server.auth_scheme) {
      case 'bearer':
        headers['Authorization'] = `Bearer ${rawSecret}`;
        break;
      case 'header': {
        const hdrName = server.header_name || 'Authorization';
        const prefix = server.header_prefix ?? '';
        headers[hdrName] = `${prefix}${rawSecret}`;
        break;
      }
      case 'query': {
        if (server.query_param) {
          targetUrl.searchParams.set(server.query_param, rawSecret);
        }
        break;
      }
    }
  }

  private async fetchWithValidatedRedirects(
    server: RemoteMcpServerRecord,
    rawSecret: string | undefined,
    initialUrl: URL,
    method: string,
    baseHeaders: Record<string, string>,
    body?: Buffer,
    signal?: AbortSignal,
  ): Promise<Response> {
    const originHost = initialUrl.host.toLowerCase();
    let currentUrl = new URL(initialUrl.toString());
    let currentMethod = method.toUpperCase();
    let currentBody: Buffer | undefined =
      currentMethod === 'GET' || currentMethod === 'HEAD' ? undefined : body;
    let upstreamRes: Response | undefined;

    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
      this.validateEndpointUrl(currentUrl.toString());
      const hopHeaders: Record<string, string> = { ...baseHeaders };

      if (currentUrl.host.toLowerCase() === originHost) {
        this.applyServerAuth(server, rawSecret, currentUrl, hopHeaders);
      } else if (server.auth_scheme === 'query' && server.query_param) {
        currentUrl.searchParams.delete(server.query_param);
      }

      const fetchInit: RequestInit = {
        method: currentMethod,
        headers: hopHeaders,
        redirect: 'manual',
        ...(signal ? { signal } : {}),
        ...(currentBody && currentBody.length > 0
          ? { body: new Uint8Array(currentBody) }
          : {}),
      };

      try {
        upstreamRes = await this.fetchFn(currentUrl.toString(), fetchInit);
      } catch (err) {
        const rawErr = err instanceof Error ? err.message : String(err);
        const safeErr = rawSecret
          ? redactSecretInText(rawErr, rawSecret)
          : rawErr;
        throw new McpServerError(
          `Upstream MCP request failed: ${safeErr}`,
          502,
          'upstream_error',
        );
      }

      const isRedirect =
        upstreamRes.status === 301 ||
        upstreamRes.status === 302 ||
        upstreamRes.status === 303 ||
        upstreamRes.status === 307 ||
        upstreamRes.status === 308;

      if (!isRedirect || hop === MAX_REDIRECT_HOPS) {
        break;
      }

      const location = upstreamRes.headers.get('location');
      if (!location) break;

      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        throw new McpServerError(
          'Upstream redirect location is invalid',
          403,
          'redirect_blocked',
        );
      }

      try {
        this.validateEndpointUrl(nextUrl.toString());
      } catch {
        throw new McpServerError(
          `Upstream redirect to disallowed target "${nextUrl.hostname || nextUrl.protocol}" is blocked`,
          403,
          'redirect_blocked',
        );
      }

      if (
        upstreamRes.status === 303 ||
        ((upstreamRes.status === 301 || upstreamRes.status === 302) &&
          currentMethod === 'POST')
      ) {
        currentMethod = 'GET';
        currentBody = undefined;
      }
      currentUrl = nextUrl;
    }

    if (!upstreamRes) {
      throw new McpServerError(
        'Upstream MCP request returned no response',
        502,
        'upstream_error',
      );
    }
    return upstreamRes;
  }

  async testServer(
    tenantId: string,
    name: string,
  ): Promise<McpServerTestResult> {
    const startedAtMs = this.nowFn();
    const normalized = validateMcpServerName(name);
    const server = await this.store.getServer(tenantId, normalized);
    if (!server) {
      throw new McpServerError(
        `MCP server "${normalized}" not found`,
        404,
        'mcp_server_not_found',
      );
    }

    let rawSecret: string | undefined;
    if (server.auth_scheme !== 'none') {
      rawSecret = await this.secretStore.getSecret(
        tenantId,
        this.secretKey(normalized),
      );
      if (!rawSecret) {
        return {
          ok: false,
          status: 503,
          latency_ms: Math.max(0, this.nowFn() - startedAtMs),
          tools_count: 0,
          tool_names: [],
          error: `Secret for MCP server "${normalized}" is unavailable`,
        };
      }
    }

    const redact = (text: string): string =>
      rawSecret ? redactSecretInText(text, rawSecret) : text;

    const signal = AbortSignal.timeout(this.testTimeoutMs);
    const endpointUrl = new URL(this.validateEndpointUrl(server.endpoint_url));

    const sendRpc = async (
      payload: Record<string, unknown>,
      sessionId?: string,
      protocolVersion?: string,
    ): Promise<{
      status: number;
      sessionId?: string;
      contentType: string | null;
      text: string;
      rpc?: Record<string, unknown>;
    }> => {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': protocolVersion ?? MCP_PROTOCOL_VERSION,
        ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
      };
      const res = await this.fetchWithValidatedRedirects(
        server,
        rawSecret,
        endpointUrl,
        'POST',
        headers,
        Buffer.from(JSON.stringify(payload), 'utf8'),
        signal,
      );
      const rawText = await res.text();
      const safeText = redact(rawText);
      const ct = res.headers.get('content-type');
      const nextSession = res.headers.get('mcp-session-id') ?? sessionId;
      const expectedId =
        typeof payload.id === 'number' ? payload.id : undefined;
      const rpc = parseJsonRpcFromResponseBody(safeText, ct, expectedId);
      return {
        status: res.status,
        sessionId: nextSession ?? undefined,
        contentType: ct,
        text: safeText,
        rpc,
      };
    };

    try {
      const initResp = await sendRpc({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'exorig-hub', version: '1.0.0' },
        },
      });

      if (initResp.status < 200 || initResp.status >= 300) {
        return {
          ok: false,
          status: initResp.status,
          latency_ms: Math.max(0, this.nowFn() - startedAtMs),
          tools_count: 0,
          tool_names: [],
          error:
            initResp.text.slice(0, 300) ||
            `initialize failed with HTTP ${initResp.status}`,
        };
      }

      if (initResp.rpc?.error) {
        const errObj = initResp.rpc.error as Record<string, unknown>;
        return {
          ok: false,
          status: initResp.status,
          latency_ms: Math.max(0, this.nowFn() - startedAtMs),
          tools_count: 0,
          tool_names: [],
          error: redact(
            typeof errObj.message === 'string'
              ? errObj.message
              : JSON.stringify(errObj),
          ),
        };
      }

      const initResult =
        initResp.rpc?.result &&
        typeof initResp.rpc.result === 'object' &&
        !Array.isArray(initResp.rpc.result)
          ? (initResp.rpc.result as Record<string, unknown>)
          : {};

      const protocolVersion =
        typeof initResult.protocolVersion === 'string'
          ? initResult.protocolVersion
          : undefined;

      let serverInfo: McpServerInfo | undefined;
      if (
        initResult.serverInfo &&
        typeof initResult.serverInfo === 'object' &&
        !Array.isArray(initResult.serverInfo)
      ) {
        const rawInfo = initResult.serverInfo as Record<string, unknown>;
        serverInfo = {
          ...(typeof rawInfo.name === 'string' ? { name: redact(rawInfo.name) } : {}),
          ...(typeof rawInfo.version === 'string'
            ? { version: redact(rawInfo.version) }
            : {}),
          ...(typeof rawInfo.title === 'string'
            ? { title: redact(rawInfo.title) }
            : {}),
        };
      }

      const instructionsPreview =
        typeof initResult.instructions === 'string' &&
        initResult.instructions.trim().length > 0
          ? redact(initResult.instructions.trim()).slice(0, 240)
          : undefined;

      // Best-effort MCP notifications/initialized handshake for strict servers
      await sendRpc(
        {
          jsonrpc: '2.0',
          method: 'notifications/initialized',
        },
        initResp.sessionId,
        protocolVersion,
      ).catch(() => undefined);

      const listResp = await sendRpc(
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/list',
          params: {},
        },
        initResp.sessionId,
        protocolVersion,
      );

      if (listResp.status < 200 || listResp.status >= 300) {
        return {
          ok: false,
          status: listResp.status,
          latency_ms: Math.max(0, this.nowFn() - startedAtMs),
          ...(protocolVersion ? { protocol_version: protocolVersion } : {}),
          ...(serverInfo ? { server_info: serverInfo } : {}),
          tools_count: 0,
          tool_names: [],
          ...(instructionsPreview
            ? { instructions_preview: instructionsPreview }
            : {}),
          error:
            listResp.text.slice(0, 300) ||
            `tools/list failed with HTTP ${listResp.status}`,
        };
      }

      if (listResp.rpc?.error) {
        const errObj = listResp.rpc.error as Record<string, unknown>;
        const errCode = typeof errObj.code === 'number' ? errObj.code : undefined;
        // Resources/prompts-only MCP servers may return -32601 Method not found for tools/list
        if (errCode !== -32601) {
          return {
            ok: false,
            status: listResp.status,
            latency_ms: Math.max(0, this.nowFn() - startedAtMs),
            ...(protocolVersion ? { protocol_version: protocolVersion } : {}),
            ...(serverInfo ? { server_info: serverInfo } : {}),
            tools_count: 0,
            tool_names: [],
            ...(instructionsPreview
              ? { instructions_preview: instructionsPreview }
              : {}),
            error: redact(
              typeof errObj.message === 'string'
                ? errObj.message
                : JSON.stringify(errObj),
            ),
          };
        }
      }

      const listResult =
        listResp.rpc?.result &&
        typeof listResp.rpc.result === 'object' &&
        !Array.isArray(listResp.rpc.result)
          ? (listResp.rpc.result as Record<string, unknown>)
          : {};
      const toolsArr = Array.isArray(listResult.tools) ? listResult.tools : [];
      const toolNames: string[] = [];
      for (const t of toolsArr) {
        if (t && typeof t === 'object' && !Array.isArray(t)) {
          const tName = (t as Record<string, unknown>).name;
          if (typeof tName === 'string' && tName.trim()) {
            toolNames.push(redact(tName.trim()));
          }
        }
      }

      return {
        ok: true,
        status: listResp.status,
        latency_ms: Math.max(0, this.nowFn() - startedAtMs),
        ...(protocolVersion ? { protocol_version: protocolVersion } : {}),
        ...(serverInfo ? { server_info: serverInfo } : {}),
        tools_count: toolNames.length,
        tool_names: toolNames,
        ...(instructionsPreview
          ? { instructions_preview: instructionsPreview }
          : {}),
      };
    } catch (err) {
      const status = err instanceof McpServerError ? err.statusCode : 502;
      const rawMsg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        status,
        latency_ms: Math.max(0, this.nowFn() - startedAtMs),
        tools_count: 0,
        tool_names: [],
        error: redact(rawMsg),
      };
    }
  }

  async proxyHttpRequest(
    tenantId: string,
    name: string,
    caller: McpProxyCaller,
    req: McpProxyRequest,
  ): Promise<McpProxyResponse> {
    const startedAtMs = this.nowFn();
    const normalizedName = validateMcpServerName(name);
    const server = await this.store.getServer(tenantId, normalizedName);
    if (!server) {
      throw new McpServerError(
        `MCP server "${normalizedName}" not found`,
        404,
        'mcp_server_not_found',
      );
    }

    const callerProjectId = caller.project_id ?? caller.projectId;
    const callerWorkerId = caller.worker_id ?? caller.workerId;
    const callerRole = caller.actor_role ?? caller.actorRole ?? 'worker';
    const callerActorId =
      caller.actor_id ??
      caller.actorId ??
      (callerWorkerId ? `worker:${callerWorkerId}` : 'unknown');

    const method = req.method.toUpperCase();
    const subPath = req.subPath?.trim() ?? '';
    const auditPath = subPath || '/';
    const rpcInfo = method === 'POST' ? inspectJsonRpcBody(req.body) : { toolsCallCount: 0 };

    const recordAudit = async (entry: {
      status: number;
      blockedReason?: string;
      estimatedCostUsd?: number;
      taskId?: string;
      round?: number;
    }): Promise<void> => {
      await this.store.recordAudit({
        timestamp: new Date(this.nowFn()).toISOString(),
        tenant_id: tenantId,
        server_name: normalizedName,
        ...(callerWorkerId ? { worker_id: callerWorkerId } : {}),
        ...(callerProjectId ? { project_id: callerProjectId } : {}),
        actor_id: callerActorId,
        method,
        path: auditPath,
        ...(rpcInfo.rpcMethod ? { rpc_method: rpcInfo.rpcMethod } : {}),
        ...(rpcInfo.toolName ? { tool_name: rpcInfo.toolName } : {}),
        status: entry.status,
        latency_ms: Math.max(0, this.nowFn() - startedAtMs),
        ...(entry.estimatedCostUsd !== undefined && entry.estimatedCostUsd > 0
          ? { estimated_cost_usd: entry.estimatedCostUsd }
          : {}),
        ...(entry.taskId ? { task_id: entry.taskId } : {}),
        ...(entry.round !== undefined ? { round: entry.round } : {}),
        ...(entry.blockedReason ? { blocked_reason: entry.blockedReason } : {}),
      });
    };

    if (!server.enabled) {
      await recordAudit({ status: 403, blockedReason: 'mcp_server_disabled' });
      throw new McpServerError(
        `MCP server "${normalizedName}" is disabled`,
        403,
        'mcp_server_disabled',
      );
    }

    if (server.project_ids.length > 0) {
      const authorized =
        callerRole === 'owner'
          ? !callerProjectId || server.project_ids.includes(callerProjectId)
          : Boolean(
              callerProjectId && server.project_ids.includes(callerProjectId),
            );
      if (!authorized) {
        await recordAudit({
          status: 403,
          blockedReason: 'project_not_authorized',
        });
        throw new McpServerError(
          `MCP server "${normalizedName}" is not authorized for project "${callerProjectId ?? 'none'}"`,
          403,
          'project_not_authorized',
        );
      }
    }

    // Sliding 60s RPM rate limit
    const bucketKey = `${tenantId}::${normalizedName}`;
    const nowMs = this.nowFn();
    const recent = (this.rpmBuckets.get(bucketKey) ?? []).filter(
      (ts) => nowMs - ts < 60_000,
    );
    if (server.rate_limit_rpm > 0 && recent.length >= server.rate_limit_rpm) {
      this.rpmBuckets.set(bucketKey, recent);
      await recordAudit({ status: 429, blockedReason: 'rate_limit_exceeded' });
      throw new McpServerError(
        `MCP server "${normalizedName}" rate limit exceeded (${server.rate_limit_rpm} req/min)`,
        429,
        'rate_limit_exceeded',
      );
    }

    // UTC daily call limit
    const today = utcDateKey(nowMs);
    const currentCallsToday =
      server.calls_today_date === today ? server.calls_today : 0;
    if (
      server.daily_call_limit > 0 &&
      currentCallsToday >= server.daily_call_limit
    ) {
      await recordAudit({ status: 429, blockedReason: 'daily_limit_exceeded' });
      throw new McpServerError(
        `MCP server "${normalizedName}" daily call limit exceeded (${server.daily_call_limit}/day)`,
        429,
        'daily_limit_exceeded',
      );
    }

    const perCallCost =
      typeof server.cost_per_call_usd === 'number' &&
      Number.isFinite(server.cost_per_call_usd) &&
      server.cost_per_call_usd > 0
        ? server.cost_per_call_usd
        : 0;
    const estimatedCostUsd =
      rpcInfo.toolsCallCount > 0 && perCallCost > 0
        ? Number((perCallCost * rpcInfo.toolsCallCount).toFixed(6))
        : 0;

    const toolCaller: ToolProxyCaller = {
      tenantId,
      actorId: callerActorId,
      actorRole: callerRole,
      ...(callerWorkerId ? { workerId: callerWorkerId } : {}),
      ...(callerProjectId ? { projectId: callerProjectId } : {}),
    };

    let budgetContext: { taskId?: string; round?: number } | undefined;
    if (estimatedCostUsd > 0 && this.budgetHooks?.beforePaidCall) {
      try {
        const resCtx = await this.budgetHooks.beforePaidCall({
          caller: toolCaller,
          connectorName: `mcp:${normalizedName}`,
          estimatedCostUsd,
        });
        if (resCtx) {
          budgetContext = resCtx;
        }
      } catch (err) {
        const code =
          err instanceof ConnectorError || err instanceof McpServerError
            ? err.code
            : 'budget_exceeded';
        const status =
          err instanceof ConnectorError || err instanceof McpServerError
            ? err.statusCode
            : 402;
        const details =
          err instanceof ConnectorError || err instanceof McpServerError
            ? err.details
            : undefined;
        await recordAudit({
          status,
          blockedReason: code,
          estimatedCostUsd,
        });
        throw new McpServerError(
          err instanceof Error ? err.message : String(err),
          status,
          code,
          details,
        );
      }
    }

    let rawSecret: string | undefined;
    if (server.auth_scheme !== 'none') {
      rawSecret = await this.secretStore.getSecret(
        tenantId,
        this.secretKey(normalizedName),
      );
      if (!rawSecret) {
        await recordAudit({ status: 503, blockedReason: 'secret_unavailable' });
        throw new McpServerError(
          `Secret for MCP server "${normalizedName}" is unavailable`,
          503,
          'secret_unavailable',
        );
      }
    }

    // Reserve RPM slot & increment daily call counter
    recent.push(nowMs);
    this.rpmBuckets.set(bucketKey, recent);

    const updatedRecord: RemoteMcpServerRecord = {
      ...server,
      calls_today: currentCallsToday + 1,
      calls_today_date: today,
      last_used_at: new Date(nowMs).toISOString(),
    };
    await this.store.putServer(updatedRecord);

    // Build target URL: endpoint_url + optional subPath + safe query
    const targetUrl = new URL(this.validateEndpointUrl(server.endpoint_url));
    if (subPath && subPath !== '/') {
      const normalizedSub = subPath.startsWith('/') ? subPath : `/${subPath}`;
      if (normalizedSub.includes('..') || normalizedSub.startsWith('//')) {
        await recordAudit({ status: 400, blockedReason: 'invalid_subpath' });
        throw new McpServerError(
          'Invalid MCP proxy sub-path',
          400,
          'invalid_subpath',
        );
      }
      const basePath = targetUrl.pathname.replace(/\/+$/, '');
      targetUrl.pathname = `${basePath}${normalizedSub}`;
    }

    if (req.query) {
      const incomingQuery = new URLSearchParams(
        req.query.startsWith('?') ? req.query.slice(1) : req.query,
      );
      for (const [k, v] of incomingQuery.entries()) {
        if (
          server.auth_scheme === 'query' &&
          server.query_param &&
          k === server.query_param
        ) {
          continue;
        }
        targetUrl.searchParams.append(k, v);
      }
    }

    // Forward only safe allowlisted MCP headers (never caller Authorization, Cookie, Host, X-Exorig-*)
    const forwardHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue;
      const lower = k.toLowerCase();
      if (!ALLOWED_FORWARD_REQUEST_HEADERS.has(lower)) continue;
      forwardHeaders[k] = Array.isArray(v) ? v.join(', ') : v;
    }

    let upstreamRes: Response;
    try {
      upstreamRes = await this.fetchWithValidatedRedirects(
        server,
        rawSecret,
        targetUrl,
        method,
        forwardHeaders,
        req.body,
        req.signal,
      );
    } catch (err) {
      const status = err instanceof McpServerError ? err.statusCode : 502;
      const code = err instanceof McpServerError ? err.code : 'upstream_error';
      await recordAudit({
        status,
        blockedReason: code,
        estimatedCostUsd,
        taskId: budgetContext?.taskId,
        round: budgetContext?.round,
      });
      throw err;
    }

    const contentType = upstreamRes.headers.get('content-type');
    const outHeaders: Record<string, string> = {};
    upstreamRes.headers.forEach((value, key) => {
      const lower = key.toLowerCase();
      if (STRIPPED_RESPONSE_HEADERS.has(lower)) return;
      outHeaders[key] = rawSecret ? redactSecretInText(value, rawSecret) : value;
    });

    const finalizeMeteringAndAudit = async (): Promise<void> => {
      if (
        estimatedCostUsd > 0 &&
        upstreamRes.status < 500 &&
        this.budgetHooks?.afterPaidCall
      ) {
        await this.budgetHooks.afterPaidCall({
          caller: toolCaller,
          connectorName: `mcp:${normalizedName}`,
          estimatedCostUsd,
          status: upstreamRes.status,
          taskId: budgetContext?.taskId,
          round: budgetContext?.round,
        });
      }
      await recordAudit({
        status: upstreamRes.status,
        estimatedCostUsd,
        taskId: budgetContext?.taskId,
        round: budgetContext?.round,
      });
    };

    if (isEventStreamContentType(contentType) && upstreamRes.body) {
      await finalizeMeteringAndAudit();
      return {
        status: upstreamRes.status,
        headers: outHeaders,
        stream: createRedactingStream(upstreamRes.body, rawSecret),
        isStream: true,
      };
    }

    const rawBuf = Buffer.from(await upstreamRes.arrayBuffer());
    const finalBody =
      rawSecret && isTextualContentType(contentType)
        ? Buffer.from(
            redactSecretInText(rawBuf.toString('utf8'), rawSecret),
            'utf8',
          )
        : rawBuf;

    await finalizeMeteringAndAudit();

    return {
      status: upstreamRes.status,
      headers: outHeaders,
      body: finalBody,
      isStream: false,
    };
  }
}
