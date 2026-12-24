import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  AcpClient,
  defaultAdapterRegistry,
  type AcpPermissionOutcome,
  type AcpRequestPermissionParams,
  type AcpRequestPermissionResult,
  type AcpSessionPromptResult,
  type AcpSessionUpdateParams,
  type AdapterRegistry,
  type McpServerConfig,
} from '../acp/index.js';
import type { MachineProvider } from '../machines/index.js';
import {
  buildSnapshotUris,
  type SnapshotIndexStore,
} from '../snapshot/index.js';
import type {
  AgentProfileId,
  DisplayStreamOptions,
  DisplayStreamTicket,
  HandoffDocument,
  MachineSpec,
  PendingApproval,
  ResumeMode,
  SnapshotManifest,
  WorkerRecord,
  WorkerState,
} from '../types.js';
import { assertTransition, type StateTransitionEvent } from './state-machine.js';

export interface CreateWorkerInput {
  workerId?: string;
  tenantId: string;
  projectId?: string;
  credentialId?: string;
  credentialLabel?: string;
  agentProfile: AgentProfileId;
  machineSpec: MachineSpec;
  objective: string;
  cwd?: string;
  mcpServers?: McpServerConfig[];
  vcsRevision?: string;
  activeLeases?: string[];
  sidecarAuthToken?: string;
}

export interface ResumeWorkerInput {
  tenantId: string;
  workerId: string;
  agentProfile?: AgentProfileId;
  machineSpec?: MachineSpec;
  cwd?: string;
  mcpServers?: McpServerConfig[];
  sidecarAuthToken?: string;
}

export interface WorkerCredentialPayload {
  provider: 'anthropic' | 'openai' | 'google';
  auth_mode: 'api_key' | 'oauth_token' | 'auth_bundle';
  secret_value: string;
}

export interface WorkspaceBootstrapRepo {
  alias: string;
  clone_url: string;
  branch: string;
  mount_path: string;
  auth_token?: string;
}

export interface WorkspaceBootstrapPayload {
  repos: WorkspaceBootstrapRepo[];
  git_user_name?: string;
  git_user_email?: string;
}

export interface CoordinatorConfig {
  machineProvider: MachineProvider;
  snapshotStore: SnapshotIndexStore;
  adapterRegistry?: AdapterRegistry;
  snapshotBucket?: string;
  stopGpuOnApproval?: boolean;
  defaultCwd?: string;
  sidecarAuthToken?: string;
  acpClientFactory?: (url: string, authToken?: string) => AcpClient;
  resolveCredentialPayload?: (
    tenantId: string,
    agentProfile: AgentProfileId,
    credentialId: string,
  ) => Promise<WorkerCredentialPayload | undefined>;
  resolveProjectBootstrap?: (
    tenantId: string,
    projectId: string,
  ) => Promise<WorkspaceBootstrapPayload | undefined>;
  fetchFn?: typeof fetch;
}

export interface ApprovalEvent {
  type: 'approval_requested' | 'approval_resolved';
  tenantId: string;
  workerId: string;
  approval: PendingApproval;
  outcome?: AcpPermissionOutcome;
  timestamp: string;
}

export interface AcpStreamEvent {
  type: 'acp_session_update';
  tenantId: string;
  workerId: string;
  agentProfile: AgentProfileId;
  payload: AcpSessionUpdateParams;
  timestamp: string;
}

interface PendingApprovalDeferred {
  approval: PendingApproval;
  resolve?: (result: AcpRequestPermissionResult) => void;
  reject?: (err: Error) => void;
  disconnectedWhileStopped: boolean;
}

interface WorkerRuntime {
  record: WorkerRecord;
  client?: AcpClient;
  cwd: string;
  explicitCwd: boolean;
  mcpServers: McpServerConfig[];
  vcsRevision: string;
  activeLeases: string[];
  completedSteps: string[];
  artifactUrls: string[];
  pendingDeferreds: Map<string, PendingApprovalDeferred>;
  injectedHandoff?: HandoffDocument;
  sidecarHttpUrl?: string;
  sidecarAuthToken?: string;
}

export function isGpuCompute(compute: MachineSpec['compute']): boolean {
  return compute.startsWith('gpu-');
}

