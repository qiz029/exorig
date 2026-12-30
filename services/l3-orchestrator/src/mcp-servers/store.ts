import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  ScanCommand,
} from '@aws-sdk/lib-dynamodb';
import type {
  McpAuthScheme,
  McpServerAuditEntry,
  McpTransport,
  RemoteMcpServerRecord,
} from './types.js';

const MAX_AUDIT_ENTRIES_PER_SERVER = 100;

export function mcpServerPartitionKey(tenantId: string, name: string): string {
  return `MCP_SRV#${tenantId}#${name}`;
}

export function mcpServerAuditPartitionKey(
  tenantId: string,
  name: string,
): string {
  return `MCP_SRVAUDIT#${tenantId}#${name}`;
}

/**
 * Produces a strictly secret-free, transient-free copy for persistence.
 * Strips `proxy_url` and any unexpected fields (such as raw secrets).
 */
function sanitizeRecordForStorage(
  record: RemoteMcpServerRecord,
): Omit<RemoteMcpServerRecord, 'proxy_url'> {
  const costPerCall =
    typeof record.cost_per_call_usd === 'number' &&
    Number.isFinite(record.cost_per_call_usd) &&
    record.cost_per_call_usd >= 0
      ? Number(record.cost_per_call_usd.toFixed(6))
      : undefined;

  return {
    tenant_id: record.tenant_id,
    name: record.name,
    endpoint_url: record.endpoint_url,
    transport: record.transport,
    ...(record.description ? { description: record.description } : {}),
    auth_scheme: record.auth_scheme,
    ...(record.header_name ? { header_name: record.header_name } : {}),
    ...(record.header_prefix !== undefined
      ? { header_prefix: record.header_prefix }
      : {}),
    ...(record.query_param ? { query_param: record.query_param } : {}),
    has_secret: Boolean(record.has_secret),
    secret_hint: record.secret_hint,
    enabled: Boolean(record.enabled),
    project_ids: [...record.project_ids],
    rate_limit_rpm: record.rate_limit_rpm,
    daily_call_limit: record.daily_call_limit,
    calls_today: record.calls_today,
    calls_today_date: record.calls_today_date,
    ...(costPerCall !== undefined ? { cost_per_call_usd: costPerCall } : {}),
    created_at: record.created_at,
    updated_at: record.updated_at,
    ...(record.last_used_at ? { last_used_at: record.last_used_at } : {}),
  };
}

export interface RemoteMcpServerStore {
  listServers(tenantId: string): Promise<RemoteMcpServerRecord[]>;
  getServer(
    tenantId: string,
    name: string,
  ): Promise<RemoteMcpServerRecord | undefined>;
  putServer(record: RemoteMcpServerRecord): Promise<void>;
  deleteServer(tenantId: string, name: string): Promise<boolean>;
  recordAudit(entry: McpServerAuditEntry): Promise<void>;
  listAudit(
    tenantId: string,
    name: string,
    limit?: number,
  ): Promise<McpServerAuditEntry[]>;
}

export class InMemoryRemoteMcpServerStore implements RemoteMcpServerStore {
  private readonly servers = new Map<string, RemoteMcpServerRecord>();
  private readonly audits = new Map<string, McpServerAuditEntry[]>();

  async listServers(tenantId: string): Promise<RemoteMcpServerRecord[]> {
    const out: RemoteMcpServerRecord[] = [];
    for (const s of this.servers.values()) {
      if (s.tenant_id === tenantId) {
        out.push(structuredClone(s));
      }
    }
    out.sort((a, b) => a.name.localeCompare(b.name));
    return out;
  }

  async getServer(
    tenantId: string,
    name: string,
  ): Promise<RemoteMcpServerRecord | undefined> {
    const found = this.servers.get(mcpServerPartitionKey(tenantId, name));
    return found ? structuredClone(found) : undefined;
  }

  async putServer(record: RemoteMcpServerRecord): Promise<void> {
    const clean = sanitizeRecordForStorage(record);
    this.servers.set(
      mcpServerPartitionKey(clean.tenant_id, clean.name),
      structuredClone(clean),
    );
  }

