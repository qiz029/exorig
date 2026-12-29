import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  ScanCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import type {
  GitHubAccountType,
  GitHubInstallationRecord,
  GitHubRepositorySelection,
} from '../github/types.js';
import type {
  CredentialAuthMode,
  CredentialProfileMetadata,
  CredentialProvider,
  CredentialStatus,
  InviteRecord,
  TenantRecord,
  TenantRole,
  UserMembershipRecord,
} from './types.js';

export interface TenantUpdatePatch {
  name?: string;
  budget_usd_monthly?: number;
  max_concurrent_machines?: number;
}

export interface TenantStore {
  getTenant(tenantId: string): Promise<TenantRecord | undefined>;
  listTenants?(): Promise<TenantRecord[]>;
  putTenant(tenant: TenantRecord): Promise<void>;
  updateTenant(
    tenantId: string,
    patch: TenantUpdatePatch,
    updatedAt: string,
  ): Promise<TenantRecord>;
  incrementTenantSpentUsd(
    tenantId: string,
    deltaUsd: number,
    updatedAt: string,
  ): Promise<TenantRecord | undefined>;
  createInvite(invite: InviteRecord): Promise<void>;
  getInvite(code: string): Promise<InviteRecord | undefined>;
  /**
   * Atomically marks an unredeemed, unexpired invite as redeemed.
   * Throws an error if the invite does not exist, is expired, or was already used.
   */
  consumeInvite(
    code: string,
    redeemedBySub: string,
    redeemedTenantId: string,
    nowIso: string,
  ): Promise<InviteRecord>;
  getUserMembership(sub: string): Promise<UserMembershipRecord | undefined>;
  putUserMembership(membership: UserMembershipRecord): Promise<void>;
  listCredentials(
    tenantId: string,
    provider?: CredentialProvider,
  ): Promise<CredentialProfileMetadata[]>;
  getCredential(
    tenantId: string,
    credentialId: string,
  ): Promise<CredentialProfileMetadata | undefined>;
  putCredential(credential: CredentialProfileMetadata): Promise<void>;
  deleteCredential(tenantId: string, credentialId: string): Promise<boolean>;
  listGitHubInstallations(tenantId: string): Promise<GitHubInstallationRecord[]>;
  getGitHubInstallation(
    tenantId: string,
    installationId: number,
  ): Promise<GitHubInstallationRecord | undefined>;
  putGitHubInstallation(record: GitHubInstallationRecord): Promise<void>;
  deleteGitHubInstallation(
    tenantId: string,
    installationId: number,
  ): Promise<boolean>;
}

export class InviteError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'InviteError';
    this.statusCode = statusCode;
  }
}

export class InMemoryTenantStore implements TenantStore {
  private readonly tenants = new Map<string, TenantRecord>();
  private readonly invites = new Map<string, InviteRecord>();
  private readonly memberships = new Map<string, UserMembershipRecord>();
  private readonly credentials = new Map<string, CredentialProfileMetadata>();
  private readonly githubInstallations = new Map<
    string,
    GitHubInstallationRecord
  >();

  private credKey(tenantId: string, credentialId: string): string {
    return `${tenantId}::${credentialId}`;
  }

  private ghInstKey(tenantId: string, installationId: number): string {
    return `${tenantId}::${installationId}`;
  }

  async getTenant(tenantId: string): Promise<TenantRecord | undefined> {
    const t = this.tenants.get(tenantId);
    return t ? structuredClone(t) : undefined;
  }

  async listTenants(): Promise<TenantRecord[]> {
    return Array.from(this.tenants.values()).map((t) => structuredClone(t));
  }

  async putTenant(tenant: TenantRecord): Promise<void> {
    this.tenants.set(tenant.tenant_id, structuredClone(tenant));
  }

