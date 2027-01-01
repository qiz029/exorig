import { AssetService } from '../assets/service.js';
import crypto from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import nodePath from 'node:path';
import tls from 'node:tls';
import { WebSocket, WebSocketServer } from 'ws';
import type { AcpPermissionOutcome } from '../acp/index.js';
import { ArtifactError, ArtifactService } from '../artifacts/index.js';
import {
  BoardError,
  BoardService,
  type BoardActor,
  type BoardEvent,
} from '../board/index.js';
import {
  CheckpointError,
  CheckpointService,
  type AttachCheckpointArtifactsInput,
  type CheckpointActor,
  type CreateCheckpointInput,
  type UpdateCheckpointPolicyInput,
} from '../checkpoints/index.js';
import {
  ConnectorError,
  ConnectorService,
  type ConnectorBudgetHooks,
  type CreateConnectorInput,
  type ToolProxyCaller,
  type UpdateConnectorInput,
} from '../connectors/index.js';
import {
  McpServerError,
  RemoteMcpServerService,
  type CreateRemoteMcpServerInput,
  type UpdateRemoteMcpServerInput,
} from '../mcp-servers/index.js';
import {
  GitHubError,
  parseGitHubOwnerRepo,
  type GitHubCallbackRequest,
  type GitHubService,
} from '../github/index.js';
import {
  BudgetExceededError,
  GpuAmiNotConfiguredError,
  awsEc2HourlyRateUsd,
  modalHourlyRateUsd,
} from '../machines/index.js';
import {
  ProjectError,
  type AddProjectRepoInput,
  type CreateProjectInput,
  type ProjectService,
  type UpdateProjectInput,
  type UpdateProjectRepoInput,
} from '../projects/index.js';
import {
  ShowcaseError,
  ShowcaseService,
  type CreateShowcasePostInput,
  type PresignProfileAssetInput,
  type PresignShowcaseMediaInput,
  type PresignShowcaseReleaseInput,
  type RegisterProfileAssetInput,
  type RegisterShowcaseMediaInput,
  type RegisterShowcaseReleaseInput,
  type ReorderShowcaseMediaInput,
  type ShowcaseCallerContext,
  type UpdateShowcaseMediaInput,
  type UpdateShowcasePostInput,
  type UpdateShowcaseProfileInput,
  type UpdateShowcaseReleaseInput,
  type UpsertProjectShowcaseInput,
} from '../showcase/index.js';
import {
  InviteError,
  type BootstrapWorkspaceInput,
  type CreateCredentialInput,
  type CreateInviteInput,
  type RedeemInviteInput,
  type TenantService,
  type TenantUpdatePatch,
  type UpdateCredentialInput,
} from '../tenants/index.js';
import type {
  ActualMachineProvider,
  AgentProfileId,
  ComputeClass,
  DisplayStreamOptions,
  MachineProviderKind,
  MachineSpec,
  WorkerLifecycleEvent,
  WorkerRole,
} from '../types.js';
import {
  AuthError,
  extractBearerToken,
  requireTenantId,
  type AuthClaims,
  type JwtVerifier,
} from './auth.js';
import {
  UnpushedCommitsError,
  type AcpStreamEvent,
  type ApprovalEvent,
  type CoordinatorEngine,
  type CredentialFailoverEvent,
  type WorkerBoardAuthContext,
} from './coordinator.js';
import type { StateTransitionEvent } from './state-machine.js';

export interface PublicAuthConfig {
  auth_provider: 'workos' | 'cognito' | 'dev-hs256';
  authority: string;
  client_id: string;
  web_url: string;
}

export interface ControlPlaneServerConfig {
  coordinator: CoordinatorEngine;
  jwtVerifier: JwtVerifier;
  tenantService?: TenantService;
  projectService?: ProjectService;
  githubService?: GitHubService;
  assetService?: AssetService;
  artifactService?: ArtifactService;
  boardService?: BoardService;
  checkpointService?: CheckpointService;
  connectorService?: ConnectorService;
  remoteMcpServerService?: RemoteMcpServerService;
  showcaseService?: ShowcaseService;
  authConfig?: PublicAuthConfig;
  l2GatewayUrl?: string;
  /** Public HTTPS base URL for remote desktop proxy links (env EXORIG_PUBLIC_API_URL). */
  publicApiBaseUrl?: string;
  /** VPC-internal NICE DCV HTTPS/WSS port on worker instances (default 8443). */
  dcvPort?: number;
  /** Remote desktop ticket TTL in ms (default 30 minutes). */
  dcvTicketTtlMs?: number;
  corsAllowedOrigins?: string[];
}

interface DcvTicketEntry {
  ticket: string;
  tenantId: string;
  workerId: string;
  machineId: string;
  privateIp: string;
  dcvPort: number;
  username: string;
  password: string;
  expiresAtMs: number;
}

interface WsClientRecord {
  ws: WebSocket;
  tenantId: string;
  sub: string;
}

interface SseClientRecord {
  res: ServerResponse;
  tenantId: string;
  workerIdFilter?: string;
  projectIdFilter?: string;
  heartbeat: NodeJS.Timeout;
}

