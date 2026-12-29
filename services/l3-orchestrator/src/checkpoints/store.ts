import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  ScanCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  DEFAULT_CHECKPOINT_MIN_INTERVAL_HOURS,
  DEFAULT_CHECKPOINT_TARGET_INTERVAL_HOURS,
  type CheckpointArtifactBinding,
  type CheckpointCadencePolicy,
  type ProjectCheckpointRecord,
} from './types.js';

export function checkpointPolicyPk(
  tenantId: string,
  projectId: string,
): string {
  return `CHECKPOINT_POLICY#${tenantId}#${projectId}`;
}

export function checkpointRecordPk(
  tenantId: string,
  projectId: string,
  checkpointId: string,
): string {
  return `CHECKPOINT#${tenantId}#${projectId}#${checkpointId}`;
}

export function stripTransientPreviewUrls(
  record: ProjectCheckpointRecord,
): ProjectCheckpointRecord {
  const copy = structuredClone(record);
  copy.artifacts = (copy.artifacts ?? []).map((art) => {
    const { preview_url: _ignored, ...rest } = art;
    return rest;
  });
  return copy;
}

export interface CheckpointStore {
  getPolicy(
    tenantId: string,
    projectId: string,
  ): Promise<CheckpointCadencePolicy | undefined>;
  putPolicy(policy: CheckpointCadencePolicy): Promise<void>;
  getCheckpoint(
    tenantId: string,
    projectId: string,
    checkpointId: string,
  ): Promise<ProjectCheckpointRecord | undefined>;
  listCheckpoints(
    tenantId: string,
    projectId: string,
  ): Promise<ProjectCheckpointRecord[]>;
  putCheckpoint(record: ProjectCheckpointRecord): Promise<void>;
  deleteCheckpoint(
    tenantId: string,
    projectId: string,
    checkpointId: string,
  ): Promise<boolean>;
}

export class InMemoryCheckpointStore implements CheckpointStore {
  private readonly policies = new Map<string, CheckpointCadencePolicy>();
  private readonly checkpoints = new Map<string, ProjectCheckpointRecord>();

  async getPolicy(
    tenantId: string,
    projectId: string,
  ): Promise<CheckpointCadencePolicy | undefined> {
    const found = this.policies.get(checkpointPolicyPk(tenantId, projectId));
    return found ? structuredClone(found) : undefined;
  }

  async putPolicy(policy: CheckpointCadencePolicy): Promise<void> {
    this.policies.set(
      checkpointPolicyPk(policy.tenant_id, policy.project_id),
      structuredClone(policy),
    );
  }

  async getCheckpoint(
    tenantId: string,
    projectId: string,
    checkpointId: string,
  ): Promise<ProjectCheckpointRecord | undefined> {
    const found = this.checkpoints.get(
      checkpointRecordPk(tenantId, projectId, checkpointId),
    );
    return found ? structuredClone(found) : undefined;
  }

  async listCheckpoints(
    tenantId: string,
    projectId: string,
  ): Promise<ProjectCheckpointRecord[]> {
    const out: ProjectCheckpointRecord[] = [];
    for (const rec of this.checkpoints.values()) {
      if (rec.tenant_id === tenantId && rec.project_id === projectId) {
        out.push(structuredClone(rec));
      }
    }
    out.sort((a, b) => b.created_at.localeCompare(a.created_at));
    return out;
  }

  async putCheckpoint(record: ProjectCheckpointRecord): Promise<void> {
    const clean = stripTransientPreviewUrls(record);
    this.checkpoints.set(
      checkpointRecordPk(
        clean.tenant_id,
        clean.project_id,
        clean.checkpoint_id,
      ),
      clean,
    );
  }

  async deleteCheckpoint(
    tenantId: string,
    projectId: string,
    checkpointId: string,
  ): Promise<boolean> {
    return this.checkpoints.delete(
      checkpointRecordPk(tenantId, projectId, checkpointId),
    );
  }
}

export interface DynamoCheckpointStoreConfig {
  /** Reuses existing exorig-tenants single-table schema (PK: `tenant_id`). */
  tableName: string;
  region: string;
  docClient?: Pick<DynamoDBDocumentClient, 'send'>;
}

export class DynamoCheckpointStore implements CheckpointStore {
  private readonly tableName: string;
  private readonly doc: Pick<DynamoDBDocumentClient, 'send'>;

  constructor(config: DynamoCheckpointStoreConfig) {
    this.tableName = config.tableName;
    this.doc =
      config.docClient ??
      DynamoDBDocumentClient.from(
        new DynamoDBClient({ region: config.region }),
        { marshallOptions: { removeUndefinedValues: true } },
      );
  }

