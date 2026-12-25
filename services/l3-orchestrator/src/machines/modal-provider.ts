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
import type {
  L0BudgetGate,
  MachineProvider,
  SpawnHooks,
  WaitUntilReadyOptions,
} from './provider.js';

export interface ModalComputeProfile {
  cpu: number;
  memoryMiB: number;
  gpu?: string;
  hourlyUsd: number;
}

// Real Modal Sandbox 3x billing rates:
// $0.1419 / physical-core-hr (1 Modal physical core = 2 vCPUs) + $0.0240 / GiB-hr + GPU rate
const MODAL_CPU_HOURLY_USD_PER_PHYSICAL_CORE = 0.1419;
const MODAL_MEM_HOURLY_USD_PER_GIB = 0.024;
const MODAL_GPU_HOURLY_USD: Readonly<Record<string, number>> = {
  L4: 0.8,
  A10G: 1.1,
  T4: 0.59,
};

export const MODAL_COMPUTE_PROFILES: Readonly<
  Record<ComputeClass, ModalComputeProfile>
> = {
  'cpu-small': {
    cpu: 1, // 1 physical core = 2 vCPUs
    memoryMiB: 4096,
    hourlyUsd: Number(
      (1 * MODAL_CPU_HOURLY_USD_PER_PHYSICAL_CORE + 4 * MODAL_MEM_HOURLY_USD_PER_GIB).toFixed(4),
    ),
  },
  'cpu-large': {
    cpu: 4, // 4 physical cores = 8 vCPUs
    memoryMiB: 16384,
    hourlyUsd: Number(
      (4 * MODAL_CPU_HOURLY_USD_PER_PHYSICAL_CORE + 16 * MODAL_MEM_HOURLY_USD_PER_GIB).toFixed(4),
    ),
  },
  'gpu-l4': {
    cpu: 4, // 4 physical cores = 8 vCPUs
    memoryMiB: 32768,
    gpu: 'L4',
    hourlyUsd: Number(
      (
        4 * MODAL_CPU_HOURLY_USD_PER_PHYSICAL_CORE +
        32 * MODAL_MEM_HOURLY_USD_PER_GIB +
        MODAL_GPU_HOURLY_USD.L4
      ).toFixed(4),
    ),
  },
  'gpu-a10g': {
    cpu: 4, // 4 physical cores = 8 vCPUs
    memoryMiB: 32768,
    gpu: 'A10G',
    hourlyUsd: Number(
      (
        4 * MODAL_CPU_HOURLY_USD_PER_PHYSICAL_CORE +
        32 * MODAL_MEM_HOURLY_USD_PER_GIB +
        MODAL_GPU_HOURLY_USD.A10G
      ).toFixed(4),
    ),
  },
};

export function estimateModalHourlyUsd(compute: ComputeClass): number {
  return (
    MODAL_COMPUTE_PROFILES[compute]?.hourlyUsd ??
    MODAL_COMPUTE_PROFILES['cpu-small'].hourlyUsd
  );
}

export function resolveModalResources(spec: MachineSpec): {
  cpu: number;
  memoryMiB: number;
  gpu?: string;
} {
  const profile = MODAL_COMPUTE_PROFILES[spec.compute] ?? MODAL_COMPUTE_PROFILES['cpu-small'];
  const hasExplicitVcpu =
    typeof spec.vcpu === 'number' && Number.isFinite(spec.vcpu) && spec.vcpu > 0;
  const hasExplicitMem =
    typeof spec.memoryGb === 'number' &&
    Number.isFinite(spec.memoryGb) &&
    spec.memoryGb > 0;

  // Modal `cpu` is physical cores (1 physical core = 2 vCPUs).
  // Convert requested vCPUs via Math.max(0.5, vcpu / 2) rounded to nearest 0.5, capped at 16 physical cores.
  const cpu = hasExplicitVcpu
    ? Math.min(16, Math.max(0.5, Math.round((spec.vcpu! / 2) * 2) / 2))
    : profile.cpu;

  let memoryMiB: number;
  if (hasExplicitMem) {
    memoryMiB = Math.min(64, Math.max(1, Math.round(spec.memoryGb!))) * 1024;
  } else if (hasExplicitVcpu) {
    const defaultGb = Math.max(
      Math.round(profile.memoryMiB / 1024),
      Math.round(cpu * 4),
    );
    memoryMiB = Math.min(64, Math.max(1, defaultGb)) * 1024;
  } else {
    memoryMiB = profile.memoryMiB;
  }

  return {
    cpu,
    memoryMiB,
    ...(profile.gpu ? { gpu: profile.gpu } : {}),
  };
}