export function formatHandoffInjectionPrompt(handoff: HandoffDocument): string {
  return [
    'Cross-agent session handoff context (from dual-track S3 handoff.json):',
    JSON.stringify(handoff, null, 2),
    'Acknowledge the handoff state and continue from the pending actions.',
  ].join('\n');
}

export class CoordinatorEngine extends EventEmitter {
  private readonly machineProvider: MachineProvider;
  private readonly snapshotStore: SnapshotIndexStore;
  private readonly adapterRegistry: AdapterRegistry;
  private readonly snapshotBucket: string;
  private readonly stopGpuOnApproval: boolean;
  private readonly defaultCwd: string;
  private readonly sidecarAuthToken?: string;
  private readonly acpClientFactory: (
    url: string,
    authToken?: string,
  ) => AcpClient;
  private readonly resolveCredentialPayload?: CoordinatorConfig['resolveCredentialPayload'];
  private readonly resolveProjectBootstrap?: CoordinatorConfig['resolveProjectBootstrap'];
  private readonly fetchFn: typeof fetch;
  private readonly workers = new Map<string, WorkerRuntime>();

  constructor(config: CoordinatorConfig) {
    super();
    this.machineProvider = config.machineProvider;
    this.snapshotStore = config.snapshotStore;
    this.adapterRegistry = config.adapterRegistry ?? defaultAdapterRegistry;
    this.snapshotBucket = config.snapshotBucket ?? 'exorig-state';
    this.stopGpuOnApproval = config.stopGpuOnApproval ?? true;
    this.defaultCwd = config.defaultCwd ?? '/workspace';
    this.sidecarAuthToken = config.sidecarAuthToken;
    this.acpClientFactory =
      config.acpClientFactory ??
      ((url, authToken) => new AcpClient({ url, authToken }));
    this.resolveCredentialPayload = config.resolveCredentialPayload;
    this.resolveProjectBootstrap = config.resolveProjectBootstrap;
    this.fetchFn = config.fetchFn ?? fetch;
  }

  listWorkers(tenantId: string, projectId?: string): WorkerRecord[] {
    const result: WorkerRecord[] = [];
    for (const rt of this.workers.values()) {
      if (rt.record.tenantId !== tenantId) continue;
      if (projectId && rt.record.projectId !== projectId) continue;
      result.push(structuredClone(rt.record));
    }
    return result;
  }

  listPendingApprovals(tenantId: string, projectId?: string): PendingApproval[] {
    const result: PendingApproval[] = [];
    for (const rt of this.workers.values()) {
      if (rt.record.tenantId !== tenantId) continue;
      if (projectId && rt.record.projectId !== projectId) continue;
      for (const approval of rt.record.pendingApprovals) {
        result.push(structuredClone(approval));
      }
    }
    return result;
  }

  countActiveWorkersByCredential(tenantId: string): Map<string, number> {
    const counts = new Map<string, number>();
    for (const rt of this.workers.values()) {
      if (rt.record.tenantId !== tenantId) continue;
      if (rt.record.state === 'stopped') continue;
      const cid = rt.record.credential_id ?? rt.record.credentialId;
      if (!cid) continue;
      counts.set(cid, (counts.get(cid) ?? 0) + 1);
    }
    return counts;
  }

  getWorker(tenantId: string, workerId: string): WorkerRecord | undefined {
    const rt = this.workers.get(workerId);
    if (!rt || rt.record.tenantId !== tenantId) return undefined;
    return structuredClone(rt.record);
  }

  getInjectedHandoff(
    tenantId: string,
    workerId: string,
  ): HandoffDocument | undefined {
    const rt = this.requireWorker(tenantId, workerId);
    return rt.injectedHandoff ? structuredClone(rt.injectedHandoff) : undefined;
  }