  async deleteServer(tenantId: string, name: string): Promise<boolean> {
    const pk = mcpServerPartitionKey(tenantId, name);
    this.audits.delete(pk);
    return this.servers.delete(pk);
  }

  async recordAudit(entry: McpServerAuditEntry): Promise<void> {
    const pk = mcpServerPartitionKey(entry.tenant_id, entry.server_name);
    const list = this.audits.get(pk) ?? [];
    list.unshift(structuredClone(entry));
    if (list.length > MAX_AUDIT_ENTRIES_PER_SERVER) {
      list.length = MAX_AUDIT_ENTRIES_PER_SERVER;
    }
    this.audits.set(pk, list);
  }

  async listAudit(
    tenantId: string,
    name: string,
    limit = 50,
  ): Promise<McpServerAuditEntry[]> {
    const pk = mcpServerPartitionKey(tenantId, name);
    const list = this.audits.get(pk) ?? [];
    const cap = Math.min(
      MAX_AUDIT_ENTRIES_PER_SERVER,
      Math.max(1, Math.floor(limit)),
    );
    return structuredClone(list.slice(0, cap));
  }
}

export interface DynamoRemoteMcpServerStoreConfig {
  /** Reuses exorig-tenants single-table schema with PK MCP_SRV#<tenantId>#<name>. */
  tableName: string;
  region: string;
  docClient?: Pick<DynamoDBDocumentClient, 'send'>;
}

export class DynamoRemoteMcpServerStore implements RemoteMcpServerStore {
  private readonly tableName: string;
  private readonly doc: Pick<DynamoDBDocumentClient, 'send'>;
  private readonly auditCache = new Map<string, McpServerAuditEntry[]>();

  constructor(config: DynamoRemoteMcpServerStoreConfig) {
    this.tableName = config.tableName;
    this.doc =
      config.docClient ??
      DynamoDBDocumentClient.from(
        new DynamoDBClient({ region: config.region }),
        {
          marshallOptions: { removeUndefinedValues: true },
        },
      );
  }

  async listServers(tenantId: string): Promise<RemoteMcpServerRecord[]> {
    const items: RemoteMcpServerRecord[] = [];
    let exclusiveStartKey: Record<string, unknown> | undefined;

    do {
      const res = await this.doc.send(
        new ScanCommand({
          TableName: this.tableName,
          FilterExpression: 'item_type = :type AND owner_tenant_id = :tid',
          ExpressionAttributeValues: {
            ':type': 'mcp_server',
            ':tid': tenantId,
          },
          ExclusiveStartKey: exclusiveStartKey,
        }),
      );
      for (const raw of res.Items ?? []) {
        items.push(this.toServerRecord(raw));
      }
      exclusiveStartKey = res.LastEvaluatedKey as
        | Record<string, unknown>
        | undefined;
    } while (exclusiveStartKey);

    items.sort((a, b) => a.name.localeCompare(b.name));
    return items;
  }

