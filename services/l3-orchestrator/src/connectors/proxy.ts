import { BoardError, assertBoardPayloadSafe } from '../board/index.js';
import { InMemoryConnectorStore, type ConnectorStore } from './connector-store.js';
import {
  CONNECTOR_TEMPLATES,
  computeSecretHint,
  getConnectorTemplate,
  isConnectorAuthScheme,
  isConnectorTemplateId,
  normalizeAndValidatePublicHost,
  validateConnectorName,
} from './presets.js';
import {
  InMemoryToolSecretStore,
  type ToolSecretStore,
} from './secret-store.js';
import {
  ConnectorError,
  type ConnectorAuditEntry,
  type ConnectorAuthScheme,
  type ConnectorBudgetHooks,
  type ConnectorMetadata,
  type ConnectorTemplate,
  type ConnectorTemplateId,
  type CreateConnectorInput,
  type PublicToolSummary,
  type ToolGuideResponse,
  type ToolProxyCaller,
  type ToolProxyRequest,
  type ToolProxyResponse,
  type UpdateConnectorInput,
} from './types.js';

const DEFAULT_RATE_LIMIT_RPM = 60;
const MAX_REDIRECT_HOPS = 3;

const STRIPPED_REQUEST_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'host',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'te',
  'trailer',
  'upgrade',
  'content-length',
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

function buildRedactionNeedles(secret: string): string[] {
  const needles = new Set<string>();
  const trimmed = secret.trim();
  if (secret.length > 0) needles.add(secret);
  if (trimmed.length > 0) needles.add(trimmed);
  if (trimmed.length >= 6) {
    needles.add(encodeURIComponent(trimmed));
    needles.add(Buffer.from(trimmed, 'utf8').toString('base64'));
  }
  return Array.from(needles).filter((n) => n.length >= 4);
}

export function redactSecretInText(text: string, secret: string): string {
  if (!text || !secret) return text;
  let out = text;
  for (const needle of buildRedactionNeedles(secret)) {
    if (out.includes(needle)) {
      out = out.replaceAll(needle, '[REDACTED]');
    }
  }
  return out;
}

function headerValueToString(
  val: string | string[] | undefined,
): string | undefined {
  if (typeof val === 'string') return val;
  if (Array.isArray(val) && val.length > 0) return val[0];
  return undefined;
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

function normalizeAllowedHosts(
  rawHosts: string[] | undefined,
  defaultHost: string,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const addHost = (raw: string) => {
    const h = normalizeAndValidatePublicHost(raw);
    if (!seen.has(h)) {
      seen.add(h);
      out.push(h);
    }
  };
  addHost(defaultHost);
  for (const raw of rawHosts ?? []) {
    if (typeof raw === 'string' && raw.trim().length > 0) {
      addHost(raw);
    }
  }
  return out;
}

function validateUsageGuide(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    assertBoardPayloadSafe({ usage_guide: trimmed });
  } catch (err) {
    if (err instanceof BoardError) {
      throw new ConnectorError(
        `Invalid usage_guide: ${err.message}`,
        400,
        err.code === 'secret_detected' ? 'secret_detected' : 'invalid_usage_guide',
      );
    }
    throw err;
  }
  return trimmed;
}

function resolveEffectiveUsageGuide(connector: ConnectorMetadata): string {
  if (connector.usage_guide && connector.usage_guide.trim().length > 0) {
    return connector.usage_guide;
  }
  return getConnectorTemplate(connector.template)?.usage_guide ?? '';
}

function normalizeCostPerCallUsd(raw: number | undefined): number {
  if (raw === undefined) return 0;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
    throw new ConnectorError(
      'cost_per_call_usd must be a finite number >= 0',
      400,
      'invalid_cost_config',
    );
  }
  return Number(raw.toFixed(6));
}

