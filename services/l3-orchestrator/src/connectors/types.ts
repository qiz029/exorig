export type ConnectorTemplateId =
  | 'fal'
  | 'openai'
  | 'replicate'
  | 'elevenlabs'
  | 'custom';

export type ConnectorAuthScheme = 'header' | 'bearer' | 'basic' | 'query';

export interface ConnectorTemplate {
  id: ConnectorTemplateId;
  name: string;
  description: string;
  default_host: string;
  allowed_hosts: string[];
  auth_scheme: ConnectorAuthScheme;
  header_name?: string;
  header_prefix?: string;
  query_param?: string;
  example_call: string;
  usage_guide: string;
}

/**
 * Non-secret metadata persisted in DynamoDB (exorig-tenants with PK CONN#<tenantId>#<name>).
 * Raw secrets NEVER appear in this type or in DynamoDB.
 */
export interface ConnectorMetadata {
  tenant_id: string;
  name: string;
  template: ConnectorTemplateId;
  description?: string;
  default_host: string;
  allowed_hosts: string[];
  auth_scheme: ConnectorAuthScheme;
  header_name?: string;
  header_prefix?: string;
  query_param?: string;
  enabled: boolean;
  project_ids: string[];
  rate_limit_rpm: number;
  daily_call_limit: number;
  calls_today: number;
  calls_today_date: string;
  secret_hint: string;
  usage_guide?: string;
  cost_per_call_usd?: number;
  endpoint_costs_usd?: Record<string, number>;
  created_at: string;
  updated_at: string;
  last_used_at?: string;
}

export interface PublicToolSummary {
  name: string;
  template: ConnectorTemplateId;
  description?: string;
  default_host: string;
  allowed_hosts: string[];
  rate_limit_rpm: number;
  daily_call_limit: number;
  calls_today: number;
  cost_per_call_usd?: number;
  endpoint_costs_usd?: Record<string, number>;
  proxy_base_url: string;
  has_guide: boolean;
}

export interface ToolGuideResponse {
  name: string;
  template: ConnectorTemplateId;
  description?: string;
  default_host: string;
  allowed_hosts: string[];
  proxy_base_url: string;
  rate_limit_rpm: number;
  daily_call_limit: number;
  calls_today: number;
  cost_per_call_usd?: number;
  endpoint_costs_usd?: Record<string, number>;
  usage_guide: string;
}

export interface ConnectorAuditEntry {
  timestamp: string;
  tenant_id: string;
  connector_name: string;
  worker_id?: string;
  project_id?: string;
  actor_id: string;
  method: string;
  host: string;
  path: string;
  status: number;
  latency_ms: number;
  estimated_cost_usd?: number;
  task_id?: string;
  round?: number;
  blocked_reason?: string;
}

export interface CreateConnectorInput {
  name: string;
  template?: ConnectorTemplateId;
  description?: string;
  secret: string;
  default_host?: string;
  allowed_hosts?: string[];
  auth_scheme?: ConnectorAuthScheme;
  header_name?: string;
  header_prefix?: string;
  query_param?: string;
  enabled?: boolean;
  project_ids?: string[];
  rate_limit_rpm?: number;
  daily_call_limit?: number;
  usage_guide?: string;
  cost_per_call_usd?: number;
  endpoint_costs_usd?: Record<string, number>;
}

export interface UpdateConnectorInput {
  description?: string;
  secret?: string;
  default_host?: string;
  allowed_hosts?: string[];
  auth_scheme?: ConnectorAuthScheme;
  header_name?: string;
  header_prefix?: string;
  query_param?: string;
  enabled?: boolean;
  project_ids?: string[];
  rate_limit_rpm?: number;
  daily_call_limit?: number;
  usage_guide?: string;
  cost_per_call_usd?: number;
  endpoint_costs_usd?: Record<string, number>;
}

export interface ConnectorBudgetHooks {
  beforePaidCall?: (ctx: {
    caller: ToolProxyCaller;
    connectorName: string;
    estimatedCostUsd: number;
  }) => Promise<{ taskId?: string; round?: number } | void>;
  afterPaidCall?: (ctx: {
    caller: ToolProxyCaller;
    connectorName: string;
    estimatedCostUsd: number;
    status: number;
    taskId?: string;
    round?: number;
  }) => Promise<void>;
}

export interface ToolProxyCaller {
  tenantId: string;
  actorId: string;
  actorRole: 'owner' | 'foreman' | 'worker';
  workerId?: string;
  projectId?: string;
}

export interface ToolProxyRequest {
  method: string;
  upstreamPath: string;
  rawQuery: string;
  headers: Record<string, string | string[] | undefined>;
  body?: Buffer;
}

export interface ToolProxyResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

export class ConnectorError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(
    message: string,
    statusCode = 400,
    code = 'connector_error',
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ConnectorError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}