  async getServer(
    tenantId: string,
    name: string,
  ): Promise<RemoteMcpServerRecord | undefined> {
    const res = await this.doc.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { tenant_id: mcpServerPartitionKey(tenantId, name) },
      }),
    );
    if (!res.Item) return undefined;
    return this.toServerRecord(res.Item);
  }

  async putServer(record: RemoteMcpServerRecord): Promise<void> {
    const clean = sanitizeRecordForStorage(record);
    await this.doc.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          ...clean,
          tenant_id: mcpServerPartitionKey(clean.tenant_id, clean.name),
          owner_tenant_id: clean.tenant_id,
          item_type: 'mcp_server',
        },
      }),
    );
  }

  async deleteServer(tenantId: string, name: string): Promise<boolean> {
    const pk = mcpServerPartitionKey(tenantId, name);
    this.auditCache.delete(pk);
    await this.doc.send(
      new DeleteCommand({
        TableName: this.tableName,
        Key: { tenant_id: pk },
      }),
    );
    await this.doc
      .send(
        new DeleteCommand({
          TableName: this.tableName,
          Key: { tenant_id: mcpServerAuditPartitionKey(tenantId, name) },
        }),
      )
      .catch(() => undefined);
    return true;
  }

  async recordAudit(entry: McpServerAuditEntry): Promise<void> {
    const pk = mcpServerPartitionKey(entry.tenant_id, entry.server_name);
    const current = this.auditCache.get(pk) ?? [];
    current.unshift(structuredClone(entry));
    if (current.length > MAX_AUDIT_ENTRIES_PER_SERVER) {
      current.length = MAX_AUDIT_ENTRIES_PER_SERVER;
    }
    this.auditCache.set(pk, current);

    await this.doc
      .send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            tenant_id: mcpServerAuditPartitionKey(
              entry.tenant_id,
              entry.server_name,
            ),
            owner_tenant_id: entry.tenant_id,
            server_name: entry.server_name,
            item_type: 'mcp_server_audit',
            entries: current,
            updated_at: entry.timestamp,
          },
        }),
      )
      .catch(() => undefined);
  }

  async listAudit(
    tenantId: string,
    name: string,
    limit = 50,
  ): Promise<McpServerAuditEntry[]> {
    const cap = Math.min(
      MAX_AUDIT_ENTRIES_PER_SERVER,
      Math.max(1, Math.floor(limit)),
    );
    const pk = mcpServerPartitionKey(tenantId, name);
    const cached = this.auditCache.get(pk);
    if (cached && cached.length > 0) {
      return structuredClone(cached.slice(0, cap));
    }

    try {
      const res = await this.doc.send(
        new GetCommand({
          TableName: this.tableName,
          Key: { tenant_id: mcpServerAuditPartitionKey(tenantId, name) },
        }),
      );
      const entries = Array.isArray(res.Item?.entries)
        ? (res.Item.entries as McpServerAuditEntry[])
        : [];
      this.auditCache.set(pk, structuredClone(entries));
      return structuredClone(entries.slice(0, cap));
    } catch {
      return [];
    }
  }

  private toServerRecord(raw: Record<string, unknown>): RemoteMcpServerRecord {
    return {
      tenant_id: String(raw.owner_tenant_id ?? ''),
      name: String(raw.name ?? ''),
      endpoint_url: String(raw.endpoint_url ?? ''),
      transport: String(raw.transport ?? 'streamable-http') as McpTransport,
      ...(typeof raw.description === 'string' && raw.description
        ? { description: raw.description }
        : {}),
      auth_scheme: String(raw.auth_scheme ?? 'none') as McpAuthScheme,
      ...(typeof raw.header_name === 'string' && raw.header_name
        ? { header_name: raw.header_name }
        : {}),
      ...(typeof raw.header_prefix === 'string'
        ? { header_prefix: raw.header_prefix }
        : {}),
      ...(typeof raw.query_param === 'string' && raw.query_param
        ? { query_param: raw.query_param }
        : {}),
      has_secret: Boolean(raw.has_secret),
      secret_hint: String(raw.secret_hint ?? ''),
      enabled: Boolean(raw.enabled),
      project_ids: Array.isArray(raw.project_ids)
        ? raw.project_ids.map((p) => String(p))
        : [],
      rate_limit_rpm: Number(raw.rate_limit_rpm ?? 60),
      daily_call_limit: Number(raw.daily_call_limit ?? 0),
      calls_today: Number(raw.calls_today ?? 0),
      calls_today_date: String(raw.calls_today_date ?? ''),
      ...(typeof raw.cost_per_call_usd === 'number' &&
      Number.isFinite(raw.cost_per_call_usd) &&
      raw.cost_per_call_usd >= 0
        ? { cost_per_call_usd: Number(raw.cost_per_call_usd.toFixed(6)) }
        : {}),
      created_at: String(raw.created_at ?? ''),
      updated_at: String(raw.updated_at ?? ''),
      ...(typeof raw.last_used_at === 'string' && raw.last_used_at
        ? { last_used_at: raw.last_used_at }
        : {}),
    };
  }
}
