export type McpAuthScheme = 'none' | 'bearer' | 'header' | 'query';

export type McpTransport = 'streamable-http' | 'sse';

export const MCP_SERVER_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;

export const RESERVED_MCP_SERVER_NAMES: ReadonlySet<string> = new Set([
  'exorig',
]);

/**
 * Non-secret metadata for a registered remote MCP server.
 * Persisted in DynamoDB (exorig-tenants with PK MCP_SRV#<tenantId>#<name>).
 * Raw secrets NEVER appear in this record or in DynamoDB.
 * `proxy_url` is computed dynamically on read and stripped before persistence.
 */
export interface RemoteMcpServerRecord {
  tenant_id: string;
  name: string;
  endpoint_url: string;
  transport: McpTransport;
  description?: string;
  auth_scheme: McpAuthScheme;
  header_name?: string;
  header_prefix?: string;
  query_param?: string;
  has_secret: boolean;
  secret_hint: string;
  enabled: boolean;
  project_ids: string[];
  rate_limit_rpm: number;
  daily_call_limit: number;
  calls_today: number;
  calls_today_date: string;
  cost_per_call_usd?: number;
  created_at: string;
  updated_at: string;
  last_used_at?: string;
  proxy_url?: string;
}

export interface CreateRemoteMcpServerInput {
  name: string;
  endpoint_url: string;
  transport?: McpTransport;
  description?: string;
  auth_scheme?: McpAuthScheme;
  secret?: string;
  header_name?: string;
  header_prefix?: string;
  query_param?: string;
  enabled?: boolean;
  project_ids?: string[];
  rate_limit_rpm?: number;
  daily_call_limit?: number;
  cost_per_call_usd?: number;
}

export interface UpdateRemoteMcpServerInput {
  endpoint_url?: string;
  transport?: McpTransport;
  description?: string;
  auth_scheme?: McpAuthScheme;
  secret?: string;
  header_name?: string;
  header_prefix?: string;
  query_param?: string;
  enabled?: boolean;
  project_ids?: string[];
  rate_limit_rpm?: number;
  daily_call_limit?: number;
  cost_per_call_usd?: number;
}

export interface McpServerInfo {
  name?: string;
  version?: string;
  title?: string;
}

export interface McpServerTestResult {
  ok: boolean;
  status: number;
  latency_ms: number;
  protocol_version?: string;
  server_info?: McpServerInfo;
  tools_count: number;
  tool_names: string[];
  instructions_preview?: string;
  error?: string;
}

export interface McpServerAuditEntry {
  timestamp: string;
  tenant_id: string;
  server_name: string;
  worker_id?: string;
  project_id?: string;
  actor_id: string;
  method: string;
  path: string;
  rpc_method?: string;
  tool_name?: string;
  status: number;
  latency_ms: number;
  estimated_cost_usd?: number;
  task_id?: string;
  round?: number;
  blocked_reason?: string;
}

export interface McpProxyCaller {
  tenantId?: string;
  tenant_id?: string;
  actorId?: string;
  actor_id?: string;
  actorRole?: 'owner' | 'foreman' | 'worker';
  actor_role?: 'owner' | 'foreman' | 'worker';
  workerId?: string;
  worker_id?: string;
  projectId?: string;
  project_id?: string;
}

export interface McpProxyRequest {
  method: string;
  subPath?: string;
  query?: string;
  headers: Record<string, string | string[] | undefined>;
  body?: Buffer;
  signal?: AbortSignal;
}

export interface McpProxyResponse {
  status: number;
  headers: Record<string, string>;
  body?: Buffer;
  stream?: ReadableStream<Uint8Array>;
  isStream: boolean;
}

export interface WorkerRemoteMcpServerSpec {
  name: string;
  url: string;
  transport: McpTransport;
}

export class McpServerError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(
    message: string,
    statusCode = 400,
    code = 'mcp_server_error',
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'McpServerError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export function isMcpAuthScheme(value: string): value is McpAuthScheme {
  return (
    value === 'none' ||
    value === 'bearer' ||
    value === 'header' ||
    value === 'query'
  );
}

export function isMcpTransport(value: string): value is McpTransport {
  return value === 'streamable-http' || value === 'sse';
}

export function validateMcpServerName(raw: string): string {
  const name = (raw ?? '').trim().toLowerCase();
  if (!MCP_SERVER_NAME_PATTERN.test(name)) {
    throw new McpServerError(
      'MCP server name must match ^[a-z0-9][a-z0-9_-]{0,39}$ (lowercase alphanumeric, hyphens, underscores, 1-40 chars)',
      400,
      'invalid_mcp_server_name',
    );
  }
  if (RESERVED_MCP_SERVER_NAMES.has(name)) {
    throw new McpServerError(
      `MCP server name "${name}" is reserved`,
      400,
      'reserved_mcp_server_name',
    );
  }
  return name;
}