/**
 * Deterministic Modal Sandbox hourly cost calculator using real Modal 3x rates:
 * $0.1419 / physical-core-hr + $0.0240 / GiB-hr + GPU rate.
 */
export function modalHourlyRateUsd(spec: MachineSpec): number {
  const res = resolveModalResources(spec);
  const memGiB = res.memoryMiB / 1024;
  const gpuRate = res.gpu ? (MODAL_GPU_HOURLY_USD[res.gpu] ?? 0.8) : 0;
  return Number(
    (
      res.cpu * MODAL_CPU_HOURLY_USD_PER_PHYSICAL_CORE +
      memGiB * MODAL_MEM_HOURLY_USD_PER_GIB +
      gpuRate
    ).toFixed(4),
  );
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
  poll?(): Promise<number | null>;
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
  /** Ordered GPU fallback list for GPU sandboxes (env EXORIG_MODAL_GPU_FALLBACK, default ['A10G', 'L4', 'T4']). */
  gpuFallbackOrder?: string[];
  /** Bounded per-attempt timeout for sandboxes.create after image.build(app) completes (default 25000ms). */
  createTimeoutMs?: number;
  /** Artifacts S3 bucket for screen recordings. */
  artifactsBucket?: string;
  /** Optional injectable Modal client factory for deterministic unit tests. */
  clientFactory?: (creds: ModalCredentials) => ModalSdkClientLike;
}

interface CachedEcrAuth {
  password: string;
  expiresAtMs: number;
}

const MODAL_NON_ROOT_EXEC_WRAPPER =
  'if [ "$(id -u)" = "0" ] && id -u exorig >/dev/null 2>&1 && command -v setpriv >/dev/null 2>&1; then export HOME=/home/exorig USER=exorig LOGNAME=exorig; exec setpriv --reuid=1000 --regid=1000 --init-groups -- sh -lc "$1"; else exec sh -lc "$1"; fi';

/**
 * Builds the Modal Sandbox startup command for `exorig-sidecar`.
 * Modal's Sandbox runtime ignores OCI Dockerfile `USER` directives and always
 * executes container processes as UID 0; dropping privileges via `setpriv`
 * ensures `exorig-sidecar` and all child agent CLIs / tools run as non-root
 * UID 1000 (`exorig`) while preserving injected env vars like `EXORIG_SIDECAR_TOKEN`.
 */
export function buildModalSidecarCommand(sidecarPort: number): string[] {
  const port = String(sidecarPort);
  return [
    'sh',
    '-lc',
    `if [ "$(id -u)" = "0" ] && id -u exorig >/dev/null 2>&1 && command -v setpriv >/dev/null 2>&1; then chown exorig:exorig /workspace /scratch /home/exorig 2>/dev/null || true; export HOME=/home/exorig USER=exorig LOGNAME=exorig; exec setpriv --reuid=1000 --regid=1000 --init-groups -- exorig-sidecar serve --port ${port} --workspace /workspace --scratch /scratch; else exec exorig-sidecar serve --port ${port} --workspace /workspace --scratch /scratch; fi`,
  ];
}

/**
 * Builds a shell-safe `sandbox.exec` argv that drops from UID 0 to UID 1000
 * (`exorig`) via `setpriv` when available, passing `command` as positional `$1`
 * so arbitrary quotes inside `command` are never mangled.
 */