  async getPolicy(
    tenantId: string,
    projectId: string,
  ): Promise<CheckpointCadencePolicy | undefined> {
    const res = await this.doc.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { tenant_id: checkpointPolicyPk(tenantId, projectId) },
      }),
    );
    if (!res.Item) return undefined;
    return this.toPolicy(res.Item);
  }

  async putPolicy(policy: CheckpointCadencePolicy): Promise<void> {
    await this.doc.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          ...policy,
          tenant_id: checkpointPolicyPk(policy.tenant_id, policy.project_id),
          owner_tenant_id: policy.tenant_id,
          item_type: 'checkpoint_policy',
        },
      }),
    );
  }

  async getCheckpoint(
    tenantId: string,
    projectId: string,
    checkpointId: string,
  ): Promise<ProjectCheckpointRecord | undefined> {
    const res = await this.doc.send(
      new GetCommand({
        TableName: this.tableName,
        Key: {
          tenant_id: checkpointRecordPk(tenantId, projectId, checkpointId),
        },
      }),
    );
    if (!res.Item) return undefined;
    return this.toCheckpoint(res.Item);
  }

  async listCheckpoints(
    tenantId: string,
    projectId: string,
  ): Promise<ProjectCheckpointRecord[]> {
    const items: ProjectCheckpointRecord[] = [];
    let exclusiveStartKey: Record<string, unknown> | undefined;
    do {
      const res = await this.doc.send(
        new ScanCommand({
          TableName: this.tableName,
          FilterExpression:
            'item_type = :type AND owner_tenant_id = :tid AND project_id = :pid',
          ExpressionAttributeValues: {
            ':type': 'project_checkpoint',
            ':tid': tenantId,
            ':pid': projectId,
          },
          ExclusiveStartKey: exclusiveStartKey,
        }),
      );
      for (const raw of res.Items ?? []) {
        items.push(this.toCheckpoint(raw));
      }
      exclusiveStartKey = res.LastEvaluatedKey as
        | Record<string, unknown>
        | undefined;
    } while (exclusiveStartKey);

    items.sort((a, b) => b.created_at.localeCompare(a.created_at));
    return items;
  }

  async putCheckpoint(record: ProjectCheckpointRecord): Promise<void> {
    const clean = stripTransientPreviewUrls(record);
    await this.doc.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          ...clean,
          tenant_id: checkpointRecordPk(
            clean.tenant_id,
            clean.project_id,
            clean.checkpoint_id,
          ),
          owner_tenant_id: clean.tenant_id,
          item_type: 'project_checkpoint',
        },
      }),
    );
  }

  async deleteCheckpoint(
    tenantId: string,
    projectId: string,
    checkpointId: string,
  ): Promise<boolean> {
    const res = await this.doc.send(
      new DeleteCommand({
        TableName: this.tableName,
        Key: {
          tenant_id: checkpointRecordPk(tenantId, projectId, checkpointId),
        },
        ReturnValues: 'ALL_OLD',
      }),
    );
    return Boolean(res.Attributes);
  }

  private toPolicy(raw: Record<string, unknown>): CheckpointCadencePolicy {
    return {
      tenant_id: String(raw.owner_tenant_id ?? ''),
      project_id: String(raw.project_id ?? ''),
      min_interval_hours:
        typeof raw.min_interval_hours === 'number' &&
        Number.isFinite(raw.min_interval_hours)
          ? raw.min_interval_hours
          : DEFAULT_CHECKPOINT_MIN_INTERVAL_HOURS,
      target_interval_hours:
        typeof raw.target_interval_hours === 'number' &&
        Number.isFinite(raw.target_interval_hours)
          ? raw.target_interval_hours
          : DEFAULT_CHECKPOINT_TARGET_INTERVAL_HOURS,
      updated_at: String(raw.updated_at ?? ''),
      ...(typeof raw.updated_by === 'string' && raw.updated_by
        ? { updated_by: raw.updated_by }
        : {}),
    };
  }

  private toCheckpoint(raw: Record<string, unknown>): ProjectCheckpointRecord {
    const rawRole = raw.created_by_role;
    const createdByRole: 'owner' | 'foreman' =
      rawRole === 'foreman' ? 'foreman' : 'owner';
    return {
      checkpoint_id: String(raw.checkpoint_id ?? ''),
      tenant_id: String(raw.owner_tenant_id ?? ''),
      project_id: String(raw.project_id ?? ''),
      title: String(raw.title ?? ''),
      ...(typeof raw.summary === 'string' && raw.summary
        ? { summary: raw.summary }
        : {}),
      explanation_md: String(raw.explanation_md ?? ''),
      ...(typeof raw.round === 'number' && Number.isFinite(raw.round)
        ? { round: raw.round }
        : {}),
      ...(typeof raw.round_id === 'number' || typeof raw.round_id === 'string'
        ? { round_id: raw.round_id }
        : {}),
      ...(typeof raw.branch === 'string' && raw.branch
        ? { branch: raw.branch }
        : {}),
      ...(Array.isArray(raw.commit_shas) && raw.commit_shas.length > 0
        ? { commit_shas: raw.commit_shas.map((s) => String(s)) }
        : {}),
      task_ids: Array.isArray(raw.task_ids)
        ? raw.task_ids.map((t) => String(t))
        : [],
      artifacts: Array.isArray(raw.artifacts)
        ? (structuredClone(raw.artifacts) as CheckpointArtifactBinding[])
        : [],
      ...(typeof raw.spend_usd === 'number' && Number.isFinite(raw.spend_usd)
        ? { spend_usd: raw.spend_usd }
        : {}),
      window_start_at: String(raw.window_start_at ?? raw.created_at ?? ''),
      window_end_at: String(raw.window_end_at ?? raw.created_at ?? ''),
      window_hours:
        typeof raw.window_hours === 'number' &&
        Number.isFinite(raw.window_hours)
          ? raw.window_hours
          : 0,
      created_by: String(raw.created_by ?? ''),
      created_by_role: createdByRole,
      author_id: String(raw.author_id ?? raw.created_by ?? ''),
      author_role: createdByRole,
      ...(raw.forced === true ? { forced: true } : {}),
      ...(typeof raw.promoted_showcase_post_id === 'string' &&
      raw.promoted_showcase_post_id
        ? {
            promoted_showcase_post_id: raw.promoted_showcase_post_id,
            showcase_post_id: raw.promoted_showcase_post_id,
          }
        : {}),
      ...(typeof raw.promoted_at === 'string' && raw.promoted_at
        ? { promoted_at: raw.promoted_at }
        : {}),
      created_at: String(raw.created_at ?? ''),
      updated_at: String(raw.updated_at ?? ''),
    };
  }
}

export const DynamoDbCheckpointStore = DynamoCheckpointStore;
