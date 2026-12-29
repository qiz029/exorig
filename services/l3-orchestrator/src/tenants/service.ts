import crypto from 'node:crypto';
import { AuthError, type AuthClaims } from '../coordinator/auth.js';
import type { AgentProfileId } from '../types.js';
import type { ByokVault } from './byok-store.js';
import { NoopIdentityAdmin, type IdentityAdmin } from './identity-admin.js';
import {
  InviteError,
  type TenantStore,
  type TenantUpdatePatch,
} from './tenant-store.js';
import {
  BYOK_PROVIDERS,
  isByokProvider,
  isCredentialAuthMode,
  isCredentialStatus,
  type ByokKeyMetadata,
  type ByokProvider,
  type CreateCredentialInput,
  type CredentialAuthMode,
  type CredentialProfileMetadata,
  type CredentialProvider,
  type InviteRecord,
  type TenantMode,
  type TenantRecord,
  type TenantRole,
  type UpdateCredentialInput,
  type UserProfileResponse,
} from './types.js';

export interface TenantServiceConfig {
  store: TenantStore;
  /** Optional IdP attribute admin (e.g. CognitoIdentityAdmin). Omit or use NoopIdentityAdmin for WorkOS/provider-agnostic invite mode. */
  identityAdmin?: IdentityAdmin;
  byokVault: ByokVault;
  /** Tenant resolution mode: 'invite' (default, uses JWT claim or USER#<sub> store) or 'workos-org' (maps WorkOS org_id directly). */
  tenantMode?: TenantMode;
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

export interface BootstrapWorkspaceInput {
  workspace_name?: string;
  name?: string;
  budget_usd_monthly?: number;
  max_concurrent_machines?: number;
}

export interface RedeemInviteResult {
  tenant_id: string;
  tenant: TenantRecord;
  role: TenantRole;
  token_refresh_required: boolean;
}

export interface SelectedWorkerCredential {
  credential_id: string;
  label: string;
  provider: CredentialProvider;
  auth_mode: CredentialAuthMode;
}

const AGENT_TO_PROVIDER: Record<AgentProfileId, CredentialProvider> = {
  'claude-code': 'anthropic',
  codex: 'openai',
  antigravity: 'google',
};

export function providerForAgentProfile(
  agent: AgentProfileId,
): CredentialProvider {
  return AGENT_TO_PROVIDER[agent];
}

function generateInviteCode(): string {
  const raw = crypto.randomBytes(8).toString('hex').toUpperCase();
  return `EXOR-${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
}

function generateTenantId(): string {
  return `tnt-${crypto.randomBytes(5).toString('hex')}`;
}

function generateCredentialId(): string {
  return `cred-${crypto.randomBytes(5).toString('hex')}`;
}

function validateCredentialSecret(
  authMode: CredentialAuthMode,
  secretValue?: string,
  authBundleJson?: string,
): string {
  if (authMode === 'auth_bundle') {
    const raw = (authBundleJson ?? secretValue ?? '').trim();
    if (raw.length === 0) {
      throw new InviteError(
        'auth_bundle_json is required when auth_mode is "auth_bundle"',
        400,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new InviteError('auth_bundle_json must be valid JSON', 400);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new InviteError('auth_bundle_json must be a JSON object', 400);
    }
    return raw;
  }

  const raw = (secretValue ?? '').trim();
  if (raw.length < 8) {
    throw new InviteError(
      `secret_value must be at least 8 characters for auth_mode "${authMode}"`,
      400,
    );
  }
  return raw;
}

const DEFAULT_CREDENTIAL_COOLDOWN_MS = 15 * 60_000;

export class TenantService {
  private readonly store: TenantStore;
  private readonly identityAdmin?: IdentityAdmin;
  private readonly byokVault: ByokVault;
  readonly tenantMode: TenantMode;
  private readonly bootstrapAdminEmail?: string;
  private readonly defaultBudgetUsdMonthly: number;
  private readonly defaultMaxConcurrentMachines: number;
  private readonly defaultInviteTtlHours: number;
  private readonly rateLimitedUntil = new Map<string, number>();

  constructor(config: TenantServiceConfig) {
    this.store = config.store;
    this.identityAdmin = config.identityAdmin;
    this.byokVault = config.byokVault;
    this.tenantMode = config.tenantMode ?? 'invite';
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

  async resolveClaims(claims: AuthClaims): Promise<AuthClaims> {
    if (this.tenantMode === 'workos-org') {
      const mappedTenantId = claims.tenantId ?? claims.orgId;
      if (mappedTenantId) {
        await this.ensureOrgTenantExists(mappedTenantId, claims);
        const role =
          claims.role ?? (this.isBootstrapAdmin(claims) ? 'admin' : 'member');
        return {
          ...claims,
          tenantId: mappedTenantId,
          role,
        };
      }
    }

    if (claims.tenantId) {
      return claims;
    }

    const membership = await this.store.getUserMembership(claims.sub);
    if (!membership) {
      return claims;
    }

    return {
      ...claims,
      tenantId: membership.tenant_id,
      role: claims.role ?? membership.role,
    };
  }

  async getMe(rawClaims: AuthClaims): Promise<UserProfileResponse> {
    const claims = await this.resolveClaims(rawClaims);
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
    rawClaims: AuthClaims,
    input: CreateInviteInput = {},
  ): Promise<InviteRecord> {
    const claims = await this.resolveClaims(rawClaims);
    if (!this.isAdmin(claims)) {
      throw new AuthError('Admin role is required to create invite codes', 403);
    }

    const budget = input.budget_usd_monthly ?? this.defaultBudgetUsdMonthly;
    const maxMachines =
      input.max_concurrent_machines ?? this.defaultMaxConcurrentMachines;
    const ttlHours =
      input.expires_in_hours ?? input.ttl_hours ?? this.defaultInviteTtlHours;

    if (!Number.isFinite(budget) || budget <= 0 || budget > 100_000) {
      throw new InviteError(
        'budget_usd_monthly must be between 1 and 100000',
        400,
      );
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

  async bootstrapWorkspace(
    rawClaims: AuthClaims,
    input: BootstrapWorkspaceInput = {},
  ): Promise<RedeemInviteResult> {
    const claims = await this.resolveClaims(rawClaims);
    if (!this.isBootstrapAdmin(claims)) {
      throw new AuthError(
        'Bootstrap admin privileges are required to bootstrap a workspace',
        403,
      );
    }
    if (claims.tenantId) {
      throw new InviteError(
        'Bootstrap admin already belongs to a workspace',
        409,
      );
    }

    const budget = input.budget_usd_monthly ?? this.defaultBudgetUsdMonthly;
    const maxMachines =
      input.max_concurrent_machines ?? this.defaultMaxConcurrentMachines;
    if (!Number.isFinite(budget) || budget <= 0 || budget > 100_000) {
      throw new InviteError(
        'budget_usd_monthly must be between 1 and 100000',
        400,
      );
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

    const nowIso = new Date().toISOString();
    const tenantId = generateTenantId();
    const workspaceName =
      (input.workspace_name ?? input.name)?.trim() ||
      (claims.email ? `${claims.email.split('@')[0]}-workspace` : tenantId);

    const tenant: TenantRecord = {
      tenant_id: tenantId,
      name: workspaceName,
      budget_usd_monthly: budget,
      spent_usd_current_month: 0,
      max_concurrent_machines: maxMachines,
      status: 'active',
      owner_sub: claims.sub,
      owner_email: claims.email,
      created_at: nowIso,
      updated_at: nowIso,
    };

    await this.store.putTenant(tenant);
    await this.store.putUserMembership({
      sub: claims.sub,
      tenant_id: tenantId,
      role: 'admin',
      email: claims.email,
      created_at: nowIso,
      updated_at: nowIso,
    });

    const usesIdpAttributeSync =
      Boolean(this.identityAdmin) &&
      !(this.identityAdmin instanceof NoopIdentityAdmin);
    if (usesIdpAttributeSync && this.identityAdmin) {
      await this.identityAdmin.assignTenantAttributes({
        username: claims.username ?? claims.sub,
        tenantId,
        role: 'admin',
      });
    }

    return {
      tenant_id: tenantId,
      tenant,
      role: 'admin',
      token_refresh_required: usesIdpAttributeSync,
    };
  }

  async redeemInvite(
    rawClaims: AuthClaims,
    input: RedeemInviteInput,
  ): Promise<RedeemInviteResult> {
    const claims = await this.resolveClaims(rawClaims);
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
          (claims.email
            ? `${claims.email.split('@')[0]}-workspace`
            : targetTenantId),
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

    await this.store.putUserMembership({
      sub: claims.sub,
      tenant_id: tenant.tenant_id,
      role: assignedRole,
      email: claims.email,
      created_at: nowIso,
      updated_at: nowIso,
    });

    const usesIdpAttributeSync =
      Boolean(this.identityAdmin) &&
      !(this.identityAdmin instanceof NoopIdentityAdmin);
    if (usesIdpAttributeSync && this.identityAdmin) {
      await this.identityAdmin.assignTenantAttributes({
        username: claims.username ?? claims.sub,
        tenantId: tenant.tenant_id,
        role: assignedRole,
      });
    }

    return {
      tenant_id: tenant.tenant_id,
      tenant,
      role: assignedRole,
      token_refresh_required: usesIdpAttributeSync,
    };
  }

  async getTenant(rawClaims: AuthClaims): Promise<TenantRecord> {
    const claims = await this.resolveClaims(rawClaims);
    const tenantId = this.requireTenantId(claims);
    const tenant = await this.store.getTenant(tenantId);
    if (!tenant) {
      throw new InviteError(`Tenant "${tenantId}" not found`, 404);
    }
    return tenant;
  }

  async updateTenant(
    rawClaims: AuthClaims,
    patch: TenantUpdatePatch,
  ): Promise<TenantRecord> {
    const claims = await this.resolveClaims(rawClaims);
    const tenantId = this.requireTenantId(claims);
    if (!this.isAdmin(claims)) {
      throw new AuthError(
        'Admin role is required to update tenant settings',
        403,
      );
    }
    if (
      patch.budget_usd_monthly !== undefined &&
      (!Number.isFinite(patch.budget_usd_monthly) ||
        patch.budget_usd_monthly <= 0 ||
        patch.budget_usd_monthly > 100_000)
    ) {
      throw new InviteError(
        'budget_usd_monthly must be between 1 and 100000',
        400,
      );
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

  async getTenantRecordById(tenantId: string): Promise<TenantRecord | undefined> {
    return this.store.getTenant(tenantId);
  }

  async listTenants(): Promise<TenantRecord[]> {
    if (!this.store.listTenants) return [];
    return this.store.listTenants();
  }

  /**
   * Atomically accrues real-time compute usage (e.g., Modal per-second billing)
   * onto `spent_usd_current_month` in `exorig-tenants` and returns the updated
   * tenant record so callers can enforce the 100% monthly budget hard-stop.
   */
  async recordUsageUsd(
    tenantId: string,
    deltaUsd: number,
  ): Promise<TenantRecord | undefined> {
    if (!Number.isFinite(deltaUsd) || deltaUsd <= 0) {
      return this.store.getTenant(tenantId);
    }
    return this.store.incrementTenantSpentUsd(
      tenantId,
      Number(deltaUsd.toFixed(6)),
      new Date().toISOString(),
    );
  }

  // --- Multi-Account Credential Pool ---

  async listCredentials(
    rawClaims: AuthClaims,
    providerRaw?: string,
    activeWorkerCounts?: ReadonlyMap<string, number>,
  ): Promise<CredentialProfileMetadata[]> {
    const claims = await this.resolveClaims(rawClaims);
    const tenantId = this.requireTenantId(claims);
    const provider =
      providerRaw && providerRaw.trim().length > 0
        ? this.validateProvider(providerRaw)
        : undefined;

    const list = await this.store.listCredentials(tenantId, provider);
    const nowMs = Date.now();
    const enriched = list.map((c) => {
      const cooldownIso = this.getActiveCooldownIso(c, nowMs);
      const copy: CredentialProfileMetadata = {
        ...c,
        active_workers: activeWorkerCounts?.get(c.credential_id) ?? 0,
      };
      if (cooldownIso) {
        copy.rate_limited_until = cooldownIso;
      } else {
        delete copy.rate_limited_until;
      }
      return copy;
    });

    enriched.sort((a, b) => {
      if (a.provider !== b.provider) {
        return a.provider.localeCompare(b.provider);
      }
      if (a.is_default !== b.is_default) {
        return a.is_default ? -1 : 1;
      }
      return a.created_at.localeCompare(b.created_at);
    });
    return enriched;
  }

  async createCredential(
    rawClaims: AuthClaims,
    input: CreateCredentialInput,
  ): Promise<CredentialProfileMetadata> {
    const claims = await this.resolveClaims(rawClaims);
    const tenantId = this.requireTenantId(claims);
    const provider = this.validateProvider(input.provider);

    const label = (input.label ?? '').trim();
    if (label.length < 1 || label.length > 64) {
      throw new InviteError(
        'Credential label must be between 1 and 64 characters',
        400,
      );
    }

    if (!isCredentialAuthMode(input.auth_mode)) {
      throw new InviteError(
        `Unsupported auth_mode "${String(input.auth_mode)}" (expected api_key, oauth_token, or auth_bundle)`,
        400,
      );
    }

    const validatedSecret = validateCredentialSecret(
      input.auth_mode,
      input.secret_value,
      input.auth_bundle_json,
    );

    const existingForProvider = await this.store.listCredentials(
      tenantId,
      provider,
    );
    const shouldBeDefault =
      input.is_default === true || existingForProvider.length === 0;

    const credentialId = generateCredentialId();
    const stored = await this.byokVault.putCredentialSecret(
      tenantId,
      provider,
      credentialId,
      {
        auth_mode: input.auth_mode,
        secret_value: validatedSecret,
      },
    );

    if (shouldBeDefault) {
      for (const sibling of existingForProvider) {
        if (sibling.is_default) {
          await this.store.putCredential({
            ...sibling,
            is_default: false,
            updated_at: stored.updated_at,
          });
        }
      }
    }

    const meta: CredentialProfileMetadata = {
      credential_id: credentialId,
      tenant_id: tenantId,
      provider,
      label,
      auth_mode: input.auth_mode,
      is_default: shouldBeDefault,
      last4: stored.last4,
      status: 'active',
      created_at: stored.updated_at,
      updated_at: stored.updated_at,
    };

    await this.store.putCredential(meta);
    return { ...meta, active_workers: 0 };
  }

  async updateCredential(
    rawClaims: AuthClaims,
    credentialId: string,
    patch: UpdateCredentialInput,
  ): Promise<CredentialProfileMetadata> {
    const claims = await this.resolveClaims(rawClaims);
    const tenantId = this.requireTenantId(claims);

    const existing = await this.store.getCredential(tenantId, credentialId);
    if (!existing) {
      throw new InviteError(`Credential "${credentialId}" not found`, 404);
    }

    const updated: CredentialProfileMetadata = { ...existing };
    const now = new Date().toISOString();

    if (patch.label !== undefined) {
      const label = patch.label.trim();
      if (label.length < 1 || label.length > 64) {
        throw new InviteError(
          'Credential label must be between 1 and 64 characters',
          400,
        );
      }
      updated.label = label;
    }

    if (patch.status !== undefined) {
      if (!isCredentialStatus(patch.status)) {
        throw new InviteError(
          `Unsupported credential status "${String(patch.status)}"`,
          400,
        );
      }
      updated.status = patch.status;
    }

    if (
      patch.secret_value !== undefined ||
      patch.auth_bundle_json !== undefined
    ) {
      const validatedSecret = validateCredentialSecret(
        updated.auth_mode,
        patch.secret_value,
        patch.auth_bundle_json,
      );
      const rotated = await this.byokVault.putCredentialSecret(
        tenantId,
        updated.provider,
        credentialId,
        {
          auth_mode: updated.auth_mode,
          secret_value: validatedSecret,
        },
      );
      updated.last4 = rotated.last4;
      updated.updated_at = rotated.updated_at;
    } else {
      updated.updated_at = now;
    }

    if (patch.is_default === true) {
      const siblings = await this.store.listCredentials(
        tenantId,
        updated.provider,
      );
      for (const s of siblings) {
        if (s.credential_id !== credentialId && s.is_default) {
          await this.store.putCredential({
            ...s,
            is_default: false,
            updated_at: updated.updated_at,
          });
        }
      }
      updated.is_default = true;
    } else if (patch.is_default === false) {
      updated.is_default = false;
    }

    await this.store.putCredential(updated);
    return updated;
  }

  async deleteCredential(
    rawClaims: AuthClaims,
    credentialId: string,
  ): Promise<void> {
    const claims = await this.resolveClaims(rawClaims);
    const tenantId = this.requireTenantId(claims);

    const existing = await this.store.getCredential(tenantId, credentialId);
    if (!existing) {
      throw new InviteError(`Credential "${credentialId}" not found`, 404);
    }

    await this.byokVault.deleteCredentialSecret(
      tenantId,
      existing.provider,
      credentialId,
    );
    await this.store.deleteCredential(tenantId, credentialId);

    // Promote next remaining credential for this provider to default if we deleted the default
    if (existing.is_default) {
      const remaining = await this.store.listCredentials(
        tenantId,
        existing.provider,
      );
      if (remaining.length > 0 && !remaining.some((c) => c.is_default)) {
        await this.store.putCredential({
          ...remaining[0],
          is_default: true,
          updated_at: new Date().toISOString(),
        });
      }
    }
  }

  /**
   * Marks a credential as temporarily rate-limited for `cooldownMs` (default 15m)
   * so automatic account selection & 429 failover skip it until cooldown expires.
   */
  async markCredentialRateLimited(
    tenantId: string,
    credentialId: string,
    cooldownMs = DEFAULT_CREDENTIAL_COOLDOWN_MS,
  ): Promise<string | undefined> {
    if (!credentialId || credentialId.trim().length === 0) return undefined;
    const effectiveCooldownMs =
      Number.isFinite(cooldownMs) && cooldownMs > 0
        ? cooldownMs
        : DEFAULT_CREDENTIAL_COOLDOWN_MS;
    const untilMs = Date.now() + effectiveCooldownMs;
    const untilIso = new Date(untilMs).toISOString();
    this.rateLimitedUntil.set(
      this.cooldownKey(tenantId, credentialId),
      untilMs,
    );

    const existing = await this.store.getCredential(tenantId, credentialId);
    if (existing) {
      await this.store.putCredential({
        ...existing,
        rate_limited_until: untilIso,
        updated_at: new Date().toISOString(),
      });
    }
    return untilIso;
  }

  /**
   * Selects a credential profile for launching or failing over a worker:
   * - Explicit credentialId: verifies it belongs to tenantId and matches the agent's provider.
   * - 'auto' (or omitted): picks the active, non-cooling-down credential for that provider
   *   (excluding `excludeCredentialIds`) with the FEWEST active workers, tie-breaking on is_default.
   */
  async selectCredentialForWorker(
    tenantId: string,
    agentProfile: AgentProfileId,
    requestedCredentialId: string | undefined,
    activeWorkerCounts: ReadonlyMap<string, number>,
    excludeCredentialIds?: readonly string[],
  ): Promise<SelectedWorkerCredential | undefined> {
    const expectedProvider = providerForAgentProfile(agentProfile);

    if (
      requestedCredentialId &&
      requestedCredentialId.trim().length > 0 &&
      requestedCredentialId.trim().toLowerCase() !== 'auto'
    ) {
      const cred = await this.store.getCredential(
        tenantId,
        requestedCredentialId.trim(),
      );
      if (!cred) {
        throw new InviteError(
          `Credential "${requestedCredentialId}" not found for this workspace`,
          404,
        );
      }
      if (cred.provider !== expectedProvider) {
        throw new InviteError(
          `Credential "${cred.credential_id}" belongs to provider "${cred.provider}", but agent "${agentProfile}" requires "${expectedProvider}"`,
          400,
        );
      }
      return {
        credential_id: cred.credential_id,
        label: cred.label,
        provider: cred.provider,
        auth_mode: cred.auth_mode,
      };
    }

    const excludeSet = new Set(excludeCredentialIds ?? []);
    const nowMs = Date.now();
    const candidates = (
      await this.store.listCredentials(tenantId, expectedProvider)
    ).filter(
      (c) =>
        c.status === 'active' &&
        !excludeSet.has(c.credential_id) &&
        !this.getActiveCooldownIso(c, nowMs),
    );

    if (candidates.length === 0) {
      return undefined;
    }

    candidates.sort((a, b) => {
      const countA = activeWorkerCounts.get(a.credential_id) ?? 0;
      const countB = activeWorkerCounts.get(b.credential_id) ?? 0;
      if (countA !== countB) {
        return countA - countB;
      }
      if (a.is_default !== b.is_default) {
        return a.is_default ? -1 : 1;
      }
      return a.created_at.localeCompare(b.created_at);
    });

    const chosen = candidates[0];
    return {
      credential_id: chosen.credential_id,
      label: chosen.label,
      provider: chosen.provider,
      auth_mode: chosen.auth_mode,
    };
  }

  private cooldownKey(tenantId: string, credentialId: string): string {
    return `${tenantId}::${credentialId}`;
  }

  private getActiveCooldownIso(
    cred: CredentialProfileMetadata,
    nowMs: number,
  ): string | undefined {
    const memUntil =
      this.rateLimitedUntil.get(
        this.cooldownKey(cred.tenant_id, cred.credential_id),
      ) ?? 0;
    const storedUntil = cred.rate_limited_until
      ? Date.parse(cred.rate_limited_until)
      : 0;
    const maxUntil = Math.max(
      Number.isFinite(memUntil) ? memUntil : 0,
      Number.isFinite(storedUntil) ? storedUntil : 0,
    );
    if (maxUntil > nowMs) {
      return new Date(maxUntil).toISOString();
    }
    return undefined;
  }

  /**
   * Internal-only helper used by CoordinatorEngine to materialize a tenant's
   * decrypted secret into an isolated worker sidecar over Bearer-authenticated HTTPS.
   * NEVER expose the returned secret_value on any Control Plane API response or log.
   */
  async resolveCredentialPayloadForWorker(
    tenantId: string,
    agentProfile: AgentProfileId,
    credentialId: string,
  ): Promise<
    | {
        provider: CredentialProvider;
        auth_mode: CredentialAuthMode;
        secret_value: string;
      }
    | undefined
  > {
    const expectedProvider = providerForAgentProfile(agentProfile);
    const cred = await this.store.getCredential(tenantId, credentialId);
    if (!cred || cred.provider !== expectedProvider) {
      return undefined;
    }
    const resolved = await this.byokVault.resolveCredentialForWorkerLaunch(
      tenantId,
      cred.provider,
      cred.credential_id,
    );
    if (!resolved) {
      return undefined;
    }
    return {
      provider: cred.provider,
      auth_mode: resolved.auth_mode,
      secret_value: resolved.secret_value,
    };
  }

  // --- Backwards-Compatible Single-Slot BYOK Endpoints (mapped to default credential) ---

  async listByok(rawClaims: AuthClaims): Promise<ByokKeyMetadata[]> {
    const claims = await this.resolveClaims(rawClaims);
    const tenantId = this.requireTenantId(claims);
    const poolCreds = await this.store.listCredentials(tenantId);
    const legacy = await this.byokVault.list(tenantId);
    const legacyByProvider = new Map(legacy.map((l) => [l.provider, l]));

    return BYOK_PROVIDERS.map((provider) => {
      const matching = poolCreds.filter((c) => c.provider === provider);
      const preferred =
        matching.find((c) => c.is_default) ?? matching[0] ?? undefined;
      if (preferred) {
        return {
          provider,
          configured: true,
          last4: preferred.last4,
          updated_at: preferred.updated_at,
        };
      }
      const leg = legacyByProvider.get(provider);
      return leg ?? { provider, configured: false };
    });
  }

  async setByok(
    rawClaims: AuthClaims,
    providerRaw: string,
    apiKey: string,
  ): Promise<ByokKeyMetadata> {
    const claims = await this.resolveClaims(rawClaims);
    const tenantId = this.requireTenantId(claims);
    const provider = this.validateProvider(providerRaw);

    // Map cleanly onto that provider's default api_key credential profile in the pool
    const existing = await this.store.listCredentials(tenantId, provider);
    const existingDefaultApiKey = existing.find(
      (c) => c.is_default && c.auth_mode === 'api_key',
    );

    if (existingDefaultApiKey) {
      const rotated = await this.updateCredential(
        claims,
        existingDefaultApiKey.credential_id,
        { secret_value: apiKey },
      );
      return {
        provider,
        configured: true,
        last4: rotated.last4,
        updated_at: rotated.updated_at,
      };
    }

    const created = await this.createCredential(claims, {
      provider,
      label: `${provider} Default API Key`,
      auth_mode: 'api_key',
      secret_value: apiKey,
      is_default: true,
    });
    return {
      provider,
      configured: true,
      last4: created.last4,
      updated_at: created.updated_at,
    };
  }

  async deleteByok(rawClaims: AuthClaims, providerRaw: string): Promise<void> {
    const claims = await this.resolveClaims(rawClaims);
    const tenantId = this.requireTenantId(claims);
    const provider = this.validateProvider(providerRaw);

    const existing = await this.store.listCredentials(tenantId, provider);
    const target = existing.find((c) => c.is_default) ?? existing[0];
    if (target) {
      await this.deleteCredential(claims, target.credential_id);
    }
    await this.byokVault.delete(tenantId, provider);
  }

  private async ensureOrgTenantExists(
    orgTenantId: string,
    claims: AuthClaims,
  ): Promise<TenantRecord> {
    const existing = await this.store.getTenant(orgTenantId);
    if (existing) {
      return existing;
    }
    const nowIso = new Date().toISOString();
    const record: TenantRecord = {
      tenant_id: orgTenantId,
      name: `org-${orgTenantId}`,
      budget_usd_monthly: this.defaultBudgetUsdMonthly,
      spent_usd_current_month: 0,
      max_concurrent_machines: this.defaultMaxConcurrentMachines,
      status: 'active',
      owner_sub: claims.sub,
      owner_email: claims.email,
      created_at: nowIso,
      updated_at: nowIso,
    };
    await this.store.putTenant(record);
    return record;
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
