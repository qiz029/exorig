import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  ScanCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  ShowcaseError,
  type AgentPublishMode,
  type ProjectShowcaseRecord,
  type ShowcaseMediaItem,
  type ShowcasePost,
  type ShowcaseDesignState,
  type ShowcaseReleaseItem,
  type TenantShowcaseProfile,
} from './types.js';

function stripTransientMediaUrls(
  record: ProjectShowcaseRecord,
): ProjectShowcaseRecord {
  const copy = structuredClone(record);
  copy.media = (copy.media ?? []).map((m) => {
    const { url: _ignored, ...rest } = m;
    return rest;
  });
  return copy;
}

export function showcaseProfilePk(tenantId: string): string {
  return `SHOWCASE_SITE#${tenantId}`;
}

export function showcaseHandlePk(handle: string): string {
  return `SHOWCASE_HANDLE#${handle.toLowerCase()}`;
}

export function showcaseProjectPk(tenantId: string, projectId: string): string {
  return `SHOWCASE_PROJ#${tenantId}#${projectId}`;
}

// null requires creation. Existing profiles must match the snapshot read by the caller.
type ProfileSnapshot = Pick<
  TenantShowcaseProfile,
  'handle' | 'updated_at'
> | null;

function profileConflict() {
  return new ShowcaseError(
    'Showcase profile changed. Refresh before saving.',
    409,
    'design_conflict',
  );
}

export interface ShowcaseStore {
  getProfile(tenantId: string): Promise<TenantShowcaseProfile | undefined>;
  putProfile(
    profile: TenantShowcaseProfile,
    previous?: ProfileSnapshot,
  ): Promise<void>;
  getTenantIdByHandle(handle: string): Promise<string | undefined>;
  /** Atomically claims a handle for tenantId; throws 409 handle_taken if already claimed by another tenant. */
  claimHandle(handle: string, tenantId: string): Promise<void>;
  releaseHandle(handle: string, tenantId: string): Promise<void>;
  getProjectShowcase(
    tenantId: string,
    projectId: string,
  ): Promise<ProjectShowcaseRecord | undefined>;
  listProjectShowcases(tenantId: string): Promise<ProjectShowcaseRecord[]>;
  putProjectShowcase(record: ProjectShowcaseRecord): Promise<void>;
  incrementReleaseDownloadCount(
    tenantId: string,
    projectId: string,
    releaseId: string,
  ): Promise<number>;
}

export class InMemoryShowcaseStore implements ShowcaseStore {
  private readonly profiles = new Map<string, TenantShowcaseProfile>();
  private readonly handles = new Map<string, string>();
  private readonly projects = new Map<string, ProjectShowcaseRecord>();

  async getProfile(
    tenantId: string,
  ): Promise<TenantShowcaseProfile | undefined> {
    const found = this.profiles.get(tenantId);
    return found ? structuredClone(found) : undefined;
  }

  async putProfile(
    profile: TenantShowcaseProfile,
    previous?: ProfileSnapshot,
  ): Promise<void> {
    const current = this.profiles.get(profile.tenant_id);
    if (
      previous === null
        ? current
        : previous && current?.updated_at !== previous.updated_at
    ) {
      throw profileConflict();
    }
    if (previous !== undefined && previous?.handle !== profile.handle) {
      const owner = this.handles.get(profile.handle);
      if (owner && owner !== profile.tenant_id)
        throw new ShowcaseError(
          'Handle "' + profile.handle + '" is already taken',
          409,
          'handle_taken',
        );
      this.handles.set(profile.handle, profile.tenant_id);
      if (previous && this.handles.get(previous.handle) === profile.tenant_id)
        this.handles.delete(previous.handle);
    }
    this.profiles.set(profile.tenant_id, structuredClone(profile));
  }

  async getTenantIdByHandle(handle: string): Promise<string | undefined> {
    return this.handles.get(handle.trim().toLowerCase());
  }

  async claimHandle(handle: string, tenantId: string): Promise<void> {
    const normalized = handle.trim().toLowerCase();
    const existing = this.handles.get(normalized);
    if (existing && existing !== tenantId) {
      throw new ShowcaseError(
        `Handle "${normalized}" is already taken`,
        409,
        'handle_taken',
      );
    }
    this.handles.set(normalized, tenantId);
  }