  async createWorker(input: CreateWorkerInput): Promise<WorkerRecord> {
    // Validate adapter profile
    this.adapterRegistry.get(input.agentProfile);

    const workerId =
      input.workerId ?? `wrk-${crypto.randomBytes(6).toString('hex')}`;
    if (this.workers.has(workerId)) {
      throw new Error(`Worker "${workerId}" already exists`);
    }

    const now = new Date().toISOString();
    const record: WorkerRecord = {
      workerId,
      tenantId: input.tenantId,
      ...(input.projectId
        ? { projectId: input.projectId, project_id: input.projectId }
        : {}),
      ...(input.credentialId
        ? {
            credentialId: input.credentialId,
            credential_id: input.credentialId,
            credential_label: input.credentialLabel,
          }
        : {}),
      agentProfile: input.agentProfile,
      machineSpec: { ...input.machineSpec },
      state: 'idle',
      latestSnapshotSeq: 0,
      pendingApprovals: [],
      objective: input.objective,
      createdAt: now,
      updatedAt: now,
    };

    const rt: WorkerRuntime = {
      record,
      cwd: input.cwd ?? this.defaultCwd,
      explicitCwd: Boolean(input.cwd),
      mcpServers: input.mcpServers ?? [],
      vcsRevision: input.vcsRevision ?? 'rev-initial',
      activeLeases: [...(input.activeLeases ?? [])],
      completedSteps: [],
      artifactUrls: [],
      pendingDeferreds: new Map(),
      sidecarAuthToken: input.sidecarAuthToken ?? this.sidecarAuthToken,
    };
    this.workers.set(workerId, rt);

    await this.bootAndAttachSession(rt, {
      spawnNewMachine: true,
      dispatchInitialObjective: true,
    });
    return structuredClone(rt.record);
  }

  async resumeWorker(input: ResumeWorkerInput): Promise<WorkerRecord> {
    const rt = this.requireWorker(input.tenantId, input.workerId);
    if (
      rt.record.state !== 'stopped' &&
      rt.record.state !== 'idle' &&
      rt.record.state !== 'awaiting_approval'
    ) {
      throw new Error(
        `Worker "${input.workerId}" cannot be resumed from state "${rt.record.state}"`,
      );
    }

    if (input.agentProfile) {
      this.adapterRegistry.get(input.agentProfile);
      rt.record.agentProfile = input.agentProfile;
    }
    if (input.machineSpec) {
      rt.record.machineSpec = { ...input.machineSpec };
    }
    if (input.cwd) {
      rt.cwd = input.cwd;
    }
    if (input.mcpServers) {
      rt.mcpServers = input.mcpServers;
    }
    if (input.sidecarAuthToken) {
      rt.sidecarAuthToken = input.sidecarAuthToken;
    }

    // Resume on a fresh or restarted machine
    const spawnNew = !rt.record.machineId || Boolean(input.machineSpec);
    await this.bootAndAttachSession(rt, { spawnNewMachine: spawnNew });
    return structuredClone(rt.record);
  }

  async promptWorker(
    tenantId: string,
    workerId: string,
    text: string,
  ): Promise<AcpSessionPromptResult> {
    const rt = this.requireWorker(tenantId, workerId);
    if (rt.record.state !== 'running') {
      throw new Error(
        `Worker "${workerId}" must be in "running" state to accept prompts (current: ${rt.record.state})`,
      );
    }
    if (!rt.client || !rt.record.acpSessionId) {
      throw new Error(`Worker "${workerId}" does not have an active ACP session`);
    }

    const res = await rt.client.sessionPrompt({
      sessionId: rt.record.acpSessionId,
      prompt: [{ type: 'text', text }],
      profile: rt.record.agentProfile,
    });

    rt.completedSteps.push(`prompt:${text.slice(0, 80)} (${res.stopReason})`);
    await this.captureSnapshot(rt, 'post_prompt');
    return res;
  }