function isProtectedBranchName(
  branch: string,
  defaultBranch?: string,
): boolean {
  const clean = branch
    .trim()
    .replace(/^refs\/heads\//i, '')
    .toLowerCase();
  if (!clean) return false;
  if (
    clean === 'main' ||
    clean === 'master' ||
    clean.startsWith('release/')
  ) {
    return true;
  }
  if (defaultBranch && clean === defaultBranch.trim().toLowerCase()) {
    return true;
  }
  return false;
}

function hasForceRefspecSyntax(branch: string | undefined): boolean {
  if (!branch) return false;
  const trimmed = branch.trim();
  return trimmed.includes('+') || trimmed.includes(':');
}

function parseGitHostAndPath(
  repoUrl?: string,
  host?: string,
  repoPath?: string,
): { host: string; path: string } | undefined {
  const cleanUrl = (repoUrl ?? '').trim();
  if (cleanUrl) {
    try {
      const u = new URL(cleanUrl);
      const normPath = u.pathname
        .replace(/^\/+/, '')
        .replace(/\/+$/, '')
        .replace(/\.git$/i, '')
        .toLowerCase();
      return { host: u.hostname.toLowerCase(), path: normPath };
    } catch {
      return undefined;
    }
  }
  const cleanHost = (host ?? '').trim().toLowerCase();
  if (!cleanHost) return undefined;
  const normPath = (repoPath ?? '')
    .trim()
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .toLowerCase();
  return { host: cleanHost, path: normPath };
}

interface BoardSseClientRecord {
  res: ServerResponse;
  tenantId: string;
  projectId: string;
  roundFilter?: number;
  heartbeat: NodeJS.Timeout;
}

const ESTIMATED_HOURLY_USD: Record<ComputeClass, number> = {
  'cpu-small': 0.09,
  'cpu-large': 0.36,
  'gpu-l4': 0.81,
  'gpu-a10g': 1.01,
};

type RawMachineSpecInput = Partial<MachineSpec> & {
  scratch_nvme?: boolean;
  image_id?: string;
  ttl_idle_minutes?: number;
  ttl_max_minutes?: number;
  estimated_duration_minutes?: number;
  memory_gb?: number;
  root_disk_gb?: number;
  data_disk_gb?: number;
  data_disk_type?: string;
  worker_id?: string;
};

function normalizeMachineSpec(
  raw: RawMachineSpecInput | undefined,
  overrides?: { provider?: MachineProviderKind; imageId?: string },
): MachineSpec {
  const input = raw ?? {};
  const os = input.os ?? 'linux';
  const display = input.display ?? 'headless';
  const rawIdle = input.ttlIdleMinutes ?? input.ttl_idle_minutes;
  const rawMax = input.ttlMaxMinutes ?? input.ttl_max_minutes;
  const ttlIdleMinutes =
    typeof rawIdle === 'number' && Number.isFinite(rawIdle) && rawIdle > 0
      ? rawIdle
      : 20;
  const ttlMaxMinutes =
    typeof rawMax === 'number' && Number.isFinite(rawMax) && rawMax > 0
      ? rawMax
      : 240;
  const rawVcpu = input.vcpu;
  const vcpu =
    typeof rawVcpu === 'number' && Number.isFinite(rawVcpu) && rawVcpu > 0
      ? Math.min(16, Math.max(1, Math.round(rawVcpu)))
      : undefined;
  const rawMemGb = input.memoryGb ?? input.memory_gb;
  const memoryGb =
    typeof rawMemGb === 'number' && Number.isFinite(rawMemGb) && rawMemGb > 0
      ? Math.min(64, Math.max(1, Math.round(rawMemGb)))
      : undefined;
  const rawRootDiskGb = input.rootDiskGb ?? input.root_disk_gb;
  const rootDiskGb =
    typeof rawRootDiskGb === 'number' &&
    Number.isFinite(rawRootDiskGb) &&
    rawRootDiskGb > 0
      ? Math.min(2000, Math.max(150, Math.round(rawRootDiskGb)))
      : os === 'windows' && display === 'virtual-gui'
        ? 150
        : undefined;
  const rawDataDiskGb = input.dataDiskGb ?? input.data_disk_gb;
  const dataDiskGb =
    typeof rawDataDiskGb === 'number' &&
    Number.isFinite(rawDataDiskGb) &&
    rawDataDiskGb > 0
      ? Math.min(4096, Math.max(125, Math.round(rawDataDiskGb)))
      : undefined;
  const rawDataDiskType = String(
    input.dataDiskType ?? input.data_disk_type ?? '',
  )
    .trim()
    .toLowerCase();
  const dataDiskType =
    dataDiskGb !== undefined
      ? rawDataDiskType === 'sc1' ||
        rawDataDiskType === 'gp3' ||
        rawDataDiskType === 'st1'
        ? rawDataDiskType
        : 'st1'
      : undefined;
  const rawEstDuration =
    input.estimatedDurationMinutes ?? input.estimated_duration_minutes;
  const estimatedDurationMinutes =
    typeof rawEstDuration === 'number' &&
    Number.isFinite(rawEstDuration) &&
    rawEstDuration > 0
      ? Math.round(rawEstDuration)
      : undefined;
  const rawImageId = (
    overrides?.imageId ??
    input.imageId ??
    input.image_id ??
    ''
  ).trim();
  const provider = input.provider ?? overrides?.provider;
  const workerId = input.workerId ?? input.worker_id;

  const defaultPricing =
    os === 'windows' || display === 'virtual-gui' ? 'on-demand' : 'spot';
  const pricing =
    input.pricing === 'spot' || input.pricing === 'on-demand'
      ? input.pricing
      : defaultPricing;

  return {
    os,
    compute: input.compute ?? 'cpu-small',
    display,
    scratchNvme: Boolean(input.scratchNvme ?? input.scratch_nvme ?? false),
    pricing,
    ...(provider ? { provider } : {}),
    imageId: rawImageId,
    ...(vcpu !== undefined ? { vcpu } : {}),
    ...(memoryGb !== undefined ? { memoryGb } : {}),
    ...(rootDiskGb !== undefined ? { rootDiskGb } : {}),
    ...(dataDiskGb !== undefined ? { dataDiskGb } : {}),
    ...(dataDiskType !== undefined ? { dataDiskType } : {}),
    ...(estimatedDurationMinutes !== undefined
      ? { estimatedDurationMinutes }
      : {}),
    ...(workerId ? { workerId } : {}),
    ttlIdleMinutes,
    ttlMaxMinutes,
  };
}

function estimateWorkerHourlyUsd(
  spec: MachineSpec,
  actualProvider?: ActualMachineProvider,
): number {
  if (actualProvider === 'modal') {
    return modalHourlyRateUsd(spec);
  }
  if (actualProvider === 'aws-ec2') {
    return awsEc2HourlyRateUsd(spec);
  }
  const base = ESTIMATED_HOURLY_USD[spec.compute] ?? 0.18;
  const compute = spec.pricing === 'spot' ? base * 0.4 : base;
  const osSurcharge = spec.os === 'windows' ? 0.184 : 0;
  return Number((compute + osSurcharge).toFixed(4));
}

async function readRawBody(req: IncomingMessage, maxBytes = Infinity): Promise<Buffer> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new ArtifactError('Request body too large', 413);
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function readJsonBody<T>(req: IncomingMessage, maxBytes?: number): Promise<T> {
  const text = (await readRawBody(req, maxBytes)).toString('utf8').trim();
  if (!text) return {} as T;
  return JSON.parse(text) as T;
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

export class ControlPlaneServer {
  private readonly coordinator: CoordinatorEngine;
  private readonly jwtVerifier: JwtVerifier;
  private readonly tenantService?: TenantService;
  private readonly projectService?: ProjectService;
  private readonly githubService?: GitHubService;
  private readonly assetService: AssetService;
  private readonly artifactService: ArtifactService;
  private readonly boardService: BoardService;
  private readonly checkpointService: CheckpointService;
  private readonly connectorService: ConnectorService;
  private readonly remoteMcpServerService: RemoteMcpServerService;
  private readonly showcaseService: ShowcaseService;
  private readonly authConfig?: PublicAuthConfig;
  private readonly l2GatewayUrl?: string;
  private readonly publicApiBaseUrl?: string;
  private readonly dcvPort: number;
  private readonly dcvTicketTtlMs: number;
  private readonly corsAllowedOrigins: ReadonlySet<string>;
  private readonly httpServer: http.Server;
  private readonly wss: WebSocketServer;
  private readonly clients = new Set<WsClientRecord>();
  private readonly sseClients = new Set<SseClientRecord>();
  private readonly boardSseClients = new Set<BoardSseClientRecord>();
  private readonly dcvTickets = new Map<string, DcvTicketEntry>();

  constructor(config: ControlPlaneServerConfig) {
    this.coordinator = config.coordinator;
    this.jwtVerifier = config.jwtVerifier;
    this.tenantService = config.tenantService;
    this.projectService = config.projectService;
    this.githubService = config.githubService;
    this.assetService = config.assetService ?? new AssetService();
    this.artifactService = config.artifactService ?? new ArtifactService();
    this.coordinator.setArtifactService(this.artifactService);
    this.boardService = config.boardService ?? new BoardService();
    this.checkpointService =
      config.checkpointService ??
      new CheckpointService({ artifactService: this.artifactService });
    this.connectorService = config.connectorService ?? new ConnectorService();
    this.remoteMcpServerService =
      config.remoteMcpServerService ??
      new RemoteMcpServerService({
        proxyBaseOrigin: config.publicApiBaseUrl,
      });
    this.showcaseService =
      config.showcaseService ??
      new ShowcaseService({
        publicApiBaseUrl: config.publicApiBaseUrl,
        listTenants: this.tenantService
          ? () => this.tenantService!.listTenants()
          : undefined,
        getTenant: this.tenantService
          ? (tid) => this.tenantService!.getTenantRecordById(tid)
          : undefined,
      });
    this.authConfig = config.authConfig;
    this.l2GatewayUrl = config.l2GatewayUrl?.replace(/\/+$/, '');
    this.publicApiBaseUrl =
      config.publicApiBaseUrl?.trim().replace(/\/+$/, '') || undefined;
    this.coordinator.setBoardService(this.boardService, this.publicApiBaseUrl);
    if (!this.checkpointService.hasEnrichContext()) {
      this.checkpointService.setEnrichContext(
        async ({ tenantId, projectId, previousCheckpointAt }) => {
          let round: number | undefined;
          let approvedTaskIds: string[] = [];
          let earliestApprovedAt: string | undefined;
          let spendUsd: number | undefined;
          let projectCreatedAt: string | undefined;

          try {
            const state = await this.boardService.getState(
              { actorId: 'system:exorig', actorRole: 'owner', tenantId },
              projectId,
            );
            round = state.current_round;
            spendUsd =
              state.round_state?.total_spent_usd ?? state.round_state?.spent_usd;
            const prevMs = previousCheckpointAt
              ? Date.parse(previousCheckpointAt)
              : NaN;
            const approved = state.completed_tasks
              .filter((t) => {
                if (t.status !== 'approved') return false;
                if (Number.isFinite(prevMs)) {
                  const ts = Date.parse(t.reviewed_at ?? t.updated_at);
                  return Number.isFinite(ts) && ts > prevMs;
                }
                return true;
              })
              .sort((a, b) =>
                (a.reviewed_at ?? a.updated_at).localeCompare(
                  b.reviewed_at ?? b.updated_at,
                ),
              );
            approvedTaskIds = approved.map((t) => t.task_id);
            earliestApprovedAt =
              approved[0]?.reviewed_at ?? approved[0]?.updated_at;
          } catch {
            // Board state optional
          }

          if (this.projectService) {
            try {
              const proj = await this.projectService.getProject(
                tenantId,
                projectId,
              );
              projectCreatedAt = proj.created_at;
            } catch {
              // Project lookup optional
            }
          }

          return {
            ...(round !== undefined ? { round } : {}),
            approved_task_ids: approvedTaskIds,
            ...(earliestApprovedAt
              ? { earliest_approved_task_at: earliestApprovedAt }
              : {}),
            ...(projectCreatedAt
              ? { project_created_at: projectCreatedAt }
              : {}),
            ...(spendUsd !== undefined ? { spend_usd: spendUsd } : {}),
          };
        },
      );
    }
    this.coordinator.setCheckpointService(this.checkpointService);
    this.coordinator.setRemoteMcpServerService(this.remoteMcpServerService);
    this.boardService.setHooks({
      listActiveWorkers: (tId, pId) =>
        this.coordinator.listProjectActiveWorkersForBoard(tId, pId),
      isTenantBudgetExceeded: async (tId) => {
        if (!this.tenantService) return false;
        try {
          const tenant = await this.tenantService.getTenant({
            sub: 'system:exorig',
            tenantId: tId,
            role: 'admin',
          });
          const pendingUsd = this.coordinator.getPendingModalCostUsd(tId);
          const spent = (tenant.spent_usd_current_month ?? 0) + pendingUsd;
          return tenant.budget_usd_monthly > 0 && spent >= tenant.budget_usd_monthly;
        } catch {
          return false;
        }
      },
      onRoundBudgetExceeded: async ({ tenantId, projectId, round }) => {
        await this.coordinator.gracefulStopWorkersForRoundBudget(
          tenantId,
          projectId,
          round,
        );
      },
    });
    const sharedToolBudgetHooks: ConnectorBudgetHooks = {
      beforePaidCall: async ({ caller, estimatedCostUsd }) => {
        const worker = caller.workerId
          ? this.coordinator.getWorker(caller.tenantId, caller.workerId)
          : undefined;
        const projectId =
          caller.projectId ?? worker?.project_id ?? worker?.projectId;
        let resolvedRound = worker?.round;
        let resolvedTaskId: string | undefined;

        if (projectId) {
          try {
            const check = await this.boardService.assertRoundCanSpend(
              caller.tenantId,
              projectId,
              resolvedRound,
              estimatedCostUsd,
            );
            resolvedRound = check.round;
          } catch (err) {
            if (err instanceof BoardError) {
              throw new ConnectorError(
                err.message,
                402,
                'round_budget_exceeded',
                err.details,
              );
            }
            throw err;
          }
          if (caller.workerId) {
            resolvedTaskId =
              await this.boardService.findActiveClaimedTaskIdForWorker(
                caller.tenantId,
                projectId,
                caller.workerId,
                resolvedRound,
              );
          }
        }

        if (this.tenantService) {
          try {
            const tenant = await this.tenantService.getTenant({
              sub: 'system:exorig',
              tenantId: caller.tenantId,
              role: 'admin',
            });
            const pendingUsd = this.coordinator.getPendingModalCostUsd(
              caller.tenantId,
            );
            const spent = (tenant.spent_usd_current_month ?? 0) + pendingUsd;
            if (
              tenant.budget_usd_monthly > 0 &&
              (spent >= tenant.budget_usd_monthly ||
                spent + estimatedCostUsd > tenant.budget_usd_monthly)
            ) {
              throw new ConnectorError(
                `Tenant monthly budget exceeded ($${spent.toFixed(2)} / $${tenant.budget_usd_monthly.toFixed(2)})`,
                402,
                'budget_exceeded',
                {
                  budget_usd_monthly: tenant.budget_usd_monthly,
                  spent_usd_current_month: spent,
                  additional_usd: estimatedCostUsd,
                },
              );
            }
          } catch (err) {
            if (err instanceof ConnectorError) throw err;
          }
        }

        return { taskId: resolvedTaskId, round: resolvedRound };
      },
      afterPaidCall: async ({
        caller,
        connectorName,
        estimatedCostUsd,
        taskId,
        round,
      }) => {
        const worker = caller.workerId
          ? this.coordinator.getWorker(caller.tenantId, caller.workerId)
          : undefined;
        const projectId =
          caller.projectId ?? worker?.project_id ?? worker?.projectId;
        if (caller.workerId) {
          await this.coordinator.recordWorkerToolSpend(
            caller.tenantId,
            caller.workerId,
            estimatedCostUsd,
          );
        }
        if (projectId) {
          await this.boardService.recordRoundToolSpend(
            caller.tenantId,
            projectId,
            round ?? worker?.round,
            estimatedCostUsd,
            {
              workerId: caller.workerId,
              taskId,
              connectorName,
            },
          );
        }
        if (this.tenantService) {
          const updated = await this.tenantService
            .recordUsageUsd(caller.tenantId, estimatedCostUsd)
            .catch(() => undefined);
          if (
            updated &&
            updated.budget_usd_monthly > 0 &&
            updated.spent_usd_current_month >= updated.budget_usd_monthly
          ) {
            await this.coordinator
              .gracefulHardStopTenant(caller.tenantId, 'budget_exceeded')
              .catch(() => undefined);
          }
        }
      },
    };
    this.connectorService.setBudgetHooks(sharedToolBudgetHooks);
    this.remoteMcpServerService.setBudgetHooks(sharedToolBudgetHooks);
    this.dcvPort = config.dcvPort ?? 8443;
    this.dcvTicketTtlMs = config.dcvTicketTtlMs ?? 8 * 60 * 60_000;
    this.corsAllowedOrigins = new Set(
      config.corsAllowedOrigins ?? [
        'https://app.exorig.dev',
        'http://localhost:5173',
        'http://127.0.0.1:5173',
      ],
    );
    this.httpServer = http.createServer((req, res) => {
      void this.handleHttp(req, res);
    });
    this.wss = new WebSocketServer({ noServer: true });
    this.httpServer.on('upgrade', (req, socket, head) => {
      void this.handleUpgrade(req, socket, head);
    });
    this.wireCoordinatorEvents();
  }

  async listen(
    port = 0,
    host = '127.0.0.1',
  ): Promise<{ port: number; url: string; wsUrl: string }> {
    await new Promise<void>((resolve) => {
      this.httpServer.listen(port, host, () => resolve());
    });
    const addr = this.httpServer.address() as AddressInfo;
    return {
      port: addr.port,
      url: `http://${host}:${addr.port}`,
      wsUrl: `ws://${host}:${addr.port}/api/v1/ws`,
    };
  }

  async close(): Promise<void> {
    this.coordinator.stopBackgroundLoops();
    for (const c of this.clients) {
      c.ws.close();
    }
    this.clients.clear();
    for (const sse of this.sseClients) {
      clearInterval(sse.heartbeat);
      sse.res.end();
    }
    this.sseClients.clear();
    for (const bsse of this.boardSseClients) {
      clearInterval(bsse.heartbeat);
      bsse.res.end();
    }
    this.boardSseClients.clear();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
    await new Promise<void>((resolve) => this.httpServer.close(() => resolve()));
  }

  private wireCoordinatorEvents(): void {
    this.coordinator.on('acp_session_update', (evt: AcpStreamEvent) => {
      this.broadcastToTenant(evt.tenantId, evt);
    });
    this.coordinator.on('approval_requested', (evt: ApprovalEvent) => {
      this.broadcastToTenant(evt.tenantId, evt);
    });
    this.coordinator.on('approval_resolved', (evt: ApprovalEvent) => {
      this.broadcastToTenant(evt.tenantId, evt);
    });
    this.coordinator.on(
      'worker_credential_failover',
      (evt: CredentialFailoverEvent) => {
        this.broadcastToTenant(evt.tenantId, evt);
      },
    );
    this.coordinator.on('state_changed', (evt: StateTransitionEvent) => {
      this.broadcastToTenant(evt.tenantId, {
        type: 'worker_state_changed',
        ...evt,
      });
    });
    this.coordinator.on('worker_event', (evt: WorkerLifecycleEvent) => {
      this.broadcastToTenant(evt.tenantId, evt);
      this.broadcastSseEvent(evt);
    });
    this.boardService.on('board_event', (evt: BoardEvent) => {
      this.broadcastBoardSseEvent(evt);
    });
  }

  private broadcastBoardSseEvent(evt: BoardEvent): void {
    const payload = `id: ${evt.seq}\nevent: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`;
    for (const client of this.boardSseClients) {
      if (
        client.tenantId !== evt.tenant_id ||
        client.projectId !== evt.project_id
      ) {
        continue;
      }
      if (
        client.roundFilter !== undefined &&
        evt.round !== client.roundFilter
      ) {
        continue;
      }
      if (client.res.writableEnded || client.res.destroyed) {
        clearInterval(client.heartbeat);
        this.boardSseClients.delete(client);
        continue;
      }
      client.res.write(payload);
    }
  }

  private broadcastSseEvent(evt: WorkerLifecycleEvent): void {
    const payload = `event: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`;
    for (const client of this.sseClients) {
      if (client.tenantId !== evt.tenantId) continue;
      if (client.workerIdFilter && client.workerIdFilter !== evt.workerId) {
        continue;
      }
      if (
        client.projectIdFilter &&
        evt.project_id !== client.projectIdFilter
      ) {
        continue;
      }
      if (client.res.writableEnded || client.res.destroyed) {
        clearInterval(client.heartbeat);
        this.sseClients.delete(client);
        continue;
      }
      client.res.write(payload);
    }
  }

  private broadcastToTenant(tenantId: string, event: unknown): void {
    const serialized = JSON.stringify(event);
    for (const client of this.clients) {
      if (
        client.tenantId === tenantId &&
        client.ws.readyState === WebSocket.OPEN
      ) {
        client.ws.send(serialized);
      }
    }
  }

  private isAllowedCorsOrigin(origin: string): boolean {
    if (
      this.corsAllowedOrigins.has('*') ||
      this.corsAllowedOrigins.has(origin)
    ) {
      return true;
    }
    if (
      origin === 'https://exorig.dev' ||
      origin === 'https://app.exorig.dev' ||
      /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.exorig\.dev$/i.test(
        origin,
      ) ||
      /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)
    ) {
      return true;
    }
    return false;
  }

  private corsHeaders(
    req: IncomingMessage,
    isPublicRoute = false,
  ): Record<string, string> {
    const origin = req.headers.origin;
    if (typeof origin === 'string' && this.isAllowedCorsOrigin(origin)) {
      return {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
        'Access-Control-Allow-Headers':
          'Authorization, Content-Type, Accept, X-Tenant-Id, X-Exorig-Target-Host, X-Exorig-Project-Id, MCP-Protocol-Version, Mcp-Session-Id, Last-Event-ID',
        'Access-Control-Expose-Headers': 'Mcp-Session-Id, MCP-Protocol-Version',
        Vary: 'Origin',
      };
    }
    if (isPublicRoute) {
      return {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
      };
    }
    return {};
  }

  private async assertOwnerForShowcase(
    claims: AuthClaims,
    tenantId: string,
  ): Promise<void> {
    if (claims.role === 'admin' || claims.role === 'owner' || !claims.role) {
      return;
    }
    if (this.tenantService) {
      const tenant = await this.tenantService
        .getTenantRecordById(tenantId)
        .catch(() => undefined);
      if (tenant && tenant.owner_sub === claims.sub) {
        return;
      }
    }
    throw new AuthError(
      'Showcase management requires tenant owner/admin role',
      403,
    );
  }

  private async assertOwnerForMcpServers(
    claims: AuthClaims,
    tenantId: string,
  ): Promise<void> {
    if (claims.role === 'admin' || claims.role === 'owner' || !claims.role) {
      return;
    }
    if (this.tenantService) {
      const tenant = await this.tenantService
        .getTenantRecordById(tenantId)
        .catch(() => undefined);
      if (tenant && tenant.owner_sub === claims.sub) {
        return;
      }
    }
    throw new AuthError(
      'Remote MCP server management requires tenant owner/admin role',
      403,
    );
  }

  private async authenticate(req: IncomingMessage): Promise<AuthClaims> {
    const token = extractBearerToken(req);
    if (!token) {
      throw new AuthError('Missing Bearer JWT token', 401);
    }
    const verified = await this.jwtVerifier.verify(token);
    if (this.tenantService) {
      return this.tenantService.resolveClaims(verified);
    }
    return verified;
  }

  private async handleUpgrade(
    req: IncomingMessage,
    socket: import('node:stream').Duplex,
    head: Buffer,
  ): Promise<void> {
    const parsedUrl = new URL(req.url ?? '/', 'http://localhost');
    const pathname = parsedUrl.pathname;

    // VPC-internal NICE DCV WebSocket reverse proxy: /dcv/:ticket/*
    const dcvMatch = pathname.match(/^\/dcv\/([a-fA-F0-9]{32,128})(\/.*)?$/);
    if (dcvMatch) {
      const ticket = dcvMatch[1];
      const restPath = (dcvMatch[2] || '/') + parsedUrl.search;
      const entry = this.lookupValidDcvTicket(ticket);
      if (!entry) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      this.proxyDcvWebSocket(req, socket, head, entry, ticket, restPath);
      return;
    }

    if (pathname !== '/api/v1/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }

    try {
      const claims = await this.authenticate(req);
      const tenantId = requireTenantId(claims);
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        const record: WsClientRecord = {
          ws,
          tenantId,
          sub: claims.sub,
        };
        this.clients.add(record);
        ws.on('close', () => {
          this.clients.delete(record);
        });
        ws.send(
          JSON.stringify({
            type: 'connected',
            tenantId,
            sub: claims.sub,
          }),
        );
      });
    } catch (err) {
      const status = err instanceof AuthError ? err.statusCode : 401;
      const reason = status === 403 ? 'Forbidden' : 'Unauthorized';
      socket.write(`HTTP/1.1 ${status} ${reason}\r\n\r\n`);
      socket.destroy();
    }
  }

  private async handleHttp(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;
    const isPublicRoute = path.startsWith('/api/v1/public/');
    const cors = this.corsHeaders(req, isPublicRoute);

    if (method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }

    try {
      if (method === 'GET' && path === '/healthz') {
        sendJson(res, 200, { status: 'ok', service: 'l3-orchestrator' }, cors);
        return;
      }

      if (method === 'GET' && path === '/api/v1/auth/config') {
        const publicConfig: PublicAuthConfig = this.authConfig ?? {
          auth_provider: 'dev-hs256',
          authority: '',
          client_id: '',
          web_url: 'https://app.exorig.dev',
        };
        sendJson(res, 200, publicConfig, cors);
        return;
      }

      // --- Public Unauthenticated Per-Tenant Project Showcase Routes ---
      const publicDownloadMatch = path.match(
        /^\/api\/v1\/public\/sites\/([^/]+)\/projects\/([^/]+)\/downloads\/([^/]+)$/,
      );
      if (method === 'GET' && publicDownloadMatch) {
        const handle = decodeURIComponent(publicDownloadMatch[1]);
        const slug = decodeURIComponent(publicDownloadMatch[2]);
        const releaseId = decodeURIComponent(publicDownloadMatch[3]);
        const dl = await this.showcaseService.resolvePublicReleaseDownload(
          handle,
          slug,
          releaseId,
        );
        if (url.searchParams.get('format') === 'json') {
          sendJson(res, 200, dl, {
            ...cors,
            'Cache-Control': 'no-store',
          });
          return;
        }
        res.writeHead(302, {
          ...cors,
          Location: dl.download_url,
          'Cache-Control': 'no-store',
        });
        res.end();
        return;
      }

      const publicPostMatch = path.match(
        /^\/api\/v1\/public\/sites\/([^/]+)\/projects\/([^/]+)\/posts\/([^/]+)$/,
      );
      if (method === 'GET' && publicPostMatch) {
        const handle = decodeURIComponent(publicPostMatch[1]);
        const slug = decodeURIComponent(publicPostMatch[2]);
        const postSlug = decodeURIComponent(publicPostMatch[3]);
        const detail = await this.showcaseService.getPublicPost(
          handle,
          slug,
          postSlug,
        );
        sendJson(res, 200, detail, cors);
        return;
      }

      const publicProjectMatch = path.match(
        /^\/api\/v1\/public\/sites\/([^/]+)\/projects\/([^/]+)$/,
      );
      if (method === 'GET' && publicProjectMatch) {
        const handle = decodeURIComponent(publicProjectMatch[1]);
        const slug = decodeURIComponent(publicProjectMatch[2]);
        const detail = await this.showcaseService.getPublicProject(
          handle,
          slug,
          this.resolvePublicApiBase(req),
        );
        sendJson(res, 200, detail, cors);
        return;
      }

      const publicSiteMatch = path.match(/^\/api\/v1\/public\/sites\/([^/]+)$/);
      if (method === 'GET' && publicSiteMatch) {
        const handle = decodeURIComponent(publicSiteMatch[1]);
        const site = await this.showcaseService.getPublicSite(handle);
        sendJson(res, 200, site, cors);
        return;
      }

      // --- Opaque-Ticket NICE DCV Reverse Proxy (/dcv/:ticket/*) ---
      const dcvProxyMatch = path.match(/^\/dcv\/([a-fA-F0-9]{32,128})(\/.*)?$/);
      if (dcvProxyMatch) {
        const ticket = dcvProxyMatch[1];
        const rest = dcvProxyMatch[2];
        const entry = this.lookupValidDcvTicket(ticket);
        if (!entry) {
          sendJson(
            res,
            401,
            { error: 'Desktop session ticket is invalid or expired' },
            cors,
          );
          return;
        }
        if (!rest) {
          res.writeHead(302, { Location: `/dcv/${ticket}/${url.search}` });
          res.end();
          return;
        }
        await this.proxyDcvHttp(req, res, entry, ticket, rest + url.search);
        return;
      }

      // --- Worker / Cloud Foreman scoped opaque board token authentication (`Authorization: Bearer exb_...`) ---
      const assetAction = method === 'POST' && path.match(/^\/api\/v1\/assets\/([a-z]+)$/)?.[1];
      const rawBearer = extractBearerToken(req);
      if (rawBearer && rawBearer.startsWith('exb_')) {
        const bound = this.coordinator.resolveBoardToken(rawBearer);
        if (!bound) {
          throw new AuthError('Invalid or revoked worker board token', 401);
        }
        const isForeman = bound.role === 'foreman';

        const workerCaller: ToolProxyCaller = {
          tenantId: bound.tenantId,
          actorId: `worker:${bound.workerId}`,
          actorRole: isForeman ? 'foreman' : 'worker',
          workerId: bound.workerId,
          projectId: bound.projectId,
        };

        if (assetAction) {
          const result = await this.assetService.run(
            bound.tenantId, assetAction, await readJsonBody(req, this.assetService.bodyLimit), workerCaller,
          );
          sendJson(res, 200, result, cors);
          return;
        }

        if (path === '/api/v1/showcase' || path.startsWith('/api/v1/showcase/')) {
          const agentCaller: ShowcaseCallerContext = {
            role: isForeman ? 'foreman' : 'worker',
            actorId: `worker:${bound.workerId}`,
            workerId: bound.workerId,
            projectId: bound.projectId,
          };

          const agentMediaPresign = path.match(
            /^\/api\/v1\/showcase\/projects\/([^/]+)\/media\/presign$/,
          );
          if (method === 'POST' && agentMediaPresign) {
            const projectId = decodeURIComponent(agentMediaPresign[1]);
            const body = await readJsonBody<PresignShowcaseMediaInput>(req);
            const presigned = await this.showcaseService.presignMediaUpload(
              bound.tenantId,
              projectId,
              body,
              agentCaller,
            );
            sendJson(res, 200, presigned, cors);
            return;
          }

          const agentMediaRegister = path.match(
            /^\/api\/v1\/showcase\/projects\/([^/]+)\/media$/,
          );
          if (method === 'POST' && agentMediaRegister) {
            const projectId = decodeURIComponent(agentMediaRegister[1]);
            const proj = this.projectService
              ? await this.projectService
                  .getProject(bound.tenantId, projectId)
                  .catch(() => undefined)
              : undefined;
            const body = await readJsonBody<RegisterShowcaseMediaInput>(req);
            const result = await this.showcaseService.registerMedia(
              bound.tenantId,
              projectId,
              body,
              proj?.name,
              agentCaller,
            );
            sendJson(res, 201, result, cors);
            return;
          }

          const agentReleasePresign = path.match(
            /^\/api\/v1\/showcase\/projects\/([^/]+)\/releases\/presign$/,
          );
          if (method === 'POST' && agentReleasePresign) {
            const projectId = decodeURIComponent(agentReleasePresign[1]);
            const body = await readJsonBody<PresignShowcaseReleaseInput>(req);
            const presigned = await this.showcaseService.presignReleaseUpload(
              bound.tenantId,
              projectId,
              body,
              agentCaller,
            );
            sendJson(res, 200, presigned, cors);
            return;
          }

          const agentReleaseRegister = path.match(
            /^\/api\/v1\/showcase\/projects\/([^/]+)\/releases$/,
          );
          if (method === 'POST' && agentReleaseRegister) {
            const projectId = decodeURIComponent(agentReleaseRegister[1]);
            const proj = this.projectService
              ? await this.projectService
                  .getProject(bound.tenantId, projectId)
                  .catch(() => undefined)
              : undefined;
            const body = await readJsonBody<RegisterShowcaseReleaseInput>(req);
            const result = await this.showcaseService.registerRelease(
              bound.tenantId,
              projectId,
              body,
              proj?.name,
              agentCaller,
            );
            sendJson(res, 201, result, cors);
            return;
          }

          const agentPostsMatch = path.match(
            /^\/api\/v1\/showcase\/projects\/([^/]+)\/posts$/,
          );
          if (agentPostsMatch) {
            const projectId = decodeURIComponent(agentPostsMatch[1]);
            if (bound.projectId !== projectId) {
              sendJson(
                res,
                403,
                {
                  error: `Agent bound to project "${bound.projectId}" cannot access showcase for project "${projectId}"`,
                  code: 'project_scope_mismatch',
                },
                cors,
              );
              return;
            }
            if (method === 'GET') {
              const posts = await this.showcaseService.listPosts(
                bound.tenantId,
                projectId,
              );
              sendJson(res, 200, { project_id: projectId, posts }, cors);
              return;
            }
            if (method === 'POST') {
              const proj = this.projectService
                ? await this.projectService
                    .getProject(bound.tenantId, projectId)
                    .catch(() => undefined)
                : undefined;
              const body = await readJsonBody<CreateShowcasePostInput>(req);
              const result = await this.showcaseService.createPost(
                bound.tenantId,
                projectId,
                body,
                proj?.name,
                agentCaller,
              );
              sendJson(res, 201, result, cors);
              return;
            }
          }

          const agentProjectGet = path.match(
            /^\/api\/v1\/showcase\/projects\/([^/]+)$/,
          );
          if (method === 'GET' && agentProjectGet) {
            const projectId = decodeURIComponent(agentProjectGet[1]);
            if (bound.projectId !== projectId) {
              sendJson(
                res,
                403,
                {
                  error: `Agent bound to project "${bound.projectId}" cannot access showcase for project "${projectId}"`,
                  code: 'project_scope_mismatch',
                },
                cors,
              );
              return;
            }
            const proj = this.projectService
              ? await this.projectService
                  .getProject(bound.tenantId, projectId)
                  .catch(() => undefined)
              : undefined;
            const showcase = await this.showcaseService.getProjectShowcase(
              bound.tenantId,
              projectId,
            );
            sendJson(
              res,
              200,
              {
                project_id: projectId,
                ...(proj ? { project_name: proj.name } : {}),
                showcase: showcase ?? null,
              },
              cors,
            );
            return;
          }

          sendJson(
            res,
            403,
            {
              error: 'Showcase management requires owner authentication',
              code: 'owner_required',
            },
            cors,
          );
          return;
        }

        if (method === 'GET' && path === '/api/v1/tools') {
          const tools = await this.connectorService.listToolsForCaller(
            workerCaller,
            this.resolvePublicApiBase(req),
          );
          sendJson(res, 200, { tools }, cors);
          return;
        }

        const workerToolGuideMatch = path.match(
          /^\/api\/v1\/tools\/([^/]+)\/guide$/,
        );
        if (method === 'GET' && workerToolGuideMatch) {
          const connectorName = decodeURIComponent(workerToolGuideMatch[1]);
          const guide = await this.connectorService.getToolGuide(
            workerCaller,
            connectorName,
            this.resolvePublicApiBase(req),
          );
          sendJson(res, 200, guide, cors);
          return;
        }

        const workerToolProxyMatch = path.match(
          /^\/api\/v1\/tool-proxy\/([^/]+)(\/.*)?$/,
        );
        if (workerToolProxyMatch) {
          const connectorName = decodeURIComponent(workerToolProxyMatch[1]);
          const upstreamPath = workerToolProxyMatch[2] || '/';
          await this.handleToolProxyRoute(
            req,
            res,
            url,
            method,
            connectorName,
            upstreamPath,
            workerCaller,
            cors,
          );
          return;
        }

        // Remote MCP server discovery (read-only, strictly enabled + project-scoped)
        if (path === '/api/v1/mcp-servers' || path.startsWith('/api/v1/mcp-servers/')) {
          if (method === 'GET' && path === '/api/v1/mcp-servers') {
            const servers = await this.remoteMcpServerService.listServers(
              bound.tenantId,
              {
                projectId: bound.projectId,
                enabledOnly: true,
                proxyBaseOrigin: this.resolvePublicApiBase(req),
              },
            );
            sendJson(res, 200, { tenant_id: bound.tenantId, servers }, cors);
            return;
          }
          sendJson(
            res,
            403,
            {
              error: 'Remote MCP server management requires owner authentication',
              code: 'owner_required',
            },
            cors,
          );
          return;
        }

        // Zero-leak Remote MCP Streamable HTTP / SSE Hub Proxy (worker & foreman)
        const workerMcpProxyMatch = path.match(
          /^\/api\/v1\/mcp-proxy\/([^/]+)(\/.*)?$/,
        );
        if (workerMcpProxyMatch) {
          const serverName = decodeURIComponent(workerMcpProxyMatch[1]);
          const subPath = workerMcpProxyMatch[2];
          await this.handleMcpProxyRoute(
            req,
            res,
            url,
            method,
            serverName,
            subPath,
            workerCaller,
            cors,
          );
          return;
        }

        // Zero-leak read-only git fetch credential helper (strictly own worker_id for both worker & foreman)
        const workerGitCredMatch = path.match(
          /^\/api\/v1\/workers\/([^/]+)\/git-credential$/,
        );
        if (method === 'POST' && workerGitCredMatch) {
          const reqWorkerId = decodeURIComponent(workerGitCredMatch[1]);
          if (reqWorkerId !== bound.workerId) {
            sendJson(
              res,
              403,
              {
                error:
                  'Worker board tokens may only request git credentials for their own worker_id',
                code: 'forbidden',
              },
              cors,
            );
            return;
          }
          await this.handleWorkerGitCredential(req, res, bound, cors);
          return;
        }

        // AWS EC2 Spot 2-minute interruption notice webhook (strictly self-scoped for both worker & foreman)
        const workerSpotInterruptionMatch = path.match(
          /^\/api\/v1\/workers\/([^/]+)\/spot-interruption$/,
        );
        if (method === 'POST' && workerSpotInterruptionMatch) {
          const reqWorkerId = decodeURIComponent(
            workerSpotInterruptionMatch[1],
          );
          if (reqWorkerId !== bound.workerId) {
            sendJson(
              res,
              403,
              {
                error:
                  'Worker board tokens may only report spot interruptions for their own worker_id',
                code: 'forbidden',
              },
              cors,
            );
            return;
          }
          const body = await readJsonBody<{
            action?: string;
            notice_time?: string;
            noticeTime?: string;
            auto_heal?: boolean;
            autoHeal?: boolean;
            wait_for_heal?: boolean;
            waitForHeal?: boolean;
          }>(req);
          const result = await this.coordinator.handleSpotInterruption(
            bound.tenantId,
            bound.workerId,
            {
              action: body.action,
              noticeTime: body.noticeTime ?? body.notice_time,
              autoHeal: body.autoHeal ?? body.auto_heal,
              waitForHeal: body.waitForHeal ?? body.wait_for_heal,
            },
          );
          sendJson(res, 200, result, cors);
          return;
        }

        // Cloud Foreman project-scoped SSE stream & worker management
        if (isForeman) {
          if (method === 'GET' && path === '/api/v1/events') {
            const workerIdFilter =
              (
                url.searchParams.get('worker_id') ??
                url.searchParams.get('workerId') ??
                ''
              ).trim() || undefined;
            res.writeHead(200, {
              'Content-Type': 'text/event-stream; charset=utf-8',
              'Cache-Control': 'no-cache, no-transform',
              Connection: 'keep-alive',
              'X-Accel-Buffering': 'no',
              ...cors,
            });
            res.write(': connected\n\n');
            const heartbeat = setInterval(() => {
              if (!res.writableEnded && !res.destroyed) {
                res.write(': ping\n\n');
              }
            }, 20_000);
            heartbeat.unref?.();
            const client: SseClientRecord = {
              res,
              tenantId: bound.tenantId,
              workerIdFilter,
              projectIdFilter: bound.projectId,
              heartbeat,
            };
            this.sseClients.add(client);
            req.on('close', () => {
              clearInterval(heartbeat);
              this.sseClients.delete(client);
            });
            return;
          }

          if (method === 'GET' && path === '/api/v1/workers') {
            sendJson(
              res,
              200,
              {
                tenantId: bound.tenantId,
                workers: this.coordinator.listWorkers(
                  bound.tenantId,
                  bound.projectId,
                ),
              },
              cors,
            );
            return;
          }

          if (method === 'POST' && path === '/api/v1/workers') {
            await this.handleForemanSpawnWorker(req, res, url, bound, cors);
            return;
          }

          const foremanWorkerMatch = path.match(
            /^\/api\/v1\/workers\/([^/]+)(\/.*)?$/,
          );
          if (foremanWorkerMatch) {
            const targetWorkerId = decodeURIComponent(foremanWorkerMatch[1]);
            const subPath = foremanWorkerMatch[2] ?? '';
            await this.handleForemanWorkerRoute(
              req,
              res,
              url,
              method,
              bound,
              targetWorkerId,
              subPath,
              cors,
            );
            return;
          }
        } else {
          // Regular worker: strictly self-scoped GET /ttl and POST /artifacts/presign ONLY
          const workerTtlMatch = path.match(
            /^\/api\/v1\/workers\/([^/]+)\/ttl$/,
          );
          if (method === 'GET' && workerTtlMatch) {
            const reqWorkerId = decodeURIComponent(workerTtlMatch[1]);
            if (reqWorkerId !== bound.workerId) {
              sendJson(
                res,
                403,
                {
                  error:
                    'Worker board tokens may only inspect TTL for their own worker_id',
                  code: 'forbidden',
                },
                cors,
              );
              return;
            }
            const ttlInfo = await this.coordinator.getWorkerTtl(
              bound.tenantId,
              bound.workerId,
            );
            sendJson(res, 200, ttlInfo, cors);
            return;
          }

          const workerArtifactsListMatch = path.match(
            /^\/api\/v1\/workers\/([^/]+)\/artifacts$/,
          );
          if (method === 'GET' && workerArtifactsListMatch) {
            const reqWorkerId = decodeURIComponent(workerArtifactsListMatch[1]);
            if (reqWorkerId !== bound.workerId) {
              sendJson(
                res,
                403,
                {
                  error:
                    'Worker board tokens may only list artifacts for their own worker_id',
                  code: 'forbidden',
                },
                cors,
              );
              return;
            }
            const listing = await this.artifactService.listArtifacts(
              bound.tenantId,
              bound.workerId,
            );
            sendJson(res, 200, listing, cors);
            return;
          }

          const workerArtifactPresignMatch = path.match(
            /^\/api\/v1\/workers\/([^/]+)\/artifacts\/presign$/,
          );
          if (method === 'POST' && workerArtifactPresignMatch) {
            const reqWorkerId = decodeURIComponent(
              workerArtifactPresignMatch[1],
            );
            if (reqWorkerId !== bound.workerId) {
              sendJson(
                res,
                403,
                {
                  error:
                    'Worker board tokens may only presign artifacts for their own worker_id',
                  code: 'forbidden',
                },
                cors,
              );
              return;
            }
            const body = await readJsonBody<{
              filename?: string;
              content_type?: string;
              contentType?: string;
            }>(req);
            const presigned = await this.artifactService.presignUpload(
              bound.tenantId,
              bound.workerId,
              body.filename ?? '',
              body.content_type ?? body.contentType,
            );
            sendJson(res, 200, presigned, cors);
            return;
          }

          const workerSelfPushMatch = path.match(
            /^\/api\/v1\/workers\/([^/]+)\/push$/,
          );
          if (method === 'POST' && workerSelfPushMatch) {
            const reqWorkerId = decodeURIComponent(workerSelfPushMatch[1]);
            if (reqWorkerId !== bound.workerId) {
              sendJson(
                res,
                403,
                {
                  error:
                    'Worker board tokens may only push from their own worker_id',
                  code: 'forbidden',
                },
                cors,
              );
              return;
            }
            await this.handleWorkerSelfPush(req, res, bound, cors);
            return;
          }
        }

        const workerCheckpointsMatch = path.match(
          /^\/api\/v1\/projects\/([^/]+)\/checkpoints(\/.*)?$/,
        );
        if (workerCheckpointsMatch) {
          if (!isForeman) {
            sendJson(
              res,
              403,
              {
                error:
                  'Only owners and Cloud Foremen may access project milestone checkpoints',
                code: 'forbidden',
              },
              cors,
            );
            return;
          }
          const reqProjectId = decodeURIComponent(workerCheckpointsMatch[1]);
          const cpSubPath = workerCheckpointsMatch[2] ?? '';
          if (reqProjectId !== bound.projectId) {
            sendJson(
              res,
              403,
              {
                error: `Foreman bound to project "${bound.projectId}" cannot access checkpoints for project "${reqProjectId}"`,
                code: 'project_scope_mismatch',
              },
              cors,
            );
            return;
          }
          const foremanCheckpointActor: CheckpointActor = {
            actor_id: `worker:${bound.workerId}`,
            role: 'foreman',
            tenant_id: bound.tenantId,
            project_id: bound.projectId,
            worker_id: bound.workerId,
          };
          await this.handleCheckpointsRoute(
            req,
            res,
            method,
            reqProjectId,
            cpSubPath,
            foremanCheckpointActor,
            cors,
          );
          return;
        }

        const workerBoardMatch = path.match(
          /^\/api\/v1\/projects\/([^/]+)\/board(\/.*)?$/,
        );
        if (!workerBoardMatch) {
          sendJson(
            res,
            403,
            {
              error: isForeman
                ? 'Foreman tokens may only access their bound project board, project workers, and authorized tools'
                : 'Worker board tokens may only access their bound project board and authorized tools',
              code: 'forbidden',
            },
            cors,
          );
          return;
        }
        const reqProjectId = decodeURIComponent(workerBoardMatch[1]);
        const boardSubPath = workerBoardMatch[2] ?? '';
        const workerActor: BoardActor = {
          actorId: `worker:${bound.workerId}`,
          actorRole: isForeman ? 'foreman' : 'worker',
          tenantId: bound.tenantId,
          boundProjectId: bound.projectId,
          workerId: bound.workerId,
        };
        await this.handleBoardRoute(
          req,
          res,
          url,
          method,
          reqProjectId,
          boardSubPath,
          workerActor,
          cors,
        );
        return;
      }

      const claims = await this.authenticate(req);

      // --- Onboarding & Identity routes (do NOT require tenant_id yet) ---
      if (method === 'GET' && path === '/api/v1/me') {
        if (this.tenantService) {
          const profile = await this.tenantService.getMe(claims);
          sendJson(res, 200, profile, cors);
          return;
        }
        sendJson(
          res,
          200,
          {
            sub: claims.sub,
            email: claims.email,
            tenant_id: claims.tenantId,
            role: claims.role ?? 'member',
            is_admin: claims.role === 'admin',
            needs_onboarding: !claims.tenantId,
          },
          cors,
        );
        return;
      }

      if (method === 'POST' && path === '/api/v1/tenant/bootstrap') {
        const svc = this.requireTenantService();
        const body = await readJsonBody<BootstrapWorkspaceInput>(req);
        const result = await svc.bootstrapWorkspace(claims, body);
        sendJson(res, 201, result, cors);
        return;
      }

      if (method === 'POST' && path === '/api/v1/invites/redeem') {
        const svc = this.requireTenantService();
        const body = await readJsonBody<RedeemInviteInput>(req);
        const result = await svc.redeemInvite(claims, body);
        sendJson(res, 200, result, cors);
        return;
      }

      if (method === 'POST' && path === '/api/v1/tenant/invites') {
        const svc = this.requireTenantService();
        const body = await readJsonBody<CreateInviteInput>(req);
        const invite = await svc.createInvite(claims, body);
        sendJson(res, 201, { invite }, cors);
        return;
      }

      // --- All routes below strictly require tenant_id from verified JWT / membership ---
      const tenantId = requireTenantId(claims);

      // Tenant Settings & BYOK Vault routes
      if (method === 'GET' && path === '/api/v1/tenant') {
        const svc = this.requireTenantService();
        const tenant = await svc.getTenant(claims);
        const enriched = this.enrichTenantWithLiveUsage(tenant);
        sendJson(res, 200, { tenant: enriched }, cors);
        return;
      }

      if (method === 'GET' && path === '/api/v1/status') {
        const budget = await this.computeTenantBudget(claims, tenantId);
        let tenant: unknown;
        if (this.tenantService) {
          try {
            const rawTenant = await this.tenantService.getTenant(claims);
            tenant = this.enrichTenantWithLiveUsage(rawTenant);
          } catch {
            tenant = undefined;
          }
        }
        sendJson(
          res,
          200,
          {
            ...budget,
            ...(tenant ? { tenant } : {}),
          },
          cors,
        );
        return;
      }

      if (method === 'PATCH' && path === '/api/v1/tenant') {
        const svc = this.requireTenantService();
        const body = await readJsonBody<TenantUpdatePatch>(req);
        const tenant = await svc.updateTenant(claims, body);
        sendJson(res, 200, { tenant }, cors);
        return;
      }

      // --- GitHub App & PAT Fallback routes (strictly tenant-scoped) ---
      if (method === 'GET' && path === '/api/v1/tenant/github/status') {
        const gh = this.requireGitHubService();
        const status = await gh.getStatus(tenantId);
        sendJson(res, 200, status, cors);
        return;
      }

      if (method === 'POST' && path === '/api/v1/tenant/github/callback') {
        const gh = this.requireGitHubService();
        const body = await readJsonBody<GitHubCallbackRequest>(req);
        const result = await gh.handleCallback(tenantId, body);
        sendJson(res, 200, result, cors);
        return;
      }

      if (method === 'GET' && path === '/api/v1/tenant/github/repos') {
        const gh = this.requireGitHubService();
        const repos = await gh.listRepos(tenantId);
        sendJson(res, 200, { tenant_id: tenantId, repos }, cors);
        return;
      }

      const ghInstMatch = path.match(
        /^\/api\/v1\/tenant\/github\/installations\/([^/]+)$/,
      );
      if (method === 'DELETE' && ghInstMatch) {
        const gh = this.requireGitHubService();
        const installationId = Number(decodeURIComponent(ghInstMatch[1]));
        await gh.removeInstallation(tenantId, installationId);
        sendJson(
          res,
          200,
          { deleted: true, installation_id: installationId },
          cors,
        );
        return;
      }

      if (path === '/api/v1/tenant/github/pat') {
        const gh = this.requireGitHubService();
        if (method === 'PUT') {
          const body = await readJsonBody<{ token?: string; pat?: string }>(req);
          const meta = await gh.setPat(tenantId, body.token ?? body.pat ?? '');
          sendJson(res, 200, { pat_configured: meta.configured, pat_last4: meta.last4, updated_at: meta.updated_at }, cors);
          return;
        }
        if (method === 'DELETE') {
          await gh.deletePat(tenantId);
          sendJson(res, 200, { pat_configured: false }, cors);
          return;
        }
      }

      if (method === 'GET' && path === '/api/v1/tenant/credentials') {
        const svc = this.requireTenantService();
        const provider = url.searchParams.get('provider') ?? undefined;
        const activeCounts =
          this.coordinator.countActiveWorkersByCredential(tenantId);
        const credentials = await svc.listCredentials(
          claims,
          provider,
          activeCounts,
        );
        sendJson(res, 200, { tenant_id: tenantId, credentials }, cors);
        return;
      }

      if (method === 'POST' && path === '/api/v1/tenant/credentials') {
        const svc = this.requireTenantService();
        const body = await readJsonBody<CreateCredentialInput>(req);
        const credential = await svc.createCredential(claims, body);
        sendJson(res, 201, { credential }, cors);
        return;
      }

      const credMatch = path.match(/^\/api\/v1\/tenant\/credentials\/([^/]+)$/);
      if (credMatch) {
        const svc = this.requireTenantService();
        const credentialId = decodeURIComponent(credMatch[1]);
        if (method === 'PATCH') {
          const body = await readJsonBody<UpdateCredentialInput>(req);
          const credential = await svc.updateCredential(
            claims,
            credentialId,
            body,
          );
          sendJson(res, 200, { credential }, cors);
          return;
        }
        if (method === 'DELETE') {
          await svc.deleteCredential(claims, credentialId);
          sendJson(
            res,
            200,
            { deleted: true, credential_id: credentialId },
            cors,
          );
          return;
        }
      }

      if (method === 'GET' && path === '/api/v1/tenant/byok') {
        const svc = this.requireTenantService();
        const providers = await svc.listByok(claims);
        sendJson(res, 200, { tenant_id: tenantId, providers }, cors);
        return;
      }

      const byokMatch = path.match(/^\/api\/v1\/tenant\/byok\/([^/]+)$/);
      if (byokMatch) {
        const svc = this.requireTenantService();
        const provider = decodeURIComponent(byokMatch[1]);
        if (method === 'PUT') {
          const body = await readJsonBody<{ api_key?: string; apiKey?: string }>(
            req,
          );
          const rawKey = body.api_key ?? body.apiKey ?? '';
          const meta = await svc.setByok(claims, provider, rawKey);
          sendJson(res, 200, { provider: meta }, cors);
          return;
        }
        if (method === 'DELETE') {
          await svc.deleteByok(claims, provider);
          sendJson(res, 200, { provider, configured: false }, cors);
          return;
        }
      }

      // --- Clean Real Workspace State Endpoints (never 404 on fresh workspaces) ---
      if (method === 'GET' && path === '/api/v1/budget') {
        const budget = await this.computeTenantBudget(claims, tenantId);
        sendJson(res, 200, budget, cors);
        return;
      }

      if (method === 'GET' && path === '/api/v1/account/overview') {
        const overview = await this.buildAccountOverview(claims, tenantId);
        sendJson(res, 200, overview, cors);
        return;
      }

      if (assetAction) {
        const body = await readJsonBody<Record<string, unknown>>(req, this.assetService.bodyLimit);
        if (assetAction === 'policy' || (assetAction === 'collections' && body?.name !== undefined)) {
          if (claims.role !== 'admin' && claims.role !== 'owner') {
            const tenant = await this.tenantService?.getTenantRecordById(tenantId);
            if (!tenant || tenant.owner_sub !== claims.sub) {
              throw new AuthError('Asset settings require the tenant owner or admin', 403);
            }
          }
        }
        sendJson(res, 200, await this.assetService.run(tenantId, assetAction, body), cors);
        return;
      }

      // --- Owner-Only Project Showcase Management Routes ---
      if (path === '/api/v1/showcase' && method === 'GET') {
        await this.assertOwnerForShowcase(claims, tenantId);
        const profile = await this.showcaseService.getOrCreateProfileForTenant(
          tenantId,
          claims.email,
        );
        const showcaseRecords =
          await this.showcaseService.listProjectShowcases(tenantId);
        const byProjectId = new Map(
          showcaseRecords.map((rec) => [rec.project_id, rec]),
        );
        const tenantProjects = this.projectService
          ? await this.projectService.listProjects(tenantId).catch(() => [])
          : [];
        const mergedProjects: Array<{
          project_id: string;
          name: string;
          description?: string;
          showcase?: (typeof showcaseRecords)[number];
        }> = [];
        const seenIds = new Set<string>();
        for (const p of tenantProjects) {
          seenIds.add(p.project_id);
          mergedProjects.push({
            project_id: p.project_id,
            name: p.name,
            ...(p.description ? { description: p.description } : {}),
            showcase: byProjectId.get(p.project_id),
          });
        }
        for (const rec of showcaseRecords) {
          if (!seenIds.has(rec.project_id)) {
            mergedProjects.push({
              project_id: rec.project_id,
              name: rec.title,
              showcase: rec,
            });
          }
        }
        sendJson(
          res,
          200,
          {
            profile,
            public_url: this.showcaseService.buildPublicUrl(profile.handle),
            projects: mergedProjects,
          },
          cors,
        );
        return;
      }

      if (path === '/api/v1/showcase/profile/assets/presign' && method === 'POST') {
        await this.assertOwnerForShowcase(claims, tenantId);
        const body = await readJsonBody<PresignProfileAssetInput>(req);
        const presigned = await this.showcaseService.presignProfileAsset(
          tenantId,
          body,
        );
        sendJson(res, 200, presigned, cors);
        return;
      }

      if (path === '/api/v1/showcase/profile/assets' && method === 'POST') {
        await this.assertOwnerForShowcase(claims, tenantId);
        const body = await readJsonBody<RegisterProfileAssetInput>(req);
        const profile = await this.showcaseService.registerProfileAsset(
          tenantId,
          body,
          claims.email,
        );
        sendJson(
          res,
          200,
          {
            profile,
            public_url: this.showcaseService.buildPublicUrl(profile.handle),
          },
          cors,
        );
        return;
      }

      const showcaseProfileAssetDeleteMatch = path.match(
        /^\/api\/v1\/showcase\/profile\/assets\/([^/]+)$/,
      );
      if (method === 'DELETE' && showcaseProfileAssetDeleteMatch) {
        await this.assertOwnerForShowcase(claims, tenantId);
        const slot = decodeURIComponent(showcaseProfileAssetDeleteMatch[1]);
        const profile = await this.showcaseService.deleteProfileAsset(
          tenantId,
          slot,
          claims.email,
        );
        sendJson(
          res,
          200,
          {
            profile,
            public_url: this.showcaseService.buildPublicUrl(profile.handle),
          },
          cors,
        );
        return;
      }

      if (path === '/api/v1/showcase/design' && method === 'PUT') {
        await this.assertOwnerForShowcase(claims, tenantId);
        const body = await readJsonBody<unknown>(req, 128 * 1024);
        const design = await this.showcaseService.updateDesign(tenantId, body, claims.email);
        sendJson(res, 200, design, cors);
        return;
      }

      if (path === '/api/v1/showcase/profile' && method === 'PATCH') {
        await this.assertOwnerForShowcase(claims, tenantId);
        const body = await readJsonBody<UpdateShowcaseProfileInput>(req);
        const profile = await this.showcaseService.updateProfile(
          tenantId,
          body,
          claims.email,
        );
        sendJson(
          res,
          200,
          {
            profile,
            public_url: this.showcaseService.buildPublicUrl(profile.handle),
          },
          cors,
        );
        return;
      }

      const showcaseMediaOrderMatch = path.match(
        /^\/api\/v1\/showcase\/projects\/([^/]+)\/media\/order$/,
      );
      if (method === 'PUT' && showcaseMediaOrderMatch) {
        await this.assertOwnerForShowcase(claims, tenantId);
        const projectId = decodeURIComponent(showcaseMediaOrderMatch[1]);
        const body = await readJsonBody<ReorderShowcaseMediaInput>(req);
        const showcase = await this.showcaseService.reorderMedia(
          tenantId,
          projectId,
          body.media_ids,
        );
        sendJson(res, 200, { showcase }, cors);
        return;
      }

      const showcaseMediaPresignMatch = path.match(
        /^\/api\/v1\/showcase\/projects\/([^/]+)\/media\/presign$/,
      );
      if (method === 'POST' && showcaseMediaPresignMatch) {
        await this.assertOwnerForShowcase(claims, tenantId);
        const projectId = decodeURIComponent(showcaseMediaPresignMatch[1]);
        if (this.projectService) {
          await this.projectService.getProject(tenantId, projectId);
        }
        const body = await readJsonBody<PresignShowcaseMediaInput>(req);
        const presigned = await this.showcaseService.presignMediaUpload(
          tenantId,
          projectId,
          body,
        );
        sendJson(res, 200, presigned, cors);
        return;
      }

      const showcaseMediaItemMatch = path.match(
        /^\/api\/v1\/showcase\/projects\/([^/]+)\/media\/([^/]+)$/,
      );
      if (showcaseMediaItemMatch) {
        await this.assertOwnerForShowcase(claims, tenantId);
        const projectId = decodeURIComponent(showcaseMediaItemMatch[1]);
        const mediaId = decodeURIComponent(showcaseMediaItemMatch[2]);
        if (method === 'PATCH') {
          const body = await readJsonBody<UpdateShowcaseMediaInput>(req);
          const result = await this.showcaseService.updateMediaStatus(
            tenantId,
            projectId,
            mediaId,
            body,
          );
          sendJson(res, 200, result, cors);
          return;
        }
        if (method === 'DELETE') {
          const showcase = await this.showcaseService.deleteMedia(
            tenantId,
            projectId,
            mediaId,
          );
          sendJson(res, 200, { showcase }, cors);
          return;
        }
      }

      const showcaseMediaRegisterMatch = path.match(
        /^\/api\/v1\/showcase\/projects\/([^/]+)\/media$/,
      );
      if (method === 'POST' && showcaseMediaRegisterMatch) {
        await this.assertOwnerForShowcase(claims, tenantId);
        const projectId = decodeURIComponent(showcaseMediaRegisterMatch[1]);
        const proj = this.projectService
          ? await this.projectService.getProject(tenantId, projectId)
          : undefined;
        const body = await readJsonBody<RegisterShowcaseMediaInput>(req);
        const result = await this.showcaseService.registerMedia(
          tenantId,
          projectId,
          body,
          proj?.name,
        );
        sendJson(res, 201, result, cors);
        return;
      }

      const showcaseReleasePresignMatch = path.match(
        /^\/api\/v1\/showcase\/projects\/([^/]+)\/releases\/presign$/,
      );
      if (method === 'POST' && showcaseReleasePresignMatch) {
        await this.assertOwnerForShowcase(claims, tenantId);
        const projectId = decodeURIComponent(showcaseReleasePresignMatch[1]);
        if (this.projectService) {
          await this.projectService.getProject(tenantId, projectId);
        }
        const body = await readJsonBody<PresignShowcaseReleaseInput>(req);
        const presigned = await this.showcaseService.presignReleaseUpload(
          tenantId,
          projectId,
          body,
        );
        sendJson(res, 200, presigned, cors);
        return;
      }

      const showcaseReleaseItemMatch = path.match(
        /^\/api\/v1\/showcase\/projects\/([^/]+)\/releases\/([^/]+)$/,
      );
      if (showcaseReleaseItemMatch) {
        await this.assertOwnerForShowcase(claims, tenantId);
        const projectId = decodeURIComponent(showcaseReleaseItemMatch[1]);
        const releaseId = decodeURIComponent(showcaseReleaseItemMatch[2]);
        if (method === 'PATCH') {
          const body = await readJsonBody<UpdateShowcaseReleaseInput>(req);
          const result = await this.showcaseService.updateReleaseStatus(
            tenantId,
            projectId,
            releaseId,
            body,
          );
          sendJson(res, 200, result, cors);
          return;
        }
        if (method === 'DELETE') {
          const showcase = await this.showcaseService.deleteRelease(
            tenantId,
            projectId,
            releaseId,
          );
          sendJson(res, 200, { showcase }, cors);
          return;
        }
      }

      const showcaseReleaseRegisterMatch = path.match(
        /^\/api\/v1\/showcase\/projects\/([^/]+)\/releases$/,
      );
      if (method === 'POST' && showcaseReleaseRegisterMatch) {
        await this.assertOwnerForShowcase(claims, tenantId);
        const projectId = decodeURIComponent(showcaseReleaseRegisterMatch[1]);
        const proj = this.projectService
          ? await this.projectService.getProject(tenantId, projectId)
          : undefined;
        const body = await readJsonBody<RegisterShowcaseReleaseInput>(req);
        const result = await this.showcaseService.registerRelease(
          tenantId,
          projectId,
          body,
          proj?.name,
        );
        sendJson(res, 201, result, cors);
        return;
      }

      const showcasePostItemMatch = path.match(
        /^\/api\/v1\/showcase\/projects\/([^/]+)\/posts\/([^/]+)$/,
      );
      if (showcasePostItemMatch) {
        await this.assertOwnerForShowcase(claims, tenantId);
        const projectId = decodeURIComponent(showcasePostItemMatch[1]);
        const postId = decodeURIComponent(showcasePostItemMatch[2]);
        if (method === 'PATCH') {
          const body = await readJsonBody<UpdateShowcasePostInput>(req);
          const result = await this.showcaseService.updatePost(
            tenantId,
            projectId,
            postId,
            body,
          );
          sendJson(res, 200, result, cors);
          return;
        }
        if (method === 'DELETE') {
          const showcase = await this.showcaseService.deletePost(
            tenantId,
            projectId,
            postId,
          );
          sendJson(res, 200, { showcase }, cors);
          return;
        }
      }

      const showcasePostsMatch = path.match(
        /^\/api\/v1\/showcase\/projects\/([^/]+)\/posts$/,
      );
      if (showcasePostsMatch) {
        await this.assertOwnerForShowcase(claims, tenantId);
        const projectId = decodeURIComponent(showcasePostsMatch[1]);
        const proj = this.projectService
          ? await this.projectService.getProject(tenantId, projectId)
          : undefined;
        if (method === 'GET') {
          const posts = await this.showcaseService.listPosts(
            tenantId,
            projectId,
          );
          sendJson(res, 200, { project_id: projectId, posts }, cors);
          return;
        }
        if (method === 'POST') {
          const body = await readJsonBody<CreateShowcasePostInput>(req);
          const result = await this.showcaseService.createPost(
            tenantId,
            projectId,
            body,
            proj?.name,
          );
          sendJson(res, 201, result, cors);
          return;
        }
      }

      const showcaseProjectMatch = path.match(
        /^\/api\/v1\/showcase\/projects\/([^/]+)$/,
      );
      if (showcaseProjectMatch) {
        await this.assertOwnerForShowcase(claims, tenantId);
        const projectId = decodeURIComponent(showcaseProjectMatch[1]);
        const proj = this.projectService
          ? await this.projectService.getProject(tenantId, projectId)
          : undefined;
        if (method === 'GET') {
          const showcase = await this.showcaseService.getProjectShowcase(
            tenantId,
            projectId,
          );
          sendJson(
            res,
            200,
            {
              project_id: projectId,
              ...(proj ? { project_name: proj.name } : {}),
              showcase: showcase ?? null,
            },
            cors,
          );
          return;
        }
        if (method === 'PUT') {
          const body = await readJsonBody<UpsertProjectShowcaseInput>(req);
          const showcase = await this.showcaseService.upsertProjectShowcase(
            tenantId,
            projectId,
            body,
            proj?.name,
          );
          sendJson(res, 200, { showcase }, cors);
          return;
        }
      }

      // --- Zero-Leak Secret Store & Agent Tool Proxy routes ---
      if (method === 'GET' && path === '/api/v1/connectors/templates') {
        const templates = this.connectorService.listTemplates();
        sendJson(res, 200, { templates }, cors);
        return;
      }

      if (method === 'GET' && path === '/api/v1/connectors') {
        const connectors = await this.connectorService.listConnectors(tenantId);
        sendJson(res, 200, { tenant_id: tenantId, connectors }, cors);
        return;
      }

      if (method === 'POST' && path === '/api/v1/connectors') {
        const body = await readJsonBody<CreateConnectorInput>(req);
        const connector = await this.connectorService.createConnector(
          tenantId,
          body,
        );
        sendJson(res, 201, { connector }, cors);
        return;
      }

      const connectorAuditMatch = path.match(
        /^\/api\/v1\/connectors\/([^/]+)\/audit$/,
      );
      if (method === 'GET' && connectorAuditMatch) {
        const connectorName = decodeURIComponent(connectorAuditMatch[1]);
        const limitRaw = Number(url.searchParams.get('limit') ?? '50');
        const limit =
          Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : 50;
        const entries = await this.connectorService.listAudit(
          tenantId,
          connectorName,
          limit,
        );
        sendJson(
          res,
          200,
          { tenant_id: tenantId, connector: connectorName, entries },
          cors,
        );
        return;
      }

      const connectorMatch = path.match(/^\/api\/v1\/connectors\/([^/]+)$/);
      if (connectorMatch) {
        const connectorName = decodeURIComponent(connectorMatch[1]);
        if (method === 'GET') {
          const connector = await this.connectorService.getConnector(
            tenantId,
            connectorName,
          );
          sendJson(res, 200, { connector }, cors);
          return;
        }
        if (method === 'PATCH') {
          const body = await readJsonBody<UpdateConnectorInput>(req);
          const connector = await this.connectorService.updateConnector(
            tenantId,
            connectorName,
            body,
          );
          sendJson(res, 200, { connector }, cors);
          return;
        }
        if (method === 'DELETE') {
          await this.connectorService.deleteConnector(tenantId, connectorName);
          sendJson(
            res,
            200,
            { deleted: true, name: connectorName },
            cors,
          );
          return;
        }
      }

      if (method === 'GET' && path === '/api/v1/tools') {
        const userActor = this.buildUserBoardActor(claims, tenantId);
        const projectFilter =
          (
            url.searchParams.get('project_id') ??
            url.searchParams.get('projectId') ??
            ''
          ).trim() || undefined;
        const tools = await this.connectorService.listToolsForCaller(
          {
            tenantId,
            actorId: userActor.actorId,
            actorRole: userActor.actorRole === 'owner' ? 'owner' : 'foreman',
            ...(projectFilter ? { projectId: projectFilter } : {}),
          },
          this.resolvePublicApiBase(req),
        );
        sendJson(res, 200, { tools }, cors);
        return;
      }

      const toolGuideMatch = path.match(/^\/api\/v1\/tools\/([^/]+)\/guide$/);
      if (method === 'GET' && toolGuideMatch) {
        const connectorName = decodeURIComponent(toolGuideMatch[1]);
        const userActor = this.buildUserBoardActor(claims, tenantId);
        const projectFilter =
          (
            url.searchParams.get('project_id') ??
            url.searchParams.get('projectId') ??
            (typeof req.headers['x-exorig-project-id'] === 'string'
              ? req.headers['x-exorig-project-id']
              : '')
          ).trim() || undefined;
        const guide = await this.connectorService.getToolGuide(
          {
            tenantId,
            actorId: userActor.actorId,
            actorRole: userActor.actorRole === 'owner' ? 'owner' : 'foreman',
            ...(projectFilter ? { projectId: projectFilter } : {}),
          },
          connectorName,
          this.resolvePublicApiBase(req),
        );
        sendJson(res, 200, guide, cors);
        return;
      }

      const toolProxyMatch = path.match(
        /^\/api\/v1\/tool-proxy\/([^/]+)(\/.*)?$/,
      );
      if (toolProxyMatch) {
        const connectorName = decodeURIComponent(toolProxyMatch[1]);
        const upstreamPath = toolProxyMatch[2] || '/';
        const userActor = this.buildUserBoardActor(claims, tenantId);
        const projectHeader =
          typeof req.headers['x-exorig-project-id'] === 'string'
            ? req.headers['x-exorig-project-id'].trim()
            : undefined;
        await this.handleToolProxyRoute(
          req,
          res,
          url,
          method,
          connectorName,
          upstreamPath,
          {
            tenantId,
            actorId: userActor.actorId,
            actorRole: userActor.actorRole === 'owner' ? 'owner' : 'foreman',
            ...(projectHeader ? { projectId: projectHeader } : {}),
          },
          cors,
        );
        return;
      }

      // --- Generic Remote MCP Server Registry & Zero-Leak Streamable HTTP / SSE Proxy ---
      if (method === 'GET' && path === '/api/v1/mcp-servers') {
        const projectFilter =
          (
            url.searchParams.get('project_id') ??
            url.searchParams.get('projectId') ??
            ''
          ).trim() || undefined;
        const enabledOnly =
          url.searchParams.get('enabled_only') === 'true' ||
          url.searchParams.get('enabledOnly') === 'true';
        const servers = await this.remoteMcpServerService.listServers(
          tenantId,
          {
            ...(projectFilter ? { projectId: projectFilter } : {}),
            ...(enabledOnly ? { enabledOnly: true } : {}),
            proxyBaseOrigin: this.resolvePublicApiBase(req),
          },
        );
        sendJson(res, 200, { tenant_id: tenantId, servers }, cors);
        return;
      }

      if (method === 'POST' && path === '/api/v1/mcp-servers') {
        await this.assertOwnerForMcpServers(claims, tenantId);
        const body = await readJsonBody<CreateRemoteMcpServerInput>(req);
        const server = await this.remoteMcpServerService.createServer(
          tenantId,
          body,
          { proxyBaseOrigin: this.resolvePublicApiBase(req) },
        );
        void this.coordinator
          .syncRemoteMcpServersToWorkers(
            tenantId,
            server.project_ids.length > 0 ? server.project_ids : undefined,
          )
          .catch(() => undefined);
        sendJson(res, 201, { server }, cors);
        return;
      }

      const mcpTestMatch = path.match(/^\/api\/v1\/mcp-servers\/([^/]+)\/test$/);
      if (method === 'POST' && mcpTestMatch) {
        await this.assertOwnerForMcpServers(claims, tenantId);
        const serverName = decodeURIComponent(mcpTestMatch[1]);
        const result = await this.remoteMcpServerService.testServer(
          tenantId,
          serverName,
        );
        sendJson(res, 200, result, cors);
        return;
      }

      const mcpAuditMatch = path.match(
        /^\/api\/v1\/mcp-servers\/([^/]+)\/audit$/,
      );
      if (method === 'GET' && mcpAuditMatch) {
        await this.assertOwnerForMcpServers(claims, tenantId);
        const serverName = decodeURIComponent(mcpAuditMatch[1]);
        const limitRaw = Number(url.searchParams.get('limit') ?? '50');
        const limit =
          Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : 50;
        const entries = await this.remoteMcpServerService.listAuditEntries(
          tenantId,
          serverName,
          limit,
        );
        sendJson(
          res,
          200,
          { tenant_id: tenantId, server: serverName, entries },
          cors,
        );
        return;
      }

      const mcpServerMatch = path.match(/^\/api\/v1\/mcp-servers\/([^/]+)$/);
      if (mcpServerMatch) {
        const serverName = decodeURIComponent(mcpServerMatch[1]);
        if (method === 'GET') {
          const server = await this.remoteMcpServerService.getServer(
            tenantId,
            serverName,
            { proxyBaseOrigin: this.resolvePublicApiBase(req) },
          );
          sendJson(res, 200, { server }, cors);
          return;
        }
        if (method === 'PATCH') {
          await this.assertOwnerForMcpServers(claims, tenantId);
          const previous = await this.remoteMcpServerService
            .getServer(tenantId, serverName)
            .catch(() => undefined);
          const body = await readJsonBody<UpdateRemoteMcpServerInput>(req);
          const server = await this.remoteMcpServerService.updateServer(
            tenantId,
            serverName,
            body,
            { proxyBaseOrigin: this.resolvePublicApiBase(req) },
          );
          const affectedProjects =
            !previous ||
            previous.project_ids.length === 0 ||
            server.project_ids.length === 0
              ? undefined
              : Array.from(
                  new Set([...previous.project_ids, ...server.project_ids]),
                );
          void this.coordinator
            .syncRemoteMcpServersToWorkers(tenantId, affectedProjects)
            .catch(() => undefined);
          sendJson(res, 200, { server }, cors);
          return;
        }
        if (method === 'DELETE') {
          await this.assertOwnerForMcpServers(claims, tenantId);
          const previous = await this.remoteMcpServerService
            .getServer(tenantId, serverName)
            .catch(() => undefined);
          await this.remoteMcpServerService.deleteServer(tenantId, serverName);
          const affectedProjects =
            previous && previous.project_ids.length > 0
              ? previous.project_ids
              : undefined;
          void this.coordinator
            .syncRemoteMcpServersToWorkers(tenantId, affectedProjects)
            .catch(() => undefined);
          sendJson(res, 200, { deleted: true, name: serverName }, cors);
          return;
        }
      }

      const mcpProxyMatch = path.match(
        /^\/api\/v1\/mcp-proxy\/([^/]+)(\/.*)?$/,
      );
      if (mcpProxyMatch) {
        const serverName = decodeURIComponent(mcpProxyMatch[1]);
        const subPath = mcpProxyMatch[2];
        const userActor = this.buildUserBoardActor(claims, tenantId);
        const projectHeader =
          typeof req.headers['x-exorig-project-id'] === 'string'
            ? req.headers['x-exorig-project-id'].trim()
            : undefined;
        await this.handleMcpProxyRoute(
          req,
          res,
          url,
          method,
          serverName,
          subPath,
          {
            tenantId,
            actorId: userActor.actorId,
            actorRole: userActor.actorRole === 'owner' ? 'owner' : 'foreman',
            ...(projectHeader ? { projectId: projectHeader } : {}),
          },
          cors,
        );
        return;
      }

      if (method === 'GET' && path === '/api/v1/approvals') {
        const projectFilter =
          url.searchParams.get('project_id') ??
          url.searchParams.get('projectId') ??
          undefined;
        const approvals = this.coordinator.listPendingApprovals(
          tenantId,
          projectFilter,
        );
        sendJson(res, 200, { tenant_id: tenantId, approvals }, cors);
        return;
      }

      if (method === 'GET' && path === '/api/v1/checkpoints') {
        const projectIdQuery = (
          url.searchParams.get('project_id') ??
          url.searchParams.get('projectId') ??
          ''
        ).trim();
        if (projectIdQuery) {
          const listing = await this.checkpointService.listCheckpoints(
            tenantId,
            projectIdQuery,
          );
          sendJson(
            res,
            200,
            { tenant_id: tenantId, ...listing },
            cors,
          );
          return;
        }
        const checkpoints = await this.fetchL2Collection(
          '/v1/checkpoints',
          tenantId,
          req.headers.authorization,
          'checkpoints',
        );
        sendJson(res, 200, { tenant_id: tenantId, checkpoints }, cors);
        return;
      }

      if (method === 'GET' && path === '/api/v1/leases') {
        const leases = await this.fetchL2Collection(
          '/v1/leases',
          tenantId,
          req.headers.authorization,
          'leases',
        );
        sendJson(res, 200, { tenant_id: tenantId, leases }, cors);
        return;
      }

      // --- Projects & Multi-Repo Mounts routes (strictly tenant-scoped) ---
      if (method === 'GET' && path === '/api/v1/projects') {
        const svc = this.requireProjectService();
        const projects = await svc.listProjects(tenantId);
        sendJson(res, 200, { tenant_id: tenantId, projects }, cors);
        return;
      }

      if (method === 'POST' && path === '/api/v1/projects') {
        const svc = this.requireProjectService();
        const body = await readJsonBody<CreateProjectInput>(req);
        const project = await svc.createProject(tenantId, body);
        sendJson(res, 201, { project }, cors);
        return;
      }

      // --- Per-Project Append-Only Event Board & Task Coordination routes ---
      const boardRouteMatch = path.match(
        /^\/api\/v1\/projects\/([^/]+)\/board(\/.*)?$/,
      );
      if (boardRouteMatch) {
        const reqProjectId = decodeURIComponent(boardRouteMatch[1]);
        const boardSubPath = boardRouteMatch[2] ?? '';
        const userActor = this.buildUserBoardActor(claims, tenantId);
        await this.handleBoardRoute(
          req,
          res,
          url,
          method,
          reqProjectId,
          boardSubPath,
          userActor,
          cors,
        );
        return;
      }

      // --- Per-Project Milestone Checkpoints routes (preserve POST .../checkpoints/:cpId/export) ---
      const checkpointsRouteMatch = path.match(
        /^\/api\/v1\/projects\/([^/]+)\/checkpoints(\/.*)?$/,
      );
      if (
        checkpointsRouteMatch &&
        !(
          method === 'POST' &&
          /^\/[^/]+\/export$/.test(checkpointsRouteMatch[2] ?? '')
        )
      ) {
        const reqProjectId = decodeURIComponent(checkpointsRouteMatch[1]);
        const cpSubPath = checkpointsRouteMatch[2] ?? '';
        const cpActor = await this.buildUserCheckpointActor(claims, tenantId);
        await this.handleCheckpointsRoute(
          req,
          res,
          method,
          reqProjectId,
          cpSubPath,
          cpActor,
          cors,
        );
        return;
      }

      const projectMatch = path.match(/^\/api\/v1\/projects\/([^/]+)(\/.*)?$/);
      if (projectMatch) {
        const svc = this.requireProjectService();
        const projectId = decodeURIComponent(projectMatch[1]);
        const subPath = projectMatch[2] ?? '';

        if (method === 'GET' && subPath === '') {
          const project = await svc.getProject(tenantId, projectId);
          sendJson(res, 200, { project }, cors);
          return;
        }
        if (method === 'PATCH' && subPath === '') {
          const body = await readJsonBody<UpdateProjectInput>(req);
          const project = await svc.updateProject(tenantId, projectId, body);
          sendJson(res, 200, { project }, cors);
          return;
        }
        if (method === 'DELETE' && subPath === '') {
          await svc.deleteProject(tenantId, projectId);
          sendJson(res, 200, { deleted: true, project_id: projectId }, cors);
          return;
        }
        if (method === 'POST' && subPath === '/repos') {
          const body = await readJsonBody<AddProjectRepoInput>(req);
          const resData = await svc.addRepo(tenantId, projectId, body);
          sendJson(res, 201, resData, cors);
          return;
        }
        if (method === 'POST' && subPath === '/repos/sync') {
          const authHeader =
            typeof req.headers.authorization === 'string'
              ? req.headers.authorization
              : undefined;
          let gitToken: string | undefined;
          if (this.githubService) {
            try {
              gitToken =
                await this.githubService.resolveTransientGitToken(tenantId);
            } catch {
              gitToken = undefined;
            }
          }
          const syncRes = await svc.syncRepos(
            tenantId,
            projectId,
            authHeader,
            gitToken,
          );
          sendJson(res, 200, syncRes, cors);
          return;
        }
        const cpExportMatch = subPath.match(
          /^\/checkpoints\/([^/]+)\/export$/,
        );
        if (method === 'POST' && cpExportMatch) {
          const gh = this.requireGitHubService();
          const checkpointId = decodeURIComponent(cpExportMatch[1]);
          const project = await svc.getProject(tenantId, projectId);
          const authHeader =
            typeof req.headers.authorization === 'string'
              ? req.headers.authorization
              : undefined;
          const exported = await gh.exportProjectCheckpoint(
            tenantId,
            project,
            checkpointId,
            authHeader,
          );
          sendJson(res, 200, exported, cors);
          return;
        }
        const repoMatch = subPath.match(/^\/repos\/([^/]+)$/);
        if (repoMatch) {
          const repoId = decodeURIComponent(repoMatch[1]);
          if (method === 'PATCH') {
            const body = await readJsonBody<UpdateProjectRepoInput>(req);
            const resData = await svc.updateRepo(
              tenantId,
              projectId,
              repoId,
              body,
            );
            sendJson(res, 200, resData, cors);
            return;
          }
          if (method === 'DELETE') {
            const project = await svc.removeRepo(tenantId, projectId, repoId);
            sendJson(
              res,
              200,
              { deleted: true, repo_id: repoId, project },
              cors,
            );
            return;
          }
        }
      }

      // --- Tenant-scoped real-time SSE events stream ---
      if (method === 'GET' && path === '/api/v1/events') {
        const workerIdFilter =
          (
            url.searchParams.get('worker_id') ??
            url.searchParams.get('workerId') ??
            ''
          ).trim() || undefined;
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
          ...cors,
        });
        res.write(': connected\n\n');
        const heartbeat = setInterval(() => {
          if (!res.writableEnded && !res.destroyed) {
            res.write(': ping\n\n');
          }
        }, 20_000);
        heartbeat.unref?.();
        const client: SseClientRecord = {
          res,
          tenantId,
          workerIdFilter,
          heartbeat,
        };
        this.sseClients.add(client);
        req.on('close', () => {
          clearInterval(heartbeat);
          this.sseClients.delete(client);
        });
        return;
      }

      // --- Worker & Coordinator routes (strictly tenant-scoped) ---
      if (method === 'GET' && path === '/api/v1/workers') {
        const projectFilter =
          url.searchParams.get('project_id') ??
          url.searchParams.get('projectId') ??
          undefined;
        sendJson(
          res,
          200,
          {
            tenantId,
            workers: this.coordinator.listWorkers(tenantId, projectFilter),
          },
          cors,
        );
        return;
      }

      if (method === 'POST' && path === '/api/v1/workers') {
        const body = await readJsonBody<{
          workerId?: string;
          worker_id?: string;
          idempotency_key?: string;
          projectId?: string;
          project_id?: string;
          role?: WorkerRole;
          round?: number;
          credentialId?: string;
          credential_id?: string;
          provider?: MachineProviderKind;
          imageId?: string;
          image_id?: string;
          model?: string;
          effort?: string;
          autoPushBranch?: string;
          auto_push_branch?: string;
          autoPushCommittedOnly?: boolean;
          auto_push_committed_only?: boolean;
          autoPushCreatePr?: boolean;
          auto_push_create_pr?: boolean;
          autoPushIntervalMinutes?: number;
          auto_push_interval_minutes?: number;
          autoCollectArtifactsDir?: string;
          auto_collect_artifacts_dir?: string;
          async?: boolean;
          agentProfile: AgentProfileId;
          machineSpec: RawMachineSpecInput;
          objective: string;
          cwd?: string;
        }>(req);

        const requestedWorkerId = (
          body.workerId ??
          body.worker_id ??
          body.idempotency_key
        )?.trim();

        // Idempotent workerId deduplication: never spawn duplicate compute on retries
        if (requestedWorkerId) {
          const existing = this.coordinator.getWorker(
            tenantId,
            requestedWorkerId,
          );
          if (existing) {
            sendJson(res, 200, { worker: existing }, cors);
            return;
          }
        }

        const isAsync =
          body.async === true ||
          url.searchParams.get('async') === '1' ||
          url.searchParams.get('async') === 'true';

        // Pre-validate tenant budget & concurrent machine limits before accepting async 202
        if (isAsync) {
          await this.assertTenantCanLaunchWorker(claims, tenantId);
        }

        let selectedCredId = body.credential_id ?? body.credentialId;
        let selectedCredLabel: string | undefined;
        if (this.tenantService) {
          const activeCounts =
            this.coordinator.countActiveWorkersByCredential(tenantId);
          const selected = await this.tenantService.selectCredentialForWorker(
            tenantId,
            body.agentProfile,
            selectedCredId,
            activeCounts,
          );
          selectedCredId = selected?.credential_id;
          selectedCredLabel = selected?.label;
        } else if (selectedCredId === 'auto') {
          selectedCredId = undefined;
        }

        const resolvedProjectId = body.project_id ?? body.projectId;
        const requestedRoleRaw = (body.role ?? 'worker').trim().toLowerCase();
        if (requestedRoleRaw !== 'worker' && requestedRoleRaw !== 'foreman') {
          sendJson(
            res,
            400,
            { error: `Invalid worker role "${String(body.role)}" (expected worker or foreman)` },
            cors,
          );
          return;
        }
        const resolvedRole: WorkerRole = requestedRoleRaw;
        if (resolvedRole === 'foreman') {
          const jwtRole = (claims.role ?? 'owner').trim().toLowerCase();
          if (jwtRole !== 'admin' && jwtRole !== 'owner') {
            sendJson(
              res,
              403,
              {
                error: 'Only workspace owners may spawn role="foreman" workers',
                code: 'cannot_grant_foreman_role',
              },
              cors,
            );
            return;
          }
          if (!resolvedProjectId) {
            sendJson(
              res,
              400,
              {
                error: 'project_id is required when spawning a foreman worker',
                code: 'project_required',
              },
              cors,
            );
            return;
          }
        }
        let resolvedImageId = (
          body.image_id ??
          body.imageId ??
          body.machineSpec?.imageId ??
          body.machineSpec?.image_id ??
          ''
        ).trim();

        // Inherit project.default_image_id automatically when no explicit image override was passed
        if (!resolvedImageId && resolvedProjectId && this.projectService) {
          try {
            const proj = await this.projectService.getProject(
              tenantId,
              resolvedProjectId,
            );
            if (proj.default_image_id?.trim()) {
              resolvedImageId = proj.default_image_id.trim();
            }
          } catch {
            // Project lookup is best-effort if project is unseeded in unit tests
          }
        }

        const mergedSpec = normalizeMachineSpec(body.machineSpec, {
          provider: body.provider,
          imageId: resolvedImageId || undefined,
        });

        this.coordinator.validateMachineSpec(mergedSpec);

        const worker = await this.coordinator.createWorker({
          workerId: requestedWorkerId || undefined,
          tenantId,
          projectId: resolvedProjectId,
          role: resolvedRole,
          round: body.round,
          credentialId: selectedCredId,
          credentialLabel: selectedCredLabel,
          agentProfile: body.agentProfile,
          model: body.model,
          effort: body.effort,
          autoPushBranch: body.auto_push_branch ?? body.autoPushBranch,
          autoPushCommittedOnly:
            body.auto_push_committed_only ?? body.autoPushCommittedOnly,
          autoPushCreatePr:
            body.auto_push_create_pr ?? body.autoPushCreatePr,
          autoPushIntervalMinutes:
            body.auto_push_interval_minutes ?? body.autoPushIntervalMinutes,
          autoCollectArtifactsDir:
            body.auto_collect_artifacts_dir ?? body.autoCollectArtifactsDir,
          machineSpec: mergedSpec,
          objective: body.objective ?? '',
          cwd: body.cwd,
          async: isAsync,
        });
        sendJson(res, isAsync ? 202 : 201, { worker }, cors);
        return;
      }

      if (method === 'POST' && path === '/api/v1/emergency-stop') {
        const summary = await this.coordinator.emergencyStopAll(tenantId);
        sendJson(res, 200, summary, cors);
        return;
      }

      const workerMatch = path.match(/^\/api\/v1\/workers\/([^/]+)(\/.*)?$/);
      if (workerMatch) {
        const workerId = decodeURIComponent(workerMatch[1]);
        const subPath = workerMatch[2] ?? '';

        if (method === 'GET' && subPath === '') {
          const worker = this.coordinator.getWorker(tenantId, workerId);
          if (!worker) {
            sendJson(res, 404, { error: 'Worker not found' }, cors);
            return;
          }
          sendJson(res, 200, { worker }, cors);
          return;
        }

        if (method === 'DELETE' && subPath === '') {
          const body = await readJsonBody<{ force?: boolean }>(req).catch(
            () => ({}) as { force?: boolean },
          );
          const forceParam = url.searchParams.get('force');
          const force =
            body.force === true || forceParam === 'true' || forceParam === '1';
          const result = await this.coordinator.destroyWorker(
            tenantId,
            workerId,
            { force },
          );
          sendJson(res, 200, result, cors);
          return;
        }

        if (method === 'POST' && subPath === '/prompt') {
          const body = await readJsonBody<{
            prompt: string;
            model?: string;
            effort?: string;
          }>(req);
          const result = await this.coordinator.promptWorker(
            tenantId,
            workerId,
            body.prompt,
            { model: body.model, effort: body.effort },
          );
          sendJson(res, 200, { result }, cors);
          return;
        }

        if (subPath === '/queue') {
          if (method === 'GET') {
            const queueState = this.coordinator.getPromptQueue(
              tenantId,
              workerId,
            );
            sendJson(res, 200, queueState, cors);
            return;
          }
          if (method === 'POST') {
            const body = await readJsonBody<{
              prompts?: Array<
                string | { prompt: string; model?: string; effort?: string }
              >;
              prompt?: string;
              model?: string;
              effort?: string;
            }>(req);
            const items =
              Array.isArray(body.prompts) && body.prompts.length > 0
                ? body.prompts
                : body.prompt
                  ? [
                      {
                        prompt: body.prompt,
                        model: body.model,
                        effort: body.effort,
                      },
                    ]
                  : [];
            const queued = await this.coordinator.enqueuePrompts(
              tenantId,
              workerId,
              items,
            );
            sendJson(res, 200, queued, cors);
            return;
          }
          if (method === 'DELETE') {
            const cleared = await this.coordinator.clearPromptQueue(
              tenantId,
              workerId,
            );
            sendJson(res, 200, cleared, cors);
            return;
          }
        }

        if (method === 'POST' && subPath === '/interrupt') {
          const result = await this.coordinator.interruptWorker(
            tenantId,
            workerId,
          );
          sendJson(res, 200, result, cors);
          return;
        }

        if (method === 'POST' && subPath === '/spot-interruption') {
          const body = await readJsonBody<{
            action?: string;
            notice_time?: string;
            noticeTime?: string;
            auto_heal?: boolean;
            autoHeal?: boolean;
            wait_for_heal?: boolean;
            waitForHeal?: boolean;
          }>(req);
          const result = await this.coordinator.handleSpotInterruption(
            tenantId,
            workerId,
            {
              action: body.action,
              noticeTime: body.noticeTime ?? body.notice_time,
              autoHeal: body.autoHeal ?? body.auto_heal,
              waitForHeal: body.waitForHeal ?? body.wait_for_heal,
            },
          );
          sendJson(res, 200, result, cors);
          return;
        }

        if (method === 'POST' && subPath === '/steer') {
          const body = await readJsonBody<{
            prompt: string;
            model?: string;
            effort?: string;
          }>(req);
          const result = await this.coordinator.steerWorker(
            tenantId,
            workerId,
            {
              prompt: body.prompt,
              model: body.model,
              effort: body.effort,
            },
          );
          sendJson(res, 200, result, cors);
          return;
        }

        if (method === 'GET' && subPath === '/wait') {
          const timeoutRaw = Number(
            url.searchParams.get('timeout_sec') ??
              url.searchParams.get('timeoutSec') ??
              '45',
          );
          const includeQueueRaw = (
            url.searchParams.get('include_queue') ??
            url.searchParams.get('includeQueue') ??
            'false'
          )
            .trim()
            .toLowerCase();
          const includeQueue =
            includeQueueRaw === 'true' || includeQueueRaw === '1';
          const result = await this.coordinator.waitForWorker(
            tenantId,
            workerId,
            {
              timeoutSec: Number.isFinite(timeoutRaw) ? timeoutRaw : 45,
              includeQueue,
            },
          );
          sendJson(res, 200, result, cors);
          return;
        }

        if (method === 'POST' && subPath === '/sync') {
          const body = await readJsonBody<{
            repo?: string;
            alias?: string;
            mount_path?: string;
            mountPath?: string;
            remote?: string;
            mode?: 'fetch' | 'merge' | 'rebase';
            ref?: string;
          }>(req);
          const result = await this.coordinator.syncWorker(tenantId, workerId, {
            repo: body.repo,
            alias: body.alias,
            mount_path: body.mount_path ?? body.mountPath,
            remote: body.remote,
            mode: body.mode,
            ref: body.ref,
          });
          sendJson(res, 200, result, cors);
          return;
        }

        if (method === 'POST' && subPath === '/push') {
          const body = await readJsonBody<{
            alias?: string;
            mount_path?: string;
            mountPath?: string;
            branch?: string;
            commit_message?: string;
            commitMessage?: string;
            committed_only?: boolean;
            committedOnly?: boolean;
            include_dirty?: boolean;
            includeDirty?: boolean;
            dry_run?: boolean;
            dryRun?: boolean;
            create_pr?: boolean;
            createPr?: boolean;
            pr_title?: string;
            prTitle?: string;
            pr_body?: string;
            prBody?: string;
            base_branch?: string;
            baseBranch?: string;
          }>(req);
          const result = await this.coordinator.pushWorker(tenantId, workerId, {
            alias: body.alias,
            mount_path: body.mount_path ?? body.mountPath,
            branch: body.branch,
            commit_message: body.commit_message ?? body.commitMessage,
            committed_only: body.committed_only ?? body.committedOnly,
            include_dirty: body.include_dirty ?? body.includeDirty,
            dry_run: body.dry_run ?? body.dryRun,
            create_pr: body.create_pr ?? body.createPr,
            pr_title: body.pr_title ?? body.prTitle,
            pr_body: body.pr_body ?? body.prBody,
            base_branch: body.base_branch ?? body.baseBranch,
          });
          sendJson(res, 200, result, cors);
          return;
        }

        if (method === 'POST' && subPath === '/resume') {
          const body = await readJsonBody<{
            agentProfile?: AgentProfileId;
            agent_profile?: AgentProfileId;
            credentialId?: string;
            credential_id?: string;
            model?: string;
            effort?: string;
            autoPushBranch?: string;
            auto_push_branch?: string;
            autoPushCommittedOnly?: boolean;
            auto_push_committed_only?: boolean;
            autoPushCreatePr?: boolean;
            auto_push_create_pr?: boolean;
            autoPushIntervalMinutes?: number;
            auto_push_interval_minutes?: number;
            autoCollectArtifactsDir?: string;
            auto_collect_artifacts_dir?: string;
            machineSpec?: RawMachineSpecInput;
            async?: boolean;
          }>(req);
          const existing = this.coordinator.getWorker(tenantId, workerId);
          if (!existing) {
            sendJson(res, 404, { error: 'Worker not found' }, cors);
            return;
          }
          const isAsync =
            body.async === true ||
            url.searchParams.get('async') === '1' ||
            url.searchParams.get('async') === 'true';
          if (isAsync) {
            await this.assertTenantCanLaunchWorker(claims, tenantId);
          }

          const requestedAgent = body.agentProfile ?? body.agent_profile;
          const nextAgentProfile = requestedAgent ?? existing.agentProfile;
          const explicitCredId = body.credential_id ?? body.credentialId;
          const existingCredId = existing.credential_id ?? existing.credentialId;
          const needsCredReselect =
            nextAgentProfile !== existing.agentProfile ||
            Boolean(explicitCredId) ||
            !existingCredId;

          let resolvedCredId: string | undefined;
          let resolvedCredLabel: string | undefined;
          if (needsCredReselect && this.tenantService) {
            const activeCounts =
              this.coordinator.countActiveWorkersByCredential(tenantId);
            const selected = await this.tenantService.selectCredentialForWorker(
              tenantId,
              nextAgentProfile,
              explicitCredId ?? 'auto',
              activeCounts,
            );
            resolvedCredId = selected?.credential_id ?? '';
            resolvedCredLabel = selected?.label;
          } else if (explicitCredId && explicitCredId !== 'auto') {
            resolvedCredId = explicitCredId;
          }

          const worker = await this.coordinator.resumeWorker({
            tenantId,
            workerId,
            agentProfile: requestedAgent,
            credentialId: resolvedCredId,
            credentialLabel: resolvedCredLabel,
            model: body.model,
            effort: body.effort,
            autoPushBranch: body.auto_push_branch ?? body.autoPushBranch,
            autoPushCommittedOnly:
              body.auto_push_committed_only ?? body.autoPushCommittedOnly,
            autoPushCreatePr:
              body.auto_push_create_pr ?? body.autoPushCreatePr,
            autoPushIntervalMinutes:
              body.auto_push_interval_minutes ?? body.autoPushIntervalMinutes,
            autoCollectArtifactsDir:
              body.auto_collect_artifacts_dir ?? body.autoCollectArtifactsDir,
            machineSpec: body.machineSpec
              ? normalizeMachineSpec(body.machineSpec)
              : undefined,
            async: isAsync,
          });
          sendJson(res, isAsync ? 202 : 200, { worker }, cors);
          return;
        }

        if (method === 'GET' && subPath === '/artifacts') {
          const worker = this.coordinator.getWorker(tenantId, workerId);
          if (!worker) {
            sendJson(res, 404, { error: 'Worker not found' }, cors);
            return;
          }
          const listing = await this.artifactService.listArtifacts(
            tenantId,
            workerId,
          );
          sendJson(res, 200, listing, cors);
          return;
        }

        if (method === 'POST' && subPath === '/artifacts/presign') {
          const worker = this.coordinator.getWorker(tenantId, workerId);
          if (!worker) {
            sendJson(res, 404, { error: 'Worker not found' }, cors);
            return;
          }
          const body = await readJsonBody<{
            filename?: string;
            content_type?: string;
            contentType?: string;
          }>(req);
          const presigned = await this.artifactService.presignUpload(
            tenantId,
            workerId,
            body.filename ?? '',
            body.content_type ?? body.contentType,
          );
          sendJson(res, 200, presigned, cors);
          return;
        }

        if (method === 'POST' && subPath === '/artifacts/pull-dir') {
          const worker = this.coordinator.getWorker(tenantId, workerId);
          if (!worker) {
            sendJson(res, 404, { error: 'Worker not found' }, cors);
            return;
          }
          const body = await readJsonBody<{
            dir?: string;
            extensions?: string[];
            max_files?: number;
            maxFiles?: number;
          }>(req);
          const result = await this.coordinator.pullWorkerArtifactsDir(
            tenantId,
            workerId,
            {
              dir: body.dir ?? '',
              extensions: body.extensions,
              maxFiles: body.max_files ?? body.maxFiles,
            },
            this.artifactService,
          );
          sendJson(res, 200, result, cors);
          return;
        }

        if (method === 'POST' && subPath === '/artifacts/pull') {
          const worker = this.coordinator.getWorker(tenantId, workerId);
          if (!worker) {
            sendJson(res, 404, { error: 'Worker not found' }, cors);
            return;
          }
          const body = await readJsonBody<{
            path?: string;
            filename?: string;
            content_type?: string;
            contentType?: string;
          }>(req);
          const containerPath = (body.path ?? '').trim();
          if (!containerPath) {
            throw new ArtifactError('path is required', 400);
          }
          if (
            containerPath.includes('\0') ||
            containerPath.split(/[\\/]/).includes('..')
          ) {
            throw new ArtifactError(
              `Invalid container path "${containerPath}": path traversal is forbidden`,
              400,
            );
          }
          const targetFilename =
            (body.filename ?? '').trim() ||
            nodePath.posix.basename(containerPath.replaceAll('\\', '/'));
          const presigned = await this.artifactService.presignUpload(
            tenantId,
            workerId,
            targetFilename,
            body.content_type ?? body.contentType,
          );
          const uploaded = await this.coordinator.pullWorkerArtifact(
            tenantId,
            workerId,
            {
              path: containerPath,
              uploadUrl: presigned.upload_url,
              contentType: presigned.content_type,
            },
          );
          const finalContentType =
            uploaded.content_type || presigned.content_type;
          this.artifactService.recordUploadedArtifact({
            key: presigned.key,
            filename: presigned.filename,
            content_type: finalContentType,
            size_bytes: uploaded.size_bytes,
          });
          const previewUrl = await this.artifactService.presignPreview(
            presigned.key,
          );
          sendJson(
            res,
            200,
            {
              worker_id: workerId,
              key: presigned.key,
              filename: presigned.filename,
              size_bytes: uploaded.size_bytes,
              content_type: finalContentType,
              preview_url: previewUrl,
            },
            cors,
          );
          return;
        }

        if (method === 'GET' && subPath === '/ttl') {
          const ttlInfo = await this.coordinator.getWorkerTtl(
            tenantId,
            workerId,
          );
          sendJson(res, 200, ttlInfo, cors);
          return;
        }

        if (method === 'POST' && subPath === '/extend') {
          const body = await readJsonBody<{
            add_minutes?: number;
            addMinutes?: number;
            ttl_max_minutes?: number;
            ttlMaxMinutes?: number;
          }>(req);
          const result = await this.coordinator.extendWorkerTtl(
            tenantId,
            workerId,
            body,
          );
          sendJson(res, 200, result, cors);
          return;
        }

        if (method === 'GET' && subPath === '/logs') {
          const sinceRaw = Number(url.searchParams.get('since') ?? '0');
          const tailRaw = Number(url.searchParams.get('tail') ?? '200');
          const logs = await this.coordinator.getWorkerLogs(
            tenantId,
            workerId,
            {
              since: Number.isFinite(sinceRaw) ? sinceRaw : 0,
              tail: Number.isFinite(tailRaw) ? tailRaw : 200,
            },
          );
          sendJson(res, 200, logs, cors);
          return;
        }

        if (method === 'POST' && subPath === '/stop') {
          const body = await readJsonBody<{ destroyMachine?: boolean }>(req);
          const worker = await this.coordinator.stopWorker(tenantId, workerId, {
            destroyMachine: body.destroyMachine,
          });
          const snapshotSaved =
            worker.last_snapshot_saved ?? !worker.last_snapshot_error;
          sendJson(
            res,
            200,
            {
              worker,
              snapshot_saved: snapshotSaved,
              snapshot_seq: worker.latestSnapshotSeq,
              ...(worker.last_snapshot_error
                ? { snapshot_error: worker.last_snapshot_error }
                : {}),
            },
            cors,
          );
          return;
        }

        if (method === 'POST' && subPath === '/desktop-session') {
          const target = this.coordinator.getDesktopTarget(tenantId, workerId);
          this.pruneExpiredDcvTickets();
          const nowMs = Date.now();
          const expiresAtMs = nowMs + this.dcvTicketTtlMs;
          // Reuse an active ticket for the same (tenantId, workerId, privateIp) and slide its expiry
          // so browser DCV sessions/cookies survive re-opening without re-authentication churn.
          let entry: DcvTicketEntry | undefined;
          for (const existing of this.dcvTickets.values()) {
            if (
              existing.tenantId === tenantId &&
              existing.workerId === workerId &&
              existing.privateIp === target.privateIp &&
              existing.expiresAtMs > nowMs
            ) {
              existing.expiresAtMs = expiresAtMs;
              existing.username = target.username;
              existing.password = target.password;
              entry = existing;
              break;
            }
          }
          if (!entry) {
            const ticket = crypto.randomBytes(32).toString('hex');
            entry = {
              ticket,
              tenantId,
              workerId,
              machineId: target.machineId,
              privateIp: target.privateIp,
              dcvPort: this.dcvPort,
              username: target.username,
              password: target.password,
              expiresAtMs,
            };
            this.dcvTickets.set(ticket, entry);
          }
          const publicBase = this.resolvePublicApiBase(req);
          sendJson(
            res,
            200,
            {
              url: `${publicBase}/dcv/${entry.ticket}/`,
              username: entry.username,
              password: entry.password,
              auto_login: true,
              expires_at: new Date(expiresAtMs).toISOString(),
              protocol: 'nice-dcv',
              machine_id: entry.machineId,
            },
            cors,
          );
          return;
        }

        if (method === 'POST' && subPath === '/display-stream') {
          const body = await readJsonBody<Partial<DisplayStreamOptions>>(req);
          const ticket = await this.coordinator.getDisplayStreamUrl(
            tenantId,
            workerId,
            {
              ttlMinutes: body.ttlMinutes ?? 30,
              maxBitrateKbps: body.maxBitrateKbps,
            },
          );
          sendJson(res, 200, { ticket }, cors);
          return;
        }

        const approvalMatch = subPath.match(/^\/approvals\/([^/]+)$/);
        if (method === 'POST' && approvalMatch) {
          const approvalId = decodeURIComponent(approvalMatch[1]);
          const body = await readJsonBody<{ outcome: AcpPermissionOutcome }>(req);
          const worker = await this.coordinator.resolveApproval(
            tenantId,
            workerId,
            approvalId,
            body.outcome,
          );
          sendJson(res, 200, { worker }, cors);
          return;
        }
      }

      sendJson(res, 404, { error: 'Route not found' }, cors);
    } catch (err) {
      if (err instanceof AuthError) {
        sendJson(res, err.statusCode, { error: err.message }, cors);
        return;
      }
      if (err instanceof BoardError) {
        if (err.statusCode === 402 && err.code === 'round_budget_exceeded') {
          sendJson(
            res,
            402,
            {
              error: err.code,
              code: err.code,
              message: err.message,
              ...(err.details ?? {}),
            },
            cors,
          );
          return;
        }
        sendJson(
          res,
          err.statusCode,
          {
            error: err.message,
            code: err.code,
            ...(err.details ?? {}),
          },
          cors,
        );
        return;
      }
      if (err instanceof ConnectorError) {
        if (
          err.statusCode === 402 &&
          (err.code === 'round_budget_exceeded' ||
            err.code === 'budget_exceeded')
        ) {
          sendJson(
            res,
            402,
            {
              error: err.code,
              code: err.code,
              message: err.message,
              ...(err.details ?? {}),
            },
            cors,
          );
          return;
        }
        sendJson(
          res,
          err.statusCode,
          {
            error: err.message,
            code: err.code,
            ...(err.details ?? {}),
          },
          cors,
        );
        return;
      }
      if (err instanceof McpServerError) {
        if (
          err.statusCode === 402 &&
          (err.code === 'round_budget_exceeded' ||
            err.code === 'budget_exceeded')
        ) {
          sendJson(
            res,
            402,
            {
              error: err.code,
              code: err.code,
              message: err.message,
              ...(err.details ?? {}),
            },
            cors,
          );
          return;
        }
        sendJson(
          res,
          err.statusCode,
          {
            error: err.message,
            code: err.code,
            ...(err.details ?? {}),
          },
          cors,
        );
        return;
      }
      if (err instanceof ShowcaseError) {
        sendJson(
          res,
          err.statusCode,
          {
            error: err.message,
            code: err.code,
            ...(err.details ?? {}),
          },
          cors,
        );
        return;
      }
      if (err instanceof CheckpointError) {
        if (err.statusCode === 409 && err.code === 'milestone_too_soon') {
          sendJson(
            res,
            409,
            {
              error: err.code,
              code: err.code,
              message: err.message,
              ...(err.details ?? {}),
            },
            cors,
          );
          return;
        }
        sendJson(
          res,
          err.statusCode,
          {
            error: err.message,
            code: err.code,
            ...(err.details ?? {}),
          },
          cors,
        );
        return;
      }
      if (
        err instanceof InviteError ||
        err instanceof ProjectError ||
        err instanceof GitHubError ||
        err instanceof ArtifactError
      ) {
        sendJson(res, err.statusCode, { error: err.message }, cors);
        return;
      }
      if (err instanceof BudgetExceededError) {
        sendJson(res, 402, { error: err.message, usage: err.usage }, cors);
        return;
      }
      if (err instanceof GpuAmiNotConfiguredError) {
        sendJson(
          res,
          err.statusCode,
          { error: err.code, message: err.message },
          cors,
        );
        return;
      }
      if (err instanceof UnpushedCommitsError) {
        sendJson(
          res,
          err.statusCode,
          {
            error: err.code,
            code: err.code,
            message: err.message,
            details: err.details,
          },
          cors,
        );
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      const status = message.includes('not found') ? 404 : 400;
      sendJson(res, status, { error: message }, cors);
    }
  }

  private async handleForemanSpawnWorker(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    bound: WorkerBoardAuthContext,
    cors: Record<string, string>,
  ): Promise<void> {
    const body = await readJsonBody<{
      workerId?: string;
      worker_id?: string;
      idempotency_key?: string;
      projectId?: string;
      project_id?: string;
      role?: WorkerRole;
      round?: number;
      credentialId?: string;
      credential_id?: string;
      provider?: MachineProviderKind;
      imageId?: string;
      image_id?: string;
      model?: string;
      effort?: string;
      autoPushBranch?: string;
      auto_push_branch?: string;
      autoPushCommittedOnly?: boolean;
      auto_push_committed_only?: boolean;
      autoPushCreatePr?: boolean;
      auto_push_create_pr?: boolean;
      autoPushIntervalMinutes?: number;
      auto_push_interval_minutes?: number;
      autoCollectArtifactsDir?: string;
      auto_collect_artifacts_dir?: string;
      async?: boolean;
      agentProfile: AgentProfileId;
      machineSpec: RawMachineSpecInput;
      objective: string;
      cwd?: string;
    }>(req);

    // Cloud Foreman can NEVER grant role="foreman"
    if (body.role && body.role.trim().toLowerCase() === 'foreman') {
      sendJson(
        res,
        403,
        {
          error: 'Cloud Foreman cannot grant role="foreman" to spawned workers',
          code: 'cannot_grant_foreman_role',
        },
        cors,
      );
      return;
    }

    const requestedProject = (body.project_id ?? body.projectId)?.trim();
    if (requestedProject && requestedProject !== bound.projectId) {
      sendJson(
        res,
        403,
        {
          error: `Foreman is bound to project "${bound.projectId}" and cannot spawn workers in "${requestedProject}"`,
          code: 'cross_project_forbidden',
        },
        cors,
      );
      return;
    }

    const autoPushBranch = (
      body.auto_push_branch ?? body.autoPushBranch
    )?.trim();
    if (
      autoPushBranch &&
      (await this.isProtectedBranchForProject(
        bound.tenantId,
        bound.projectId,
        autoPushBranch,
      ))
    ) {
      sendJson(
        res,
        403,
        {
          error: `Cloud Foreman cannot configure auto_push_branch on protected branch "${autoPushBranch}"`,
          code: 'protected_branch_forbidden',
        },
        cors,
      );
      return;
    }

    const requestedWorkerId = (
      body.workerId ??
      body.worker_id ??
      body.idempotency_key
    )?.trim();
    if (requestedWorkerId) {
      const existing = this.coordinator.getWorker(
        bound.tenantId,
        requestedWorkerId,
      );
      if (existing) {
        const existingProject = existing.projectId ?? existing.project_id;
        if (existingProject !== bound.projectId) {
          sendJson(
            res,
            403,
            {
              error: 'Worker belongs to another project',
              code: 'cross_project_forbidden',
            },
            cors,
          );
          return;
        }
        sendJson(res, 200, { worker: existing }, cors);
        return;
      }
    }

    const isAsync =
      body.async === true ||
      url.searchParams.get('async') === '1' ||
      url.searchParams.get('async') === 'true';

    // Always enforce tenant budget & concurrency hard-stops for Foreman-spawned workers
    const syntheticClaims: AuthClaims = {
      sub: `worker:${bound.workerId}`,
      tenantId: bound.tenantId,
      role: 'admin',
    };
    await this.assertTenantCanLaunchWorker(syntheticClaims, bound.tenantId);

    let selectedCredId = body.credential_id ?? body.credentialId;
    let selectedCredLabel: string | undefined;
    if (this.tenantService) {
      const activeCounts = this.coordinator.countActiveWorkersByCredential(
        bound.tenantId,
      );
      const selected = await this.tenantService.selectCredentialForWorker(
        bound.tenantId,
        body.agentProfile,
        selectedCredId,
        activeCounts,
      );
      selectedCredId = selected?.credential_id;
      selectedCredLabel = selected?.label;
    } else if (selectedCredId === 'auto') {
      selectedCredId = undefined;
    }

    let resolvedImageId = (
      body.image_id ??
      body.imageId ??
      body.machineSpec?.imageId ??
      body.machineSpec?.image_id ??
      ''
    ).trim();
    if (!resolvedImageId && this.projectService) {
      try {
        const proj = await this.projectService.getProject(
          bound.tenantId,
          bound.projectId,
        );
        if (proj.default_image_id?.trim()) {
          resolvedImageId = proj.default_image_id.trim();
        }
      } catch {
        // Ignore unseeded test project
      }
    }

    const mergedSpec = normalizeMachineSpec(body.machineSpec, {
      provider: body.provider,
      imageId: resolvedImageId || undefined,
    });

    this.coordinator.validateMachineSpec(mergedSpec);

    const worker = await this.coordinator.createWorker({
      workerId: requestedWorkerId || undefined,
      tenantId: bound.tenantId,
      projectId: bound.projectId,
      role: 'worker',
      round: body.round,
      credentialId: selectedCredId,
      credentialLabel: selectedCredLabel,
      agentProfile: body.agentProfile,
      model: body.model,
      effort: body.effort,
      autoPushBranch: body.auto_push_branch ?? body.autoPushBranch,
      autoPushCommittedOnly:
        body.auto_push_committed_only ?? body.autoPushCommittedOnly,
      autoPushCreatePr:
        body.auto_push_create_pr ?? body.autoPushCreatePr,
      autoPushIntervalMinutes:
        body.auto_push_interval_minutes ?? body.autoPushIntervalMinutes,
      autoCollectArtifactsDir:
        body.auto_collect_artifacts_dir ?? body.autoCollectArtifactsDir,
      machineSpec: mergedSpec,
      objective: body.objective ?? '',
      cwd: body.cwd,
      async: isAsync,
    });
    sendJson(res, isAsync ? 202 : 201, { worker }, cors);
  }

  private async handleForemanWorkerRoute(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    method: string,
    bound: WorkerBoardAuthContext,
    workerId: string,
    subPath: string,
    cors: Record<string, string>,
  ): Promise<void> {
    const target = this.coordinator.getWorker(bound.tenantId, workerId);
    if (!target) {
      sendJson(res, 404, { error: 'Worker not found' }, cors);
      return;
    }
    const targetProject = target.projectId ?? target.project_id;
    if (targetProject !== bound.projectId) {
      sendJson(
        res,
        403,
        {
          error: `Foreman bound to project "${bound.projectId}" cannot access worker "${workerId}" in project "${targetProject ?? 'none'}"`,
          code: 'cross_project_forbidden',
        },
        cors,
      );
      return;
    }

    if (method === 'GET' && subPath === '') {
      sendJson(res, 200, { worker: target }, cors);
      return;
    }

    if (method === 'GET' && subPath === '/logs') {
      const sinceRaw = Number(url.searchParams.get('since') ?? '0');
      const tailRaw = Number(url.searchParams.get('tail') ?? '200');
      const logs = await this.coordinator.getWorkerLogs(
        bound.tenantId,
        workerId,
        {
          since: Number.isFinite(sinceRaw) ? sinceRaw : 0,
          tail: Number.isFinite(tailRaw) ? tailRaw : 200,
        },
      );
      sendJson(res, 200, logs, cors);
      return;
    }

    if (method === 'GET' && subPath === '/ttl') {
      const ttlInfo = await this.coordinator.getWorkerTtl(
        bound.tenantId,
        workerId,
      );
      sendJson(res, 200, ttlInfo, cors);
      return;
    }

    if (method === 'GET' && subPath === '/wait') {
      const timeoutRaw = Number(
        url.searchParams.get('timeout_sec') ??
          url.searchParams.get('timeoutSec') ??
          '45',
      );
      const includeQueueRaw = (
        url.searchParams.get('include_queue') ??
        url.searchParams.get('includeQueue') ??
        'false'
      )
        .trim()
        .toLowerCase();
      const result = await this.coordinator.waitForWorker(
        bound.tenantId,
        workerId,
        {
          timeoutSec: Number.isFinite(timeoutRaw) ? timeoutRaw : 45,
          includeQueue:
            includeQueueRaw === 'true' || includeQueueRaw === '1',
        },
      );
      sendJson(res, 200, result, cors);
      return;
    }

    if (method === 'GET' && subPath === '/artifacts') {
      const listing = await this.artifactService.listArtifacts(
        bound.tenantId,
        workerId,
      );
      sendJson(res, 200, listing, cors);
      return;
    }

    if (method === 'POST' && subPath === '/artifacts/presign') {
      const body = await readJsonBody<{
        filename?: string;
        content_type?: string;
        contentType?: string;
      }>(req);
      const presigned = await this.artifactService.presignUpload(
        bound.tenantId,
        workerId,
        body.filename ?? '',
        body.content_type ?? body.contentType,
      );
      sendJson(res, 200, presigned, cors);
      return;
    }

    if (subPath === '/queue') {
      if (method === 'GET') {
        sendJson(
          res,
          200,
          this.coordinator.getPromptQueue(bound.tenantId, workerId),
          cors,
        );
        return;
      }
      if (method === 'POST') {
        const body = await readJsonBody<{
          prompts?: Array<
            string | { prompt: string; model?: string; effort?: string }
          >;
          prompt?: string;
          model?: string;
          effort?: string;
        }>(req);
        const items =
          Array.isArray(body.prompts) && body.prompts.length > 0
            ? body.prompts
            : body.prompt
              ? [
                  {
                    prompt: body.prompt,
                    model: body.model,
                    effort: body.effort,
                  },
                ]
              : [];
        const queued = await this.coordinator.enqueuePrompts(
          bound.tenantId,
          workerId,
          items,
        );
        sendJson(res, 200, queued, cors);
        return;
      }
      if (method === 'DELETE') {
        const cleared = await this.coordinator.clearPromptQueue(
          bound.tenantId,
          workerId,
        );
        sendJson(res, 200, cleared, cors);
        return;
      }
    }

    if (method === 'POST' && subPath === '/prompt') {
      const body = await readJsonBody<{
        prompt: string;
        model?: string;
        effort?: string;
      }>(req);
      const result = await this.coordinator.promptWorker(
        bound.tenantId,
        workerId,
        body.prompt,
        { model: body.model, effort: body.effort },
      );
      sendJson(res, 200, { result }, cors);
      return;
    }

    if (method === 'POST' && subPath === '/steer') {
      const body = await readJsonBody<{
        prompt: string;
        model?: string;
        effort?: string;
      }>(req);
      const result = await this.coordinator.steerWorker(
        bound.tenantId,
        workerId,
        { prompt: body.prompt, model: body.model, effort: body.effort },
      );
      sendJson(res, 200, result, cors);
      return;
    }

    if (method === 'POST' && subPath === '/interrupt') {
      const result = await this.coordinator.interruptWorker(
        bound.tenantId,
        workerId,
      );
      sendJson(res, 200, result, cors);
      return;
    }

    if (method === 'POST' && subPath === '/sync') {
      const body = await readJsonBody<{
        repo?: string;
        alias?: string;
        mount_path?: string;
        mountPath?: string;
        remote?: string;
        mode?: 'fetch' | 'merge' | 'rebase';
        ref?: string;
      }>(req);
      const result = await this.coordinator.syncWorker(
        bound.tenantId,
        workerId,
        {
          repo: body.repo,
          alias: body.alias,
          mount_path: body.mount_path ?? body.mountPath,
          remote: body.remote,
          mode: body.mode,
          ref: body.ref,
        },
      );
      sendJson(res, 200, result, cors);
      return;
    }

    if (method === 'POST' && subPath === '/extend') {
      const body = await readJsonBody<{
        add_minutes?: number;
        addMinutes?: number;
        ttl_max_minutes?: number;
        ttlMaxMinutes?: number;
      }>(req);
      const result = await this.coordinator.extendWorkerTtl(
        bound.tenantId,
        workerId,
        body,
      );
      sendJson(res, 200, result, cors);
      return;
    }

    if (method === 'POST' && subPath === '/push') {
      const body = await readJsonBody<{
        alias?: string;
        mount_path?: string;
        mountPath?: string;
        branch?: string;
        commit_message?: string;
        commitMessage?: string;
        committed_only?: boolean;
        committedOnly?: boolean;
        include_dirty?: boolean;
        includeDirty?: boolean;
        dry_run?: boolean;
        dryRun?: boolean;
        force?: boolean;
        create_pr?: boolean;
        createPr?: boolean;
        pr_title?: string;
        prTitle?: string;
        pr_body?: string;
        prBody?: string;
        base_branch?: string;
        baseBranch?: string;
      }>(req);
      if (body.force === true || hasForceRefspecSyntax(body.branch)) {
        sendJson(
          res,
          403,
          {
            error: 'Force push and refspec rewriting are forbidden',
            code: 'force_push_forbidden',
          },
          cors,
        );
        return;
      }
      const explicitBranch = (body.branch ?? '').trim();
      if (
        explicitBranch &&
        (await this.isProtectedBranchForProject(
          bound.tenantId,
          bound.projectId,
          explicitBranch,
          body.alias,
        ))
      ) {
        sendJson(
          res,
          403,
          {
            error: `Cloud Foreman cannot push directly to protected branch "${explicitBranch}"`,
            code: 'protected_branch_forbidden',
          },
          cors,
        );
        return;
      }
      const result = await this.coordinator.pushWorker(
        bound.tenantId,
        workerId,
        {
          alias: body.alias,
          mount_path: body.mount_path ?? body.mountPath,
          ...(explicitBranch ? { branch: explicitBranch } : {}),
          commit_message: body.commit_message ?? body.commitMessage,
          committed_only: body.committed_only ?? body.committedOnly,
          include_dirty: body.include_dirty ?? body.includeDirty,
          dry_run: body.dry_run ?? body.dryRun,
          create_pr: body.create_pr ?? body.createPr,
          pr_title: body.pr_title ?? body.prTitle,
          pr_body: body.pr_body ?? body.prBody,
          base_branch: body.base_branch ?? body.baseBranch,
        },
      );
      sendJson(res, 200, result, cors);
      return;
    }

    if (method === 'POST' && subPath === '/stop') {
      if ((target.role ?? 'worker') === 'foreman') {
        sendJson(
          res,
          403,
          {
            error: 'Cloud Foreman cannot stop a foreman worker',
            code: 'cannot_stop_foreman',
          },
          cors,
        );
        return;
      }
      const body = await readJsonBody<{ destroyMachine?: boolean }>(req);
      const worker = await this.coordinator.stopWorker(
        bound.tenantId,
        workerId,
        { destroyMachine: body.destroyMachine },
      );
      const snapshotSaved =
        worker.last_snapshot_saved ?? !worker.last_snapshot_error;
      sendJson(
        res,
        200,
        {
          worker,
          snapshot_saved: snapshotSaved,
          snapshot_seq: worker.latestSnapshotSeq,
          ...(worker.last_snapshot_error
            ? { snapshot_error: worker.last_snapshot_error }
            : {}),
        },
        cors,
      );
      return;
    }

    if (method === 'DELETE' && subPath === '') {
      if ((target.role ?? 'worker') === 'foreman') {
        sendJson(
          res,
          403,
          {
            error: 'Cloud Foreman cannot delete a foreman worker',
            code: 'cannot_stop_foreman',
          },
          cors,
        );
        return;
      }
      const body = await readJsonBody<{ force?: boolean }>(req).catch(
        () => ({}) as { force?: boolean },
      );
      const forceParam = url.searchParams.get('force');
      const force =
        body.force === true || forceParam === 'true' || forceParam === '1';
      const result = await this.coordinator.destroyWorker(
        bound.tenantId,
        workerId,
        { force },
      );
      sendJson(res, 200, result, cors);
      return;
    }

    if (method === 'POST' && subPath === '/resume') {
      const body = await readJsonBody<{
        agentProfile?: AgentProfileId;
        agent_profile?: AgentProfileId;
        credentialId?: string;
        credential_id?: string;
        model?: string;
        effort?: string;
        autoPushBranch?: string;
        auto_push_branch?: string;
        autoPushCommittedOnly?: boolean;
        auto_push_committed_only?: boolean;
        autoPushCreatePr?: boolean;
        auto_push_create_pr?: boolean;
        autoPushIntervalMinutes?: number;
        auto_push_interval_minutes?: number;
        autoCollectArtifactsDir?: string;
        auto_collect_artifacts_dir?: string;
        machineSpec?: RawMachineSpecInput;
        async?: boolean;
      }>(req);
      const resumeAutoPush = (
        body.auto_push_branch ?? body.autoPushBranch
      )?.trim();
      if (
        resumeAutoPush &&
        (await this.isProtectedBranchForProject(
          bound.tenantId,
          bound.projectId,
          resumeAutoPush,
        ))
      ) {
        sendJson(
          res,
          403,
          {
            error: `Cloud Foreman cannot configure auto_push_branch on protected branch "${resumeAutoPush}"`,
            code: 'protected_branch_forbidden',
          },
          cors,
        );
        return;
      }
      const isAsync =
        body.async === true ||
        url.searchParams.get('async') === '1' ||
        url.searchParams.get('async') === 'true';
      const syntheticClaims: AuthClaims = {
        sub: `worker:${bound.workerId}`,
        tenantId: bound.tenantId,
        role: 'admin',
      };
      await this.assertTenantCanLaunchWorker(syntheticClaims, bound.tenantId);

      const requestedAgent = body.agentProfile ?? body.agent_profile;
      const nextAgentProfile = requestedAgent ?? target.agentProfile;
      const explicitCredId = body.credential_id ?? body.credentialId;
      const existingCredId = target.credential_id ?? target.credentialId;
      const needsCredReselect =
        nextAgentProfile !== target.agentProfile ||
        Boolean(explicitCredId) ||
        !existingCredId;

      let resolvedCredId: string | undefined;
      let resolvedCredLabel: string | undefined;
      if (needsCredReselect && this.tenantService) {
        const activeCounts = this.coordinator.countActiveWorkersByCredential(
          bound.tenantId,
        );
        const selected = await this.tenantService.selectCredentialForWorker(
          bound.tenantId,
          nextAgentProfile,
          explicitCredId ?? 'auto',
          activeCounts,
        );
        resolvedCredId = selected?.credential_id ?? '';
        resolvedCredLabel = selected?.label;
      } else if (explicitCredId && explicitCredId !== 'auto') {
        resolvedCredId = explicitCredId;
      }

      const worker = await this.coordinator.resumeWorker({
        tenantId: bound.tenantId,
        workerId,
        agentProfile: requestedAgent,
        credentialId: resolvedCredId,
        credentialLabel: resolvedCredLabel,
        model: body.model,
        effort: body.effort,
        autoPushBranch: body.auto_push_branch ?? body.autoPushBranch,
        autoPushCommittedOnly:
          body.auto_push_committed_only ?? body.autoPushCommittedOnly,
        autoPushCreatePr:
          body.auto_push_create_pr ?? body.autoPushCreatePr,
        autoPushIntervalMinutes:
          body.auto_push_interval_minutes ?? body.autoPushIntervalMinutes,
        autoCollectArtifactsDir:
          body.auto_collect_artifacts_dir ?? body.autoCollectArtifactsDir,
        machineSpec: body.machineSpec
          ? normalizeMachineSpec(body.machineSpec)
          : undefined,
        async: isAsync,
      });
      sendJson(res, isAsync ? 202 : 200, { worker }, cors);
      return;
    }

    sendJson(
      res,
      403,
      {
        error: 'Foreman token is not authorized for this worker endpoint',
        code: 'forbidden',
      },
      cors,
    );
  }

  private async handleWorkerGitCredential(
    req: IncomingMessage,
    res: ServerResponse,
    bound: WorkerBoardAuthContext,
    cors: Record<string, string>,
  ): Promise<void> {
    const body = await readJsonBody<{
      repo_url?: string;
      host?: string;
      path?: string;
      operation?: string;
    }>(req);

    const operation = (body.operation ?? 'fetch').trim().toLowerCase();
    if (operation !== 'fetch') {
      sendJson(
        res,
        403,
        {
          error:
            'Worker git-credential endpoint strictly supports read-only "fetch" operations',
          code: 'read_only_fetch_only',
        },
        { ...cors, 'Cache-Control': 'no-store' },
      );
      return;
    }

    const requested = parseGitHostAndPath(body.repo_url, body.host, body.path);
    if ((body.repo_url || body.host) && !requested) {
      sendJson(
        res,
        400,
        { error: 'Invalid repo_url or host', code: 'invalid_repo' },
        { ...cors, 'Cache-Control': 'no-store' },
      );
      return;
    }

    let matchedGitUrl = body.repo_url?.trim() || '';
    if (this.projectService) {
      const project = await this.projectService.getProject(
        bound.tenantId,
        bound.projectId,
      );
      if (project.repos.length === 0) {
        sendJson(
          res,
          403,
          {
            error: `Project "${bound.projectId}" has no mounted repositories`,
            code: 'repo_not_mounted_on_project',
          },
          { ...cors, 'Cache-Control': 'no-store' },
        );
        return;
      }

      if (requested) {
        const match = project.repos.find((r) => {
          const parsedMount = parseGitHostAndPath(r.git_url);
          if (!parsedMount) return false;
          if (parsedMount.host !== requested.host) return false;
          if (!requested.path) return true;
          return parsedMount.path === requested.path;
        });
        if (!match) {
          sendJson(
            res,
            403,
            {
              error: `Repository "${body.repo_url ?? `${requested.host}/${requested.path}`}" is not mounted on project "${bound.projectId}"`,
              code: 'repo_not_mounted_on_project',
            },
            { ...cors, 'Cache-Control': 'no-store' },
          );
          return;
        }
        matchedGitUrl = match.git_url;
      } else {
        matchedGitUrl = project.repos[0].git_url;
      }
    }

    const gh = this.requireGitHubService();
    const ghOwnerRepo = matchedGitUrl
      ? parseGitHubOwnerRepo(matchedGitUrl)
      : undefined;
    const token = await gh.resolveReadOnlyGitToken(
      bound.tenantId,
      ghOwnerRepo?.owner,
      ghOwnerRepo?.repo,
    );
    if (!token) {
      sendJson(
        res,
        503,
        {
          error: 'No GitHub App installation or PAT configured for this workspace',
          code: 'git_auth_unavailable',
        },
        { ...cors, 'Cache-Control': 'no-store' },
      );
      return;
    }

    sendJson(
      res,
      200,
      {
        username: 'x-access-token',
        token,
        expires_in_sec: 300,
      },
      { ...cors, 'Cache-Control': 'no-store' },
    );
  }

  private async handleWorkerSelfPush(
    req: IncomingMessage,
    res: ServerResponse,
    bound: WorkerBoardAuthContext,
    cors: Record<string, string>,
  ): Promise<void> {
    const target = this.coordinator.getWorker(bound.tenantId, bound.workerId);
    if (!target) {
      sendJson(res, 404, { error: 'Worker not found' }, cors);
      return;
    }

    const body = await readJsonBody<{
      alias?: string;
      mount_path?: string;
      mountPath?: string;
      branch?: string;
      commit_message?: string;
      commitMessage?: string;
      committed_only?: boolean;
      committedOnly?: boolean;
      include_dirty?: boolean;
      includeDirty?: boolean;
      dry_run?: boolean;
      dryRun?: boolean;
      force?: boolean;
      create_pr?: boolean;
      createPr?: boolean;
      pr_title?: string;
      prTitle?: string;
      pr_body?: string;
      prBody?: string;
      base_branch?: string;
      baseBranch?: string;
    }>(req);

    if (body.force === true || hasForceRefspecSyntax(body.branch)) {
      sendJson(
        res,
        403,
        {
          error: 'Force push and refspec rewriting are forbidden',
          code: 'force_push_forbidden',
        },
        cors,
      );
      return;
    }

    const requestedBranch = (body.branch ?? '').trim();
    const assignedBranch = (
      target.autoPushBranch ?? target.auto_push_branch
    )?.trim();

    if (assignedBranch && requestedBranch && requestedBranch !== assignedBranch) {
      sendJson(
        res,
        403,
        {
          error: `Worker "${bound.workerId}" is restricted to its assigned branch "${assignedBranch}" (requested "${requestedBranch}")`,
          code: 'branch_not_assigned',
        },
        cors,
      );
      return;
    }

    const effectiveBranch = assignedBranch || requestedBranch || undefined;

    if (
      effectiveBranch &&
      (await this.isProtectedBranchForProject(
        bound.tenantId,
        bound.projectId,
        effectiveBranch,
        body.alias,
      ))
    ) {
      sendJson(
        res,
        403,
        {
          error: `Workers cannot push to protected branch "${effectiveBranch}"`,
          code: 'protected_branch_forbidden',
        },
        cors,
      );
      return;
    }

    const result = await this.coordinator.pushWorker(
      bound.tenantId,
      bound.workerId,
      {
        alias: body.alias,
        mount_path: body.mount_path ?? body.mountPath,
        ...(effectiveBranch ? { branch: effectiveBranch } : {}),
        commit_message: body.commit_message ?? body.commitMessage,
        committed_only: body.committed_only ?? body.committedOnly,
        include_dirty: body.include_dirty ?? body.includeDirty,
        dry_run: body.dry_run ?? body.dryRun,
        create_pr: body.create_pr ?? body.createPr,
        pr_title: body.pr_title ?? body.prTitle,
        pr_body: body.pr_body ?? body.prBody,
        base_branch: body.base_branch ?? body.baseBranch,
      },
    );
    sendJson(res, 200, result, cors);
  }

  private async isProtectedBranchForProject(
    tenantId: string,
    projectId: string,
    branch: string,
    alias?: string,
  ): Promise<boolean> {
    if (isProtectedBranchName(branch)) return true;
    if (!this.projectService) return false;
    try {
      const proj = await this.projectService.getProject(tenantId, projectId);
      const reposToCheck = alias
        ? proj.repos.filter((r) => r.alias === alias)
        : proj.repos;
      const list = reposToCheck.length > 0 ? reposToCheck : proj.repos;
      return list.some((r) => isProtectedBranchName(branch, r.default_branch));
    } catch {
      return false;
    }
  }

  private async handleToolProxyRoute(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    method: string,
    connectorName: string,
    upstreamPath: string,
    caller: ToolProxyCaller,
    cors: Record<string, string>,
  ): Promise<void> {
    const body =
      method === 'GET' || method === 'HEAD'
        ? undefined
        : await readRawBody(req);
    const proxyRes = await this.connectorService.executeProxy(
      caller,
      connectorName,
      {
        method,
        upstreamPath,
        rawQuery: url.search,
        headers: req.headers,
        body,
      },
    );
    res.writeHead(proxyRes.status, {
      ...proxyRes.headers,
      'Content-Length': String(proxyRes.body.length),
      ...cors,
    });
    res.end(proxyRes.body);
  }

  private async handleMcpProxyRoute(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    method: string,
    serverName: string,
    subPath: string | undefined,
    caller: ToolProxyCaller,
    cors: Record<string, string>,
  ): Promise<void> {
    const upperMethod = method.toUpperCase();
    if (
      upperMethod !== 'POST' &&
      upperMethod !== 'GET' &&
      upperMethod !== 'DELETE'
    ) {
      sendJson(
        res,
        405,
        {
          error: `Method ${upperMethod} is not allowed on MCP proxy`,
          code: 'method_not_allowed',
        },
        cors,
      );
      return;
    }

    const body =
      upperMethod === 'GET' || upperMethod === 'DELETE'
        ? undefined
        : await readRawBody(req);

    const abortController = new AbortController();
    const onResClose = () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    };
    res.on('close', onResClose);

    try {
      const proxyRes = await this.remoteMcpServerService.proxyHttpRequest(
        caller.tenantId,
        serverName,
        caller,
        {
          method: upperMethod,
          subPath,
          query: url.search,
          headers: req.headers,
          body,
          signal: abortController.signal,
        },
      );

      if (proxyRes.isStream && proxyRes.stream) {
        res.writeHead(proxyRes.status, {
          ...proxyRes.headers,
          'Cache-Control':
            proxyRes.headers['cache-control'] ?? 'no-cache, no-transform',
          'X-Accel-Buffering': 'no',
          ...cors,
        });
        const reader = proxyRes.stream.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (res.destroyed || res.writableEnded) {
              await reader.cancel().catch(() => undefined);
              break;
            }
            if (value && value.byteLength > 0) {
              const canContinue = res.write(Buffer.from(value));
              if (!canContinue) {
                await new Promise<void>((resolve) =>
                  res.once('drain', resolve),
                );
              }
            }
          }
        } catch {
          // Client disconnected or upstream closed stream
        } finally {
          reader.releaseLock();
          if (!res.writableEnded && !res.destroyed) {
            res.end();
          }
        }
        return;
      }

      const outBody = proxyRes.body ?? Buffer.alloc(0);
      res.writeHead(proxyRes.status, {
        ...proxyRes.headers,
        'Content-Length': String(outBody.length),
        ...cors,
      });
      res.end(outBody);
    } finally {
      res.off('close', onResClose);
    }
  }

  private buildUserBoardActor(
    claims: AuthClaims,
    tenantId: string,
  ): BoardActor {
    const roleRaw = (claims.role ?? '').trim().toLowerCase();
    const actorRole =
      roleRaw === 'admin' || roleRaw === 'owner' ? 'owner' : 'foreman';
    return {
      actorId: `user:${claims.sub}`,
      actorRole,
      tenantId,
    };
  }

  private async buildUserCheckpointActor(
    claims: AuthClaims,
    tenantId: string,
  ): Promise<CheckpointActor> {
    const roleRaw = (claims.role ?? '').trim().toLowerCase();
    let isOwner =
      roleRaw === 'admin' || roleRaw === 'owner' || roleRaw === '';
    if (!isOwner && this.tenantService) {
      const tenant = await this.tenantService
        .getTenantRecordById(tenantId)
        .catch(() => undefined);
      if (tenant && tenant.owner_sub === claims.sub) {
        isOwner = true;
      }
    }
    return {
      actor_id: `user:${claims.sub}`,
      role: isOwner ? 'owner' : 'worker',
      tenant_id: tenantId,
    };
  }

  private async handleCheckpointsRoute(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    projectId: string,
    subPath: string,
    actor: CheckpointActor,
    cors: Record<string, string>,
  ): Promise<void> {
    if (actor.role !== 'owner' && actor.role !== 'foreman') {
      throw new CheckpointError(
        `Role "${actor.role}" is not authorized to access project milestone checkpoints`,
        403,
        'forbidden',
      );
    }
    if (
      actor.role === 'foreman' &&
      (!actor.project_id || actor.project_id !== projectId)
    ) {
      throw new CheckpointError(
        `Foreman bound to project "${actor.project_id ?? 'none'}" cannot access checkpoints for project "${projectId}"`,
        403,
        'project_scope_mismatch',
      );
    }

    if (method === 'GET' && subPath === '') {
      const listing = await this.checkpointService.listCheckpoints(
        actor.tenant_id,
        projectId,
      );
      sendJson(res, 200, listing, cors);
      return;
    }

    if (method === 'POST' && subPath === '') {
      const body = await readJsonBody<CreateCheckpointInput>(req);
      const checkpoint = await this.checkpointService.createCheckpoint(
        actor.tenant_id,
        projectId,
        actor,
        body,
      );
      const policy = await this.checkpointService.getPolicy(
        actor.tenant_id,
        projectId,
      );
      sendJson(res, 201, { checkpoint, policy }, cors);
      return;
    }

    if (method === 'POST' && subPath === '/presign') {
      const body = await readJsonBody<{
        filename?: string;
        content_type?: string;
        contentType?: string;
      }>(req);
      const presigned = await this.checkpointService.presignUpload(
        actor.tenant_id,
        projectId,
        actor,
        body.filename ?? '',
        body.content_type ?? body.contentType,
      );
      sendJson(res, 200, presigned, cors);
      return;
    }

    if (method === 'PATCH' && subPath === '/policy') {
      const body = await readJsonBody<UpdateCheckpointPolicyInput>(req);
      const policy = await this.checkpointService.updatePolicy(
        actor.tenant_id,
        projectId,
        body,
        actor,
      );
      sendJson(res, 200, { policy }, cors);
      return;
    }

    const attachMatch = subPath.match(/^\/([^/]+)\/artifacts$/);
    if (method === 'POST' && attachMatch) {
      const cpId = decodeURIComponent(attachMatch[1]);
      const body = await readJsonBody<AttachCheckpointArtifactsInput>(req);
      const checkpoint = await this.checkpointService.attachArtifacts(
        actor.tenant_id,
        projectId,
        cpId,
        actor,
        body.artifacts,
      );
      sendJson(res, 200, { checkpoint }, cors);
      return;
    }

    const promoteMatch = subPath.match(/^\/([^/]+)\/promote-showcase$/);
    if (method === 'POST' && promoteMatch) {
      const cpId = decodeURIComponent(promoteMatch[1]);
      const proj = this.projectService
        ? await this.projectService
            .getProject(actor.tenant_id, projectId)
            .catch(() => undefined)
        : undefined;
      const result = await this.checkpointService.promoteToShowcaseDraft(
        actor.tenant_id,
        projectId,
        cpId,
        actor,
        this.showcaseService,
        proj?.name,
      );
      sendJson(res, 201, result, cors);
      return;
    }

    const cpIdMatch = subPath.match(/^\/([^/]+)$/);
    if (method === 'DELETE' && cpIdMatch) {
      const cpId = decodeURIComponent(cpIdMatch[1]);
      const deleted = await this.checkpointService.deleteCheckpoint(
        actor.tenant_id,
        projectId,
        cpId,
        actor,
      );
      sendJson(res, 200, deleted, cors);
      return;
    }

    sendJson(res, 404, { error: 'Checkpoint route not found' }, cors);
  }

  private async handleBoardRoute(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    method: string,
    projectId: string,
    subPath: string,
    actor: BoardActor,
    cors: Record<string, string>,
  ): Promise<void> {
    const parsePositiveInt = (raw: string | null): number | undefined => {
      if (!raw) return undefined;
      const n = Number(raw);
      return Number.isInteger(n) && n > 0 ? n : undefined;
    };

    if (method === 'GET' && subPath === '/state') {
      const round = parsePositiveInt(url.searchParams.get('round'));
      const state = await this.boardService.getState(actor, projectId, {
        round,
      });
      sendJson(res, 200, state, cors);
      return;
    }

    if (method === 'GET' && subPath === '/events') {
      const sinceRaw = Number(url.searchParams.get('since') ?? '0');
      const since =
        Number.isFinite(sinceRaw) && sinceRaw > 0 ? Math.floor(sinceRaw) : 0;
      const round = parsePositiveInt(url.searchParams.get('round'));
      const limit = parsePositiveInt(url.searchParams.get('limit'));
      const result = await this.boardService.readEvents(actor, projectId, {
        since,
        round,
        limit,
      });
      sendJson(res, 200, result, cors);
      return;
    }

    if (method === 'POST' && subPath === '/events') {
      const body = await readJsonBody<{
        type?: 'note' | 'event.corrected';
        message?: string;
        corrects_seq?: number;
        task_id?: string;
        round?: number;
        artifact_urls?: string[];
        idempotency_key?: string;
      }>(req);
      const result = await this.boardService.postEvent(actor, projectId, {
        type: body.type,
        message: body.message ?? '',
        corrects_seq: body.corrects_seq,
        task_id: body.task_id,
        round: body.round,
        artifact_urls: body.artifact_urls,
        idempotency_key: body.idempotency_key,
      });
      sendJson(res, result.deduplicated ? 200 : 201, result, cors);
      return;
    }

    if (method === 'GET' && subPath === '/wait') {
      const sinceRaw = Number(url.searchParams.get('since') ?? '0');
      const since =
        Number.isFinite(sinceRaw) && sinceRaw > 0 ? Math.floor(sinceRaw) : 0;
      const round = parsePositiveInt(url.searchParams.get('round'));
      const timeoutRaw = Number(
        url.searchParams.get('timeout_sec') ??
          url.searchParams.get('timeoutSec') ??
          '45',
      );
      const result = await this.boardService.waitForEvents(actor, projectId, {
        since,
        round,
        timeoutSec: Number.isFinite(timeoutRaw) ? timeoutRaw : 45,
      });
      sendJson(res, 200, result, cors);
      return;
    }

    if (method === 'GET' && subPath === '/stream') {
      const sinceRaw = Number(url.searchParams.get('since') ?? '0');
      const since =
        Number.isFinite(sinceRaw) && sinceRaw > 0 ? Math.floor(sinceRaw) : 0;
      const round = parsePositiveInt(url.searchParams.get('round'));

      // Enforce cross-project access check before opening SSE stream
      const backlog = await this.boardService.readEvents(actor, projectId, {
        since,
        round,
        limit: 100,
      });

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        ...cors,
      });
      res.write(': connected\n\n');
      for (const evt of backlog.events) {
        res.write(
          `id: ${evt.seq}\nevent: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`,
        );
      }
      const heartbeat = setInterval(() => {
        if (!res.writableEnded && !res.destroyed) {
          res.write(': ping\n\n');
        }
      }, 20_000);
      heartbeat.unref?.();
      const client: BoardSseClientRecord = {
        res,
        tenantId: actor.tenantId,
        projectId,
        roundFilter: round,
        heartbeat,
      };
      this.boardSseClients.add(client);
      req.on('close', () => {
        clearInterval(heartbeat);
        this.boardSseClients.delete(client);
      });
      return;
    }

    if (method === 'POST' && subPath === '/tasks') {
      const body = await readJsonBody<{
        title?: string;
        description?: string;
        round?: number;
        base_revision?: string;
        lock_paths?: string[];
        artifact_urls?: string[];
        idempotency_key?: string;
      }>(req);
      const result = await this.boardService.createTask(actor, projectId, {
        title: body.title ?? '',
        description: body.description,
        round: body.round,
        base_revision: body.base_revision,
        lock_paths: body.lock_paths,
        artifact_urls: body.artifact_urls,
        idempotency_key: body.idempotency_key,
      });
      sendJson(res, result.deduplicated ? 200 : 201, result, cors);
      return;
    }

    const taskActionMatch = subPath.match(
      /^\/tasks\/([^/]+)\/(claim|renew|release|submit|review)$/,
    );
    if (method === 'POST' && taskActionMatch) {
      const taskId = decodeURIComponent(taskActionMatch[1]);
      const action = taskActionMatch[2];
      if (action === 'claim') {
        const body = await readJsonBody<{
          lease_ttl_sec?: number;
          lock_paths?: string[];
          idempotency_key?: string;
        }>(req);
        const result = await this.boardService.claimTask(
          actor,
          projectId,
          taskId,
          body,
        );
        sendJson(res, 200, result, cors);
        return;
      }
      if (action === 'renew') {
        const body = await readJsonBody<{
          lease_token?: string;
          lease_ttl_sec?: number;
        }>(req);
        const result = await this.boardService.renewLease(
          actor,
          projectId,
          taskId,
          {
            lease_token: body.lease_token ?? '',
            lease_ttl_sec: body.lease_ttl_sec,
          },
        );
        sendJson(res, 200, result, cors);
        return;
      }
      if (action === 'release') {
        const body = await readJsonBody<{
          lease_token?: string;
          reason?: string;
          idempotency_key?: string;
        }>(req);
        const result = await this.boardService.releaseTask(
          actor,
          projectId,
          taskId,
          body,
        );
        sendJson(res, 200, result, cors);
        return;
      }
      if (action === 'submit') {
        const body = await readJsonBody<{
          lease_token?: string;
          summary?: string;
          branch?: string;
          commit?: string;
          submitted_revision?: string;
          artifact_urls?: string[];
          idempotency_key?: string;
        }>(req);
        const result = await this.boardService.submitTask(
          actor,
          projectId,
          taskId,
          {
            lease_token: body.lease_token?.trim() || undefined,
            summary: body.summary ?? '',
            branch: body.branch,
            commit: body.commit,
            submitted_revision: body.submitted_revision,
            artifact_urls: body.artifact_urls,
            idempotency_key: body.idempotency_key,
          },
        );
        sendJson(res, 200, result, cors);
        return;
      }
      if (action === 'review') {
        const body = await readJsonBody<{
          decision?: 'approved' | 'rejected' | 'cancelled';
          note?: string;
          reopen?: boolean;
          revision?: number;
          expected_revision?: number;
          commit?: string;
          expected_commit?: string;
          idempotency_key?: string;
        }>(req);
        const result = await this.boardService.reviewTask(
          actor,
          projectId,
          taskId,
          {
            decision: body.decision as 'approved' | 'rejected' | 'cancelled',
            note: body.note,
            reopen: body.reopen,
            revision: body.revision,
            expected_revision: body.expected_revision,
            commit: body.commit,
            expected_commit: body.expected_commit,
            idempotency_key: body.idempotency_key,
          },
        );
        sendJson(res, 200, result, cors);
        return;
      }
    }

    if (method === 'POST' && subPath === '/rounds') {
      const body = await readJsonBody<{
        action?: 'start' | 'pause' | 'resume' | 'set_budget';
        round?: number;
        budget_usd?: number;
        note?: string;
        idempotency_key?: string;
      }>(req);
      // Enforce tenant monthly budget cap on Cloud Foreman round budget mutations
      if (
        actor.boundProjectId &&
        actor.actorRole === 'foreman' &&
        typeof body.budget_usd === 'number' &&
        Number.isFinite(body.budget_usd) &&
        this.tenantService
      ) {
        try {
          const tenant = await this.tenantService.getTenant({
            sub: 'system:exorig',
            tenantId: actor.tenantId,
            role: 'admin',
          });
          if (
            tenant.budget_usd_monthly > 0 &&
            body.budget_usd > tenant.budget_usd_monthly
          ) {
            sendJson(
              res,
              403,
              {
                error: `Foreman round budget ($${body.budget_usd}) cannot exceed tenant monthly cap ($${tenant.budget_usd_monthly})`,
                code: 'budget_exceeds_tenant_cap',
              },
              cors,
            );
            return;
          }
        } catch {
          // Ignore unseeded test tenant
        }
      }
      const result = await this.boardService.manageRound(actor, projectId, {
        action: body.action as 'start' | 'pause' | 'resume' | 'set_budget',
        round: body.round,
        budget_usd: body.budget_usd,
        note: body.note,
        idempotency_key: body.idempotency_key,
      });
      sendJson(res, 200, result, cors);
      return;
    }

    if (method === 'POST' && subPath === '/locks/acquire') {
      const body = await readJsonBody<{
        paths?: string[];
        task_id?: string;
        lease_ttl_sec?: number;
        idempotency_key?: string;
      }>(req);
      const result = await this.boardService.acquireLocks(actor, projectId, {
        paths: body.paths ?? [],
        task_id: body.task_id,
        lease_ttl_sec: body.lease_ttl_sec,
        idempotency_key: body.idempotency_key,
      });
      sendJson(res, 200, result, cors);
      return;
    }

    if (method === 'POST' && subPath === '/locks/release') {
      const body = await readJsonBody<{
        paths?: string[];
        lease_token?: string;
        task_id?: string;
      }>(req);
      const result = await this.boardService.releaseLocks(
        actor,
        projectId,
        body,
      );
      sendJson(res, 200, result, cors);
      return;
    }

    sendJson(res, 404, { error: 'Board route not found' }, cors);
  }

  private async buildAccountOverview(
    claims: AuthClaims,
    tenantId: string,
  ): Promise<Record<string, unknown>> {
    const budget = await this.computeTenantBudget(claims, tenantId);
    const projectMap = new Map<string, string>();

    if (this.projectService) {
      try {
        const listed = await this.projectService.listProjects(tenantId);
        for (const p of listed) {
          projectMap.set(p.project_id, p.name);
        }
      } catch {
        // Ignore unconfigured project store
      }
    }

    const workers = this.coordinator.listWorkers(tenantId);
    for (const w of workers) {
      const pid = w.projectId ?? w.project_id;
      if (pid && !projectMap.has(pid)) {
        projectMap.set(pid, pid);
      }
    }

    const actor = this.buildUserBoardActor(claims, tenantId);
    const projects = [];
    for (const [projectId, name] of projectMap.entries()) {
      const state = await this.boardService.getState(actor, projectId);
      const runningWorkers = workers.filter(
        (w) =>
          (w.projectId ?? w.project_id) === projectId &&
          w.state !== 'stopped' &&
          w.state !== 'unreachable',
      ).length;
      projects.push({
        project_id: projectId,
        name,
        current_round: state.current_round,
        paused: state.round_state.paused,
        ...(state.round_state.budget_usd !== undefined
          ? { round_budget_usd: state.round_state.budget_usd }
          : {}),
        round_spent_usd: state.round_state.spent_usd,
        running_workers: runningWorkers,
        open_tasks: state.counts.open,
        in_progress_tasks: state.counts.in_progress,
        pending_review_tasks: state.counts.pending_review,
        head_seq: state.head_seq,
      });
    }

    return {
      tenant_id: tenantId,
      max_concurrent_machines: budget.max_concurrent_machines,
      running_machines: budget.running_machines,
      budget_usd_monthly: budget.budget_usd_monthly,
      spent_usd_monthly: budget.spent_usd_current_month,
      hard_stop_triggered: budget.hard_stop_triggered,
      projects,
    };
  }

  private resolvePublicApiBase(req: IncomingMessage): string {
    if (this.publicApiBaseUrl) {
      return this.publicApiBaseUrl;
    }
    const hostHeader =
      (typeof req.headers['x-forwarded-host'] === 'string'
        ? req.headers['x-forwarded-host'].split(',')[0].trim()
        : undefined) ??
      (typeof req.headers.host === 'string' ? req.headers.host.trim() : '');
    if (!hostHeader) {
      return 'https://api.exorig.dev';
    }
    const isLocal =
      hostHeader.startsWith('127.0.0.1') || hostHeader.startsWith('localhost');
    const proto =
      typeof req.headers['x-forwarded-proto'] === 'string'
        ? req.headers['x-forwarded-proto'].split(',')[0].trim()
        : isLocal
          ? 'http'
          : 'https';
    return `${proto}://${hostHeader}`;
  }

  private pruneExpiredDcvTickets(nowMs = Date.now()): void {
    for (const [key, entry] of this.dcvTickets.entries()) {
      if (entry.expiresAtMs <= nowMs) {
        this.dcvTickets.delete(key);
      }
    }
  }

  private lookupValidDcvTicket(ticket: string): DcvTicketEntry | undefined {
    const entry = this.dcvTickets.get(ticket);
    if (!entry) return undefined;
    if (entry.expiresAtMs <= Date.now()) {
      this.dcvTickets.delete(ticket);
      return undefined;
    }
    return entry;
  }

  private async proxyDcvHttp(
    req: IncomingMessage,
    res: ServerResponse,
    entry: DcvTicketEntry,
    ticket: string,
    upstreamPath: string,
  ): Promise<void> {
    const prefix = `/dcv/${ticket}`;
    const forwardHeaders: Record<string, string | string[] | undefined> = {
      ...req.headers,
      host: `${entry.privateIp}:${entry.dcvPort}`,
      'x-forwarded-prefix': prefix,
      'x-forwarded-proto': 'https',
    };
    delete forwardHeaders.connection;

    await new Promise<void>((resolve) => {
      const upstreamReq = https.request(
        {
          hostname: entry.privateIp,
          port: entry.dcvPort,
          path: upstreamPath,
          method: req.method ?? 'GET',
          headers: forwardHeaders,
          rejectUnauthorized: false,
        },
        (upstreamRes) => {
          const outHeaders: Record<string, string | string[]> = {};
          for (const [k, v] of Object.entries(upstreamRes.headers)) {
            if (v === undefined) continue;
            const lower = k.toLowerCase();
            if (lower === 'location' && typeof v === 'string') {
              outHeaders[k] = v.startsWith('/') ? `${prefix}${v}` : v;
              continue;
            }
            if (lower === 'set-cookie') {
              const arr = Array.isArray(v) ? v : [v];
              outHeaders[k] = arr.map((cookie) =>
                cookie.replace(/Path=\//gi, `Path=${prefix}/`),
              );
              continue;
            }
            outHeaders[k] = v;
          }
          res.writeHead(upstreamRes.statusCode ?? 502, outHeaders);
          upstreamRes.pipe(res);
          upstreamRes.once('end', () => resolve());
          upstreamRes.once('error', () => {
            if (!res.writableEnded) res.end();
            resolve();
          });
        },
      );

      upstreamReq.on('error', () => {
        if (!res.headersSent) {
          sendJson(res, 502, {
            error: 'Remote desktop session is temporarily unreachable',
          });
        } else if (!res.writableEnded) {
          res.end();
        }
        resolve();
      });

      req.pipe(upstreamReq);
    });
  }

  private proxyDcvWebSocket(
    req: IncomingMessage,
    clientSocket: import('node:stream').Duplex,
    head: Buffer,
    entry: DcvTicketEntry,
    ticket: string,
    upstreamPath: string,
  ): void {
    const prefix = `/dcv/${ticket}`;
    const upstreamSocket = tls.connect({
      host: entry.privateIp,
      port: entry.dcvPort,
      rejectUnauthorized: false,
    });

    const cleanup = () => {
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!upstreamSocket.destroyed) upstreamSocket.destroy();
    };

    upstreamSocket.on('error', cleanup);
    clientSocket.on('error', cleanup);

    upstreamSocket.once('secureConnect', () => {
      const headerLines: string[] = [
        `${req.method ?? 'GET'} ${upstreamPath} HTTP/1.1`,
        `Host: ${entry.privateIp}:${entry.dcvPort}`,
        `X-Forwarded-Prefix: ${prefix}`,
        'X-Forwarded-Proto: https',
      ];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i];
        const value = req.rawHeaders[i + 1];
        const lower = name.toLowerCase();
        if (
          lower === 'host' ||
          lower === 'x-forwarded-prefix' ||
          lower === 'x-forwarded-proto'
        ) {
          continue;
        }
        headerLines.push(`${name}: ${value}`);
      }
      upstreamSocket.write(`${headerLines.join('\r\n')}\r\n\r\n`);
      if (head.length > 0) {
        upstreamSocket.write(head);
      }
      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
    });
  }

  private async assertTenantCanLaunchWorker(
    claims: AuthClaims,
    tenantId: string,
  ): Promise<void> {
    if (!this.tenantService) return;
    try {
      const tenant = await this.tenantService.getTenant(claims);
      const activeCount = this.coordinator.countActiveWorkers(tenantId);
      const pendingUsd = this.coordinator.getPendingModalCostUsd(tenantId);
      const spentUsd = Number(
        ((tenant.spent_usd_current_month ?? 0) + pendingUsd).toFixed(4),
      );
      const quotaRemainingUsd = Math.max(
        0,
        Number((tenant.budget_usd_monthly - spentUsd).toFixed(4)),
      );
      if (
        tenant.budget_usd_monthly > 0 &&
        spentUsd >= tenant.budget_usd_monthly
      ) {
        throw new BudgetExceededError(
          tenantId,
          {
            tenantId,
            spentUsd,
            budgetUsdMonthly: tenant.budget_usd_monthly,
            runningMachines: activeCount,
            maxConcurrentMachines: tenant.max_concurrent_machines,
            quotaRemainingUsd,
            hardStopTriggered: true,
          },
          `monthly budget exhausted (${spentUsd}/${tenant.budget_usd_monthly} USD)`,
        );
      }
      if (activeCount >= tenant.max_concurrent_machines) {
        throw new BudgetExceededError(
          tenantId,
          {
            tenantId,
            spentUsd,
            budgetUsdMonthly: tenant.budget_usd_monthly,
            runningMachines: activeCount,
            maxConcurrentMachines: tenant.max_concurrent_machines,
            quotaRemainingUsd,
            hardStopTriggered: false,
          },
          `max concurrent machines reached (${activeCount}/${tenant.max_concurrent_machines})`,
        );
      }
    } catch (err) {
      if (err instanceof BudgetExceededError) throw err;
      // Allow fresh/unseeded test tenants without a TenantRecord
    }
  }

  private enrichTenantWithLiveUsage<
    T extends { tenant_id: string; spent_usd_current_month?: number },
  >(tenant: T): T & {
    running_machines: number;
    active_workers: number;
    spent_usd: number;
    spent_usd_current_month: number;
    pending_accrued_usd: number;
  } {
    const runningMachines = this.coordinator.countActiveWorkers(
      tenant.tenant_id,
    );
    const pendingAccrued = Number(
      this.coordinator.getPendingModalCostUsd(tenant.tenant_id).toFixed(4),
    );
    const spentUsd = Number(
      ((tenant.spent_usd_current_month ?? 0) + pendingAccrued).toFixed(4),
    );
    return {
      ...tenant,
      running_machines: runningMachines,
      active_workers: runningMachines,
      spent_usd: spentUsd,
      spent_usd_current_month: spentUsd,
      pending_accrued_usd: pendingAccrued,
    };
  }

  private async computeTenantBudget(
    claims: AuthClaims,
    tenantId: string,
  ): Promise<Record<string, unknown>> {
    let budgetUsdMonthly = 150;
    let persistedSpentUsd = 0;
    let maxConcurrentMachines = 4;

    if (this.tenantService) {
      try {
        const tenant = await this.tenantService.getTenant(claims);
        budgetUsdMonthly = tenant.budget_usd_monthly;
        persistedSpentUsd = tenant.spent_usd_current_month ?? 0;
        maxConcurrentMachines = tenant.max_concurrent_machines;
      } catch {
        // Fresh/unseeded tenant fallback
      }
    }

    const pendingAccruedUsd = Number(
      this.coordinator.getPendingModalCostUsd(tenantId).toFixed(4),
    );
    const spentUsd = Number(
      (persistedSpentUsd + pendingAccruedUsd).toFixed(4),
    );

    const activeWorkers = this.coordinator
      .listWorkers(tenantId)
      .filter(
        (w) =>
          w.state === 'booting' ||
          w.state === 'provisioning' ||
          w.state === 'restoring' ||
          w.state === 'running' ||
          w.state === 'awaiting_approval' ||
          w.state === 'snapshotting',
      );

    let hourlyBurnRateUsd = 0;
    const byCompute: Record<string, { count: number; hourly_usd: number }> = {};
    for (const w of activeWorkers) {
      const rate = estimateWorkerHourlyUsd(
        w.machineSpec,
        w.actual_provider ?? w.actualProvider,
      );
      hourlyBurnRateUsd += rate;
      const tier = w.machineSpec.compute;
      const existing = byCompute[tier] ?? { count: 0, hourly_usd: 0 };
      existing.count += 1;
      existing.hourly_usd = Number((existing.hourly_usd + rate).toFixed(4));
      byCompute[tier] = existing;
    }

    hourlyBurnRateUsd = Number(hourlyBurnRateUsd.toFixed(4));
    const quotaRemainingUsd = Math.max(
      0,
      Number((budgetUsdMonthly - spentUsd).toFixed(4)),
    );
    const ratio = budgetUsdMonthly > 0 ? spentUsd / budgetUsdMonthly : 0;

    return {
      tenant_id: tenantId,
      budget_usd_monthly: budgetUsdMonthly,
      spent_usd: spentUsd,
      spent_usd_current_month: spentUsd,
      pending_accrued_usd: pendingAccruedUsd,
      quota_remaining_usd: quotaRemainingUsd,
      running_machines: activeWorkers.length,
      active_workers: activeWorkers.length,
      max_concurrent_machines: maxConcurrentMachines,
      hourly_burn_rate_usd: hourlyBurnRateUsd,
      utilization_ratio: Number(ratio.toFixed(4)),
      warning_80_triggered: ratio >= 0.8 && ratio < 1.0,
      hard_stop_triggered: ratio >= 1.0,
      compute_breakdown: byCompute,
    };
  }

  private async fetchL2Collection(
    l2Path: string,
    tenantId: string,
    authHeader: string | string[] | undefined,
    fieldName: string,
  ): Promise<unknown[]> {
    if (!this.l2GatewayUrl) {
      return [];
    }
    try {
      const res = await fetch(`${this.l2GatewayUrl}${l2Path}`, {
        method: 'GET',
        headers: {
          'X-Tenant-Id': tenantId,
          ...(typeof authHeader === 'string'
            ? { Authorization: authHeader }
            : {}),
        },
      });
      if (!res.ok) return [];
      const data = (await res.json()) as unknown;
      if (Array.isArray(data)) return data;
      if (data && typeof data === 'object') {
        const record = data as Record<string, unknown>;
        if (Array.isArray(record[fieldName])) {
          return record[fieldName] as unknown[];
        }
        if (Array.isArray(record.items)) {
          return record.items as unknown[];
        }
      }
      return [];
    } catch {
      return [];
    }
  }

  private requireTenantService(): TenantService {
    if (!this.tenantService) {
      throw new InviteError(
        'Tenant service is not configured on this server',
        503,
      );
    }
    return this.tenantService;
  }

  private requireProjectService(): ProjectService {
    if (!this.projectService) {
      throw new ProjectError(
        'Project service is not configured on this server',
        503,
      );
    }
    return this.projectService;
  }

  private requireGitHubService(): GitHubService {
    if (!this.githubService) {
      throw new GitHubError(
        'GitHub integration service is not configured on this server',
        503,
      );
    }
    return this.githubService;
  }
}