function normalizeEndpointCostsUsd(
  raw: Record<string, number> | undefined,
): Record<string, number> | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ConnectorError(
      'endpoint_costs_usd must be an object mapping endpoint paths to USD amounts >= 0',
      400,
      'invalid_cost_config',
    );
  }
  const out: Record<string, number> = {};
  for (const [rawKey, rawVal] of Object.entries(raw)) {
    const key = rawKey.trim();
    if (!key) {
      throw new ConnectorError(
        'endpoint_costs_usd keys must be non-empty strings',
        400,
        'invalid_cost_config',
      );
    }
    if (typeof rawVal !== 'number' || !Number.isFinite(rawVal) || rawVal < 0) {
      throw new ConnectorError(
        `endpoint_costs_usd["${key}"] must be a finite number >= 0`,
        400,
        'invalid_cost_config',
      );
    }
    out[key] = Number(rawVal.toFixed(6));
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizePathForCostMatch(rawPath: string): string {
  const noQuery = rawPath.split('?')[0] ?? rawPath;
  const trimmed = noQuery.trim();
  if (!trimmed) return '/';
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

function pathMatchesPrefix(path: string, prefix: string): boolean {
  if (path === prefix) return true;
  if (prefix === '/') return true;
  if (prefix.endsWith('/')) return path.startsWith(prefix);
  return path.startsWith(`${prefix}/`);
}

export function estimateConnectorCallCostUsd(
  connector: Pick<ConnectorMetadata, 'cost_per_call_usd' | 'endpoint_costs_usd'>,
  method: string,
  upstreamPath: string,
): number {
  const upperMethod = (method || 'GET').trim().toUpperCase();
  const normPath = normalizePathForCostMatch(upstreamPath);
  const endpoints = connector.endpoint_costs_usd;

  if (endpoints && Object.keys(endpoints).length > 0) {
    let exactMethodPath: number | undefined;
    let exactPath: number | undefined;
    let bestPrefixLen = -1;
    let bestPrefixMethodSpecific = false;
    let bestPrefixCost: number | undefined;

    for (const [rawKey, rawVal] of Object.entries(endpoints)) {
      if (typeof rawVal !== 'number' || !Number.isFinite(rawVal) || rawVal < 0) {
        continue;
      }
      const key = rawKey.trim();
      const spaceIdx = key.indexOf(' ');
      if (spaceIdx > 0) {
        const keyMethod = key.slice(0, spaceIdx).trim().toUpperCase();
        const keyPath = normalizePathForCostMatch(key.slice(spaceIdx + 1));
        if (keyMethod !== upperMethod) continue;
        if (keyPath === normPath) {
          exactMethodPath = rawVal;
          continue;
        }
        if (pathMatchesPrefix(normPath, keyPath)) {
          if (
            keyPath.length > bestPrefixLen ||
            (keyPath.length === bestPrefixLen && !bestPrefixMethodSpecific)
          ) {
            bestPrefixLen = keyPath.length;
            bestPrefixMethodSpecific = true;
            bestPrefixCost = rawVal;
          }
        }
      } else {
        const keyPath = normalizePathForCostMatch(key);
        if (keyPath === normPath) {
          exactPath = rawVal;
          continue;
        }
        if (pathMatchesPrefix(normPath, keyPath)) {
          if (keyPath.length > bestPrefixLen) {
            bestPrefixLen = keyPath.length;
            bestPrefixMethodSpecific = false;
            bestPrefixCost = rawVal;
          }
        }
      }
    }

    if (exactMethodPath !== undefined) return Number(exactMethodPath.toFixed(6));
    if (exactPath !== undefined) return Number(exactPath.toFixed(6));
    if (bestPrefixCost !== undefined) return Number(bestPrefixCost.toFixed(6));
  }

  const base =
    typeof connector.cost_per_call_usd === 'number' &&
    Number.isFinite(connector.cost_per_call_usd) &&
    connector.cost_per_call_usd >= 0
      ? connector.cost_per_call_usd
      : 0;
  return Number(base.toFixed(6));
}

export interface ConnectorServiceConfig {
  store?: ConnectorStore;
  secretStore?: ToolSecretStore;
  fetchFn?: typeof fetch;
  nowFn?: () => number;
  budgetHooks?: ConnectorBudgetHooks;
}

export class ConnectorService {
  private readonly store: ConnectorStore;
  private readonly secretStore: ToolSecretStore;
  private readonly fetchFn: typeof fetch;
  private readonly nowFn: () => number;
  private budgetHooks?: ConnectorBudgetHooks;
  private readonly rpmBuckets = new Map<string, number[]>();

  constructor(config: ConnectorServiceConfig = {}) {
    this.store = config.store ?? new InMemoryConnectorStore();
    this.secretStore = config.secretStore ?? new InMemoryToolSecretStore();
    this.fetchFn = config.fetchFn ?? fetch;
    this.nowFn = config.nowFn ?? (() => Date.now());
    this.budgetHooks = config.budgetHooks;
  }

  setBudgetHooks(hooks: ConnectorBudgetHooks): void {
    this.budgetHooks = hooks;
  }

  listTemplates(): ConnectorTemplate[] {
    return structuredClone(CONNECTOR_TEMPLATES) as ConnectorTemplate[];
  }

  async listConnectors(tenantId: string): Promise<ConnectorMetadata[]> {
    const list = await this.store.listConnectors(tenantId);
    const today = utcDateKey(this.nowFn());
    return list.map((c) =>
      c.calls_today_date === today
        ? c
        : { ...c, calls_today: 0, calls_today_date: today },
    );
  }

  async getConnector(
    tenantId: string,
    name: string,
  ): Promise<ConnectorMetadata> {
    const normalized = validateConnectorName(name);
    const found = await this.store.getConnector(tenantId, normalized);
    if (!found) {
      throw new ConnectorError(
        `Connector "${normalized}" not found`,
        404,
        'connector_not_found',
      );
    }
    const today = utcDateKey(this.nowFn());
    return found.calls_today_date === today
      ? found
      : { ...found, calls_today: 0, calls_today_date: today };
  }

  async createConnector(
    tenantId: string,
    input: CreateConnectorInput,
  ): Promise<ConnectorMetadata> {
    const name = validateConnectorName(input.name);
    const existing = await this.store.getConnector(tenantId, name);
    if (existing) {
      throw new ConnectorError(
        `Connector "${name}" already exists`,
        409,
        'connector_already_exists',
      );
    }

    const rawTemplate = (input.template ?? 'custom').trim().toLowerCase();
    if (!isConnectorTemplateId(rawTemplate)) {
      throw new ConnectorError(
        `Unsupported connector template "${String(input.template)}"`,
        400,
        'invalid_template',
      );
    }
    const tpl = getConnectorTemplate(rawTemplate)!;

    const rawSecret = typeof input.secret === 'string' ? input.secret.trim() : '';
    if (!rawSecret) {
      throw new ConnectorError('secret is required', 400, 'invalid_secret');
    }

    const rawDefaultHost = (input.default_host ?? tpl.default_host).trim();
    if (!rawDefaultHost) {
      throw new ConnectorError(
        'default_host is required for custom connectors',
        400,
        'invalid_host',
      );
    }
    const defaultHost = normalizeAndValidatePublicHost(rawDefaultHost);
    const allowedHosts = normalizeAllowedHosts(
      input.allowed_hosts && input.allowed_hosts.length > 0
        ? input.allowed_hosts
        : tpl.allowed_hosts,
      defaultHost,
    );

    const authSchemeRaw = (input.auth_scheme ?? tpl.auth_scheme)
      .trim()
      .toLowerCase();
    if (!isConnectorAuthScheme(authSchemeRaw)) {
      throw new ConnectorError(
        `Unsupported auth_scheme "${String(input.auth_scheme)}"`,
        400,
        'invalid_auth_scheme',
      );
    }
    const authScheme: ConnectorAuthScheme = authSchemeRaw;

    const headerName =
      authScheme === 'header'
        ? (input.header_name ?? tpl.header_name ?? 'Authorization').trim()
        : undefined;
    const headerPrefix =
      authScheme === 'header'
        ? (input.header_prefix ?? tpl.header_prefix ?? '')
        : undefined;
    const queryParam =
      authScheme === 'query'
        ? (input.query_param ?? tpl.query_param ?? '').trim()
        : undefined;
    if (authScheme === 'query' && !queryParam) {
      throw new ConnectorError(
        'query_param is required when auth_scheme is "query"',
        400,
        'invalid_auth_scheme',
      );
    }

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

    const customGuide = validateUsageGuide(input.usage_guide);
    const effectiveGuide = customGuide ?? tpl.usage_guide;
    const costPerCallUsd = normalizeCostPerCallUsd(input.cost_per_call_usd);
    const endpointCostsUsd = normalizeEndpointCostsUsd(input.endpoint_costs_usd);

    const nowMs = this.nowFn();
    const nowIso = new Date(nowMs).toISOString();
    const metadata: ConnectorMetadata = {
      tenant_id: tenantId,
      name,
      template: tpl.id as ConnectorTemplateId,
      ...(input.description?.trim()
        ? { description: input.description.trim() }
        : tpl.description
          ? { description: tpl.description }
          : {}),
      default_host: defaultHost,
      allowed_hosts: allowedHosts,
      auth_scheme: authScheme,
      ...(headerName ? { header_name: headerName } : {}),
      ...(headerPrefix !== undefined ? { header_prefix: headerPrefix } : {}),
      ...(queryParam ? { query_param: queryParam } : {}),
      enabled: input.enabled !== false,
      project_ids: normalizeProjectIds(input.project_ids),
      rate_limit_rpm: rateLimitRpm,
      daily_call_limit: dailyCallLimit,
      calls_today: 0,
      calls_today_date: utcDateKey(nowMs),
      secret_hint: computeSecretHint(rawSecret),
      ...(effectiveGuide ? { usage_guide: effectiveGuide } : {}),
      cost_per_call_usd: costPerCallUsd,
      ...(endpointCostsUsd ? { endpoint_costs_usd: endpointCostsUsd } : {}),
      created_at: nowIso,
      updated_at: nowIso,
    };

    // Store raw secret ONLY in Secrets Manager; NEVER in DynamoDB metadata!
    await this.secretStore.putSecret(tenantId, name, rawSecret);
    await this.store.putConnector(metadata);
    return metadata;
  }

  async updateConnector(
    tenantId: string,
    name: string,
    input: UpdateConnectorInput,
  ): Promise<ConnectorMetadata> {
    const normalized = validateConnectorName(name);
    const existing = await this.store.getConnector(tenantId, normalized);
    if (!existing) {
      throw new ConnectorError(
        `Connector "${normalized}" not found`,
        404,
        'connector_not_found',
      );
    }

    const nextDefaultHost =
      input.default_host !== undefined
        ? normalizeAndValidatePublicHost(input.default_host)
        : existing.default_host;
    const nextAllowedHosts =
      input.allowed_hosts !== undefined
        ? normalizeAllowedHosts(input.allowed_hosts, nextDefaultHost)
        : normalizeAllowedHosts(existing.allowed_hosts, nextDefaultHost);

    let nextAuthScheme: ConnectorAuthScheme = existing.auth_scheme;
    if (input.auth_scheme !== undefined) {
      const s = input.auth_scheme.trim().toLowerCase();
      if (!isConnectorAuthScheme(s)) {
        throw new ConnectorError(
          `Unsupported auth_scheme "${String(input.auth_scheme)}"`,
          400,
          'invalid_auth_scheme',
        );
      }
      nextAuthScheme = s;
    }

    const nextHeaderName =
      nextAuthScheme === 'header'
        ? (
            input.header_name ??
            existing.header_name ??
            'Authorization'
          ).trim()
        : undefined;
    const nextHeaderPrefix =
      nextAuthScheme === 'header'
        ? (input.header_prefix ?? existing.header_prefix ?? '')
        : undefined;
    const nextQueryParam =
      nextAuthScheme === 'query'
        ? (input.query_param ?? existing.query_param ?? '').trim()
        : undefined;
    if (nextAuthScheme === 'query' && !nextQueryParam) {
      throw new ConnectorError(
        'query_param is required when auth_scheme is "query"',
        400,
        'invalid_auth_scheme',
      );
    }

    let nextSecretHint = existing.secret_hint;
    if (input.secret !== undefined) {
      const trimmedSecret = input.secret.trim();
      if (!trimmedSecret) {
        throw new ConnectorError('secret cannot be empty', 400, 'invalid_secret');
      }
      await this.secretStore.putSecret(tenantId, normalized, trimmedSecret);
      this.secretStore.evict(tenantId, normalized);
      nextSecretHint = computeSecretHint(trimmedSecret);
    }

    const nextEnabled =
      input.enabled !== undefined ? Boolean(input.enabled) : existing.enabled;
    if (!nextEnabled) {
      // Immediate secret cache eviction on disable
      this.secretStore.evict(tenantId, normalized);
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

    let nextUsageGuide = existing.usage_guide;
    if (input.usage_guide !== undefined) {
      const validated = validateUsageGuide(input.usage_guide);
      nextUsageGuide =
        validated ?? getConnectorTemplate(existing.template)?.usage_guide;
    }

    const nextCostPerCallUsd =
      input.cost_per_call_usd !== undefined
        ? normalizeCostPerCallUsd(input.cost_per_call_usd)
        : (existing.cost_per_call_usd ?? 0);
    const nextEndpointCostsUsd =
      input.endpoint_costs_usd !== undefined
        ? normalizeEndpointCostsUsd(input.endpoint_costs_usd)
        : existing.endpoint_costs_usd;

    const updated: ConnectorMetadata = {
      ...existing,
      ...(input.description !== undefined
        ? { description: input.description.trim() || undefined }
        : {}),
      default_host: nextDefaultHost,
      allowed_hosts: nextAllowedHosts,
      auth_scheme: nextAuthScheme,
      header_name: nextHeaderName,
      header_prefix: nextHeaderPrefix,
      query_param: nextQueryParam,
      enabled: nextEnabled,
      project_ids:
        input.project_ids !== undefined
          ? normalizeProjectIds(input.project_ids)
          : existing.project_ids,
      rate_limit_rpm: nextRpm,
      daily_call_limit: nextDailyLimit,
      secret_hint: nextSecretHint,
      usage_guide: nextUsageGuide,
      cost_per_call_usd: nextCostPerCallUsd,
      endpoint_costs_usd: nextEndpointCostsUsd,
      updated_at: new Date(this.nowFn()).toISOString(),
    };

    await this.store.putConnector(updated);
    return updated;
  }

  async deleteConnector(tenantId: string, name: string): Promise<void> {
    const normalized = validateConnectorName(name);
    const existing = await this.store.getConnector(tenantId, normalized);
    if (!existing) {
      throw new ConnectorError(
        `Connector "${normalized}" not found`,
        404,
        'connector_not_found',
      );
    }
    this.secretStore.evict(tenantId, normalized);
    await this.secretStore.deleteSecret(tenantId, normalized);
    await this.store.deleteConnector(tenantId, normalized);
    this.rpmBuckets.delete(`${tenantId}::${normalized}`);
  }

  async listAudit(
    tenantId: string,
    name: string,
    limit = 50,
  ): Promise<ConnectorAuditEntry[]> {
    const normalized = validateConnectorName(name);
    const existing = await this.store.getConnector(tenantId, normalized);
    if (!existing) {
      throw new ConnectorError(
        `Connector "${normalized}" not found`,
        404,
        'connector_not_found',
      );
    }
    return this.store.listAudit(tenantId, normalized, limit);
  }

  async listToolsForCaller(
    caller: ToolProxyCaller,
    proxyBaseOrigin: string,
  ): Promise<PublicToolSummary[]> {
    const connectors = await this.listConnectors(caller.tenantId);
    const origin = proxyBaseOrigin.replace(/\/+$/, '');
    const out: PublicToolSummary[] = [];

    for (const c of connectors) {
      if (!c.enabled) continue;
      if (c.project_ids.length > 0) {
        if (caller.actorRole === 'worker') {
          if (!caller.projectId || !c.project_ids.includes(caller.projectId)) {
            continue;
          }
        } else if (
          caller.projectId &&
          !c.project_ids.includes(caller.projectId)
        ) {
          continue;
        }
      }
      out.push({
        name: c.name,
        template: c.template,
        ...(c.description ? { description: c.description } : {}),
        default_host: c.default_host,
        allowed_hosts: [...c.allowed_hosts],
        rate_limit_rpm: c.rate_limit_rpm,
        daily_call_limit: c.daily_call_limit,
        calls_today: c.calls_today,
        ...(c.cost_per_call_usd !== undefined
          ? { cost_per_call_usd: c.cost_per_call_usd }
          : {}),
        ...(c.endpoint_costs_usd
          ? { endpoint_costs_usd: { ...c.endpoint_costs_usd } }
          : {}),
        proxy_base_url: `${origin}/api/v1/tool-proxy/${encodeURIComponent(c.name)}`,
        has_guide: resolveEffectiveUsageGuide(c).trim().length > 0,
      });
    }
    return out;
  }

  async getToolGuide(
    caller: ToolProxyCaller,
    connectorName: string,
    proxyBaseOrigin: string,
  ): Promise<ToolGuideResponse> {
    const normalizedName = validateConnectorName(connectorName);
    const connector = await this.store.getConnector(
      caller.tenantId,
      normalizedName,
    );
    if (!connector) {
      throw new ConnectorError(
        `Connector "${normalizedName}" not found`,
        404,
        'connector_not_found',
      );
    }

    if (!connector.enabled) {
      throw new ConnectorError(
        `Connector "${normalizedName}" is disabled`,
        403,
        'connector_disabled',
      );
    }

    if (connector.project_ids.length > 0) {
      const authorized =
        caller.actorRole === 'worker'
          ? Boolean(
              caller.projectId &&
                connector.project_ids.includes(caller.projectId),
            )
          : !caller.projectId ||
            connector.project_ids.includes(caller.projectId);
      if (!authorized) {
        throw new ConnectorError(
          `Connector "${normalizedName}" is not authorized for project "${caller.projectId ?? 'none'}"`,
          403,
          'project_not_authorized',
        );
      }
    }

    const today = utcDateKey(this.nowFn());
    const callsToday =
      connector.calls_today_date === today ? connector.calls_today : 0;
    const origin = proxyBaseOrigin.replace(/\/+$/, '');
    return {
      name: connector.name,
      template: connector.template,
      ...(connector.description ? { description: connector.description } : {}),
      default_host: connector.default_host,
      allowed_hosts: [...connector.allowed_hosts],
      proxy_base_url: `${origin}/api/v1/tool-proxy/${encodeURIComponent(connector.name)}`,
      rate_limit_rpm: connector.rate_limit_rpm,
      daily_call_limit: connector.daily_call_limit,
      calls_today: callsToday,
      ...(connector.cost_per_call_usd !== undefined
        ? { cost_per_call_usd: connector.cost_per_call_usd }
        : {}),
      ...(connector.endpoint_costs_usd
        ? { endpoint_costs_usd: { ...connector.endpoint_costs_usd } }
        : {}),
      usage_guide: resolveEffectiveUsageGuide(connector),
    };
  }

  async executeProxy(
    caller: ToolProxyCaller,
    connectorName: string,
    req: ToolProxyRequest,
  ): Promise<ToolProxyResponse> {
    const startedAtMs = this.nowFn();
    const normalizedName = validateConnectorName(connectorName);
    const connector = await this.store.getConnector(
      caller.tenantId,
      normalizedName,
    );
    if (!connector) {
      throw new ConnectorError(
        `Connector "${normalizedName}" not found`,
        404,
        'connector_not_found',
      );
    }

    const upstreamPath = req.upstreamPath.startsWith('/')
      ? req.upstreamPath
      : `/${req.upstreamPath}`;
    const incomingParams = new URLSearchParams(
      req.rawQuery.startsWith('?') ? req.rawQuery.slice(1) : req.rawQuery,
    );
    const queryTargetHost = incomingParams.get('_target_host') ?? undefined;
    incomingParams.delete('_target_host');
    const headerTargetHost = headerValueToString(
      req.headers['x-exorig-target-host'],
    );
    const requestedHostRaw =
      (headerTargetHost ?? queryTargetHost ?? connector.default_host).trim();

    const recordBlocked = async (
      status: number,
      reason: string,
      hostForAudit: string,
      extra?: { estimatedCostUsd?: number; taskId?: string; round?: number },
    ): Promise<void> => {
      await this.store.recordAudit({
        timestamp: new Date(this.nowFn()).toISOString(),
        tenant_id: caller.tenantId,
        connector_name: normalizedName,
        ...(caller.workerId ? { worker_id: caller.workerId } : {}),
        ...(caller.projectId ? { project_id: caller.projectId } : {}),
        actor_id: caller.actorId,
        method: req.method.toUpperCase(),
        host: hostForAudit,
        path: upstreamPath,
        status,
        latency_ms: Math.max(0, this.nowFn() - startedAtMs),
        ...(extra?.estimatedCostUsd !== undefined
          ? { estimated_cost_usd: extra.estimatedCostUsd }
          : {}),
        ...(extra?.taskId ? { task_id: extra.taskId } : {}),
        ...(extra?.round !== undefined ? { round: extra.round } : {}),
        blocked_reason: reason,
      });
    };

    if (!connector.enabled) {
      await recordBlocked(403, 'connector_disabled', connector.default_host);
      throw new ConnectorError(
        `Connector "${normalizedName}" is disabled`,
        403,
        'connector_disabled',
      );
    }

    if (connector.project_ids.length > 0) {
      const authorized =
        caller.actorRole === 'worker'
          ? Boolean(
              caller.projectId &&
                connector.project_ids.includes(caller.projectId),
            )
          : !caller.projectId ||
            connector.project_ids.includes(caller.projectId);
      if (!authorized) {
        await recordBlocked(
          403,
          'project_not_authorized',
          connector.default_host,
        );
        throw new ConnectorError(
          `Connector "${normalizedName}" is not authorized for project "${caller.projectId ?? 'none'}"`,
          403,
          'project_not_authorized',
        );
      }
    }

    let targetHost: string;
    try {
      targetHost = normalizeAndValidatePublicHost(requestedHostRaw);
    } catch {
      await recordBlocked(403, 'host_not_allowed', requestedHostRaw);
      throw new ConnectorError(
        `Target host "${requestedHostRaw}" is not allowed for connector "${normalizedName}"`,
        403,
        'host_not_allowed',
      );
    }

    const allowedSet = new Set(
      connector.allowed_hosts.map((h) => h.trim().toLowerCase()),
    );
    if (!allowedSet.has(targetHost)) {
      await recordBlocked(403, 'host_not_allowed', targetHost);
      throw new ConnectorError(
        `Target host "${targetHost}" is not in allowed_hosts for connector "${normalizedName}"`,
        403,
        'host_not_allowed',
      );
    }

    // Sliding 60s RPM rate limit
    const bucketKey = `${caller.tenantId}::${normalizedName}`;
    const nowMs = this.nowFn();
    const recent = (this.rpmBuckets.get(bucketKey) ?? []).filter(
      (ts) => nowMs - ts < 60_000,
    );
    if (
      connector.rate_limit_rpm > 0 &&
      recent.length >= connector.rate_limit_rpm
    ) {
      this.rpmBuckets.set(bucketKey, recent);
      await recordBlocked(429, 'rate_limit_exceeded', targetHost);
      throw new ConnectorError(
        `Connector "${normalizedName}" rate limit exceeded (${connector.rate_limit_rpm} req/min)`,
        429,
        'rate_limit_exceeded',
      );
    }

    // UTC daily call limit
    const today = utcDateKey(nowMs);
    const currentCallsToday =
      connector.calls_today_date === today ? connector.calls_today : 0;
    if (
      connector.daily_call_limit > 0 &&
      currentCallsToday >= connector.daily_call_limit
    ) {
      await recordBlocked(429, 'daily_limit_exceeded', targetHost);
      throw new ConnectorError(
        `Connector "${normalizedName}" daily call limit exceeded (${connector.daily_call_limit}/day)`,
        429,
        'daily_limit_exceeded',
      );
    }

    const estimatedCostUsd = estimateConnectorCallCostUsd(
      connector,
      req.method,
      upstreamPath,
    );
    let budgetContext: { taskId?: string; round?: number } | undefined;
    if (estimatedCostUsd > 0 && this.budgetHooks?.beforePaidCall) {
      try {
        const resCtx = await this.budgetHooks.beforePaidCall({
          caller,
          connectorName: normalizedName,
          estimatedCostUsd,
        });
        if (resCtx) {
          budgetContext = resCtx;
        }
      } catch (err) {
        const code =
          err instanceof ConnectorError ? err.code : 'budget_exceeded';
        const status = err instanceof ConnectorError ? err.statusCode : 402;
        await recordBlocked(status, code, targetHost, {
          estimatedCostUsd,
        });
        throw err;
      }
    }

    const rawSecret = await this.secretStore.getSecret(
      caller.tenantId,
      normalizedName,
    );
    if (!rawSecret) {
      await recordBlocked(503, 'secret_unavailable', targetHost);
      throw new ConnectorError(
        `Secret for connector "${normalizedName}" is unavailable`,
        503,
        'secret_unavailable',
      );
    }

    // Reserve rate limit slot + update daily counter
    recent.push(nowMs);
    this.rpmBuckets.set(bucketKey, recent);

    const updatedMeta: ConnectorMetadata = {
      ...connector,
      calls_today: currentCallsToday + 1,
      calls_today_date: today,
      last_used_at: new Date(nowMs).toISOString(),
    };
    await this.store.putConnector(updatedMeta);

    // Build sanitized upstream headers (strip caller auth/cookie/host/x-exorig-*/x-forwarded-*)
    const baseHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue;
      const lower = k.toLowerCase();
      if (
        STRIPPED_REQUEST_HEADERS.has(lower) ||
        lower.startsWith('x-exorig-') ||
        lower.startsWith('x-forwarded-')
      ) {
        continue;
      }
      baseHeaders[k] = Array.isArray(v) ? v.join(', ') : v;
    }

    const applyConnectorAuth = (
      targetUrl: URL,
      headers: Record<string, string>,
    ): void => {
      switch (connector.auth_scheme) {
        case 'bearer':
          headers['Authorization'] = `Bearer ${rawSecret}`;
          break;
        case 'basic': {
          const encoded = rawSecret.includes(':')
            ? Buffer.from(rawSecret, 'utf8').toString('base64')
            : rawSecret;
          headers['Authorization'] = `Basic ${encoded}`;
          break;
        }
        case 'header': {
          const hdrName = connector.header_name || 'Authorization';
          const prefix = connector.header_prefix ?? '';
          headers[hdrName] = `${prefix}${rawSecret}`;
          break;
        }
        case 'query': {
          if (connector.query_param) {
            targetUrl.searchParams.set(connector.query_param, rawSecret);
          }
          break;
        }
      }
    };

    const initialUrl = new URL(`https://${targetHost}${upstreamPath}`);
    for (const [k, v] of incomingParams.entries()) {
      initialUrl.searchParams.append(k, v);
    }

    let currentUrl = initialUrl;
    let currentMethod = req.method.toUpperCase();
    let currentBody: Buffer | undefined =
      currentMethod === 'GET' || currentMethod === 'HEAD'
        ? undefined
        : req.body;
    let upstreamRes: Response | undefined;

    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
      const hopHost = normalizeAndValidatePublicHost(currentUrl.hostname);
      const hopHeaders: Record<string, string> = { ...baseHeaders };
      if (allowedSet.has(hopHost)) {
        applyConnectorAuth(currentUrl, hopHeaders);
      } else if (connector.auth_scheme === 'query' && connector.query_param) {
        currentUrl.searchParams.delete(connector.query_param);
      }

      const fetchInit: RequestInit = {
        method: currentMethod,
        headers: hopHeaders,
        redirect: 'manual',
        ...(currentBody && currentBody.length > 0
          ? { body: new Uint8Array(currentBody) }
          : {}),
      };

      upstreamRes = await this.fetchFn(currentUrl.toString(), fetchInit);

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
      if (!location) {
        break;
      }

      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        await recordBlocked(403, 'redirect_blocked', targetHost);
        throw new ConnectorError(
          'Upstream redirect location is invalid',
          403,
          'redirect_blocked',
        );
      }

      if (nextUrl.protocol !== 'https:') {
        await recordBlocked(403, 'redirect_blocked', nextUrl.hostname || targetHost);
        throw new ConnectorError(
          'Upstream redirect to non-HTTPS target is forbidden',
          403,
          'redirect_blocked',
        );
      }

      try {
        normalizeAndValidatePublicHost(nextUrl.hostname);
      } catch {
        await recordBlocked(403, 'redirect_blocked', nextUrl.hostname || targetHost);
        throw new ConnectorError(
          `Upstream redirect to private/forbidden host "${nextUrl.hostname}" is blocked`,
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
      throw new ConnectorError(
        'Upstream request failed without response',
        502,
        'upstream_error',
      );
    }

    const rawBuf = Buffer.from(await upstreamRes.arrayBuffer());
    const contentType = upstreamRes.headers.get('content-type');
    const outHeaders: Record<string, string> = {};
    upstreamRes.headers.forEach((value, key) => {
      const lower = key.toLowerCase();
      if (STRIPPED_RESPONSE_HEADERS.has(lower)) return;
      outHeaders[key] = redactSecretInText(value, rawSecret);
    });

    const finalBody = isTextualContentType(contentType)
      ? Buffer.from(
          redactSecretInText(rawBuf.toString('utf8'), rawSecret),
          'utf8',
        )
      : rawBuf;

    if (
      estimatedCostUsd > 0 &&
      upstreamRes.status < 500 &&
      this.budgetHooks?.afterPaidCall
    ) {
      await this.budgetHooks.afterPaidCall({
        caller,
        connectorName: normalizedName,
        estimatedCostUsd,
        status: upstreamRes.status,
        taskId: budgetContext?.taskId,
        round: budgetContext?.round,
      });
    }

    await this.store.recordAudit({
      timestamp: new Date(this.nowFn()).toISOString(),
      tenant_id: caller.tenantId,
      connector_name: normalizedName,
      ...(caller.workerId ? { worker_id: caller.workerId } : {}),
      ...(caller.projectId ? { project_id: caller.projectId } : {}),
      actor_id: caller.actorId,
      method: req.method.toUpperCase(),
      host: targetHost,
      path: upstreamPath,
      status: upstreamRes.status,
      latency_ms: Math.max(0, this.nowFn() - startedAtMs),
      ...(estimatedCostUsd > 0
        ? { estimated_cost_usd: estimatedCostUsd }
        : {}),
      ...(budgetContext?.taskId ? { task_id: budgetContext.taskId } : {}),
      ...(budgetContext?.round !== undefined
        ? { round: budgetContext.round }
        : {}),
    });

    return {
      status: upstreamRes.status,
      headers: outHeaders,
      body: finalBody,
    };
  }
}
