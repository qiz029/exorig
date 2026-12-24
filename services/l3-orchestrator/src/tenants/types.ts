export type TenantRole = 'admin' | 'member';

export type TenantMode = 'invite' | 'workos-org';

export interface UserMembershipRecord {
  sub: string;
  tenant_id: string;
  role: TenantRole;
  email?: string;
  created_at: string;
  updated_at: string;
}

export type ByokProvider = 'anthropic' | 'openai' | 'google';
export type CredentialProvider = ByokProvider;
export type CredentialAuthMode = 'api_key' | 'oauth_token' | 'auth_bundle';
export type CredentialStatus = 'active' | 'rate_limited' | 'expired';

export const BYOK_PROVIDERS: readonly ByokProvider[] = [
  'anthropic',
  'openai',
  'google',
] as const;

export const CREDENTIAL_AUTH_MODES: readonly CredentialAuthMode[] = [
  'api_key',
  'oauth_token',
  'auth_bundle',
] as const;

export const CREDENTIAL_STATUSES: readonly CredentialStatus[] = [
  'active',
  'rate_limited',
  'expired',
] as const;

export function isByokProvider(value: string): value is ByokProvider {
  return (BYOK_PROVIDERS as readonly string[]).includes(value);
}

export function isCredentialAuthMode(
  value: string,
): value is CredentialAuthMode {
  return (CREDENTIAL_AUTH_MODES as readonly string[]).includes(value);
}

export function isCredentialStatus(value: string): value is CredentialStatus {
  return (CREDENTIAL_STATUSES as readonly string[]).includes(value);
}

export interface CredentialProfileMetadata {
  credential_id: string;
  tenant_id: string;
  provider: CredentialProvider;
  label: string;
  auth_mode: CredentialAuthMode;
  is_default: boolean;
  last4?: string;
  status: CredentialStatus;
  rate_limited_until?: string;
  active_workers?: number;
  created_at: string;
  updated_at: string;
}

export interface CreateCredentialInput {
  provider: CredentialProvider;
  label: string;
  auth_mode: CredentialAuthMode;
  secret_value?: string;
  auth_bundle_json?: string;
  is_default?: boolean;
}

export interface UpdateCredentialInput {
  label?: string;
  is_default?: boolean;
  status?: CredentialStatus;
  secret_value?: string;
  auth_bundle_json?: string;
}

export interface TenantRecord {
  tenant_id: string;
  name: string;
  budget_usd_monthly: number;
  spent_usd_current_month: number;
  max_concurrent_machines: number;
  status: 'active' | 'suspended';
  owner_sub: string;
  owner_email?: string;
  created_at: string;
  updated_at: string;
}

export interface InviteRecord {
  code: string;
  created_by_sub: string;
  created_by_email?: string;
  /** Optional target tenant to join. If omitted, redeeming creates a new tenant. */
  target_tenant_id?: string;
  role: TenantRole;
  budget_usd_monthly: number;
  max_concurrent_machines: number;
  expires_at: string;
  created_at: string;
  redeemed_at?: string;
  redeemed_by_sub?: string;
  redeemed_tenant_id?: string;
}

export interface ByokKeyMetadata {
  provider: ByokProvider;
  configured: boolean;
  last4?: string;
  updated_at?: string;
}

export interface UserProfileResponse {
  sub: string;
  email?: string;
  tenant_id?: string;
  role: string;
  is_admin: boolean;
  needs_onboarding: boolean;
}
