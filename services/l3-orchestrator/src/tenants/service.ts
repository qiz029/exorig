import crypto from 'node:crypto';
import { AuthError, type AuthClaims } from '../coordinator/auth.js';
import type { ByokVault } from './byok-store.js';
import type { IdentityAdmin } from './identity-admin.js';
import { InviteError, type TenantStore, type TenantUpdatePatch } from './tenant-store.js';
import {
  isByokProvider,
  type ByokKeyMetadata,
  type ByokProvider,
  type InviteRecord,
  type TenantRecord,
  type TenantRole,
  type UserProfileResponse,
} from './types.js';

export interface TenantServiceConfig {
  store: TenantStore;
  identityAdmin: IdentityAdmin;
  byokVault: ByokVault;
  /** Optional bootstrap admin email (EXORIG_BOOTSTRAP_ADMIN_EMAIL) for initial owner onboarding. */
  bootstrapAdminEmail?: string;
  defaultBudgetUsdMonthly?: number;
  defaultMaxConcurrentMachines?: number;
  defaultInviteTtlHours?: number;
}

export interface CreateInviteInput {
  budget_usd_monthly?: number;
  max_concurrent_machines?: number;
  expires_in_hours?: number;
  ttl_hours?: number;
  target_tenant_id?: string;
  role?: TenantRole;
}

export interface RedeemInviteInput {
  code: string;
  tenant_name?: string;
}

export interface RedeemInviteResult {
  tenant_id: string;
  tenant: TenantRecord;
  role: TenantRole;
  token_refresh_required: boolean;
}