  async updateTenant(
    tenantId: string,
    patch: TenantUpdatePatch,
    updatedAt: string,
  ): Promise<TenantRecord> {
    const existing = this.tenants.get(tenantId);
    if (!existing) {
      throw new InviteError(`Tenant "${tenantId}" not found`, 404);
    }
    const updated: TenantRecord = {
      ...existing,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.budget_usd_monthly !== undefined
        ? { budget_usd_monthly: patch.budget_usd_monthly }
        : {}),
      ...(patch.max_concurrent_machines !== undefined
        ? { max_concurrent_machines: patch.max_concurrent_machines }
        : {}),
      updated_at: updatedAt,
    };
    this.tenants.set(tenantId, structuredClone(updated));
    return structuredClone(updated);
  }

  async incrementTenantSpentUsd(
    tenantId: string,
    deltaUsd: number,
    updatedAt: string,
  ): Promise<TenantRecord | undefined> {
    const existing = this.tenants.get(tenantId);
    if (!existing) return undefined;
    const nextSpent = Number(
      ((existing.spent_usd_current_month ?? 0) + deltaUsd).toFixed(6),
    );
    const updated: TenantRecord = {
      ...existing,
      spent_usd_current_month: nextSpent,
      updated_at: updatedAt,
    };
    this.tenants.set(tenantId, structuredClone(updated));
    return structuredClone(updated);
  }

  async createInvite(invite: InviteRecord): Promise<void> {
    if (this.invites.has(invite.code)) {
      throw new InviteError('Invite code collision; retry', 409);
    }
    this.invites.set(invite.code, structuredClone(invite));
  }

  async getInvite(code: string): Promise<InviteRecord | undefined> {
    const inv = this.invites.get(code);
    return inv ? structuredClone(inv) : undefined;
  }

  async consumeInvite(
    code: string,
    redeemedBySub: string,
    redeemedTenantId: string,
    nowIso: string,
  ): Promise<InviteRecord> {
    const inv = this.invites.get(code);
    if (!inv) {
      throw new InviteError('Invalid invite code', 404);
    }
    if (inv.redeemed_at) {
      throw new InviteError('Invite code has already been redeemed', 409);
    }
    if (Date.parse(inv.expires_at) <= Date.parse(nowIso)) {
      throw new InviteError('Invite code has expired', 410);
    }
    const consumed: InviteRecord = {
      ...inv,
      redeemed_at: nowIso,
      redeemed_by_sub: redeemedBySub,
      redeemed_tenant_id: redeemedTenantId,
    };
    this.invites.set(code, structuredClone(consumed));
    return structuredClone(consumed);
  }

  async getUserMembership(
    sub: string,
  ): Promise<UserMembershipRecord | undefined> {
    const rec = this.memberships.get(sub);
    return rec ? structuredClone(rec) : undefined;
  }

  async putUserMembership(membership: UserMembershipRecord): Promise<void> {
    this.memberships.set(membership.sub, structuredClone(membership));
  }

  async listCredentials(
    tenantId: string,
    provider?: CredentialProvider,
  ): Promise<CredentialProfileMetadata[]> {
    const items: CredentialProfileMetadata[] = [];
    for (const c of this.credentials.values()) {
      if (c.tenant_id !== tenantId) continue;
      if (provider && c.provider !== provider) continue;
      items.push(structuredClone(c));
    }
    items.sort((a, b) => a.created_at.localeCompare(b.created_at));
    return items;
  }

  async getCredential(
    tenantId: string,
    credentialId: string,
  ): Promise<CredentialProfileMetadata | undefined> {
    const found = this.credentials.get(this.credKey(tenantId, credentialId));
    return found ? structuredClone(found) : undefined;
  }

  async putCredential(credential: CredentialProfileMetadata): Promise<void> {
    this.credentials.set(
      this.credKey(credential.tenant_id, credential.credential_id),
      structuredClone(credential),
    );
  }

  async deleteCredential(
    tenantId: string,
    credentialId: string,
  ): Promise<boolean> {
    return this.credentials.delete(this.credKey(tenantId, credentialId));
  }

  async listGitHubInstallations(
    tenantId: string,
  ): Promise<GitHubInstallationRecord[]> {
    const out: GitHubInstallationRecord[] = [];
    for (const rec of this.githubInstallations.values()) {
      if (rec.tenant_id === tenantId) {
        out.push(structuredClone(rec));
      }
    }
    out.sort((a, b) => a.installed_at.localeCompare(b.installed_at));
    return out;
  }

  async getGitHubInstallation(
    tenantId: string,
    installationId: number,
  ): Promise<GitHubInstallationRecord | undefined> {
    const found = this.githubInstallations.get(
      this.ghInstKey(tenantId, installationId),
    );
    return found ? structuredClone(found) : undefined;
  }

  async putGitHubInstallation(record: GitHubInstallationRecord): Promise<void> {
    this.githubInstallations.set(
      this.ghInstKey(record.tenant_id, record.installation_id),
      structuredClone(record),
    );
  }

  async deleteGitHubInstallation(
    tenantId: string,
    installationId: number,
  ): Promise<boolean> {
    return this.githubInstallations.delete(
      this.ghInstKey(tenantId, installationId),
    );
  }
}