  async releaseHandle(handle: string, tenantId: string): Promise<void> {
    const normalized = handle.trim().toLowerCase();
    if (this.handles.get(normalized) === tenantId) {
      this.handles.delete(normalized);
    }
  }

  async getProjectShowcase(
    tenantId: string,
    projectId: string,
  ): Promise<ProjectShowcaseRecord | undefined> {
    const found = this.projects.get(showcaseProjectPk(tenantId, projectId));
    return found ? structuredClone(found) : undefined;
  }

  async listProjectShowcases(
    tenantId: string,
  ): Promise<ProjectShowcaseRecord[]> {
    const out: ProjectShowcaseRecord[] = [];
    for (const rec of this.projects.values()) {
      if (rec.tenant_id === tenantId) {
        out.push(structuredClone(rec));
      }
    }
    out.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    return out;
  }

  async putProjectShowcase(record: ProjectShowcaseRecord): Promise<void> {
    this.projects.set(
      showcaseProjectPk(record.tenant_id, record.project_id),
      stripTransientMediaUrls(record),
    );
  }

  async incrementReleaseDownloadCount(
    tenantId: string,
    projectId: string,
    releaseId: string,
  ): Promise<number> {
    const key = showcaseProjectPk(tenantId, projectId);
    const rec = this.projects.get(key);
    if (!rec) return 0;
    const rel = rec.releases.find((r) => r.release_id === releaseId);
    if (!rel) return 0;
    rel.download_count = (rel.download_count ?? 0) + 1;
    rec.updated_at = new Date().toISOString();
    return rel.download_count;
  }
}

export interface DynamoDbShowcaseStoreConfig {
  /** Reuses existing exorig-tenants table (single PK `tenant_id`). */
  tableName: string;
  region: string;
  docClient?: Pick<DynamoDBDocumentClient, 'send'>;
}

export class DynamoDbShowcaseStore implements ShowcaseStore {
  private readonly tableName: string;
  private readonly doc: Pick<DynamoDBDocumentClient, 'send'>;

  constructor(config: DynamoDbShowcaseStoreConfig) {
    this.tableName = config.tableName;
    this.doc =
      config.docClient ??
      DynamoDBDocumentClient.from(
        new DynamoDBClient({ region: config.region }),
        { marshallOptions: { removeUndefinedValues: true } },
      );
  }

