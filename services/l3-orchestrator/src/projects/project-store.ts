import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  ScanCommand,
} from '@aws-sdk/lib-dynamodb';
import type { ProjectRecord, ProjectRepoMount } from './types.js';

export interface ProjectStore {
  listProjects(tenantId: string): Promise<ProjectRecord[]>;
  getProject(
    tenantId: string,
    projectId: string,
  ): Promise<ProjectRecord | undefined>;
  putProject(project: ProjectRecord): Promise<void>;
  deleteProject(tenantId: string, projectId: string): Promise<boolean>;
}

export class ProjectError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'ProjectError';
    this.statusCode = statusCode;
  }
}

export class InMemoryProjectStore implements ProjectStore {
  private readonly projects = new Map<string, ProjectRecord>();

  private key(tenantId: string, projectId: string): string {
    return `${tenantId}::${projectId}`;
  }

  async listProjects(tenantId: string): Promise<ProjectRecord[]> {
    const out: ProjectRecord[] = [];
    for (const p of this.projects.values()) {
      if (p.tenant_id === tenantId) {
        out.push(structuredClone(p));
      }
    }
    out.sort((a, b) => a.created_at.localeCompare(b.created_at));
    return out;
  }

  async getProject(
    tenantId: string,
    projectId: string,
  ): Promise<ProjectRecord | undefined> {
    const found = this.projects.get(this.key(tenantId, projectId));
    return found ? structuredClone(found) : undefined;
  }

  async putProject(project: ProjectRecord): Promise<void> {
    this.projects.set(
      this.key(project.tenant_id, project.project_id),
      structuredClone(project),
    );
  }

  async deleteProject(tenantId: string, projectId: string): Promise<boolean> {
    return this.projects.delete(this.key(tenantId, projectId));
  }
}

export interface DynamoDbProjectStoreConfig {
  /** Reuses the existing L0 exorig-tenants table with PROJECT#<tenant_id>#<project_id> keys. */
  tableName: string;
  region: string;
  docClient?: Pick<DynamoDBDocumentClient, 'send'>;
}

export function projectPartitionKey(
  tenantId: string,
  projectId: string,
): string {
  return `PROJECT#${tenantId}#${projectId}`;
}

export class DynamoDbProjectStore implements ProjectStore {
  private readonly tableName: string;
  private readonly doc: Pick<DynamoDBDocumentClient, 'send'>;

  constructor(config: DynamoDbProjectStoreConfig) {
    this.tableName = config.tableName;
    this.doc =
      config.docClient ??
      DynamoDBDocumentClient.from(new DynamoDBClient({ region: config.region }));
  }

  async listProjects(tenantId: string): Promise<ProjectRecord[]> {
    const items: ProjectRecord[] = [];
    let exclusiveStartKey: Record<string, unknown> | undefined;

    do {
      const res = await this.doc.send(
        new ScanCommand({
          TableName: this.tableName,
          FilterExpression: 'item_type = :type AND owner_tenant_id = :tid',
          ExpressionAttributeValues: {
            ':type': 'project',
            ':tid': tenantId,
          },
          ExclusiveStartKey: exclusiveStartKey,
        }),
      );
      for (const raw of res.Items ?? []) {
        items.push(this.toProjectRecord(raw));
      }
      exclusiveStartKey = res.LastEvaluatedKey as
        | Record<string, unknown>
        | undefined;
    } while (exclusiveStartKey);

    items.sort((a, b) => a.created_at.localeCompare(b.created_at));
    return items;
  }

  async getProject(
    tenantId: string,
    projectId: string,
  ): Promise<ProjectRecord | undefined> {
    const res = await this.doc.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { tenant_id: projectPartitionKey(tenantId, projectId) },
      }),
    );
    if (
      !res.Item ||
      res.Item.item_type !== 'project' ||
      res.Item.owner_tenant_id !== tenantId
    ) {
      return undefined;
    }
    return this.toProjectRecord(res.Item);
  }

  async putProject(project: ProjectRecord): Promise<void> {
    await this.doc.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          tenant_id: projectPartitionKey(project.tenant_id, project.project_id),
          item_type: 'project',
          owner_tenant_id: project.tenant_id,
          project_id: project.project_id,
          name: project.name,
          slug: project.slug,
          description: project.description,
          default_machine_preset: project.default_machine_preset,
          default_agent: project.default_agent,
          ...(project.default_image_id
            ? { default_image_id: project.default_image_id }
            : {}),
          repos: project.repos,
          created_at: project.created_at,
          updated_at: project.updated_at,
        },
      }),
    );
  }

  async deleteProject(tenantId: string, projectId: string): Promise<boolean> {
    const existing = await this.getProject(tenantId, projectId);
    if (!existing) return false;
    await this.doc.send(
      new DeleteCommand({
        TableName: this.tableName,
        Key: { tenant_id: projectPartitionKey(tenantId, projectId) },
      }),
    );
    return true;
  }

  private toProjectRecord(item: Record<string, unknown>): ProjectRecord {
    return {
      project_id: String(item.project_id ?? ''),
      tenant_id: String(item.owner_tenant_id ?? ''),
      name: String(item.name ?? ''),
      slug: String(item.slug ?? ''),
      description:
        typeof item.description === 'string' ? item.description : undefined,
      default_machine_preset:
        (item.default_machine_preset as ProjectRecord['default_machine_preset']) ??
        'code-cpu',
      default_agent:
        (item.default_agent as ProjectRecord['default_agent']) ?? 'claude-code',
      ...(typeof item.default_image_id === 'string' &&
      item.default_image_id.trim().length > 0
        ? { default_image_id: item.default_image_id.trim() }
        : {}),
      repos: Array.isArray(item.repos)
        ? (item.repos as ProjectRepoMount[])
        : [],
      created_at: String(item.created_at ?? ''),
      updated_at: String(item.updated_at ?? ''),
    };
  }
}