function generateInviteCode(): string {
  const raw = crypto.randomBytes(8).toString('hex').toUpperCase();
  return `EXOR-${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
}

function generateTenantId(): string {
  return `tnt-${crypto.randomBytes(5).toString('hex')}`;
}

export class TenantService {
  private readonly store: TenantStore;
  private readonly identityAdmin: IdentityAdmin;
  private readonly byokVault: ByokVault;
  private readonly bootstrapAdminEmail?: string;
  private readonly defaultBudgetUsdMonthly: number;
  private readonly defaultMaxConcurrentMachines: number;
  private readonly defaultInviteTtlHours: number;

  constructor(config: TenantServiceConfig) {
    this.store = config.store;
    this.identityAdmin = config.identityAdmin;
    this.byokVault = config.byokVault;
    this.bootstrapAdminEmail = config.bootstrapAdminEmail
      ?.trim()
      .toLowerCase();
    this.defaultBudgetUsdMonthly = config.defaultBudgetUsdMonthly ?? 150;
    this.defaultMaxConcurrentMachines = config.defaultMaxConcurrentMachines ?? 4;
    this.defaultInviteTtlHours = config.defaultInviteTtlHours ?? 72;
  }

  isBootstrapAdmin(claims: AuthClaims): boolean {
    if (!this.bootstrapAdminEmail || !claims.email) {
      return false;
    }
    return claims.email.trim().toLowerCase() === this.bootstrapAdminEmail;
  }

  isAdmin(claims: AuthClaims): boolean {
    return claims.role === 'admin' || this.isBootstrapAdmin(claims);
  }

  async getMe(claims: AuthClaims): Promise<UserProfileResponse> {
    const admin = this.isAdmin(claims);
    const role = claims.role ?? (admin ? 'admin' : 'member');
    return {
      sub: claims.sub,
      email: claims.email,
      tenant_id: claims.tenantId,
      role,
      is_admin: admin,
      needs_onboarding: !claims.tenantId,
    };
  }

  async createInvite(
    claims: AuthClaims,
    input: CreateInviteInput = {},
  ): Promise<InviteRecord> {
    if (!this.isAdmin(claims)) {
      throw new AuthError('Admin role is required to create invite codes', 403);
    }

    const budget = input.budget_usd_monthly ?? this.defaultBudgetUsdMonthly;
    const maxMachines =
      input.max_concurrent_machines ?? this.defaultMaxConcurrentMachines;
    const ttlHours =
      input.expires_in_hours ?? input.ttl_hours ?? this.defaultInviteTtlHours;

    if (!Number.isFinite(budget) || budget <= 0 || budget > 100_000) {
      throw new InviteError('budget_usd_monthly must be between 1 and 100000', 400);
    }
    if (
      !Number.isInteger(maxMachines) ||
      maxMachines < 1 ||
      maxMachines > 100
    ) {
      throw new InviteError(
        'max_concurrent_machines must be an integer between 1 and 100',
        400,
      );
    }
    if (!Number.isFinite(ttlHours) || ttlHours <= 0 || ttlHours > 24 * 30) {
      throw new InviteError('ttl_hours must be between 1 and 720', 400);
    }

    // Non-bootstrap admins can only target their own tenant if specifying target_tenant_id
    if (
      input.target_tenant_id &&
      !this.isBootstrapAdmin(claims) &&
      input.target_tenant_id !== claims.tenantId
    ) {
      throw new AuthError(
        'Cannot create an invite targeting a different tenant',
        403,
      );
    }

    const role: TenantRole = input.role === 'admin' ? 'admin' : 'member';
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlHours * 3600_000);

    const invite: InviteRecord = {
      code: generateInviteCode(),
      created_by_sub: claims.sub,
      created_by_email: claims.email,
      target_tenant_id: input.target_tenant_id,
      role,
      budget_usd_monthly: budget,
      max_concurrent_machines: maxMachines,
      created_at: now.toISOString(),
      expires_at: expiresAt.toISOString(),
    };

    await this.store.createInvite(invite);
    return invite;
  }

  async redeemInvite(
    claims: AuthClaims,
    input: RedeemInviteInput,
  ): Promise<RedeemInviteResult> {
    if (claims.tenantId) {
      throw new InviteError(
        'Authenticated user already belongs to a tenant',
        409,
      );
    }

    const code = (input.code ?? '').trim().toUpperCase();
    if (!code) {
      throw new InviteError('Invite code is required', 400);
    }

    const preview = await this.store.getInvite(code);
    if (!preview) {
      throw new InviteError('Invalid invite code', 404);
    }

    const nowIso = new Date().toISOString();
    const assignedRole: TenantRole =
      preview.target_tenant_id !== undefined
        ? preview.role
        : this.isBootstrapAdmin(claims)
          ? 'admin'
          : preview.role === 'member'
            ? 'admin'
            : preview.role;

    const targetTenantId = preview.target_tenant_id ?? generateTenantId();

    // Atomically mark invite as redeemed first so concurrent redemptions cannot double-spend it.
    const consumed = await this.store.consumeInvite(
      code,
      claims.sub,
      targetTenantId,
      nowIso,
    );

    let tenant: TenantRecord;
    if (consumed.target_tenant_id) {
      const existing = await this.store.getTenant(consumed.target_tenant_id);
      if (!existing) {
        throw new InviteError(
          `Target tenant "${consumed.target_tenant_id}" not found`,
          404,
        );
      }
      tenant = existing;
    } else {
      tenant = {
        tenant_id: targetTenantId,
        name:
          input.tenant_name?.trim() ||
          (claims.email ? `${claims.email.split('@')[0]}-workspace` : targetTenantId),
        budget_usd_monthly: consumed.budget_usd_monthly,
        spent_usd_current_month: 0,
        max_concurrent_machines: consumed.max_concurrent_machines,
        status: 'active',
        owner_sub: claims.sub,
        owner_email: claims.email,
        created_at: nowIso,
        updated_at: nowIso,
      };
      await this.store.putTenant(tenant);
    }

    // Stamp Cognito custom:tenant_id & custom:role so refreshed JWTs carry tenant scope.
    await this.identityAdmin.assignTenantAttributes({
      username: claims.username ?? claims.sub,
      tenantId: tenant.tenant_id,
      role: assignedRole,
    });

    return {
      tenant_id: tenant.tenant_id,
      tenant,
      role: assignedRole,
      token_refresh_required: true,
    };
  }

  async getTenant(claims: AuthClaims): Promise<TenantRecord> {
    const tenantId = this.requireTenantId(claims);
    const tenant = await this.store.getTenant(tenantId);
    if (!tenant) {
      throw new InviteError(`Tenant "${tenantId}" not found`, 404);
    }
    return tenant;
  }

  async updateTenant(
    claims: AuthClaims,
    patch: TenantUpdatePatch,
  ): Promise<TenantRecord> {
    const tenantId = this.requireTenantId(claims);
    if (!this.isAdmin(claims)) {
      throw new AuthError('Admin role is required to update tenant settings', 403);
    }
    if (
      patch.budget_usd_monthly !== undefined &&
      (!Number.isFinite(patch.budget_usd_monthly) ||
        patch.budget_usd_monthly <= 0 ||
        patch.budget_usd_monthly > 100_000)
    ) {
      throw new InviteError('budget_usd_monthly must be between 1 and 100000', 400);
    }
    if (
      patch.max_concurrent_machines !== undefined &&
      (!Number.isInteger(patch.max_concurrent_machines) ||
        patch.max_concurrent_machines < 1 ||
        patch.max_concurrent_machines > 100)
    ) {
      throw new InviteError(
        'max_concurrent_machines must be an integer between 1 and 100',
        400,
      );
    }
    return this.store.updateTenant(tenantId, patch, new Date().toISOString());
  }

  async listByok(claims: AuthClaims): Promise<ByokKeyMetadata[]> {
    const tenantId = this.requireTenantId(claims);
    return this.byokVault.list(tenantId);
  }

  async setByok(
    claims: AuthClaims,
    providerRaw: string,
    apiKey: string,
  ): Promise<ByokKeyMetadata> {
    const tenantId = this.requireTenantId(claims);
    const provider = this.validateProvider(providerRaw);
    return this.byokVault.set(tenantId, provider, apiKey);
  }

  async deleteByok(claims: AuthClaims, providerRaw: string): Promise<void> {
    const tenantId = this.requireTenantId(claims);
    const provider = this.validateProvider(providerRaw);
    await this.byokVault.delete(tenantId, provider);
  }

  private requireTenantId(claims: AuthClaims): string {
    if (!claims.tenantId) {
      throw new AuthError(
        'Tenant onboarding required before accessing tenant resources',
        403,
      );
    }
    return claims.tenantId;
  }

  private validateProvider(providerRaw: string): ByokProvider {
    if (!isByokProvider(providerRaw)) {
      throw new InviteError(
        `Unsupported BYOK provider "${providerRaw}" (expected anthropic, openai, or google)`,
        400,
      );
    }
    return providerRaw;
  }
}