  async getProfile(
    tenantId: string,
  ): Promise<TenantShowcaseProfile | undefined> {
    const res = await this.doc.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { tenant_id: showcaseProfilePk(tenantId) },
        ConsistentRead: true,
      }),
    );
    if (!res.Item) return undefined;
    return this.toProfile(res.Item);
  }

  async putProfile(
    profile: TenantShowcaseProfile,
    previous?: ProfileSnapshot,
  ): Promise<void> {
    const put = {
      TableName: this.tableName,
      Item: {
        ...profile,
        tenant_id: showcaseProfilePk(profile.tenant_id),
        owner_tenant_id: profile.tenant_id,
        item_type: 'showcase_profile',
      },
      ...(previous === null
        ? { ConditionExpression: 'attribute_not_exists(tenant_id)' }
        : previous
          ? {
              ConditionExpression: 'updated_at = :previous',
              ExpressionAttributeValues: { ':previous': previous.updated_at },
            }
          : {}),
    };

    try {
      if (previous === undefined || previous?.handle === profile.handle) {
        await this.doc.send(new PutCommand(put));
        return;
      }
      // Claim, save and release in a single transaction. A conflicting draft save
      // must never reserve a new handle or invalidate the current site address.
      await this.doc.send(
        new TransactWriteCommand({
          TransactItems: [
            { Put: put },
            { Put: this.handleClaim(profile.handle, profile.tenant_id) },
            ...(previous
              ? [
                  {
                    Delete: {
                      TableName: this.tableName,
                      Key: { tenant_id: showcaseHandlePk(previous.handle) },
                      ConditionExpression:
                        'attribute_not_exists(tenant_id) OR owner_tenant_id = :owner',
                      ExpressionAttributeValues: {
                        ':owner': profile.tenant_id,
                      },
                    },
                  },
                ]
              : []),
          ],
        }),
      );
    } catch (error) {
      const e = error as {
        name?: string;
        CancellationReasons?: { Code?: string }[];
      };
      if (e?.name === 'ConditionalCheckFailedException')
        throw profileConflict();
      if (e?.name === 'TransactionCanceledException') {
        const reasons = e.CancellationReasons ?? [];
        if (
          reasons[0]?.Code === 'ConditionalCheckFailed' ||
          reasons.some((r) => r.Code === 'TransactionConflict')
        )
          throw profileConflict();
        if (reasons[1]?.Code === 'ConditionalCheckFailed')
          throw new ShowcaseError(
            'Handle "' + profile.handle + '" is already taken',
            409,
            'handle_taken',
          );
      }
      throw error;
    }
  }

  private handleClaim(normalized: string, tenantId: string) {
    return {
      TableName: this.tableName,
      Item: {
        tenant_id: showcaseHandlePk(normalized),
        owner_tenant_id: tenantId,
        handle: normalized,
        item_type: 'showcase_handle',
        claimed_at: new Date().toISOString(),
      },
      ConditionExpression:
        'attribute_not_exists(tenant_id) OR owner_tenant_id = :tid',
      ExpressionAttributeValues: { ':tid': tenantId },
    };
  }

  async getTenantIdByHandle(handle: string): Promise<string | undefined> {
    const res = await this.doc.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { tenant_id: showcaseHandlePk(handle) },
        ConsistentRead: true,
      }),
    );
    if (!res.Item) return undefined;
    const tid = res.Item.owner_tenant_id;
    return typeof tid === 'string' && tid.length > 0 ? tid : undefined;
  }

  async claimHandle(handle: string, tenantId: string): Promise<void> {
    const normalized = handle.trim().toLowerCase();
    try {
      await this.doc.send(
        new PutCommand(this.handleClaim(normalized, tenantId)),
      );
    } catch (err) {
      const name =
        err && typeof err === 'object'
          ? String((err as { name?: string }).name ?? '')
          : '';
      if (name === 'ConditionalCheckFailedException') {
        throw new ShowcaseError(
          `Handle "${normalized}" is already taken`,
          409,
          'handle_taken',
        );
      }
      throw err;
    }
  }

  async releaseHandle(handle: string, tenantId: string): Promise<void> {
    const normalized = handle.trim().toLowerCase();
    try {
      await this.doc.send(
        new DeleteCommand({
          TableName: this.tableName,
          Key: { tenant_id: showcaseHandlePk(normalized) },
          ConditionExpression: 'owner_tenant_id = :tid',
          ExpressionAttributeValues: { ':tid': tenantId },
        }),
      );
    } catch (err) {
      const name =
        err && typeof err === 'object'
          ? String((err as { name?: string }).name ?? '')
          : '';
      if (name !== 'ConditionalCheckFailedException') {
        throw err;
      }
    }
  }

  async getProjectShowcase(
    tenantId: string,
    projectId: string,
  ): Promise<ProjectShowcaseRecord | undefined> {
    const res = await this.doc.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { tenant_id: showcaseProjectPk(tenantId, projectId) },
        ConsistentRead: true,
      }),
    );
    if (!res.Item) return undefined;
    return this.toProjectShowcase(res.Item);
  }

  async listProjectShowcases(
    tenantId: string,
  ): Promise<ProjectShowcaseRecord[]> {
    const items: ProjectShowcaseRecord[] = [];
    let exclusiveStartKey: Record<string, unknown> | undefined;
    do {
      const res = await this.doc.send(
        new ScanCommand({
          TableName: this.tableName,
          // Publication checks must see a completed withdrawal before signing a new URL.
          ConsistentRead: true,
          FilterExpression: 'item_type = :type AND owner_tenant_id = :tid',
          ExpressionAttributeValues: {
            ':type': 'showcase_project',
            ':tid': tenantId,
          },
          ExclusiveStartKey: exclusiveStartKey,
        }),
      );
      for (const raw of res.Items ?? []) {
        items.push(this.toProjectShowcase(raw));
      }
      exclusiveStartKey = res.LastEvaluatedKey as
        Record<string, unknown> | undefined;
    } while (exclusiveStartKey);

    items.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    return items;
  }

  async putProjectShowcase(record: ProjectShowcaseRecord): Promise<void> {
    const clean = stripTransientMediaUrls(record);
    await this.doc.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          ...clean,
          tenant_id: showcaseProjectPk(clean.tenant_id, clean.project_id),
          owner_tenant_id: clean.tenant_id,
          item_type: 'showcase_project',
        },
      }),
    );
  }

  async incrementReleaseDownloadCount(
    tenantId: string,
    projectId: string,
    releaseId: string,
  ): Promise<number> {
    const existing = await this.getProjectShowcase(tenantId, projectId);
    if (!existing) return 0;
    const rel = existing.releases.find((r) => r.release_id === releaseId);
    if (!rel) return 0;
    rel.download_count = (rel.download_count ?? 0) + 1;
    existing.updated_at = new Date().toISOString();
    await this.putProjectShowcase(existing);
    return rel.download_count;
  }

  private toProfile(raw: Record<string, unknown>): TenantShowcaseProfile {
    return {
      tenant_id: String(raw.owner_tenant_id ?? ''),
      handle: String(raw.handle ?? ''),
      ...(raw.design_state && typeof raw.design_state === 'object'
        ? { design_state: raw.design_state as ShowcaseDesignState }
        : {}),
      display_name: String(raw.display_name ?? ''),
      ...(typeof raw.bio === 'string' && raw.bio ? { bio: raw.bio } : {}),
      ...(typeof raw.avatar_url === 'string' && raw.avatar_url
        ? { avatar_url: raw.avatar_url }
        : {}),
      ...(typeof raw.avatar_s3_key === 'string' && raw.avatar_s3_key
        ? { avatar_s3_key: raw.avatar_s3_key }
        : {}),
      ...(typeof raw.banner_url === 'string' && raw.banner_url
        ? { banner_url: raw.banner_url }
        : {}),
      ...(typeof raw.banner_s3_key === 'string' && raw.banner_s3_key
        ? { banner_s3_key: raw.banner_s3_key }
        : {}),
      ...(typeof raw.website_url === 'string' && raw.website_url
        ? { website_url: raw.website_url }
        : {}),
      ...(typeof raw.accent_color === 'string' && raw.accent_color
        ? { accent_color: raw.accent_color }
        : {}),
      created_at: String(raw.created_at ?? ''),
      updated_at: String(raw.updated_at ?? ''),
    };
  }

  private toProjectShowcase(
    raw: Record<string, unknown>,
  ): ProjectShowcaseRecord {
    const mode = raw.agent_publish_mode;
    const validMode: AgentPublishMode | undefined =
      mode === 'disabled' || mode === 'draft_only' || mode === 'publish'
        ? mode
        : undefined;
    return {
      tenant_id: String(raw.owner_tenant_id ?? ''),
      project_id: String(raw.project_id ?? ''),
      slug: String(raw.slug ?? ''),
      published: Boolean(raw.published),
      ...(validMode ? { agent_publish_mode: validMode } : {}),
      title: String(raw.title ?? ''),
      ...(typeof raw.tagline === 'string' && raw.tagline
        ? { tagline: raw.tagline }
        : {}),
      ...(typeof raw.description_markdown === 'string' &&
      raw.description_markdown
        ? { description_markdown: raw.description_markdown }
        : {}),
      tags: Array.isArray(raw.tags) ? raw.tags.map((t) => String(t)) : [],
      ...(typeof raw.cover_media_id === 'string' && raw.cover_media_id
        ? { cover_media_id: raw.cover_media_id }
        : {}),
      media: Array.isArray(raw.media)
        ? (structuredClone(raw.media) as ShowcaseMediaItem[])
        : [],
      releases: Array.isArray(raw.releases)
        ? (structuredClone(raw.releases) as ShowcaseReleaseItem[])
        : [],
      posts: Array.isArray(raw.posts)
        ? (structuredClone(raw.posts) as ShowcasePost[])
        : [],
      ...(typeof raw.published_at === 'string' && raw.published_at
        ? { published_at: raw.published_at }
        : {}),
      created_at: String(raw.created_at ?? ''),
      updated_at: String(raw.updated_at ?? ''),
    };
  }
}
