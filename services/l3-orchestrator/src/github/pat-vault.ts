import {
  CreateSecretCommand,
  DeleteSecretCommand,
  GetSecretValueCommand,
  PutSecretValueCommand,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import { GitHubError } from './types.js';

const TENANT_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{1,63}$/;

export function buildGitHubPatSecretName(tenantId: string): string {
  if (!TENANT_ID_PATTERN.test(tenantId)) {
    throw new GitHubError(
      `Invalid tenantId for GitHub PAT secret path: "${tenantId}"`,
      400,
    );
  }
  return `exorig/tenants/${tenantId}/git/github`;
}

export interface GitHubPatMetadata {
  configured: boolean;
  last4?: string;
  updated_at?: string;
}

interface StoredPatPayload {
  token: string;
  last4: string;
  updated_at: string;
}

function maskPatLast4(token: string): string {
  const trimmed = token.trim();
  if (trimmed.length <= 4) return trimmed;
  return trimmed.slice(-4);
}

export interface GitHubPatVault {
  getMetadata(tenantId: string): Promise<GitHubPatMetadata>;
  setPat(tenantId: string, token: string): Promise<GitHubPatMetadata>;
  deletePat(tenantId: string): Promise<void>;
  /** Internal-only helper for transient git operations. NEVER return on HTTP API. */
  resolveForGitOperation(tenantId: string): Promise<string | undefined>;
}

export class InMemoryGitHubPatVault implements GitHubPatVault {
  private readonly secrets = new Map<string, StoredPatPayload>();

  async getMetadata(tenantId: string): Promise<GitHubPatMetadata> {
    const key = buildGitHubPatSecretName(tenantId);
    const stored = this.secrets.get(key);
    if (!stored) return { configured: false };
    return {
      configured: true,
      last4: stored.last4,
      updated_at: stored.updated_at,
    };
  }

  async setPat(tenantId: string, token: string): Promise<GitHubPatMetadata> {
    const trimmed = (token ?? '').trim();
    if (trimmed.length < 10) {
      throw new GitHubError('GitHub PAT must be at least 10 characters', 400);
    }
    const key = buildGitHubPatSecretName(tenantId);
    const now = new Date().toISOString();
    const last4 = maskPatLast4(trimmed);
    this.secrets.set(key, { token: trimmed, last4, updated_at: now });
    return { configured: true, last4, updated_at: now };
  }

  async deletePat(tenantId: string): Promise<void> {
    const key = buildGitHubPatSecretName(tenantId);
    this.secrets.delete(key);
  }

  async resolveForGitOperation(tenantId: string): Promise<string | undefined> {
    const key = buildGitHubPatSecretName(tenantId);
    return this.secrets.get(key)?.token;
  }
}

export interface SecretsManagerGitHubPatVaultConfig {
  region: string;
  client?: Pick<SecretsManagerClient, 'send'>;
}

export class SecretsManagerGitHubPatVault implements GitHubPatVault {
  private readonly client: Pick<SecretsManagerClient, 'send'>;

  constructor(config: SecretsManagerGitHubPatVaultConfig) {
    this.client =
      config.client ?? new SecretsManagerClient({ region: config.region });
  }

  async getMetadata(tenantId: string): Promise<GitHubPatMetadata> {
    const payload = await this.readPayload(buildGitHubPatSecretName(tenantId));
    if (!payload) return { configured: false };
    return {
      configured: true,
      last4: payload.last4,
      updated_at: payload.updated_at,
    };
  }

  async setPat(tenantId: string, token: string): Promise<GitHubPatMetadata> {
    const trimmed = (token ?? '').trim();
    if (trimmed.length < 10) {
      throw new GitHubError('GitHub PAT must be at least 10 characters', 400);
    }
    const secretName = buildGitHubPatSecretName(tenantId);
    const now = new Date().toISOString();
    const last4 = maskPatLast4(trimmed);
    const secretString = JSON.stringify({
      token: trimmed,
      last4,
      updated_at: now,
    } satisfies StoredPatPayload);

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
              { Key: 'GitProvider', Value: 'github' },
            ],
          }),
        );
      } else {
        throw err;
      }
    }

    return { configured: true, last4, updated_at: now };
  }

  async deletePat(tenantId: string): Promise<void> {
    const secretName = buildGitHubPatSecretName(tenantId);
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

  async resolveForGitOperation(tenantId: string): Promise<string | undefined> {
    const payload = await this.readPayload(buildGitHubPatSecretName(tenantId));
    return payload?.token;
  }

  private async readPayload(
    secretName: string,
  ): Promise<StoredPatPayload | undefined> {
    try {
      const out = await this.client.send(
        new GetSecretValueCommand({ SecretId: secretName }),
      );
      if (!out.SecretString) return undefined;
      const parsed = JSON.parse(out.SecretString) as Partial<StoredPatPayload>;
      if (!parsed.token) return undefined;
      return {
        token: parsed.token,
        last4: parsed.last4 ?? maskPatLast4(parsed.token),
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