export function buildModalExecCommand(command: string): string[] {
  return ['sh', '-lc', MODAL_NON_ROOT_EXEC_WRAPPER, '--', command];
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
  private readonly createTimeoutMs: number;
  private readonly gpuFallbackOrder?: string[];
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
    const envCreateTimeout = Number(process.env.EXORIG_MODAL_CREATE_TIMEOUT_MS);
    this.createTimeoutMs =
      config.createTimeoutMs ??
      (Number.isFinite(envCreateTimeout) && envCreateTimeout > 0
        ? envCreateTimeout
        : 25_000);
    const envGpuFallback = process.env.EXORIG_MODAL_GPU_FALLBACK
      ?.split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    this.gpuFallbackOrder =
      config.gpuFallbackOrder && config.gpuFallbackOrder.length > 0
        ? config.gpuFallbackOrder
        : envGpuFallback && envGpuFallback.length > 0
          ? envGpuFallback
          : undefined;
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

  async spawn(
    tenantId: string,
    spec: MachineSpec,
    hooks?: SpawnHooks,
  ): Promise<MachineHandle> {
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

    const resources = resolveModalResources(spec);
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

    // Pre-build/ingest private registry image once before applying bounded per-attempt sandbox scheduling timeouts
    if (typeof (image as { build?: (a: App) => Promise<Image> }).build === 'function') {
      image = await (image as { build: (a: App) => Promise<Image> }).build(app);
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

    const gpuCandidates: Array<string | undefined> = resources.gpu
      ? this.resolveGpuCandidates(resources.gpu)
      : [undefined];

    let sandbox: ModalSandboxLike | undefined;
    let selectedGpu: string | undefined;
    const attemptErrors: string[] = [];

    for (const candidateGpu of gpuCandidates) {
      try {
        sandbox = await this.createSandboxWithTimeout(
          () =>
            client.sandboxes.create(app, image, {
              cpu: resources.cpu,
              memoryMiB: resources.memoryMiB,
              ...(candidateGpu ? { gpu: candidateGpu } : {}),
              ...(this.bootSidecar
                ? {
                    command: buildModalSidecarCommand(this.sidecarPort),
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
            }),
          this.createTimeoutMs,
          candidateGpu ?? 'CPU',
        );
        selectedGpu = candidateGpu;
        break;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        attemptErrors.push(`${candidateGpu ?? 'CPU'}: ${msg}`);
      }
    }

    if (!sandbox) {
      throw new Error(
        `Modal Sandbox creation failed across all candidates (${attemptErrors.join('; ')})`,
      );
    }

    if (hooks?.onAllocated) {
      await hooks.onAllocated({
        machineId: sandbox.sandboxId,
        actualProvider: 'modal',
        sidecarAuthToken,
      });
    }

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

    if (sidecarHttpUrl && hooks?.onAllocated) {
      await hooks.onAllocated({
        machineId: sandbox.sandboxId,
        actualProvider: 'modal',
        sidecarHttpUrl,
        sidecarWsUrl,
        sidecarAuthToken,
      });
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

    const routingReason =
      selectedGpu && resources.gpu && selectedGpu !== resources.gpu
        ? `modal_gpu_fallback_${selectedGpu.toLowerCase()}`
        : 'explicit_modal';

    const handle: MachineHandle = {
      machineId: sandbox.sandboxId,
      tenantId,
      spec: { ...spec },
      status: 'running',
      actualProvider: 'modal',
      actual_provider: 'modal',
      routingReason,
      routing_reason: routingReason,
      sidecarHttpUrl,
      sidecarWsUrl,
      sidecarAuthToken,
      createdAt: new Date().toISOString(),
    };

    this.sandboxes.set(sandbox.sandboxId, sandbox);
    this.handles.set(sandbox.sandboxId, handle);
    return { ...handle };
  }

  async waitUntilReady(
    machineId: string,
    options?: WaitUntilReadyOptions,
  ): Promise<MachineHandle> {
    const existing = this.handles.get(machineId);
    let sidecarHttpUrl = options?.sidecarHttpUrl ?? existing?.sidecarHttpUrl;
    let sidecarWsUrl = sidecarHttpUrl
      ? `${sidecarHttpUrl.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://')}/acp`
      : existing?.sidecarWsUrl;

    if (!sidecarHttpUrl) {
      const client = await this.getClient();
      const sb = await client.sandboxes.fromId(machineId);
      const exitCode = sb.poll ? await sb.poll().catch(() => null) : null;
      if (exitCode !== null) {
        throw new Error(
          `Modal Sandbox "${machineId}" already exited (code=${exitCode})`,
        );
      }
      const tunnels = await sb.tunnels(Math.min(30_000, this.healthzTimeoutMs));
      const tunnel = tunnels[this.sidecarPort];
      if (tunnel?.url) {
        sidecarHttpUrl = tunnel.url.replace(/\/+$/, '');
        sidecarWsUrl = `${sidecarHttpUrl.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://')}/acp`;
      }
      this.sandboxes.set(machineId, sb);
    }

    if (this.bootSidecar) {
      if (!sidecarHttpUrl) {
        throw new Error(
          `Modal Sandbox "${machineId}" did not expose sidecar tunnel URL`,
        );
      }
      await this.waitForSidecarHealth(sidecarHttpUrl);
    }

    const handle: MachineHandle = {
      machineId,
      tenantId: options?.tenantId ?? existing?.tenantId ?? 'unknown',
      spec: options?.spec ??
        existing?.spec ?? {
          os: 'linux',
          compute: 'cpu-small',
          display: 'headless',
          scratchNvme: false,
          pricing: 'on-demand',
          imageId: '',
          ttlIdleMinutes: 20,
          ttlMaxMinutes: 240,
        },
      status: 'running',
      actualProvider: 'modal',
      actual_provider: 'modal',
      sidecarHttpUrl,
      sidecarWsUrl,
      sidecarAuthToken: options?.sidecarAuthToken ?? existing?.sidecarAuthToken,
      createdAt: existing?.createdAt ?? new Date().toISOString(),
    };
    this.handles.set(machineId, handle);
    return { ...handle };
  }

  private resolveGpuCandidates(requestedGpu: string): string[] {
    if (this.gpuFallbackOrder && this.gpuFallbackOrder.length > 0) {
      return [...this.gpuFallbackOrder];
    }
    // Prefer A10G first (24GB VRAM, <1s boot) when L4 is requested due to Modal L4 pool starvation
    if (requestedGpu === 'L4' || requestedGpu === 'A10G') {
      return ['A10G', 'L4', 'T4'];
    }
    return [requestedGpu, 'A10G', 'T4'];
  }

  private async createSandboxWithTimeout(
    createFn: () => Promise<ModalSandboxLike>,
    timeoutMs: number,
    label: string,
  ): Promise<ModalSandboxLike> {
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    const createPromise = createFn();

    // Ensure any late-resolving sandbox after timeout is terminated immediately so zero GPUs leak
    createPromise
      .then((lateSandbox) => {
        if (timedOut) {
          void lateSandbox.terminate().catch(() => undefined);
        }
      })
      .catch(() => undefined);

    try {
      return await Promise.race([
        createPromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(
              new Error(
                `Modal sandboxes.create(${label}) timed out after ${timeoutMs}ms`,
              ),
            );
          }, timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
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

    const proc = await sb.exec(buildModalExecCommand(wrapped), {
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
    await this.terminateSandbox(machineId);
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
    await this.terminateSandbox(machineId);
    const handle = this.handles.get(machineId);
    if (handle) {
      handle.status = 'terminated';
    }
  }

  async terminate(machineId: string): Promise<void> {
    await this.destroy(machineId);
  }

  async status(machineId: string): Promise<MachineHandle['status']> {
    const handle = this.handles.get(machineId);
    if (handle && (handle.status === 'stopped' || handle.status === 'terminated')) {
      return handle.status;
    }
    try {
      const sb = await this.resolveSandbox(machineId);
      if (typeof sb.poll === 'function') {
        const exitCode = await sb.poll();
        if (exitCode !== null && exitCode !== undefined) {
          if (handle) handle.status = 'terminated';
          this.sandboxes.delete(machineId);
          return 'terminated';
        }
      }
      return 'running';
    } catch (err) {
      if (isModalSandboxNotFoundError(err)) {
        if (handle) handle.status = 'terminated';
        return 'terminated';
      }
      throw err;
    }
  }

  close(): void {
    this.client?.close?.();
    this.client = undefined;
  }

  private async terminateSandbox(machineId: string): Promise<void> {
    try {
      const sb = await this.resolveSandbox(machineId);
      await sb.terminate();
    } catch (err) {
      if (!isModalSandboxNotFoundError(err)) {
        throw err;
      }
    } finally {
      this.sandboxes.delete(machineId);
    }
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

function isModalSandboxNotFoundError(err: unknown): boolean {
  const msg = (
    err instanceof Error ? err.message : String(err ?? '')
  ).toLowerCase();
  return (
    msg.includes('not found') ||
    msg.includes('already terminated') ||
    msg.includes('does not exist') ||
    msg.includes('not_found') ||
    msg.includes('404') ||
    msg.includes('gone')
  );
}

export type { Sandbox as ModalSdkSandbox };
