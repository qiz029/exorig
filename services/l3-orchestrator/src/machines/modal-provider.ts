import crypto from 'node:crypto';
import { ECRClient, GetAuthorizationTokenCommand } from '@aws-sdk/client-ecr';
import {
  GetSecretValueCommand,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import {
  ModalClient,
  type App,
  type Image,
  type Sandbox,
  type Secret,
} from 'modal';
import type {
  ComputeClass,
  DisplayStreamOptions,
  DisplayStreamTicket,
  ExecOptions,
  ExecResult,
  MachineHandle,
  MachineSpec,
} from '../types.js';
import type { L0BudgetGate, MachineProvider } from './provider.js';

export interface ModalComputeProfile {
  cpu: number;
  memoryMiB: number;
  gpu?: string;
  hourlyUsd: number;
}

export const MODAL_COMPUTE_PROFILES: Readonly<
  Record<ComputeClass, ModalComputeProfile>
> = {
  'cpu-small': { cpu: 2, memoryMiB: 4096, hourlyUsd: 0.14 },
  'cpu-large': { cpu: 4, memoryMiB: 16384, hourlyUsd: 0.36 },
  'gpu-l4': { cpu: 4, memoryMiB: 32768, gpu: 'L4', hourlyUsd: 1.05 },
  'gpu-a10g': { cpu: 4, memoryMiB: 32768, gpu: 'A10G', hourlyUsd: 1.35 },
};

export function estimateModalHourlyUsd(compute: ComputeClass): number {
  return MODAL_COMPUTE_PROFILES[compute]?.hourlyUsd ?? 0.14;
}

const ECR_REGISTRY_PATTERN =
  /^(\d{12})\.dkr\.ecr\.([a-z0-9-]+)\.amazonaws\.com\/.+$/i;

export function parseEcrImageRegion(imageTag: string): string | undefined {
  const match = imageTag.trim().match(ECR_REGISTRY_PATTERN);
  return match ? match[2] : undefined;
}

export interface ModalCredentials {
  tokenId: string;
  tokenSecret: string;
}

export interface ModalSandboxLike {
  readonly sandboxId: string;
  exec(
    command: string[],
    params?: { workdir?: string; timeoutMs?: number },
  ): Promise<{
    stdout: { readText(): Promise<string> };
    stderr: { readText(): Promise<string> };
    wait(): Promise<number>;
  }>;
  tunnels(
    timeoutMs?: number,
  ): Promise<Record<number, { url: string; host: string; port: number }>>;
  terminate(): Promise<void>;
}

export interface ModalSdkClientLike {
  apps: {
    fromName(
      name: string,
      params?: { createIfMissing?: boolean },
    ): Promise<App>;
  };
  images: {
    fromRegistry(tag: string, secret?: Secret): Image;
  };
  secrets: {
    fromObject(entries: Record<string, string>): Promise<Secret>;
  };
  sandboxes: {
    create(
      app: App,
      image: Image,
      params?: {
        cpu?: number;
        memoryMiB?: number;
        gpu?: string | string[];
        command?: string[];
        secrets?: Secret[];
        timeoutMs?: number;
        idleTimeoutMs?: number;
        encryptedPorts?: number[];
        tags?: Record<string, string>;
      },
    ): Promise<ModalSandboxLike>;
    fromId(sandboxId: string): Promise<ModalSandboxLike>;
  };
  close?(): void;
}

export interface ModalMachineProviderConfig {
  budgetGate: L0BudgetGate;
  /** Optional explicit Modal API token ID (falls back to env or AWS Secrets Manager). */
  tokenId?: string;
  /** Optional explicit Modal API token secret (falls back to env or AWS Secrets Manager). */
  tokenSecret?: string;
  /** AWS Secrets Manager secret ID holding {"token_id","token_secret"} (default: exorig/platform/modal). */
  secretId?: string;
  /** AWS region for Secrets Manager & ECR lookups (default: us-east-2). */
  region?: string;
  /** Optional injectable SecretsManagerClient for unit tests. */
  secretsManagerClient?: Pick<SecretsManagerClient, 'send'>;
  /** Optional injectable ECR client factory for unit tests. */
  ecrClientFactory?: (region: string) => Pick<ECRClient, 'send'>;
  /** Modal App name for worker sandboxes (default: exorig-workers). */
  appName?: string;
  /** Default container image tag when spec.imageId is empty or an AWS AMI ID (default: debian:bookworm-slim). */
  defaultImage?: string;
  /** Worker sidecar port tunneled over HTTPS/WSS (default: 9443). */
  sidecarPort?: number;
  /** Whether to boot exorig-sidecar and wait for /healthz on spawn (default: true). */
  bootSidecar?: boolean;
  /** Timeout waiting for sidecar /healthz HTTP 200 in milliseconds (default: 60000). */
  healthzTimeoutMs?: number;
  /** Base poll interval for sidecar /healthz readiness check in milliseconds (default: 500). */
  healthzPollIntervalMs?: number;
  /** Optional injectable fetch implementation for /healthz polling in unit tests. */
  fetchFn?: typeof fetch;
  /** Artifacts S3 bucket for screen recordings. */
  artifactsBucket?: string;
  /** Optional injectable Modal client factory for deterministic unit tests. */
  clientFactory?: (creds: ModalCredentials) => ModalSdkClientLike;
}

interface CachedEcrAuth {
  password: string;
  expiresAtMs: number;
}

function resolveContainerImageTag(
  imageId: string | undefined,
  defaultImage: string,
): string {
  const trimmed = (imageId ?? '').trim();
  if (!trimmed || trimmed.startsWith('ami-')) {
    return defaultImage;
  }
  return trimmed;
}

export class ModalMachineProvider implements MachineProvider {
  readonly driverName = 'modal';

  private readonly config: ModalMachineProviderConfig;
  private readonly appName: string;
  private readonly defaultImage: string;
  private readonly sidecarPort: number;
  private readonly bootSidecar: boolean;
  private readonly healthzTimeoutMs: number;
  private readonly healthzPollIntervalMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly secretId: string;
  private readonly region: string;
  private readonly secretsManager?: Pick<SecretsManagerClient, 'send'>;

  private cachedCreds?: ModalCredentials;
  private readonly ecrAuthCache = new Map<string, CachedEcrAuth>();
  private client?: ModalSdkClientLike;
  private readonly sandboxes = new Map<string, ModalSandboxLike>();
  private readonly handles = new Map<string, MachineHandle>();

  constructor(config: ModalMachineProviderConfig) {
    this.config = config;
    this.appName = config.appName ?? 'exorig-workers';
    this.defaultImage = config.defaultImage ?? 'debian:bookworm-slim';
    this.sidecarPort = config.sidecarPort ?? 9443;
    this.bootSidecar = config.bootSidecar ?? true;
    this.healthzTimeoutMs = config.healthzTimeoutMs ?? 60_000;
    this.healthzPollIntervalMs = config.healthzPollIntervalMs ?? 500;
    this.fetchFn = config.fetchFn ?? fetch;
    this.secretId = config.secretId ?? 'exorig/platform/modal';
    this.region = config.region ?? 'us-east-2';
    this.secretsManager = config.secretsManagerClient;
  }

  async resolveCredentials(): Promise<ModalCredentials> {
    if (this.cachedCreds) {
      return this.cachedCreds;
    }

    // 1. Explicit config
    if (this.config.tokenId && this.config.tokenSecret) {
      this.cachedCreds = {
        tokenId: this.config.tokenId,
        tokenSecret: this.config.tokenSecret,
      };
      return this.cachedCreds;
    }

    // 2. Environment variables
    const envId = process.env.MODAL_TOKEN_ID?.trim();
    const envSecret = process.env.MODAL_TOKEN_SECRET?.trim();
    if (envId && envSecret) {
      this.cachedCreds = { tokenId: envId, tokenSecret: envSecret };
      return this.cachedCreds;
    }

    // 3. AWS Secrets Manager (exorig/platform/modal)
    const sm =
      this.secretsManager ??
      new SecretsManagerClient({ region: this.region });
    const out = await sm.send(
      new GetSecretValueCommand({ SecretId: this.secretId }),
    );
    if (!out.SecretString) {
      throw new Error(
        `Modal secret "${this.secretId}" in Secrets Manager did not contain a SecretString`,
      );
    }
    const parsed = JSON.parse(out.SecretString) as {
      token_id?: string;
      token_secret?: string;
      tokenId?: string;
      tokenSecret?: string;
    };
    const tokenId = (parsed.token_id ?? parsed.tokenId ?? '').trim();
    const tokenSecret = (
      parsed.token_secret ??
      parsed.tokenSecret ??
      ''
    ).trim();
    if (!tokenId || !tokenSecret) {
      throw new Error(
        `Modal secret "${this.secretId}" is missing token_id or token_secret`,
      );
    }

    this.cachedCreds = { tokenId, tokenSecret };
    return this.cachedCreds;
  }

  /**
   * Obtains a short-lived AWS ECR Docker registry password via
   * `ecr:GetAuthorizationToken`, cached in memory until 5 minutes before expiry.
   * NEVER stores or forwards static AWS IAM keys to Modal.
   */
  async resolveEcrRegistryPassword(ecrRegion: string): Promise<string> {
    const cached = this.ecrAuthCache.get(ecrRegion);
    const now = Date.now();
    if (cached && cached.expiresAtMs - 5 * 60_000 > now) {
      return cached.password;
    }

    const ecr = this.config.ecrClientFactory
      ? this.config.ecrClientFactory(ecrRegion)
      : new ECRClient({ region: ecrRegion });
    const out = await ecr.send(new GetAuthorizationTokenCommand({}));
    const authData = out.authorizationData?.[0];
    if (!authData?.authorizationToken) {
      throw new Error(
        `ECR GetAuthorizationToken returned no token for region "${ecrRegion}"`,
      );
    }

    const decoded = Buffer.from(authData.authorizationToken, 'base64').toString(
      'utf8',
    );
    const colonIdx = decoded.indexOf(':');
    const password = colonIdx >= 0 ? decoded.slice(colonIdx + 1) : decoded;
    if (!password) {
      throw new Error(
        `ECR authorization token for region "${ecrRegion}" could not be decoded`,
      );
    }

    const expiresAtMs = authData.expiresAt
      ? authData.expiresAt.getTime()
      : now + 6 * 3600_000;
    this.ecrAuthCache.set(ecrRegion, { password, expiresAtMs });
    return password;
  }

  private async getClient(): Promise<ModalSdkClientLike> {
    if (this.client) return this.client;
    const creds = await this.resolveCredentials();
    if (this.config.clientFactory) {
      this.client = this.config.clientFactory(creds);
    } else {
      this.client = new ModalClient({
        tokenId: creds.tokenId,
        tokenSecret: creds.tokenSecret,
      }) as unknown as ModalSdkClientLike;
    }
    return this.client;
  }

  async spawn(tenantId: string, spec: MachineSpec): Promise<MachineHandle> {
    if (!tenantId || tenantId.trim().length === 0) {
      throw new Error('tenantId is required to spawn a Modal Sandbox');
    }
    if (spec.os === 'windows') {
      throw new Error(
        'ModalMachineProvider only supports Linux containers (Windows machines must use aws-ec2)',
      );
    }

    // Enforce L0 realtime budget gate BEFORE launching compute
    await this.config.budgetGate.assertCanSpawn(tenantId, spec);

    const profile = MODAL_COMPUTE_PROFILES[spec.compute];
    const client = await this.getClient();
    const app = await client.apps.fromName(this.appName, {
      createIfMissing: true,
    });
    const imageTag = resolveContainerImageTag(spec.imageId, this.defaultImage);

    // For private AWS ECR tags, mint a short-lived Docker password via ECR GetAuthorizationToken
    // and attach an ephemeral Modal Secret (REGISTRY_USERNAME=AWS, REGISTRY_PASSWORD=<token>).
    const ecrRegion = parseEcrImageRegion(imageTag);
    let image: Image;
    if (ecrRegion) {
      const ecrPassword = await this.resolveEcrRegistryPassword(ecrRegion);
      const registrySecret = await client.secrets.fromObject({
        REGISTRY_USERNAME: 'AWS',
        REGISTRY_PASSWORD: ecrPassword,
      });
      image = client.images.fromRegistry(imageTag, registrySecret);
    } else {
      image = client.images.fromRegistry(imageTag);
    }

    const ttlMaxMinutes =
      Number.isFinite(spec.ttlMaxMinutes) && spec.ttlMaxMinutes > 0
        ? spec.ttlMaxMinutes
        : 240;
    const ttlIdleMinutes =
      Number.isFinite(spec.ttlIdleMinutes) && spec.ttlIdleMinutes > 0
        ? spec.ttlIdleMinutes
        : 20;
    const timeoutMs = Math.max(60_000, Math.round(ttlMaxMinutes * 60_000));
    const idleTimeoutMs = Math.max(
      60_000,
      Math.round(ttlIdleMinutes * 60_000),
    );

    const sidecarAuthToken = this.bootSidecar
      ? crypto.randomBytes(32).toString('hex')
      : undefined;

    const sandboxSecrets: Secret[] = [];
    if (this.bootSidecar && sidecarAuthToken) {
      const runtimeEntries: Record<string, string> = {
        EXORIG_SIDECAR_TOKEN: sidecarAuthToken,
        EXORIG_TENANT_ID: tenantId,
      };
      if (spec.workerId) {
        runtimeEntries.EXORIG_WORKER_ID = spec.workerId;
      }
      sandboxSecrets.push(await client.secrets.fromObject(runtimeEntries));
    }

    const sandbox = await client.sandboxes.create(app, image, {
      cpu: profile.cpu,
      memoryMiB: profile.memoryMiB,
      ...(profile.gpu ? { gpu: profile.gpu } : {}),
      ...(this.bootSidecar
        ? {
            command: [
              'exorig-sidecar',
              'serve',
              '--port',
              String(this.sidecarPort),
              '--workspace',
              '/workspace',
              '--scratch',
              '/scratch',
            ],
            secrets: sandboxSecrets,
          }
        : {}),
      timeoutMs,
      idleTimeoutMs,
      encryptedPorts: [this.sidecarPort],
      tags: {
        Project: 'exorig',
        TenantId: tenantId,
        Role: 'exorig-worker',
        ComputeClass: spec.compute,
        DisplayMode: spec.display,
      },
    });

    let sidecarHttpUrl: string | undefined;
    let sidecarWsUrl: string | undefined;
    try {
      const tunnels = await sandbox.tunnels(
        Math.min(30_000, this.healthzTimeoutMs),
      );
      const tunnel = tunnels[this.sidecarPort];
      if (tunnel?.url) {
        sidecarHttpUrl = tunnel.url.replace(/\/+$/, '');
        sidecarWsUrl = `${sidecarHttpUrl.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://')}/acp`;
      }
    } catch {
      // Tunnel resolution may be unavailable in raw non-sidecar mode
    }

    if (this.bootSidecar) {
      if (!sidecarHttpUrl) {
        await sandbox.terminate().catch(() => undefined);
        throw new Error(
          `Modal Sandbox "${sandbox.sandboxId}" did not expose encrypted tunnel for sidecar port ${this.sidecarPort}`,
        );
      }
      try {
        await this.waitForSidecarHealth(sidecarHttpUrl);
      } catch (err) {
        await sandbox.terminate().catch(() => undefined);
        throw err;
      }
    }

    const handle: MachineHandle = {
      machineId: sandbox.sandboxId,
      tenantId,
      spec: { ...spec },
      status: 'running',
      actualProvider: 'modal',
      actual_provider: 'modal',
      routingReason: 'explicit_modal',
      routing_reason: 'explicit_modal',
      sidecarHttpUrl,
      sidecarWsUrl,
      sidecarAuthToken,
      createdAt: new Date().toISOString(),
    };

    this.sandboxes.set(sandbox.sandboxId, sandbox);
    this.handles.set(sandbox.sandboxId, handle);
    return { ...handle };
  }

  private async waitForSidecarHealth(sidecarHttpUrl: string): Promise<void> {
    const deadline = Date.now() + this.healthzTimeoutMs;
    const healthUrl = `${sidecarHttpUrl}/healthz`;
    let delayMs = Math.max(10, this.healthzPollIntervalMs);
    let lastError = 'no response';

    while (Date.now() <= deadline) {
      try {
        const res = await this.fetchFn(healthUrl, { method: 'GET' });
        if (res.status === 200) {
          return;
        }
        lastError = `HTTP ${res.status}`;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await new Promise((r) => setTimeout(r, Math.min(delayMs, remaining)));
      delayMs = Math.min(delayMs * 1.5, 4_000);
    }

    throw new Error(
      `Timed out waiting for Modal sidecar readiness at ${healthUrl} after ${this.healthzTimeoutMs}ms (last: ${lastError})`,
    );
  }

  async exec(
    machineId: string,
    cmd: string,
    options: ExecOptions = { session: 'shell' },
  ): Promise<ExecResult> {
    const sb = await this.resolveSandbox(machineId);
    const wrapped = options.session === 'gui' ? `DISPLAY=:0 ${cmd}` : cmd;

    const proc = await sb.exec(['sh', '-lc', wrapped], {
      workdir: options.workingDirectory,
      timeoutMs: (options.timeoutSeconds ?? 300) * 1000,
    });

    const [stdout, stderr, exitCode] = await Promise.all([
      proc.stdout.readText(),
      proc.stderr.readText(),
      proc.wait(),
    ]);

    return {
      exitCode,
      stdout,
      stderr,
    };
  }

  async screenshot(machineId: string): Promise<Buffer> {
    const res = await this.exec(
      machineId,
      'exorig-sidecar screenshot --format base64',
      { session: 'gui', timeoutSeconds: 30 },
    );
    if (res.exitCode !== 0) {
      throw new Error(
        `Screenshot command failed in Modal Sandbox ${machineId}: ${res.stderr}`,
      );
    }
    return Buffer.from(res.stdout.trim(), 'base64');
  }

  async recordScreen(machineId: string, seconds: number): Promise<string> {
    const bucket = this.config.artifactsBucket ?? 'exorig-artifacts';
    const key = `recordings/${machineId}/${Date.now()}.mp4`;
    const targetUri = `s3://${bucket}/${key}`;
    const res = await this.exec(
      machineId,
      `exorig-sidecar record-screen --seconds ${Math.max(1, Math.floor(seconds))} --output ${targetUri}`,
      { session: 'gui', timeoutSeconds: Math.max(60, seconds + 30) },
    );
    if (res.exitCode !== 0) {
      throw new Error(
        `recordScreen failed in Modal Sandbox ${machineId}: ${res.stderr}`,
      );
    }
    return res.stdout.trim() || targetUri;
  }

  async getDisplayStreamUrl(
    machineId: string,
    _options: DisplayStreamOptions = { ttlMinutes: 30 },
  ): Promise<DisplayStreamTicket> {
    throw new Error(
      `Interactive remote desktop streaming is not available on headless Modal Sandbox ${machineId}; use an AWS EC2 virtual-gui machine`,
    );
  }

  async stop(machineId: string): Promise<void> {
    const sb = this.sandboxes.get(machineId);
    if (sb) {
      await sb.terminate();
      this.sandboxes.delete(machineId);
    }
    const handle = this.handles.get(machineId);
    if (handle) {
      handle.status = 'stopped';
    }
  }

  async start(machineId: string): Promise<MachineHandle> {
    const prior = this.handles.get(machineId);
    if (!prior) {
      throw new Error(`Unknown Modal Sandbox handle: ${machineId}`);
    }
    // Modal Sandboxes are ephemeral; re-spawn a fresh sandbox with identical spec
    // so Worker dual-track S3 snapshots restore cleanly onto the new compute shell.
    return this.spawn(prior.tenantId, prior.spec);
  }

  async destroy(machineId: string): Promise<void> {
    const sb = this.sandboxes.get(machineId);
    if (sb) {
      await sb.terminate();
      this.sandboxes.delete(machineId);
    }
    const handle = this.handles.get(machineId);
    if (handle) {
      handle.status = 'terminated';
    }
  }

  close(): void {
    this.client?.close?.();
    this.client = undefined;
  }

  private async resolveSandbox(machineId: string): Promise<ModalSandboxLike> {
    const existing = this.sandboxes.get(machineId);
    if (existing) return existing;
    const client = await this.getClient();
    const fetched = await client.sandboxes.fromId(machineId);
    this.sandboxes.set(machineId, fetched);
    return fetched;
  }
}

export type { Sandbox as ModalSdkSandbox };
