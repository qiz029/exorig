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
} from './types.js';

const TENANT_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{1,63}$/;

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

function maskLast4(apiKey: string): string {
  const trimmed = apiKey.trim();
  if (trimmed.length <= 4) {
    return trimmed;
  }
  return trimmed.slice(-4);
}

interface StoredSecretPayload {
  apiKey: string;
  last4: string;
  updated_at: string;
}

export interface ByokVault {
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
    const last4 = maskLast4(trimmed);
    this.secrets.set(name, { apiKey: trimmed, last4, updated_at: now });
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
    return this.secrets.get(name)?.apiKey;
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
        // Strictly omit plaintext apiKey from metadata response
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
    const last4 = maskLast4(trimmed);
    const payload: StoredSecretPayload = {
      apiKey: trimmed,
      last4,
      updated_at: now,
    };
    const secretString = JSON.stringify(payload);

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
            Tags: [
              { Key: 'Project', Value: 'exorig' },
              { Key: 'TenantId', Value: tenantId },
              { Key: 'ByokProvider', Value: provider },
            ],
          }),
        );
      } else {
        throw err;
      }
    }

    return {
      provider,
      configured: true,
      last4,
      updated_at: now,
    };
  }

  async delete(tenantId: string, provider: ByokProvider): Promise<void> {
    const secretName = buildByokSecretName(tenantId, provider);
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

  async resolveForWorkerLaunch(
    tenantId: string,
    provider: ByokProvider,
  ): Promise<string | undefined> {
    const secretName = buildByokSecretName(tenantId, provider);
    const payload = await this.readPayload(secretName);
    return payload?.apiKey;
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
      if (!parsed.apiKey) return undefined;
      return {
        apiKey: parsed.apiKey,
        last4: parsed.last4 ?? maskLast4(parsed.apiKey),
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
