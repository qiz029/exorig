import {
  CreateSecretCommand,
  DeleteSecretCommand,
  GetSecretValueCommand,
  PutSecretValueCommand,
  RestoreSecretCommand,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import { validateConnectorName } from './presets.js';
import { ConnectorError } from './types.js';

const TENANT_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{1,63}$/;
const MCP_SECRET_NAME_PATTERN = /^mcp__[a-z0-9][a-z0-9_-]{0,39}$/;
const DEFAULT_CACHE_TTL_MS = 60_000;

export function buildToolConnectorSecretName(
  tenantId: string,
  connectorName: string,
): string {
  if (!TENANT_ID_PATTERN.test(tenantId)) {
    throw new ConnectorError(
      `Invalid tenantId for tool connector secret path: "${tenantId}"`,
      400,
      'invalid_tenant_id',
    );
  }
  const trimmed = (connectorName ?? '').trim().toLowerCase();
  if (MCP_SECRET_NAME_PATTERN.test(trimmed)) {
    return `exorig/tool-connectors/${tenantId}/${trimmed}`;
  }
  const normalized = validateConnectorName(connectorName);
  return `exorig/tool-connectors/${tenantId}/${normalized}`;
}

export interface ToolSecretStore {
  putSecret(tenantId: string, name: string, secret: string): Promise<void>;
  getSecret(tenantId: string, name: string): Promise<string | undefined>;
  deleteSecret(tenantId: string, name: string): Promise<void>;
  evict(tenantId: string, name: string): void;
}

export class InMemoryToolSecretStore implements ToolSecretStore {
  private readonly secrets = new Map<string, string>();

  async putSecret(
    tenantId: string,
    name: string,
    secret: string,
  ): Promise<void> {
    const key = buildToolConnectorSecretName(tenantId, name);
    this.secrets.set(key, secret);
  }

  async getSecret(
    tenantId: string,
    name: string,
  ): Promise<string | undefined> {
    const key = buildToolConnectorSecretName(tenantId, name);
    return this.secrets.get(key);
  }

  async deleteSecret(tenantId: string, name: string): Promise<void> {
    const key = buildToolConnectorSecretName(tenantId, name);
    this.secrets.delete(key);
  }

  evict(_tenantId: string, _name: string): void {
    // No separate cache layer in memory store
  }
}

export interface AwsSecretsManagerToolSecretStoreConfig {
  region: string;
  client?: Pick<SecretsManagerClient, 'send'>;
  cacheTtlMs?: number;
}

interface CacheEntry {
  secret: string;
  expiresAtMs: number;
}

function isAwsErrorNamed(err: unknown, names: string[]): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; __type?: string; Code?: string };
  return (
    (typeof e.name === 'string' && names.includes(e.name)) ||
    (typeof e.__type === 'string' && names.includes(e.__type)) ||
    (typeof e.Code === 'string' && names.includes(e.Code))
  );
}

function isMarkedForDeletionError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const msg = String((err as { message?: unknown }).message ?? '').toLowerCase();
  return (
    msg.includes('marked for deletion') ||
    msg.includes('scheduled for deletion')
  );
}

export class AwsSecretsManagerToolSecretStore implements ToolSecretStore {
  private readonly client: Pick<SecretsManagerClient, 'send'>;
  private readonly cacheTtlMs: number;
  private readonly cache = new Map<string, CacheEntry>();

  constructor(config: AwsSecretsManagerToolSecretStoreConfig) {
    this.client =
      config.client ?? new SecretsManagerClient({ region: config.region });
    this.cacheTtlMs = Math.max(0, config.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS);
  }

  evict(tenantId: string, name: string): void {
    const secretId = buildToolConnectorSecretName(tenantId, name);
    this.cache.delete(secretId);
  }

  async putSecret(
    tenantId: string,
    name: string,
    secret: string,
  ): Promise<void> {
    const secretId = buildToolConnectorSecretName(tenantId, name);
    this.cache.delete(secretId);

    try {
      await this.client.send(
        new CreateSecretCommand({
          Name: secretId,
          SecretString: secret,
          Description: `ExoRig zero-leak tool connector secret for ${name}`,
          Tags: [
            { Key: 'TenantId', Value: tenantId },
            { Key: 'ManagedBy', Value: 'exorig' },
            { Key: 'Connector', Value: name },
          ],
        }),
      );
      return;
    } catch (err) {
      if (!isAwsErrorNamed(err, ['ResourceExistsException'])) {
        throw err;
      }
    }

    try {
      await this.client.send(
        new PutSecretValueCommand({
          SecretId: secretId,
          SecretString: secret,
        }),
      );
    } catch (err) {
      if (
        isAwsErrorNamed(err, ['InvalidRequestException']) &&
        isMarkedForDeletionError(err)
      ) {
        await this.client.send(
          new RestoreSecretCommand({ SecretId: secretId }),
        );
        await this.client.send(
          new PutSecretValueCommand({
            SecretId: secretId,
            SecretString: secret,
          }),
        );
        return;
      }
      throw err;
    }
  }

  async getSecret(
    tenantId: string,
    name: string,
  ): Promise<string | undefined> {
    const secretId = buildToolConnectorSecretName(tenantId, name);
    const now = Date.now();
    const cached = this.cache.get(secretId);
    if (cached && cached.expiresAtMs > now) {
      return cached.secret;
    }

    try {
      const res = await this.client.send(
        new GetSecretValueCommand({ SecretId: secretId }),
      );
      const val = res.SecretString;
      if (typeof val !== 'string' || val.length === 0) {
        return undefined;
      }
      if (this.cacheTtlMs > 0) {
        this.cache.set(secretId, {
          secret: val,
          expiresAtMs: now + this.cacheTtlMs,
        });
      }
      return val;
    } catch (err) {
      if (isAwsErrorNamed(err, ['ResourceNotFoundException'])) {
        this.cache.delete(secretId);
        return undefined;
      }
      throw err;
    }
  }

  async deleteSecret(tenantId: string, name: string): Promise<void> {
    const secretId = buildToolConnectorSecretName(tenantId, name);
    this.cache.delete(secretId);
    try {
      await this.client.send(
        new DeleteSecretCommand({
          SecretId: secretId,
          ForceDeleteWithoutRecovery: true,
        }),
      );
    } catch (err) {
      if (isAwsErrorNamed(err, ['ResourceNotFoundException'])) {
        return;
      }
      throw err;
    }
  }
}
