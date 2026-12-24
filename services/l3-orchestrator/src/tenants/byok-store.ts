import crypto from 'node:crypto';
import {
  CreateSecretCommand,
  DeleteSecretCommand,
  GetSecretValueCommand,
  PutSecretValueCommand,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import {
  BYOK_PROVIDERS,
  isByokProvider,
  type ByokKeyMetadata,
  type ByokProvider,
  type CredentialAuthMode,
  type CredentialProvider,
} from './types.js';

const TENANT_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{1,63}$/;
const CREDENTIAL_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{1,63}$/;

export function buildByokSecretName(
  tenantId: string,
  provider: ByokProvider,
): string {
  if (!TENANT_ID_PATTERN.test(tenantId)) {
    throw new Error(`Invalid tenantId for BYOK secret path: "${tenantId}"`);
  }
  if (!isByokProvider(provider)) {
    throw new Error(`Unsupported BYOK provider: "${String(provider)}"`);
  }
  return `exorig/tenants/${tenantId}/llm/${provider}`;
}

export function buildCredentialSecretName(
  tenantId: string,
  provider: CredentialProvider,
  credentialId: string,
): string {
  if (!TENANT_ID_PATTERN.test(tenantId)) {
    throw new Error(`Invalid tenantId for credential secret path: "${tenantId}"`);
  }
  if (!isByokProvider(provider)) {
    throw new Error(`Unsupported credential provider: "${String(provider)}"`);
  }
  if (!CREDENTIAL_ID_PATTERN.test(credentialId)) {
    throw new Error(
      `Invalid credentialId for credential secret path: "${credentialId}"`,
    );
  }
  return `exorig/tenants/${tenantId}/llm/${provider}/${credentialId}`;
}

export function computeMaskedLast4(
  authMode: CredentialAuthMode,
  secretValue: string,
): string {
  const trimmed = secretValue.trim();
  if (authMode === 'auth_bundle') {
    // Use a 4-char SHA-256 fingerprint for JSON auth bundles so zero raw JSON/token bytes are exposed.
    return crypto
      .createHash('sha256')
      .update(trimmed, 'utf8')
      .digest('hex')
      .slice(-4);
  }
  if (trimmed.length <= 4) {
    return trimmed;
  }
  return trimmed.slice(-4);
}

interface StoredSecretPayload {
  auth_mode: CredentialAuthMode;
  apiKey?: string;
  secret_value: string;
  last4: string;
  updated_at: string;
}

export interface PutCredentialSecretInput {
  auth_mode: CredentialAuthMode;
  secret_value: string;
}

export interface PutCredentialSecretResult {
  last4: string;
  updated_at: string;
}

export interface ResolvedCredentialSecret {
  auth_mode: CredentialAuthMode;
  secret_value: string;
}

export interface ByokVault {
  // Legacy single-slot per-provider methods (kept for backwards compatibility)
  list(tenantId: string): Promise<ByokKeyMetadata[]>;
  set(
    tenantId: string,
    provider: ByokProvider,
    apiKey: string,
  ): Promise<ByokKeyMetadata>;
  delete(tenantId: string, provider: ByokProvider): Promise<void>;
  /**
   * Internal-only helper used when launching a tenant's worker container/EC2.
   * NEVER expose this result via HTTP/WebSocket Control Plane responses.
   */
  resolveForWorkerLaunch(
    tenantId: string,
    provider: ByokProvider,
  ): Promise<string | undefined>;

  // Multi-account credential pool methods (strictly under exorig/tenants/{tenant_id}/llm/{provider}/{credential_id})
  putCredentialSecret(
    tenantId: string,
    provider: CredentialProvider,
    credentialId: string,
    input: PutCredentialSecretInput,
  ): Promise<PutCredentialSecretResult>;
  deleteCredentialSecret(
    tenantId: string,
    provider: CredentialProvider,
    credentialId: string,
  ): Promise<void>;
  resolveCredentialForWorkerLaunch(
    tenantId: string,
    provider: CredentialProvider,
    credentialId: string,
  ): Promise<ResolvedCredentialSecret | undefined>;
}

export class InMemoryByokVault implements ByokVault {
  private readonly secrets = new Map<string, StoredSecretPayload>();

  async list(tenantId: string): Promise<ByokKeyMetadata[]> {
    return BYOK_PROVIDERS.map((provider) => {
      const key = buildByokSecretName(tenantId, provider);
      const stored = this.secrets.get(key);
      if (!stored) {
        return { provider, configured: false };
      }
      return {
        provider,
        configured: true,
        last4: stored.last4,
        updated_at: stored.updated_at,
      };
    });
  }

  async set(
    tenantId: string,
    provider: ByokProvider,
    apiKey: string,
  ): Promise<ByokKeyMetadata> {
    const trimmed = apiKey.trim();
    if (trimmed.length < 8) {
      throw new Error('API key must be at least 8 characters');
    }
    const name = buildByokSecretName(tenantId, provider);
    const now = new Date().toISOString();
    const last4 = computeMaskedLast4('api_key', trimmed);
    this.secrets.set(name, {
      auth_mode: 'api_key',
      apiKey: trimmed,
      secret_value: trimmed,
      last4,
      updated_at: now,
    });
    return {
      provider,
      configured: true,
      last4,
      updated_at: now,
    };
  }

  async delete(tenantId: string, provider: ByokProvider): Promise<void> {
    const name = buildByokSecretName(tenantId, provider);
    this.secrets.delete(name);
  }

  async resolveForWorkerLaunch(
    tenantId: string,
    provider: ByokProvider,
  ): Promise<string | undefined> {
    const name = buildByokSecretName(tenantId, provider);
    const stored = this.secrets.get(name);
    return stored?.secret_value ?? stored?.apiKey;
  }

  async putCredentialSecret(
    tenantId: string,
    provider: CredentialProvider,
    credentialId: string,
    input: PutCredentialSecretInput,
  ): Promise<PutCredentialSecretResult> {
    const trimmed = input.secret_value.trim();
    const name = buildCredentialSecretName(tenantId, provider, credentialId);
    const now = new Date().toISOString();
    const last4 = computeMaskedLast4(input.auth_mode, trimmed);
    this.secrets.set(name, {
      auth_mode: input.auth_mode,
      secret_value: trimmed,
      last4,
      updated_at: now,
    });
    return { last4, updated_at: now };
  }

  async deleteCredentialSecret(
    tenantId: string,
    provider: CredentialProvider,
    credentialId: string,
  ): Promise<void> {
    const name = buildCredentialSecretName(tenantId, provider, credentialId);
    this.secrets.delete(name);
  }

  async resolveCredentialForWorkerLaunch(
    tenantId: string,
    provider: CredentialProvider,
    credentialId: string,
  ): Promise<ResolvedCredentialSecret | undefined> {
    const name = buildCredentialSecretName(tenantId, provider, credentialId);
    const stored = this.secrets.get(name);
    if (!stored) return undefined;
    return {
      auth_mode: stored.auth_mode,
      secret_value: stored.secret_value,
    };
  }
}

export interface SecretsManagerByokVaultConfig {
  region: string;
  client?: Pick<SecretsManagerClient, 'send'>;
}

export class SecretsManagerByokVault implements ByokVault {
  private readonly client: Pick<SecretsManagerClient, 'send'>;

  constructor(config: SecretsManagerByokVaultConfig) {
    this.client =
      config.client ?? new SecretsManagerClient({ region: config.region });
  }

  async list(tenantId: string): Promise<ByokKeyMetadata[]> {
    const results: ByokKeyMetadata[] = [];
    for (const provider of BYOK_PROVIDERS) {
      const secretName = buildByokSecretName(tenantId, provider);
      const payload = await this.readPayload(secretName);
      if (!payload) {
        results.push({ provider, configured: false });
      } else {
        results.push({
          provider,
          configured: true,
          last4: payload.last4,
          updated_at: payload.updated_at,
        });
      }
    }
    return results;
  }

  async set(
    tenantId: string,
    provider: ByokProvider,
    apiKey: string,
  ): Promise<ByokKeyMetadata> {
    const trimmed = apiKey.trim();
    if (trimmed.length < 8) {
      throw new Error('API key must be at least 8 characters');
    }
    const secretName = buildByokSecretName(tenantId, provider);
    const now = new Date().toISOString();
    const last4 = computeMaskedLast4('api_key', trimmed);
    const payload: StoredSecretPayload = {
      auth_mode: 'api_key',
      apiKey: trimmed,
      secret_value: trimmed,
      last4,
      updated_at: now,
    };
    await this.upsertSecret(secretName, JSON.stringify(payload), [
      { Key: 'Project', Value: 'exorig' },
      { Key: 'TenantId', Value: tenantId },
      { Key: 'ByokProvider', Value: provider },
    ]);
    return {
      provider,
      configured: true,
      last4,
      updated_at: now,
    };
  }

  async delete(tenantId: string, provider: ByokProvider): Promise<void> {
    const secretName = buildByokSecretName(tenantId, provider);
    await this.deleteSecretIfExists(secretName);
  }

  async resolveForWorkerLaunch(
    tenantId: string,
    provider: ByokProvider,
  ): Promise<string | undefined> {
    const secretName = buildByokSecretName(tenantId, provider);
    const payload = await this.readPayload(secretName);
    return payload?.secret_value ?? payload?.apiKey;
  }

  async putCredentialSecret(
    tenantId: string,
    provider: CredentialProvider,
    credentialId: string,
    input: PutCredentialSecretInput,
  ): Promise<PutCredentialSecretResult> {
    const trimmed = input.secret_value.trim();
    const secretName = buildCredentialSecretName(
      tenantId,
      provider,
      credentialId,
    );
    const now = new Date().toISOString();
    const last4 = computeMaskedLast4(input.auth_mode, trimmed);
    const payload: StoredSecretPayload = {
      auth_mode: input.auth_mode,
      secret_value: trimmed,
      last4,
      updated_at: now,
    };
    await this.upsertSecret(secretName, JSON.stringify(payload), [
      { Key: 'Project', Value: 'exorig' },
      { Key: 'TenantId', Value: tenantId },
      { Key: 'ByokProvider', Value: provider },
      { Key: 'CredentialId', Value: credentialId },
    ]);
    return { last4, updated_at: now };
  }

  async deleteCredentialSecret(
    tenantId: string,
    provider: CredentialProvider,
    credentialId: string,
  ): Promise<void> {
    const secretName = buildCredentialSecretName(
      tenantId,
      provider,
      credentialId,
    );
    await this.deleteSecretIfExists(secretName);
  }

  async resolveCredentialForWorkerLaunch(
    tenantId: string,
    provider: CredentialProvider,
    credentialId: string,
  ): Promise<ResolvedCredentialSecret | undefined> {
    const secretName = buildCredentialSecretName(
      tenantId,
      provider,
      credentialId,
    );
    const payload = await this.readPayload(secretName);
    if (!payload) return undefined;
    return {
      auth_mode: payload.auth_mode,
      secret_value: payload.secret_value,
    };
  }

  private async upsertSecret(
    secretName: string,
    secretString: string,
    tags: Array<{ Key: string; Value: string }>,
  ): Promise<void> {
    try {
      await this.client.send(
        new PutSecretValueCommand({
          SecretId: secretName,
          SecretString: secretString,
        }),
      );
    } catch (err: unknown) {
      if ((err as { name?: string })?.name === 'ResourceNotFoundException') {
        await this.client.send(
          new CreateSecretCommand({
            Name: secretName,
            SecretString: secretString,
            Tags: tags,
          }),
        );
      } else {
        throw err;
      }
    }
  }

  private async deleteSecretIfExists(secretName: string): Promise<void> {
    try {
      await this.client.send(
        new DeleteSecretCommand({
          SecretId: secretName,
          ForceDeleteWithoutRecovery: true,
        }),
      );
    } catch (err: unknown) {
      if ((err as { name?: string })?.name === 'ResourceNotFoundException') {
        return;
      }
      throw err;
    }
  }

  private async readPayload(
    secretName: string,
  ): Promise<StoredSecretPayload | undefined> {
    try {
      const out = await this.client.send(
        new GetSecretValueCommand({ SecretId: secretName }),
      );
      if (!out.SecretString) return undefined;
      const parsed = JSON.parse(out.SecretString) as Partial<StoredSecretPayload>;
      const secretVal = parsed.secret_value ?? parsed.apiKey;
      if (!secretVal) return undefined;
      const authMode = parsed.auth_mode ?? 'api_key';
      return {
        auth_mode: authMode,
        apiKey: parsed.apiKey,
        secret_value: secretVal,
        last4: parsed.last4 ?? computeMaskedLast4(authMode, secretVal),
        updated_at: parsed.updated_at ?? new Date().toISOString(),
      };
    } catch (err: unknown) {
      const name = (err as { name?: string })?.name;
      if (
        name === 'ResourceNotFoundException' ||
        name === 'InvalidRequestException'
      ) {
        return undefined;
      }
      throw err;
    }
  }
}
