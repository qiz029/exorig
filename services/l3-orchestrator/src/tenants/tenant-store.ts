import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import type {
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
  putTenant(tenant: TenantRecord): Promise<void>;
  updateTenant(
    tenantId: string,
    patch: TenantUpdatePatch,
    updatedAt: string,
  ): Promise<TenantRecord>;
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

  async getTenant(tenantId: string): Promise<TenantRecord | undefined> {
    const t = this.tenants.get(tenantId);
    return t ? structuredClone(t) : undefined;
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