  async resolveApproval(
    tenantId: string,
    workerId: string,
    approvalId: string,
    outcome: AcpPermissionOutcome,
  ): Promise<WorkerRecord> {
    const rt = this.requireWorker(tenantId, workerId);
    const deferred = rt.pendingDeferreds.get(approvalId);
    if (!deferred) {
      throw new Error(
        `Approval "${approvalId}" not found for worker "${workerId}"`,
      );
    }

    rt.pendingDeferreds.delete(approvalId);
    rt.record.pendingApprovals = rt.record.pendingApprovals.filter(
      (a) => a.approvalId !== approvalId,
    );
    rt.record.updatedAt = new Date().toISOString();

    const wasStoppedForCost = deferred.approval.machineStoppedForCost;

    if (wasStoppedForCost) {
      // Restart stopped GPU machine (or spawn fresh) and reconnect/restore session
      if (rt.client?.isConnected && deferred.resolve) {
        if (rt.record.machineId && this.machineProvider.start) {
          await this.machineProvider.start(rt.record.machineId);
        }
        this.transition(rt, 'running', 'approval_resolved_gpu_resumed');
        deferred.resolve({ outcome });
      } else {
        // Machine was fully disconnected when stopped; boot + restore via dual-track snapshot
        await this.bootAndAttachSession(rt, {
          spawnNewMachine: !rt.record.machineId || !this.machineProvider.start,
        });
        // Deliver decision continuation into the restored ACP session
        if (rt.client?.isConnected && rt.record.acpSessionId) {
          await rt.client.sessionPrompt({
            sessionId: rt.record.acpSessionId,
            profile: rt.record.agentProfile,
            prompt: [
              {
                type: 'text',
                text: `Approval ${approvalId} for tool "${deferred.approval.toolCall.title}" resolved: ${JSON.stringify(outcome)}`,
              },
            ],
          });
        }
      }
    } else {
      if (rt.record.state === 'awaiting_approval') {
        this.transition(rt, 'running', 'approval_resolved');
      }
      deferred.resolve?.({ outcome });
    }

    this.emit('approval_resolved', {
      type: 'approval_resolved',
      tenantId,
      workerId,
      approval: deferred.approval,
      outcome,
      timestamp: new Date().toISOString(),
    } satisfies ApprovalEvent);

    return structuredClone(rt.record);
  }

  async stopWorker(
    tenantId: string,
    workerId: string,
    options?: { destroyMachine?: boolean; reason?: string },
  ): Promise<WorkerRecord> {
    const rt = this.requireWorker(tenantId, workerId);
    if (rt.record.state === 'stopped') {
      return structuredClone(rt.record);
    }

    // Cancel any open permission deferreds cleanly
    for (const [id, deferred] of rt.pendingDeferreds.entries()) {
      deferred.resolve?.({ outcome: { outcome: 'cancelled' } });
      rt.pendingDeferreds.delete(id);
    }
    rt.record.pendingApprovals = [];

    if (
      rt.record.state === 'running' ||
      rt.record.state === 'awaiting_approval'
    ) {
      this.transition(rt, 'snapshotting', options?.reason ?? 'stop_requested');
      await this.captureSnapshot(rt, options?.reason ?? 'stop_requested');
    }

    if (rt.client) {
      await rt.client.close();
      rt.client = undefined;
    }

    if (rt.record.machineId) {
      if (options?.destroyMachine) {
        await this.machineProvider.destroy(rt.record.machineId);
        rt.record.machineId = undefined;
      } else {
        await this.machineProvider.stop(rt.record.machineId);
      }
    }

    this.transition(rt, 'stopped', options?.reason ?? 'stopped');
    return structuredClone(rt.record);
  }

  async destroyWorker(tenantId: string, workerId: string): Promise<void> {
    await this.stopWorker(tenantId, workerId, {
      destroyMachine: true,
      reason: 'destroy_requested',
    });
    this.workers.delete(workerId);
  }

  async getDisplayStreamUrl(
    tenantId: string,
    workerId: string,
    options?: DisplayStreamOptions,
  ): Promise<DisplayStreamTicket> {
    const rt = this.requireWorker(tenantId, workerId);
    if (!rt.record.machineId) {
      throw new Error(`Worker "${workerId}" has no active machine`);
    }
    return this.machineProvider.getDisplayStreamUrl(
      rt.record.machineId,
      options,
    );
  }

  async emergencyStopAll(tenantId: string): Promise<{
    tenantId: string;
    stoppedWorkerIds: string[];
  }> {
    const targets = Array.from(this.workers.values()).filter(
      (rt) => rt.record.tenantId === tenantId && rt.record.state !== 'stopped',
    );
    const stoppedWorkerIds: string[] = [];
    for (const rt of targets) {
      await this.stopWorker(tenantId, rt.record.workerId, {
        destroyMachine: false,
        reason: 'emergency_stop_all',
      });
      stoppedWorkerIds.push(rt.record.workerId);
    }
    return { tenantId, stoppedWorkerIds };
  }

