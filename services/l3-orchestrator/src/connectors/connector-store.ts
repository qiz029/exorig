import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  ScanCommand,
} from '@aws-sdk/lib-dynamodb';
import type {
  ConnectorAuditEntry,
  ConnectorAuthScheme,
  ConnectorMetadata,
  ConnectorTemplateId,
} from './types.js';

const MAX_AUDIT_ENTRIES_PER_CONNECTOR = 100;

export function connectorPartitionKey(tenantId: string, name: string): string {
  return `CONN#${tenantId}#${name}`;
}

export function connectorAuditPartitionKey(
  tenantId: string,
  name: string,
): string {
  return `CONNAUDIT#${tenantId}#${name}`;
}

function sanitizeEndpointCosts(
  raw: unknown,
): Record<string, number> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim();
    const num = Number(v);
    if (key && Number.isFinite(num) && num >= 0) {
      out[key] = Number(num.toFixed(6));
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeMetadataForStorage(
  connector: ConnectorMetadata,
): ConnectorMetadata {
  const endpointCosts = sanitizeEndpointCosts(connector.endpoint_costs_usd);
  const costPerCall =
    typeof connector.cost_per_call_usd === 'number' &&
    Number.isFinite(connector.cost_per_call_usd) &&
    connector.cost_per_call_usd >= 0
      ? Number(connector.cost_per_call_usd.toFixed(6))
      : undefined;
  const clean: ConnectorMetadata = {
    tenant_id: connector.tenant_id,
    name: connector.name,
    template: connector.template,
    ...(connector.description ? { description: connector.description } : {}),
    default_host: connector.default_host,
    allowed_hosts: [...connector.allowed_hosts],
    auth_scheme: connector.auth_scheme,
    ...(connector.header_name ? { header_name: connector.header_name } : {}),
    ...(connector.header_prefix !== undefined
      ? { header_prefix: connector.header_prefix }
      : {}),
    ...(connector.query_param ? { query_param: connector.query_param } : {}),
    enabled: Boolean(connector.enabled),
    project_ids: [...connector.project_ids],
    rate_limit_rpm: connector.rate_limit_rpm,
    daily_call_limit: connector.daily_call_limit,
    calls_today: connector.calls_today,
    calls_today_date: connector.calls_today_date,
    secret_hint: connector.secret_hint,
    ...(connector.usage_guide ? { usage_guide: connector.usage_guide } : {}),
    ...(costPerCall !== undefined ? { cost_per_call_usd: costPerCall } : {}),
    ...(endpointCosts ? { endpoint_costs_usd: endpointCosts } : {}),
    created_at: connector.created_at,
    updated_at: connector.updated_at,
    ...(connector.last_used_at ? { last_used_at: connector.last_used_at } : {}),
  };
  return clean;
}

export interface ConnectorStore {
  listConnectors(tenantId: string): Promise<ConnectorMetadata[]>;
  getConnector(
    tenantId: string,
    name: string,
  ): Promise<ConnectorMetadata | undefined>;
  putConnector(connector: ConnectorMetadata): Promise<void>;
  deleteConnector(tenantId: string, name: string): Promise<boolean>;
  recordAudit(entry: ConnectorAuditEntry): Promise<void>;
  listAudit(
    tenantId: string,
    name: string,
    limit?: number,
  ): Promise<ConnectorAuditEntry[]>;
}

export class InMemoryConnectorStore implements ConnectorStore {
  private readonly connectors = new Map<string, ConnectorMetadata>();
  private readonly audits = new Map<string, ConnectorAuditEntry[]>();

  async listConnectors(tenantId: string): Promise<ConnectorMetadata[]> {
    const out: ConnectorMetadata[] = [];
    for (const c of this.connectors.values()) {
      if (c.tenant_id === tenantId) {
        out.push(structuredClone(c));
      }
    }
    out.sort((a, b) => a.name.localeCompare(b.name));
    return out;
  }

  async getConnector(
    tenantId: string,
    name: string,
  ): Promise<ConnectorMetadata | undefined> {
    const found = this.connectors.get(connectorPartitionKey(tenantId, name));
    return found ? structuredClone(found) : undefined;
  }

  async putConnector(connector: ConnectorMetadata): Promise<void> {
    const clean = sanitizeMetadataForStorage(connector);
    this.connectors.set(
      connectorPartitionKey(clean.tenant_id, clean.name),
      structuredClone(clean),
    );
  }

  async deleteConnector(tenantId: string, name: string): Promise<boolean> {
    const pk = connectorPartitionKey(tenantId, name);
    this.audits.delete(pk);
    return this.connectors.delete(pk);
  }

  async recordAudit(entry: ConnectorAuditEntry): Promise<void> {
    const pk = connectorPartitionKey(entry.tenant_id, entry.connector_name);
    const list = this.audits.get(pk) ?? [];
    list.unshift(structuredClone(entry));
    if (list.length > MAX_AUDIT_ENTRIES_PER_CONNECTOR) {
      list.length = MAX_AUDIT_ENTRIES_PER_CONNECTOR;
    }
    this.audits.set(pk, list);
  }

  async listAudit(
    tenantId: string,
    name: string,
    limit = 50,
  ): Promise<ConnectorAuditEntry[]> {
    const pk = connectorPartitionKey(tenantId, name);
    const list = this.audits.get(pk) ?? [];
    const cap = Math.min(
      MAX_AUDIT_ENTRIES_PER_CONNECTOR,
      Math.max(1, Math.floor(limit)),
    );
    return structuredClone(list.slice(0, cap));
  }
}

export interface DynamoDbConnectorStoreConfig {
  /** Reuses exorig-tenants table with PK CONN#<tenantId>#<name>. */
  tableName: string;
  region: string;
  docClient?: Pick<DynamoDBDocumentClient, 'send'>;
}

export class DynamoDbConnectorStore implements ConnectorStore {
  private readonly tableName: string;
  private readonly doc: Pick<DynamoDBDocumentClient, 'send'>;
  private readonly auditCache = new Map<string, ConnectorAuditEntry[]>();

  constructor(config: DynamoDbConnectorStoreConfig) {
    this.tableName = config.tableName;
    this.doc =
      config.docClient ??
      DynamoDBDocumentClient.from(new DynamoDBClient({ region: config.region }), {
        marshallOptions: { removeUndefinedValues: true },
      });
  }

  async listConnectors(tenantId: string): Promise<ConnectorMetadata[]> {
    const items: ConnectorMetadata[] = [];
    let exclusiveStartKey: Record<string, unknown> | undefined;

    do {
      const res = await this.doc.send(
        new ScanCommand({
          TableName: this.tableName,
          FilterExpression: 'item_type = :type AND owner_tenant_id = :tid',
          ExpressionAttributeValues: {
            ':type': 'tool_connector',
            ':tid': tenantId,
          },
          ExclusiveStartKey: exclusiveStartKey,
        }),
      );
      for (const raw of res.Items ?? []) {
        items.push(this.toConnectorMetadata(raw));
      }
      exclusiveStartKey = res.LastEvaluatedKey as
        | Record<string, unknown>
        | undefined;
    } while (exclusiveStartKey);

    items.sort((a, b) => a.name.localeCompare(b.name));
    return items;
  }

  async getConnector(
    tenantId: string,
    name: string,
  ): Promise<ConnectorMetadata | undefined> {
    const res = await this.doc.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { tenant_id: connectorPartitionKey(tenantId, name) },
      }),
    );
    if (!res.Item) return undefined;
    return this.toConnectorMetadata(res.Item);
  }

  async putConnector(connector: ConnectorMetadata): Promise<void> {
    const clean = sanitizeMetadataForStorage(connector);
    await this.doc.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          ...clean,
          // Partition key in exorig-tenants table is `tenant_id`
          tenant_id: connectorPartitionKey(clean.tenant_id, clean.name),
          owner_tenant_id: clean.tenant_id,
          item_type: 'tool_connector',
        },
      }),
    );
  }

  async deleteConnector(tenantId: string, name: string): Promise<boolean> {
    const pk = connectorPartitionKey(tenantId, name);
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
          Key: { tenant_id: connectorAuditPartitionKey(tenantId, name) },
        }),
      )
      .catch(() => undefined);
    return true;
  }

  async recordAudit(entry: ConnectorAuditEntry): Promise<void> {
    const pk = connectorPartitionKey(entry.tenant_id, entry.connector_name);
    const current = this.auditCache.get(pk) ?? [];
    current.unshift(structuredClone(entry));
    if (current.length > MAX_AUDIT_ENTRIES_PER_CONNECTOR) {
      current.length = MAX_AUDIT_ENTRIES_PER_CONNECTOR;
    }
    this.auditCache.set(pk, current);

    // Best-effort durable audit snapshot under CONNAUDIT#<tenantId>#<name>
    await this.doc
      .send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            tenant_id: connectorAuditPartitionKey(
              entry.tenant_id,
              entry.connector_name,
            ),
            owner_tenant_id: entry.tenant_id,
            connector_name: entry.connector_name,
            item_type: 'tool_connector_audit',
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
  ): Promise<ConnectorAuditEntry[]> {
    const cap = Math.min(
      MAX_AUDIT_ENTRIES_PER_CONNECTOR,
      Math.max(1, Math.floor(limit)),
    );
    const pk = connectorPartitionKey(tenantId, name);
    const cached = this.auditCache.get(pk);
    if (cached && cached.length > 0) {
      return structuredClone(cached.slice(0, cap));
    }

    try {
      const res = await this.doc.send(
        new GetCommand({
          TableName: this.tableName,
          Key: { tenant_id: connectorAuditPartitionKey(tenantId, name) },
        }),
      );
      const entries = Array.isArray(res.Item?.entries)
        ? (res.Item.entries as ConnectorAuditEntry[])
        : [];
      this.auditCache.set(pk, structuredClone(entries));
      return structuredClone(entries.slice(0, cap));
    } catch {
      return [];
    }
  }

  private toConnectorMetadata(
    raw: Record<string, unknown>,
  ): ConnectorMetadata {
    return {
      tenant_id: String(raw.owner_tenant_id ?? ''),
      name: String(raw.name ?? ''),
      template: String(raw.template ?? 'custom') as ConnectorTemplateId,
      ...(typeof raw.description === 'string' && raw.description
        ? { description: raw.description }
        : {}),
      default_host: String(raw.default_host ?? ''),
      allowed_hosts: Array.isArray(raw.allowed_hosts)
        ? raw.allowed_hosts.map((h) => String(h))
        : [],
      auth_scheme: String(raw.auth_scheme ?? 'bearer') as ConnectorAuthScheme,
      ...(typeof raw.header_name === 'string' && raw.header_name
        ? { header_name: raw.header_name }
        : {}),
      ...(typeof raw.header_prefix === 'string'
        ? { header_prefix: raw.header_prefix }
        : {}),
      ...(typeof raw.query_param === 'string' && raw.query_param
        ? { query_param: raw.query_param }
        : {}),
      enabled: Boolean(raw.enabled),
      project_ids: Array.isArray(raw.project_ids)
        ? raw.project_ids.map((p) => String(p))
        : [],
      rate_limit_rpm: Number(raw.rate_limit_rpm ?? 60),
      daily_call_limit: Number(raw.daily_call_limit ?? 0),
      calls_today: Number(raw.calls_today ?? 0),
      calls_today_date: String(raw.calls_today_date ?? ''),
      secret_hint: String(raw.secret_hint ?? '••••'),
      ...(typeof raw.usage_guide === 'string' && raw.usage_guide
        ? { usage_guide: raw.usage_guide }
        : {}),
      ...(typeof raw.cost_per_call_usd === 'number' &&
      Number.isFinite(raw.cost_per_call_usd) &&
      raw.cost_per_call_usd >= 0
        ? { cost_per_call_usd: Number(raw.cost_per_call_usd.toFixed(6)) }
        : {}),
      ...(sanitizeEndpointCosts(raw.endpoint_costs_usd)
        ? { endpoint_costs_usd: sanitizeEndpointCosts(raw.endpoint_costs_usd) }
        : {}),
      created_at: String(raw.created_at ?? ''),
      updated_at: String(raw.updated_at ?? ''),
      ...(typeof raw.last_used_at === 'string' && raw.last_used_at
        ? { last_used_at: raw.last_used_at }
        : {}),
    };
  }
}