export interface DynamoDbTenantStoreConfig {
  tableName: string;
  region: string;
  docClient?: Pick<DynamoDBDocumentClient, 'send'>;
}

function invitePartitionKey(code: string): string {
  return `INVITE#${code}`;
}

function userMembershipPartitionKey(sub: string): string {
  return `USER#${sub}`;
}

export function credentialPartitionKey(
  tenantId: string,
  credentialId: string,
): string {
  return `CRED#${tenantId}#${credentialId}`;
}

export function githubInstallationPartitionKey(
  tenantId: string,
  installationId: number,
): string {
  return `GHINST#${tenantId}#${installationId}`;
}

export class DynamoDbTenantStore implements TenantStore {
  private readonly tableName: string;
  private readonly doc: Pick<DynamoDBDocumentClient, 'send'>;

  constructor(config: DynamoDbTenantStoreConfig) {
    this.tableName = config.tableName;
    this.doc =
      config.docClient ??
      DynamoDBDocumentClient.from(new DynamoDBClient({ region: config.region }));
  }

  async getTenant(tenantId: string): Promise<TenantRecord | undefined> {
    const res = await this.doc.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { tenant_id: tenantId },
      }),
    );
    if (
      !res.Item ||
      (res.Item.item_type !== undefined && res.Item.item_type !== 'tenant')
    ) {
      return undefined;
    }
    return res.Item as TenantRecord;
  }

  async listTenants(): Promise<TenantRecord[]> {
    const out: TenantRecord[] = [];
    let exclusiveStartKey: Record<string, unknown> | undefined;
    do {
      const res = await this.doc.send(
        new ScanCommand({
          TableName: this.tableName,
          FilterExpression:
            'attribute_not_exists(item_type) OR item_type = :tenantType',
          ExpressionAttributeValues: {
            ':tenantType': 'tenant',
          },
          ExclusiveStartKey: exclusiveStartKey,
        }),
      );
      for (const raw of res.Items ?? []) {
        const tid = String(raw.tenant_id ?? '');
        if (!tid || tid.includes('#')) continue;
        out.push(raw as TenantRecord);
      }
      exclusiveStartKey = res.LastEvaluatedKey as
        | Record<string, unknown>
        | undefined;
    } while (exclusiveStartKey);
    return out;
  }

  async putTenant(tenant: TenantRecord): Promise<void> {
    await this.doc.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          ...tenant,
          item_type: 'tenant',
        },
      }),
    );
  }

  async updateTenant(
    tenantId: string,
    patch: TenantUpdatePatch,
    updatedAt: string,
  ): Promise<TenantRecord> {
    const exprParts: string[] = ['updated_at = :updated_at'];
    const exprNames: Record<string, string> = {};
    const exprValues: Record<string, unknown> = { ':updated_at': updatedAt };

    if (patch.name !== undefined) {
      exprNames['#name'] = 'name';
      exprParts.push('#name = :name');
      exprValues[':name'] = patch.name;
    }
    if (patch.budget_usd_monthly !== undefined) {
      exprParts.push('budget_usd_monthly = :budget');
      exprValues[':budget'] = patch.budget_usd_monthly;
    }
    if (patch.max_concurrent_machines !== undefined) {
      exprParts.push('max_concurrent_machines = :max_machines');
      exprValues[':max_machines'] = patch.max_concurrent_machines;
    }

    try {
      const res = await this.doc.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { tenant_id: tenantId },
          ConditionExpression: 'attribute_exists(tenant_id)',
          UpdateExpression: `SET ${exprParts.join(', ')}`,
          ExpressionAttributeNames:
            Object.keys(exprNames).length > 0 ? exprNames : undefined,
          ExpressionAttributeValues: exprValues,
          ReturnValues: 'ALL_NEW',
        }),
      );
      return res.Attributes as TenantRecord;
    } catch (err: unknown) {
      if ((err as { name?: string })?.name === 'ConditionalCheckFailedException') {
        throw new InviteError(`Tenant "${tenantId}" not found`, 404);
      }
      throw err;
    }
  }

  async incrementTenantSpentUsd(
    tenantId: string,
    deltaUsd: number,
    updatedAt: string,
  ): Promise<TenantRecord | undefined> {
    try {
      const res = await this.doc.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { tenant_id: tenantId },
          ConditionExpression: 'attribute_exists(tenant_id)',
          UpdateExpression:
            'SET spent_usd_current_month = if_not_exists(spent_usd_current_month, :zero) + :delta, updated_at = :now',
          ExpressionAttributeValues: {
            ':zero': 0,
            ':delta': deltaUsd,
            ':now': updatedAt,
          },
          ReturnValues: 'ALL_NEW',
        }),
      );
      return res.Attributes as TenantRecord | undefined;
    } catch (err: unknown) {
      if ((err as { name?: string })?.name === 'ConditionalCheckFailedException') {
        return undefined;
      }
      throw err;
    }
  }

  async createInvite(invite: InviteRecord): Promise<void> {
    try {
      await this.doc.send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            tenant_id: invitePartitionKey(invite.code),
            item_type: 'invite',
            ...invite,
          },
          ConditionExpression: 'attribute_not_exists(tenant_id)',
        }),
      );
    } catch (err: unknown) {
      if ((err as { name?: string })?.name === 'ConditionalCheckFailedException') {
        throw new InviteError('Invite code collision; retry', 409);
      }
      throw err;
    }
  }

  async getInvite(code: string): Promise<InviteRecord | undefined> {
    const res = await this.doc.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { tenant_id: invitePartitionKey(code) },
      }),
    );
    if (!res.Item) return undefined;
    return this.toInviteRecord(res.Item);
  }

  async consumeInvite(
    code: string,
    redeemedBySub: string,
    redeemedTenantId: string,
    nowIso: string,
  ): Promise<InviteRecord> {
    const existing = await this.getInvite(code);
    if (!existing) {
      throw new InviteError('Invalid invite code', 404);
    }
    if (existing.redeemed_at) {
      throw new InviteError('Invite code has already been redeemed', 409);
    }
    if (Date.parse(existing.expires_at) <= Date.parse(nowIso)) {
      throw new InviteError('Invite code has expired', 410);
    }

    try {
      const res = await this.doc.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { tenant_id: invitePartitionKey(code) },
          ConditionExpression:
            'attribute_exists(tenant_id) AND attribute_not_exists(redeemed_at)',
          UpdateExpression:
            'SET redeemed_at = :now, redeemed_by_sub = :sub, redeemed_tenant_id = :tid',
          ExpressionAttributeValues: {
            ':now': nowIso,
            ':sub': redeemedBySub,
            ':tid': redeemedTenantId,
          },
          ReturnValues: 'ALL_NEW',
        }),
      );
      return this.toInviteRecord(res.Attributes ?? {});
    } catch (err: unknown) {
      if ((err as { name?: string })?.name === 'ConditionalCheckFailedException') {
        throw new InviteError('Invite code has already been redeemed', 409);
      }
      throw err;
    }
  }

  async getUserMembership(
    sub: string,
  ): Promise<UserMembershipRecord | undefined> {
    const res = await this.doc.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { tenant_id: userMembershipPartitionKey(sub) },
      }),
    );
    if (!res.Item || res.Item.item_type !== 'user_membership') {
      return undefined;
    }
    return this.toUserMembershipRecord(res.Item);
  }

  async putUserMembership(membership: UserMembershipRecord): Promise<void> {
    await this.doc.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          tenant_id: userMembershipPartitionKey(membership.sub),
          item_type: 'user_membership',
          sub: membership.sub,
          member_tenant_id: membership.tenant_id,
          role: membership.role,
          email: membership.email,
          created_at: membership.created_at,
          updated_at: membership.updated_at,
        },
      }),
    );
  }

  async listCredentials(
    tenantId: string,
    provider?: CredentialProvider,
  ): Promise<CredentialProfileMetadata[]> {
    const items: CredentialProfileMetadata[] = [];
    let exclusiveStartKey: Record<string, unknown> | undefined;

    do {
      const exprValues: Record<string, unknown> = {
        ':type': 'credential',
        ':tid': tenantId,
      };
      let filterExpr = 'item_type = :type AND owner_tenant_id = :tid';
      if (provider) {
        filterExpr += ' AND provider = :prov';
        exprValues[':prov'] = provider;
      }

      const res = await this.doc.send(
        new ScanCommand({
          TableName: this.tableName,
          FilterExpression: filterExpr,
          ExpressionAttributeValues: exprValues,
          ExclusiveStartKey: exclusiveStartKey,
        }),
      );
      for (const raw of res.Items ?? []) {
        items.push(this.toCredentialRecord(raw));
      }
      exclusiveStartKey = res.LastEvaluatedKey as
        | Record<string, unknown>
        | undefined;
    } while (exclusiveStartKey);

    items.sort((a, b) => a.created_at.localeCompare(b.created_at));
    return items;
  }

  async getCredential(
    tenantId: string,
    credentialId: string,
  ): Promise<CredentialProfileMetadata | undefined> {
    const res = await this.doc.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { tenant_id: credentialPartitionKey(tenantId, credentialId) },
      }),
    );
    if (
      !res.Item ||
      res.Item.item_type !== 'credential' ||
      res.Item.owner_tenant_id !== tenantId
    ) {
      return undefined;
    }
    return this.toCredentialRecord(res.Item);
  }

  async putCredential(credential: CredentialProfileMetadata): Promise<void> {
    await this.doc.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          tenant_id: credentialPartitionKey(
            credential.tenant_id,
            credential.credential_id,
          ),
          item_type: 'credential',
          owner_tenant_id: credential.tenant_id,
          credential_id: credential.credential_id,
          provider: credential.provider,
          label: credential.label,
          auth_mode: credential.auth_mode,
          is_default: credential.is_default,
          last4: credential.last4,
          status: credential.status,
          ...(credential.rate_limited_until
            ? { rate_limited_until: credential.rate_limited_until }
            : {}),
          created_at: credential.created_at,
          updated_at: credential.updated_at,
        },
      }),
    );
  }

  async deleteCredential(
    tenantId: string,
    credentialId: string,
  ): Promise<boolean> {
    const existing = await this.getCredential(tenantId, credentialId);
    if (!existing) return false;
    await this.doc.send(
      new DeleteCommand({
        TableName: this.tableName,
        Key: { tenant_id: credentialPartitionKey(tenantId, credentialId) },
      }),
    );
    return true;
  }

  async listGitHubInstallations(
    tenantId: string,
  ): Promise<GitHubInstallationRecord[]> {
    const items: GitHubInstallationRecord[] = [];
    let exclusiveStartKey: Record<string, unknown> | undefined;

    do {
      const res = await this.doc.send(
        new ScanCommand({
          TableName: this.tableName,
          FilterExpression: 'item_type = :type AND owner_tenant_id = :tid',
          ExpressionAttributeValues: {
            ':type': 'github_installation',
            ':tid': tenantId,
          },
          ExclusiveStartKey: exclusiveStartKey,
        }),
      );
      for (const raw of res.Items ?? []) {
        items.push(this.toGitHubInstallationRecord(raw));
      }
      exclusiveStartKey = res.LastEvaluatedKey as
        | Record<string, unknown>
        | undefined;
    } while (exclusiveStartKey);

    items.sort((a, b) => a.installed_at.localeCompare(b.installed_at));
    return items;
  }

  async getGitHubInstallation(
    tenantId: string,
    installationId: number,
  ): Promise<GitHubInstallationRecord | undefined> {
    const res = await this.doc.send(
      new GetCommand({
        TableName: this.tableName,
        Key: {
          tenant_id: githubInstallationPartitionKey(tenantId, installationId),
        },
      }),
    );
    if (
      !res.Item ||
      res.Item.item_type !== 'github_installation' ||
      res.Item.owner_tenant_id !== tenantId
    ) {
      return undefined;
    }
    return this.toGitHubInstallationRecord(res.Item);
  }

  async putGitHubInstallation(record: GitHubInstallationRecord): Promise<void> {
    await this.doc.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          tenant_id: githubInstallationPartitionKey(
            record.tenant_id,
            record.installation_id,
          ),
          item_type: 'github_installation',
          owner_tenant_id: record.tenant_id,
          installation_id: record.installation_id,
          account_login: record.account_login,
          account_type: record.account_type,
          repository_selection: record.repository_selection,
          installed_at: record.installed_at,
          updated_at: record.updated_at,
        },
      }),
    );
  }

  async deleteGitHubInstallation(
    tenantId: string,
    installationId: number,
  ): Promise<boolean> {
    const existing = await this.getGitHubInstallation(tenantId, installationId);
    if (!existing) return false;
    await this.doc.send(
      new DeleteCommand({
        TableName: this.tableName,
        Key: {
          tenant_id: githubInstallationPartitionKey(tenantId, installationId),
        },
      }),
    );
    return true;
  }

  private toGitHubInstallationRecord(
    item: Record<string, unknown>,
  ): GitHubInstallationRecord {
    const accountType: GitHubAccountType =
      item.account_type === 'Organization' ? 'Organization' : 'User';
    const repoSelection: GitHubRepositorySelection =
      item.repository_selection === 'all' ? 'all' : 'selected';
    return {
      installation_id: Number(item.installation_id ?? 0),
      tenant_id: String(item.owner_tenant_id ?? ''),
      account_login: String(item.account_login ?? ''),
      account_type: accountType,
      repository_selection: repoSelection,
      installed_at: String(item.installed_at ?? ''),
      updated_at: String(item.updated_at ?? ''),
    };
  }

  private toCredentialRecord(
    item: Record<string, unknown>,
  ): CredentialProfileMetadata {
    return {
      credential_id: String(item.credential_id ?? ''),
      tenant_id: String(item.owner_tenant_id ?? ''),
      provider: String(item.provider ?? 'anthropic') as CredentialProvider,
      label: String(item.label ?? ''),
      auth_mode: String(item.auth_mode ?? 'api_key') as CredentialAuthMode,
      is_default: Boolean(item.is_default),
      last4: typeof item.last4 === 'string' ? item.last4 : undefined,
      status: String(item.status ?? 'active') as CredentialStatus,
      ...(typeof item.rate_limited_until === 'string' &&
      item.rate_limited_until.length > 0
        ? { rate_limited_until: item.rate_limited_until }
        : {}),
      created_at: String(item.created_at ?? ''),
      updated_at: String(item.updated_at ?? ''),
    };
  }

  private toUserMembershipRecord(
    item: Record<string, unknown>,
  ): UserMembershipRecord {
    const role: TenantRole = item.role === 'admin' ? 'admin' : 'member';
    return {
      sub: String(item.sub ?? ''),
      tenant_id: String(item.member_tenant_id ?? ''),
      role,
      email: typeof item.email === 'string' ? item.email : undefined,
      created_at: String(item.created_at ?? ''),
      updated_at: String(item.updated_at ?? ''),
    };
  }

  private toInviteRecord(item: Record<string, unknown>): InviteRecord {
    return {
      code: String(item.code ?? ''),
      created_by_sub: String(item.created_by_sub ?? ''),
      created_by_email:
        typeof item.created_by_email === 'string'
          ? item.created_by_email
          : undefined,
      target_tenant_id:
        typeof item.target_tenant_id === 'string'
          ? item.target_tenant_id
          : undefined,
      role: (item.role === 'admin' ? 'admin' : 'member') as TenantRole,
      budget_usd_monthly: Number(item.budget_usd_monthly ?? 0),
      max_concurrent_machines: Number(item.max_concurrent_machines ?? 0),
      expires_at: String(item.expires_at ?? ''),
      created_at: String(item.created_at ?? ''),
      redeemed_at:
        typeof item.redeemed_at === 'string' ? item.redeemed_at : undefined,
      redeemed_by_sub:
        typeof item.redeemed_by_sub === 'string'
          ? item.redeemed_by_sub
          : undefined,
      redeemed_tenant_id:
        typeof item.redeemed_tenant_id === 'string'
          ? item.redeemed_tenant_id
          : undefined,
    };
  }
}