  private async bootAndAttachSession(
    rt: WorkerRuntime,
    opts: { spawnNewMachine: boolean; dispatchInitialObjective?: boolean },
  ): Promise<void> {
    this.transition(rt, 'provisioning', 'boot_machine');

    try {
      let handle;
      if (
        !opts.spawnNewMachine &&
        rt.record.machineId &&
        this.machineProvider.start
      ) {
        handle = await this.machineProvider.start(rt.record.machineId);
      } else {
        handle = await this.machineProvider.spawn(rt.record.tenantId, {
          ...rt.record.machineSpec,
          workerId: rt.record.workerId,
        });
      }

      rt.record.machineId = handle.machineId;
      rt.sidecarHttpUrl = handle.sidecarHttpUrl;
      if (handle.sidecarAuthToken) {
        rt.sidecarAuthToken = handle.sidecarAuthToken;
      }
      if (handle.actualProvider ?? handle.actual_provider) {
        const provider = handle.actualProvider ?? handle.actual_provider;
        rt.record.actualProvider = provider;
        rt.record.actual_provider = provider;
      }
      if (handle.routingReason ?? handle.routing_reason) {
        const reason = handle.routingReason ?? handle.routing_reason;
        rt.record.routingReason = reason;
        rt.record.routing_reason = reason;
      }
      this.transition(rt, 'restoring', 'attach_acp_and_restore_state');

      const latestSnapshot = await this.snapshotStore.getLatest(
        rt.record.tenantId,
        rt.record.workerId,
      );

      // Real cloud sidecar bootstrap sequence (skipped gracefully when no HTTP sidecar URL)
      if (rt.sidecarHttpUrl) {
        if (latestSnapshot && this.snapshotStore.createDownloadUrl) {
          const downloadUrl = await this.snapshotStore.createDownloadUrl(
            rt.record.tenantId,
            rt.record.workerId,
            latestSnapshot.seq,
          );
          if (downloadUrl) {
            await this.postSidecarJson(
              rt.sidecarHttpUrl,
              '/snapshot/restore',
              rt.sidecarAuthToken,
              { download_url: downloadUrl },
            );
          }
        }

        const credId = rt.record.credential_id ?? rt.record.credentialId;
        if (credId && this.resolveCredentialPayload) {
          const payload = await this.resolveCredentialPayload(
            rt.record.tenantId,
            rt.record.agentProfile,
            credId,
          );
          if (payload) {
            const sidecarAuthMode =
              payload.auth_mode === 'api_key'
                ? 'api_key'
                : 'oauth_subscription';
            await this.postSidecarJson(
              rt.sidecarHttpUrl,
              '/credentials',
              rt.sidecarAuthToken,
              {
                provider: payload.provider,
                auth_mode: sidecarAuthMode,
                secret_payload: payload.secret_value,
              },
            );
          }
        }

        const projectId = rt.record.project_id ?? rt.record.projectId;
        if (projectId && this.resolveProjectBootstrap) {
          const bootstrap = await this.resolveProjectBootstrap(
            rt.record.tenantId,
            projectId,
          );
          if (bootstrap && bootstrap.repos.length > 0) {
            await this.postSidecarJson(
              rt.sidecarHttpUrl,
              '/workspace/bootstrap',
              rt.sidecarAuthToken,
              bootstrap,
            );
            if (!rt.explicitCwd) {
              const first = bootstrap.repos[0];
              const mountPath = first.mount_path.trim();
              if (mountPath.startsWith('/workspace/')) {
                rt.cwd = mountPath;
              } else if (mountPath.length > 0) {
                rt.cwd = `/workspace/${mountPath.replace(/^\/+/, '')}`;
              } else {
                rt.cwd = `/workspace/${first.alias}`;
              }
            }
          }
        }
      }

      const wsUrl = handle.sidecarWsUrl;
      if (!wsUrl) {
        throw new Error(
          `Machine "${handle.machineId}" did not expose a sidecarWsUrl`,
        );
      }

      const client = this.acpClientFactory(wsUrl, rt.sidecarAuthToken);
      client.on('session_update', (update: AcpSessionUpdateParams) => {
        this.emit('acp_session_update', {
          type: 'acp_session_update',
          tenantId: rt.record.tenantId,
          workerId: rt.record.workerId,
          agentProfile: rt.record.agentProfile,
          payload: update,
          timestamp: new Date().toISOString(),
        } satisfies AcpStreamEvent);
      });

      client.setPermissionHandler((params) =>
        this.handlePermissionRequest(rt, params),
      );

      await client.connect();
      rt.client = client;

      const initResult = await client.initialize();

      let resumeMode: ResumeMode;
      let sessionId: string;
      rt.injectedHandoff = undefined;

      if (
        latestSnapshot &&
        latestSnapshot.agentProfile === rt.record.agentProfile &&
        latestSnapshot.acpSessionId &&
        initResult.agentCapabilities?.loadSession === true
      ) {
        // Track 1: Lossless same-agent resume via ACP session/load
        const loaded = await client.sessionLoad({
          sessionId: latestSnapshot.acpSessionId,
          cwd: rt.cwd,
          mcpServers: rt.mcpServers,
          profile: rt.record.agentProfile,
        });
        sessionId = loaded.sessionId;
        resumeMode = 'session_load';
      } else if (latestSnapshot) {
        // Track 2: Cross-agent handoff (or loadSession unsupported) via session/new + handoff.json injection
        const created = await client.sessionNew({
          cwd: rt.cwd,
          mcpServers: rt.mcpServers,
          profile: rt.record.agentProfile,
          metadata: {
            handoff: latestSnapshot.handoff,
            previousAgent: latestSnapshot.agentProfile,
            previousSnapshotSeq: latestSnapshot.seq,
          },
        });
        sessionId = created.sessionId;
        resumeMode = 'handoff_fallback';
        rt.injectedHandoff = latestSnapshot.handoff;

        await client.sessionPrompt({
          sessionId,
          profile: rt.record.agentProfile,
          prompt: [
            {
              type: 'text',
              text: formatHandoffInjectionPrompt(latestSnapshot.handoff),
            },
          ],
        });
      } else {
        // Fresh session
        const created = await client.sessionNew({
          cwd: rt.cwd,
          mcpServers: rt.mcpServers,
          profile: rt.record.agentProfile,
        });
        sessionId = created.sessionId;
        resumeMode = 'fresh';
      }

      rt.record.acpSessionId = sessionId;
      rt.record.resumeMode = resumeMode;
      if (latestSnapshot) {
        rt.record.latestSnapshotSeq = Math.max(
          rt.record.latestSnapshotSeq,
          latestSnapshot.seq,
        );
      }

      this.transition(rt, 'running', `session_ready:${resumeMode}`);

      // Dispatch initial objective automatically on live sidecar workers when non-empty
      if (
        opts.dispatchInitialObjective &&
        rt.sidecarHttpUrl &&
        rt.record.objective.trim().length > 0
      ) {
        const res = await client.sessionPrompt({
          sessionId,
          profile: rt.record.agentProfile,
          prompt: [{ type: 'text', text: rt.record.objective }],
        });
        rt.completedSteps.push(
          `objective:${rt.record.objective.slice(0, 80)} (${res.stopReason})`,
        );
      }
    } catch (err) {
      if (rt.client) {
        await rt.client.close().catch(() => undefined);
        rt.client = undefined;
      }
      if (rt.record.state !== 'stopped') {
        this.transition(rt, 'stopped', 'boot_failed');
      }
      throw err;
    }
  }

