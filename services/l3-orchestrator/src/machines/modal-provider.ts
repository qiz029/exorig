import {
  GetSecretValueCommand,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import { ModalClient, type App, type Image, type Sandbox } from 'modal';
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
    fromRegistry(tag: string): Image;
  };
  sandboxes: {
    create(
      app: App,
      image: Image,
      params?: {
        cpu?: number;
        memoryMiB?: number;
        gpu?: string | string[];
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
  /** AWS region for Secrets Manager credential lookup (default: us-east-2). */
  region?: string;
  /** Optional injectable SecretsManagerClient for unit tests. */
  secretsManagerClient?: Pick<SecretsManagerClient, 'send'>;
  /** Modal App name for worker sandboxes (default: exorig-workers). */
  appName?: string;
  /** Default container image tag when spec.imageId is empty or an AWS AMI ID (default: debian:bookworm-slim). */
  defaultImage?: string;
  /** Worker sidecar port tunneled over HTTPS/WSS (default: 9443). */
  sidecarPort?: number;
  /** Artifacts S3 bucket for screen recordings. */
  artifactsBucket?: string;
  /** Optional injectable Modal client factory for deterministic unit tests. */
  clientFactory?: (creds: ModalCredentials) => ModalSdkClientLike;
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
  private readonly secretId: string;
  private readonly region: string;
  private readonly secretsManager?: Pick<SecretsManagerClient, 'send'>;

  private cachedCreds?: ModalCredentials;
  private client?: ModalSdkClientLike;
  private readonly sandboxes = new Map<string, ModalSandboxLike>();
  private readonly handles = new Map<string, MachineHandle>();

  constructor(config: ModalMachineProviderConfig) {
    this.config = config;
    this.appName = config.appName ?? 'exorig-workers';
    this.defaultImage = config.defaultImage ?? 'debian:bookworm-slim';
    this.sidecarPort = config.sidecarPort ?? 9443;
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
    const image = client.images.fromRegistry(imageTag);

    const timeoutMs = Math.max(60_000, Math.round(spec.ttlMaxMinutes * 60_000));
    const idleTimeoutMs = Math.max(
      60_000,
      Math.round(spec.ttlIdleMinutes * 60_000),
    );

    const sandbox = await client.sandboxes.create(app, image, {
      cpu: profile.cpu,
      memoryMiB: profile.memoryMiB,
      ...(profile.gpu ? { gpu: profile.gpu } : {}),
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

    let sidecarWsUrl: string | undefined;
    try {
      const tunnels = await sandbox.tunnels(5000);
      const tunnel = tunnels[this.sidecarPort];
      if (tunnel?.url) {
        sidecarWsUrl = `${tunnel.url.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://')}/acp`;
      }
    } catch {
      // Tunnel optional until sidecar binds the port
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
      sidecarWsUrl,
      createdAt: new Date().toISOString(),
    };

    this.sandboxes.set(sandbox.sandboxId, sandbox);
    this.handles.set(sandbox.sandboxId, handle);
    return { ...handle };
  }

  async exec(
    machineId: string,
    cmd: string,
    options: ExecOptions = { session: 'shell' },
  ): Promise<ExecResult> {
    const sb = await this.resolveSandbox(machineId);
    const wrapped =
      options.session === 'gui'
        ? `DISPLAY=:0 ${cmd}`
        : cmd;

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