  private async postSidecarJson(
    sidecarHttpUrl: string,
    path: string,
    authToken: string | undefined,
    body: unknown,
  ): Promise<void> {
    const res = await this.fetchFn(
      `${sidecarHttpUrl.replace(/\/+$/, '')}${path}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
        },
        body: JSON.stringify(body),
      },
    );
    if (!res.ok) {
      throw new Error(`Sidecar ${path} failed (HTTP ${res.status})`);
    }
  }

  private async handlePermissionRequest(
    rt: WorkerRuntime,
    params: AcpRequestPermissionParams,
  ): Promise<AcpRequestPermissionResult> {
    const approvalId = `apr-${crypto.randomBytes(6).toString('hex')}`;
    const shouldStopGpu =
      this.stopGpuOnApproval &&
      Boolean(rt.record.machineId) &&
      isGpuCompute(rt.record.machineSpec.compute);

    const approval: PendingApproval = {
      approvalId,
      workerId: rt.record.workerId,
      tenantId: rt.record.tenantId,
      sessionId: params.sessionId,
      toolCall: params.toolCall,
      options: params.options,
      machineStoppedForCost: shouldStopGpu,
      requestedAt: new Date().toISOString(),
    };

    rt.record.pendingApprovals.push(approval);
    this.transition(rt, 'awaiting_approval', `permission:${approvalId}`);

    if (shouldStopGpu && rt.record.machineId) {
      // Save dual-track snapshot before stopping GPU machine so state is safe
      await this.captureSnapshot(rt, `approval_pause:${approvalId}`);
      await this.machineProvider.stop(rt.record.machineId);
    }

    this.emit('approval_requested', {
      type: 'approval_requested',
      tenantId: rt.record.tenantId,
      workerId: rt.record.workerId,
      approval,
      timestamp: new Date().toISOString(),
    } satisfies ApprovalEvent);

    return new Promise<AcpRequestPermissionResult>((resolve, reject) => {
      rt.pendingDeferreds.set(approvalId, {
        approval,
        resolve,
        reject,
        disconnectedWhileStopped: false,
      });
    });
  }

  private async captureSnapshot(
    rt: WorkerRuntime,
    reason: string,
  ): Promise<SnapshotManifest> {
    const nextSeq = rt.record.latestSnapshotSeq + 1;
    const now = new Date().toISOString();
    const uris = buildSnapshotUris(
      this.snapshotBucket,
      rt.record.tenantId,
      rt.record.workerId,
      nextSeq,
    );

    const handoff: HandoffDocument = {
      schemaVersion: '1.0',
      workerId: rt.record.workerId,
      tenantId: rt.record.tenantId,
      sourceAgent: rt.record.agentProfile,
      objective: rt.record.objective,
      vcsRevision: rt.vcsRevision,
      activeLeases: [...rt.activeLeases],
      completedSteps: [...rt.completedSteps, `snapshot:${reason}`],
      pendingActions: rt.record.pendingApprovals.map(
        (a) => `awaiting_approval:${a.toolCall.title}`,
      ),
      artifactUrls: [...rt.artifactUrls],
      updatedAt: now,
    };

    const manifest: SnapshotManifest = {
      seq: nextSeq,
      workerId: rt.record.workerId,
      tenantId: rt.record.tenantId,
      agentProfile: rt.record.agentProfile,
      acpSessionId: rt.record.acpSessionId ?? '',
      nativeArchiveUri: uris.nativeArchiveUri,
      handoffUri: uris.handoffUri,
      handoff,
      createdAt: now,
    };

    // Upload native tar.zst via presigned S3 URL when live HTTP sidecar is connected
    if (rt.sidecarHttpUrl && this.snapshotStore.createUploadUrl) {
      const uploadUrl = await this.snapshotStore.createUploadUrl(
        rt.record.tenantId,
        rt.record.workerId,
        nextSeq,
      );
      if (uploadUrl) {
        await this.postSidecarJson(
          rt.sidecarHttpUrl,
          '/snapshot/upload',
          rt.sidecarAuthToken,
          { upload_url: uploadUrl },
        );
      }
    }

    await this.snapshotStore.saveManifest(manifest);
    rt.record.latestSnapshotSeq = nextSeq;
    rt.record.updatedAt = now;
    return manifest;
  }

  private transition(
    rt: WorkerRuntime,
    to: WorkerState,
    reason?: string,
  ): void {
    const from = rt.record.state;
    assertTransition(rt.record.workerId, from, to);
    rt.record.state = to;
    rt.record.updatedAt = new Date().toISOString();
    if (from !== to) {
      this.emit('state_changed', {
        workerId: rt.record.workerId,
        tenantId: rt.record.tenantId,
        from,
        to,
        reason,
        timestamp: rt.record.updatedAt,
      } satisfies StateTransitionEvent);
    }
  }

  private requireWorker(tenantId: string, workerId: string): WorkerRuntime {
    const rt = this.workers.get(workerId);
    if (!rt || rt.record.tenantId !== tenantId) {
      throw new Error(
        `Worker "${workerId}" not found for tenant "${tenantId}"`,
      );
    }
    return rt;
  }
}
