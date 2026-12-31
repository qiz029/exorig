import type {
  AccountOverviewResponse,
  ActivePromptInfo,
  ActivityEvent,
  ActualMachineProvider,
  AddRepoInput,
  AgentPublishMode,
  AgentType,
  ApprovalRequest,
  BoardEvent,
  BoardEventsResponse,
  BoardPathLock,
  BoardRoundAction,
  BoardRoundState,
  BoardStateResponse,
  BoardTask,
  BootstrapWorkspaceInput,
  ByokProvider,
  ByokProviderStatus,
  CheckpointArtifactInput,
  CheckpointCadencePolicy,
  CheckpointExportEntry,
  ConnectorAuditEntry,
  ConnectorRecord,
  ConnectorTemplate,
  CreateConnectorInput,
  CreateCredentialInput,
  CreateProjectCheckpointInput,
  CreateProjectInput,
  CreateRemoteMcpServerInput,
  CredentialProfileMetadata,
  CredentialProvider,
  DestroyWorkerResult,
  DisplayStreamTicket,
  ExtendWorkerTTLResponse,
  FileLock,
  GitHubAccessibleRepo,
  GitHubCallbackResult,
  GitHubConnectionStatus,
  InterruptWorkerResponse,
  LargeFilePolicy,
  ListWorkerArtifactsResponse,
  McpServerTestResult,
  MeResponse,
  PresignCheckpointArtifactResponse,
  Project,
  ProjectCheckpointRecord,
  ProjectCheckpointsResponse,
  ProjectRepoMount,
  ProjectShowcaseRecord,
  PromoteCheckpointShowcaseResponse,
  PublicPostDetailResponse,
  PublicProjectDetailResponse,
  PublicSiteResponse,
  PullWorkerArtifactResponse,
  PullWorkerArtifactsDirInput,
  PullWorkerArtifactsDirResponse,
  PushWorkerInput,
  PushWorkerResult,
  RemoteMcpServerRecord,
  SyncWorkerOptions,
  SyncWorkerResult,
  RedeemInviteResult,
  SemanticCheckpoint,
  ShowcaseItemStatus,
  ShowcaseMediaItem,
  ShowcaseMediaKind,
  ShowcaseOverviewResponse,
  ShowcaseDesignChange,
  ShowcaseDesignState,
  ShowcasePost,
  ShowcasePresignResponse,
  ShowcaseProfileAssetSlot,
  ShowcaseReleaseItem,
  ShowcaseReleasePlatform,
  SpawnWorkerInput,
  SteerWorkerResponse,
  TenantInvite,
  TenantShowcaseProfile,
  ToolDiscoveryEntry,
  ToolGuideResponse,
  UpdateConnectorInput,
  TenantProfile,
  UpdateProjectInput,
  UpdateRemoteMcpServerInput,
  WorkerLogsResponse,
  WorkerQueueResponse,
  WorkerRecord,
  WorkerTTLResponse,
  WorkspaceBudgetUsage,
  WorkspaceStreamEvent,
} from '../types/exorig';

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly details?: unknown;
  readonly rawBody: string;

  constructor(
    status: number,
    message: string,
    opts?: { code?: string; details?: unknown; rawBody?: string },
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = opts?.code;
    this.details = opts?.details;
    this.rawBody = opts?.rawBody ?? '';
  }
}

export interface ControlPlaneClientConfig {
  baseUrl: string;
  accessToken: string;
  tenantId: string;
}

export class ExoRigApiClient {
  private readonly baseUrl: string;
  private readonly accessToken: string;
  private readonly tenantId: string;

  constructor(cfg: ControlPlaneClientConfig) {
    this.baseUrl = cfg.baseUrl.replace(/\/+$/, '');
    this.accessToken = cfg.accessToken;
    this.tenantId = cfg.tenantId;
  }

  asset<T>(action: string, input: object = {}): Promise<T> {
    return this.request<T>('/api/v1/assets/' + action, {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${this.accessToken}`,
      ...(this.tenantId ? { 'X-Tenant-Id': this.tenantId } : {}),
    };
    const resp = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: {
        ...headers,
        ...(init?.headers as Record<string, string> | undefined),
      },
    });
    if (!resp.ok) {
      const body = await resp.text();
      let code: string | undefined;
      let details: unknown;
      try {
        const parsed = JSON.parse(body) as { error?: string; details?: unknown };
        if (typeof parsed.error === 'string') code = parsed.error;
        if (parsed.details !== undefined) details = parsed.details;
      } catch {
        // plain-text error body
      }
      throw new ApiError(resp.status, `API ${resp.status} ${path}: ${body || resp.statusText}`, {
        code,
        details,
        rawBody: body,
      });
    }
    if (resp.status === 204) {
      return undefined as T;
    }
    return (await resp.json()) as T;
  }

  getMe(): Promise<MeResponse> {
    return this.request<MeResponse>('/api/v1/me');
  }

  async bootstrapWorkspace(input: BootstrapWorkspaceInput): Promise<TenantProfile> {
    const raw = await this.request<Record<string, unknown>>('/api/v1/tenant/bootstrap', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    return this.normalizeTenantProfile(raw);
  }

  async redeemInvite(code: string, tenantName?: string): Promise<RedeemInviteResult> {
    const raw = await this.request<Record<string, unknown>>('/api/v1/invites/redeem', {
      method: 'POST',
      body: JSON.stringify({
        code: code.trim(),
        ...(tenantName?.trim() ? { tenant_name: tenantName.trim() } : {}),
      }),
    });
    const nestedTenant =
      raw.tenant && typeof raw.tenant === 'object' ? (raw.tenant as Record<string, unknown>) : undefined;
    const tenantId = String(raw.tenant_id ?? nestedTenant?.tenant_id ?? '');
    const refreshReq = Boolean(raw.token_refresh_required ?? raw.requires_token_refresh ?? false);
    return {
      tenant_id: tenantId,
      role: String(raw.role ?? nestedTenant?.role ?? 'operator'),
      token_refresh_required: refreshReq,
      requires_token_refresh: refreshReq,
      message: raw.message ? String(raw.message) : undefined,
    };
  }

  private normalizeTenantProfile(raw: Record<string, unknown>): TenantProfile {
    const t =
      raw.tenant && typeof raw.tenant === 'object' ? (raw.tenant as Record<string, unknown>) : raw;
    return {
      tenant_id: String(t.tenant_id ?? ''),
      name: t.name ? String(t.name) : t.workspace_name ? String(t.workspace_name) : undefined,
      budget_usd_monthly: Number(t.budget_usd_monthly ?? 150),
      max_concurrent_machines: Number(t.max_concurrent_machines ?? 4),
      spent_usd: Number(t.spent_usd ?? t.spent_usd_current_month ?? 0),
      running_machines: Number(t.running_machines ?? t.active_workers ?? 0),
      role: t.role ? String(t.role) : undefined,
      created_at: t.created_at ? String(t.created_at) : undefined,
    };
  }

  async getTenant(): Promise<TenantProfile> {
    const raw = await this.request<Record<string, unknown>>('/api/v1/tenant');
    return this.normalizeTenantProfile(raw);
  }

  async updateTenant(patch: {
    budget_usd_monthly?: number;
    max_concurrent_machines?: number;
  }): Promise<TenantProfile> {
    const raw = await this.request<Record<string, unknown>>('/api/v1/tenant', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
    return this.normalizeTenantProfile(raw);
  }

  async createTenantInvite(input: {
    budget_usd_monthly: number;
    max_concurrent_machines: number;
    expires_in_hours?: number;
  }): Promise<TenantInvite> {
    const raw = await this.request<Record<string, unknown>>('/api/v1/tenant/invites', {
      method: 'POST',
      body: JSON.stringify({
        ...input,
        ...(input.expires_in_hours !== undefined ? { ttl_hours: input.expires_in_hours } : {}),
      }),
    });
    const inv =
      raw.invite && typeof raw.invite === 'object' ? (raw.invite as Record<string, unknown>) : raw;
    return {
      code: String(inv.code ?? inv.invite_code ?? ''),
      budget_usd_monthly: Number(inv.budget_usd_monthly ?? input.budget_usd_monthly),
      max_concurrent_machines: Number(inv.max_concurrent_machines ?? input.max_concurrent_machines),
      expires_at: String(inv.expires_at ?? ''),
      created_by: inv.created_by ? String(inv.created_by) : undefined,
      redeemed: Boolean(inv.redeemed ?? false),
    };
  }

  async listByok(): Promise<ByokProviderStatus[]> {
    const raw = await this.request<
      ByokProviderStatus[] | { providers?: ByokProviderStatus[]; items?: ByokProviderStatus[] }
    >('/api/v1/tenant/byok');
    if (Array.isArray(raw)) return raw;
    return raw.providers ?? raw.items ?? [];
  }

  async setByok(provider: ByokProvider, apiKey: string): Promise<ByokProviderStatus> {
    const raw = await this.request<Record<string, unknown>>(
      `/api/v1/tenant/byok/${encodeURIComponent(provider)}`,
      {
        method: 'PUT',
        body: JSON.stringify({ api_key: apiKey }),
      },
    );
    const p =
      raw.provider && typeof raw.provider === 'object'
        ? (raw.provider as Record<string, unknown>)
        : raw;
    return {
      provider: (p.provider as ByokProvider) ?? provider,
      configured: Boolean(p.configured ?? true),
      last4: p.last4 ? String(p.last4) : undefined,
      updated_at: p.updated_at ? String(p.updated_at) : undefined,
    };
  }

  deleteByok(provider: ByokProvider): Promise<ByokProviderStatus | void> {
    return this.request<ByokProviderStatus | void>(
      `/api/v1/tenant/byok/${encodeURIComponent(provider)}`,
      { method: 'DELETE' },
    );
  }

  // --- Multi-Account AI Credentials Pool ---
  async listCredentials(provider?: CredentialProvider): Promise<CredentialProfileMetadata[]> {
    const query = provider ? `?provider=${encodeURIComponent(provider)}` : '';
    const raw = await this.request<
      CredentialProfileMetadata[] | { credentials?: CredentialProfileMetadata[]; items?: CredentialProfileMetadata[] }
    >(`/api/v1/tenant/credentials${query}`);
    if (Array.isArray(raw)) return raw;
    return raw.credentials ?? raw.items ?? [];
  }

  async createCredential(input: CreateCredentialInput): Promise<CredentialProfileMetadata> {
    const raw = await this.request<
      CredentialProfileMetadata | { credential?: CredentialProfileMetadata }
    >('/api/v1/tenant/credentials', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    return 'credential' in raw && raw.credential ? raw.credential : (raw as CredentialProfileMetadata);
  }

  async updateCredential(
    credentialId: string,
    patch: { label?: string; is_default?: boolean; secret_value?: string; auth_bundle_json?: string },
  ): Promise<CredentialProfileMetadata> {
    const raw = await this.request<
      CredentialProfileMetadata | { credential?: CredentialProfileMetadata }
    >(`/api/v1/tenant/credentials/${encodeURIComponent(credentialId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
    return 'credential' in raw && raw.credential ? raw.credential : (raw as CredentialProfileMetadata);
  }

  async deleteCredential(credentialId: string): Promise<void> {
    await this.request(`/api/v1/tenant/credentials/${encodeURIComponent(credentialId)}`, {
      method: 'DELETE',
    });
  }

  // --- GitHub App Multi-Tenant Connection & PAT Fallback ---
  async getGitHubStatus(): Promise<GitHubConnectionStatus> {
    const raw = await this.request<Record<string, unknown>>('/api/v1/tenant/github/status');
    const st = (raw.status && typeof raw.status === 'object' ? raw.status : raw) as Record<string, unknown>;
    return {
      app_configured: Boolean(st.app_configured),
      app_slug: st.app_slug ? String(st.app_slug) : undefined,
      install_url: st.install_url ? String(st.install_url) : undefined,
      installations: Array.isArray(st.installations)
        ? (st.installations as GitHubConnectionStatus['installations'])
        : [],
      pat_configured: Boolean(st.pat_configured),
      pat_last4: st.pat_last4 ? String(st.pat_last4) : undefined,
    };
  }

  async completeGitHubCallback(input: {
    code: string;
    installation_id: number;
    setup_action?: string;
  }): Promise<GitHubCallbackResult> {
    return this.request<GitHubCallbackResult>('/api/v1/tenant/github/callback', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async listGitHubRepos(): Promise<GitHubAccessibleRepo[]> {
    const raw = await this.request<
      GitHubAccessibleRepo[] | { repos?: GitHubAccessibleRepo[]; repositories?: GitHubAccessibleRepo[] }
    >('/api/v1/tenant/github/repos');
    if (Array.isArray(raw)) return raw;
    return raw.repos ?? raw.repositories ?? [];
  }

  async disconnectGitHubInstallation(installationId: number): Promise<void> {
    await this.request(`/api/v1/tenant/github/installations/${encodeURIComponent(String(installationId))}`, {
      method: 'DELETE',
    });
  }

  async setGitHubPat(token: string): Promise<{ pat_configured: boolean; pat_last4?: string }> {
    return this.request<{ pat_configured: boolean; pat_last4?: string }>('/api/v1/tenant/github/pat', {
      method: 'PUT',
      body: JSON.stringify({ token }),
    });
  }

  async deleteGitHubPat(): Promise<void> {
    await this.request('/api/v1/tenant/github/pat', { method: 'DELETE' });
  }

  // --- Projects & Multi-Repo Mounts ---
  async listProjects(): Promise<Project[]> {
    const raw = await this.request<Project[] | { projects?: Project[] }>('/api/v1/projects');
    if (Array.isArray(raw)) return raw;
    return raw.projects ?? [];
  }

  async createProject(input: CreateProjectInput): Promise<Project> {
    const raw = await this.request<Project | { project: Project }>('/api/v1/projects', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    return 'project' in raw ? raw.project : raw;
  }

  async updateProject(projectId: string, patch: UpdateProjectInput): Promise<Project> {
    const raw = await this.request<Project | { project: Project }>(
      `/api/v1/projects/${encodeURIComponent(projectId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(patch),
      },
    );
    return 'project' in raw ? raw.project : raw;
  }

  async deleteProject(projectId: string): Promise<void> {
    await this.request(`/api/v1/projects/${encodeURIComponent(projectId)}`, { method: 'DELETE' });
  }

  async addProjectRepo(projectId: string, input: AddRepoInput): Promise<ProjectRepoMount> {
    const raw = await this.request<ProjectRepoMount | { repo?: ProjectRepoMount; project?: Project }>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/repos`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
    if ('repo' in raw && raw.repo) return raw.repo;
    if ('project' in raw && raw.project) {
      const found = raw.project.repos.find((r) => r.alias === input.alias);
      if (found) return found;
    }
    return raw as ProjectRepoMount;
  }

  async updateProjectRepo(
    projectId: string,
    repoId: string,
    patch: Partial<AddRepoInput>,
  ): Promise<ProjectRepoMount> {
    const raw = await this.request<ProjectRepoMount | { repo?: ProjectRepoMount }>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/repos/${encodeURIComponent(repoId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(patch),
      },
    );
    return 'repo' in raw && raw.repo ? raw.repo : (raw as ProjectRepoMount);
  }

  async deleteProjectRepo(projectId: string, repoId: string): Promise<void> {
    await this.request(
      `/api/v1/projects/${encodeURIComponent(projectId)}/repos/${encodeURIComponent(repoId)}`,
      { method: 'DELETE' },
    );
  }

  async syncProjectRepos(projectId: string): Promise<{ status: string; synced_repos?: number }> {
    return this.request<{ status: string; synced_repos?: number }>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/repos/sync`,
      { method: 'POST' },
    );
  }

  // --- Budget, Workers, Approvals, Checkpoints, Locks ---
  async getBudgetUsage(): Promise<WorkspaceBudgetUsage> {
    const raw = await this.request<Record<string, unknown>>('/api/v1/budget');
    const b =
      raw.budget && typeof raw.budget === 'object' ? (raw.budget as Record<string, unknown>) : raw;
    const spent = Number(b.spent_usd ?? b.spent_usd_current_month ?? 0);
    const limit = Number(b.budget_usd_monthly ?? 150);
    const breakdown = (b.breakdown as Record<string, number> | undefined) ?? {};
    return {
      tenant_id: String(b.tenant_id ?? this.tenantId),
      tenant_name: String(b.tenant_name ?? b.name ?? 'Workspace'),
      billing_period: String(b.billing_period ?? new Date().toISOString().slice(0, 7)),
      budget_usd_monthly: limit,
      spent_usd: spent,
      projected_usd: Number(b.projected_usd ?? spent),
      running_machines: Number(b.running_machines ?? b.active_workers ?? 0),
      max_concurrent_machines: Number(b.max_concurrent_machines ?? 4),
      warning_threshold_pct: Number(b.warning_threshold_pct ?? 80),
      hard_stop_threshold_pct: Number(b.hard_stop_threshold_pct ?? 100),
      hard_stop_triggered: Boolean(b.hard_stop_triggered ?? false),
      last_metered_at: String(b.last_metered_at ?? 'just now'),
      breakdown: {
        workspace_storage_usd: Number(breakdown.workspace_storage_usd ?? breakdown.hub_and_storage_usd ?? 0),
        cpu_machines_usd: Number(breakdown.cpu_machines_usd ?? breakdown.cpu_workers_usd ?? 0),
        gpu_spot_usd: Number(breakdown.gpu_spot_usd ?? 0),
        gpu_ondemand_usd: Number(breakdown.gpu_ondemand_usd ?? 0),
      },
    };
  }

  private normalizeWorker(raw: Record<string, unknown>): WorkerRecord {
    const specRaw = (raw.machineSpec ?? raw.spec ?? {}) as Record<string, unknown>;
    const compute = String(specRaw.compute ?? 'cpu-small') as WorkerRecord['spec']['compute'];
    const display = String(specRaw.display ?? 'headless') as WorkerRecord['spec']['display'];
    const state = String(raw.state ?? 'stopped') as WorkerRecord['state'];
    const rateMap: Record<string, number> = {
      'cpu-small': 0.18,
      'cpu-large': 0.71,
      'gpu-l4': display === 'virtual-gui' ? 1.35 : 0.98,
      'gpu-a10g': 1.55,
    };
    return {
      worker_id: String(raw.workerId ?? raw.worker_id ?? ''),
      project_id: raw.project_id ? String(raw.project_id) : raw.projectId ? String(raw.projectId) : undefined,
      name: String(raw.name ?? raw.workerId ?? raw.worker_id ?? 'agent'),
      tenant_id: String(raw.tenantId ?? raw.tenant_id ?? this.tenantId),
      agent: String(raw.agentProfile ?? raw.agent ?? 'claude-code') as AgentType,
      credential_id: raw.credential_id
        ? String(raw.credential_id)
        : raw.credentialId
          ? String(raw.credentialId)
          : undefined,
      credential_label: raw.credential_label
        ? String(raw.credential_label)
        : raw.credentialLabel
          ? String(raw.credentialLabel)
          : undefined,
      actual_provider: (raw.actual_provider ?? raw.actualProvider) as ActualMachineProvider | undefined,
      routing_reason: raw.routing_reason
        ? String(raw.routing_reason)
        : raw.routingReason
          ? String(raw.routingReason)
          : undefined,
      state,
      boot_phase: raw.boot_phase
        ? String(raw.boot_phase)
        : raw.bootPhase
          ? String(raw.bootPhase)
          : undefined,
      error_message: raw.error_message
        ? String(raw.error_message)
        : raw.errorMessage
          ? String(raw.errorMessage)
          : undefined,
      machine_id: raw.machineId ? String(raw.machineId) : raw.machine_id ? String(raw.machine_id) : undefined,
      instance_type: String(
        raw.instance_type ?? raw.instanceType ?? (compute.startsWith('gpu') ? 'g6.2xlarge' : 'c7i.xlarge'),
      ),
      hourly_rate_usd:
        state === 'running' || state === 'snapshotting' || state === 'booting'
          ? Number(raw.hourly_rate_usd ?? raw.hourlyRateUsd ?? rateMap[compute] ?? 0.18)
          : 0,
      spec: {
        os: String(specRaw.os ?? 'linux') as WorkerRecord['spec']['os'],
        compute,
        display,
        scratch_nvme: Boolean(specRaw.scratch_nvme ?? specRaw.scratchNvme ?? false),
        pricing: String(specRaw.pricing ?? 'on-demand') as WorkerRecord['spec']['pricing'],
        image_id: String(specRaw.image_id ?? specRaw.imageId ?? ''),
        vcpu: specRaw.vcpu !== undefined ? Number(specRaw.vcpu) : undefined,
        memory_gb:
          specRaw.memory_gb !== undefined || specRaw.memoryGb !== undefined
            ? Number(specRaw.memory_gb ?? specRaw.memoryGb)
            : undefined,
        root_disk_gb:
          specRaw.root_disk_gb !== undefined || specRaw.rootDiskGb !== undefined
            ? Number(specRaw.root_disk_gb ?? specRaw.rootDiskGb)
            : undefined,
        data_disk_gb:
          specRaw.data_disk_gb !== undefined || specRaw.dataDiskGb !== undefined
            ? Number(specRaw.data_disk_gb ?? specRaw.dataDiskGb)
            : undefined,
        data_disk_type:
          specRaw.data_disk_type || specRaw.dataDiskType
            ? (String(specRaw.data_disk_type ?? specRaw.dataDiskType) as WorkerRecord['spec']['data_disk_type'])
            : undefined,
        ttl_idle_minutes: Number(specRaw.ttl_idle_minutes ?? specRaw.ttlIdleMinutes ?? 20),
        ttl_max_minutes: Number(specRaw.ttl_max_minutes ?? specRaw.ttlMaxMinutes ?? 240),
      },
      session_id: String(raw.sessionId ?? raw.session_id ?? raw.acp_session_id ?? ''),
      load_session_supported: Boolean(raw.load_session_supported ?? true),
      snapshot_seq: Number(
        raw.latestSnapshotSeq ?? raw.latest_snapshot_seq ?? raw.snapshotSeq ?? raw.snapshot_seq ?? 0,
      ),
      last_snapshot_saved:
        raw.last_snapshot_saved !== undefined
          ? Boolean(raw.last_snapshot_saved)
          : raw.lastSnapshotSaved !== undefined
            ? Boolean(raw.lastSnapshotSaved)
            : undefined,
      last_snapshot_error: raw.last_snapshot_error
        ? String(raw.last_snapshot_error)
        : raw.lastSnapshotError
          ? String(raw.lastSnapshotError)
          : undefined,
      total_billed_seconds:
        raw.total_billed_seconds !== undefined || raw.totalBilledSeconds !== undefined
          ? Number(raw.total_billed_seconds ?? raw.totalBilledSeconds)
          : undefined,
      estimated_cost_usd:
        raw.estimated_cost_usd !== undefined || raw.estimatedCostUsd !== undefined
          ? Number(raw.estimated_cost_usd ?? raw.estimatedCostUsd)
          : undefined,
      tool_cost_usd:
        raw.tool_cost_usd !== undefined || raw.toolCostUsd !== undefined
          ? Number(raw.tool_cost_usd ?? raw.toolCostUsd)
          : undefined,
      last_pushed_branch: raw.last_pushed_branch
        ? String(raw.last_pushed_branch)
        : raw.lastPushedBranch
          ? String(raw.lastPushedBranch)
          : undefined,
      last_pr_url: raw.last_pr_url
        ? String(raw.last_pr_url)
        : raw.lastPrUrl
          ? String(raw.lastPrUrl)
          : undefined,
      last_push_status: raw.last_push_status
        ? String(raw.last_push_status)
        : raw.lastPushStatus
          ? String(raw.lastPushStatus)
          : undefined,
      last_push_at: raw.last_push_at
        ? String(raw.last_push_at)
        : raw.lastPushAt
          ? String(raw.lastPushAt)
          : undefined,
      last_push_error: raw.last_push_error
        ? String(raw.last_push_error)
        : raw.lastPushError
          ? String(raw.lastPushError)
          : undefined,
      active_turn:
        raw.active_turn !== undefined
          ? Boolean(raw.active_turn)
          : raw.activeTurn !== undefined
            ? Boolean(raw.activeTurn)
            : undefined,
      active_prompt: this.normalizeActivePrompt(raw.active_prompt ?? raw.activePrompt),
      model: raw.model ? String(raw.model) : undefined,
      effort: raw.effort ? String(raw.effort) : undefined,
      role:
        raw.role === 'foreman' || raw.workerRole === 'foreman'
          ? 'foreman'
          : raw.role === 'worker' || raw.workerRole === 'worker'
            ? 'worker'
            : undefined,
      auto_push_branch: raw.auto_push_branch
        ? String(raw.auto_push_branch)
        : raw.autoPushBranch
          ? String(raw.autoPushBranch)
          : undefined,
      auto_push_committed_only: Boolean(
        raw.auto_push_committed_only ?? raw.autoPushCommittedOnly ?? false,
      ),
      auto_push_create_pr: Boolean(
        raw.auto_push_create_pr ?? raw.autoPushCreatePr ?? false,
      ),
      auto_push_interval_minutes:
        raw.auto_push_interval_minutes !== undefined || raw.autoPushIntervalMinutes !== undefined
          ? Number(raw.auto_push_interval_minutes ?? raw.autoPushIntervalMinutes)
          : undefined,
      auto_collect_artifacts_dir: raw.auto_collect_artifacts_dir
        ? String(raw.auto_collect_artifacts_dir)
        : raw.autoCollectArtifactsDir
          ? String(raw.autoCollectArtifactsDir)
          : undefined,
      deadline_at: raw.deadline_at
        ? String(raw.deadline_at)
        : raw.deadlineAt
          ? String(raw.deadlineAt)
          : undefined,
      ttl_warning_sent_at: raw.ttl_warning_sent_at
        ? String(raw.ttl_warning_sent_at)
        : raw.ttlWarningSentAt
          ? String(raw.ttlWarningSentAt)
          : undefined,
      prompt_queue: Array.isArray(raw.prompt_queue ?? raw.promptQueue)
        ? ((raw.prompt_queue ?? raw.promptQueue) as Array<Record<string, unknown>>).map((it) => ({
            id: String(it.id ?? ''),
            prompt: String(it.prompt ?? ''),
            model: it.model ? String(it.model) : undefined,
            effort: it.effort ? String(it.effort) : undefined,
            queued_at: it.queued_at ? String(it.queued_at) : it.queuedAt ? String(it.queuedAt) : undefined,
          }))
        : undefined,
      current_task:
        state === 'booting'
          ? `Booting (${String(raw.boot_phase ?? raw.bootPhase ?? 'provisioning_machine').replace(/_/g, ' ')})...`
          : String(raw.objective ?? raw.current_task ?? 'Ready for instructions'),
      uptime_minutes: Number(raw.uptime_minutes ?? 0),
      gpu_paused: state === 'awaiting_approval' || state === 'stopped' || state === 'unreachable',
      desktop_available: display === 'virtual-gui' && state === 'running',
      region: String(raw.region ?? 'us-east-2'),
    };
  }

  async listWorkers(projectId?: string): Promise<WorkerRecord[]> {
    const query = projectId ? `?project_id=${encodeURIComponent(projectId)}` : '';
    const raw = await this.request<Record<string, unknown>[] | { workers?: Record<string, unknown>[] }>(
      `/api/v1/workers${query}`,
    );
    const items = Array.isArray(raw) ? raw : raw.workers ?? [];
    return items.map((w) => this.normalizeWorker(w));
  }

  async spawnWorker(input: SpawnWorkerInput): Promise<WorkerRecord> {
    const customImage = input.image_id?.trim();
    const idempotentId = `wrk-${Math.random().toString(36).slice(2, 10)}`;
    const raw = await this.request<Record<string, unknown>>('/api/v1/workers', {
      method: 'POST',
      body: JSON.stringify({
        worker_id: idempotentId,
        workerId: idempotentId,
        async: true,
        project_id: input.project_id,
        name: input.name,
        agentProfile: input.agent,
        agent: input.agent,
        ...(input.role ? { role: input.role } : {}),
        ...(input.model?.trim() ? { model: input.model.trim() } : {}),
        ...(input.effort?.trim() ? { effort: input.effort.trim() } : {}),
        ...(input.auto_push_branch?.trim()
          ? {
              auto_push_branch: input.auto_push_branch.trim(),
              autoPushBranch: input.auto_push_branch.trim(),
              auto_push_committed_only: input.auto_push_committed_only ?? true,
              autoPushCommittedOnly: input.auto_push_committed_only ?? true,
              auto_push_create_pr: Boolean(input.auto_push_create_pr),
              autoPushCreatePr: Boolean(input.auto_push_create_pr),
            }
          : {
              ...(input.auto_push_committed_only
                ? { auto_push_committed_only: true, autoPushCommittedOnly: true }
                : {}),
              ...(input.auto_push_create_pr
                ? { auto_push_create_pr: true, autoPushCreatePr: true }
                : {}),
            }),
        ...(input.auto_push_interval_minutes !== undefined
          ? {
              auto_push_interval_minutes: input.auto_push_interval_minutes,
              autoPushIntervalMinutes: input.auto_push_interval_minutes,
            }
          : {}),
        ...(input.auto_collect_artifacts_dir?.trim()
          ? {
              auto_collect_artifacts_dir: input.auto_collect_artifacts_dir.trim(),
              autoCollectArtifactsDir: input.auto_collect_artifacts_dir.trim(),
            }
          : {}),
        ...(input.round && input.round > 0 ? { round: input.round } : {}),
        provider: input.provider,
        ...(input.credential_id ? { credential_id: input.credential_id } : {}),
        objective: 'Workspace agent ready',
        machineSpec: {
          os: input.os,
          compute: input.compute,
          display: input.display,
          provider: input.provider,
          scratchNvme: input.scratch_nvme,
          scratch_nvme: input.scratch_nvme,
          pricing: input.pricing,
          ...(customImage ? { imageId: customImage, image_id: customImage } : {}),
          ...(input.vcpu ? { vcpu: input.vcpu } : {}),
          ...(input.memory_gb ? { memoryGb: input.memory_gb, memory_gb: input.memory_gb } : {}),
          ...(input.root_disk_gb && input.root_disk_gb > 0
            ? { rootDiskGb: input.root_disk_gb, root_disk_gb: input.root_disk_gb }
            : {}),
          ...(input.data_disk_gb && input.data_disk_gb > 0
            ? {
                dataDiskGb: input.data_disk_gb,
                data_disk_gb: input.data_disk_gb,
                dataDiskType: input.data_disk_type ?? 'st1',
                data_disk_type: input.data_disk_type ?? 'st1',
              }
            : {}),
          ttlIdleMinutes: input.ttl_idle_minutes,
          ttl_idle_minutes: input.ttl_idle_minutes,
          ttlMaxMinutes: input.ttl_max_minutes,
          ttl_max_minutes: input.ttl_max_minutes,
        },
      }),
    });
    const w = (raw.worker as Record<string, unknown> | undefined) ?? raw;
    return this.normalizeWorker(w);
  }

  async stopWorker(workerId: string): Promise<WorkerRecord> {
    const raw = await this.request<Record<string, unknown>>(
      `/api/v1/workers/${encodeURIComponent(workerId)}/stop`,
      { method: 'POST', body: JSON.stringify({}) },
    );
    const normalized = this.normalizeWorker((raw.worker as Record<string, unknown> | undefined) ?? raw);
    if (raw.snapshot_seq !== undefined && normalized.snapshot_seq === 0) {
      normalized.snapshot_seq = Number(raw.snapshot_seq);
    }
    if (raw.snapshot_saved !== undefined) {
      normalized.last_snapshot_saved = Boolean(raw.snapshot_saved);
    }
    if (raw.snapshot_error && !normalized.last_snapshot_error) {
      normalized.last_snapshot_error = String(raw.snapshot_error);
    }
    return normalized;
  }

  async getWorkerLogs(workerId: string, since = 0, tail = 200): Promise<WorkerLogsResponse> {
    const params = new URLSearchParams();
    if (since > 0) params.set('since', String(since));
    if (tail > 0) params.set('tail', String(tail));
    const q = params.toString();
    const raw = await this.request<Record<string, unknown>>(
      `/api/v1/workers/${encodeURIComponent(workerId)}/logs${q ? `?${q}` : ''}`,
    );
    return {
      worker_id: String(raw.worker_id ?? workerId),
      state: String(raw.state ?? 'running'),
      boot_phase: raw.boot_phase ? String(raw.boot_phase) : undefined,
      running: Boolean(raw.running ?? false),
      snapshot_seq: Number(raw.snapshot_seq ?? 0),
      last_snapshot_error: raw.last_snapshot_error ? String(raw.last_snapshot_error) : undefined,
      next_since: Number(raw.next_since ?? since),
      entries: Array.isArray(raw.entries) ? (raw.entries as WorkerLogsResponse['entries']) : [],
    };
  }

  async pushWorker(workerId: string, input: PushWorkerInput = {}): Promise<PushWorkerResult> {
    const includeDirty = Boolean(input.include_dirty);
    const committedOnly =
      input.committed_only !== undefined ? Boolean(input.committed_only) : !includeDirty;
    const raw = await this.request<Record<string, unknown>>(
      `/api/v1/workers/${encodeURIComponent(workerId)}/push`,
      {
        method: 'POST',
        body: JSON.stringify({
          create_pr: false,
          include_dirty: includeDirty,
          committed_only: committedOnly,
          ...input,
        }),
      },
    );
    const payload = (raw.result as Record<string, unknown> | undefined) ?? raw;
    return {
      status: String(payload.status ?? 'pushed'),
      branch: payload.branch ? String(payload.branch) : undefined,
      target_branch: payload.target_branch
        ? String(payload.target_branch)
        : payload.branch
          ? String(payload.branch)
          : undefined,
      commit_sha: payload.commit_sha ? String(payload.commit_sha) : undefined,
      files_changed: payload.files_changed !== undefined ? Number(payload.files_changed) : undefined,
      commits_to_push:
        payload.commits_to_push !== undefined ? Number(payload.commits_to_push) : undefined,
      uncommitted_files_count:
        payload.uncommitted_files_count !== undefined
          ? Number(payload.uncommitted_files_count)
          : undefined,
      include_dirty:
        payload.include_dirty !== undefined ? Boolean(payload.include_dirty) : undefined,
      create_pr: payload.create_pr !== undefined ? Boolean(payload.create_pr) : undefined,
      dry_run: payload.dry_run !== undefined ? Boolean(payload.dry_run) : undefined,
      pr_url: payload.pr_url ? String(payload.pr_url) : undefined,
      pr_number: payload.pr_number !== undefined ? Number(payload.pr_number) : undefined,
      remote_url: payload.remote_url ? String(payload.remote_url) : undefined,
    };
  }

  async syncWorker(
    workerId: string,
    options?: string | SyncWorkerOptions,
  ): Promise<SyncWorkerResult> {
    const opts: SyncWorkerOptions =
      typeof options === 'string' ? { alias: options } : (options ?? {});
    const cleanAlias = opts.alias?.trim();
    const cleanMode = opts.mode?.trim();
    const cleanRef = opts.ref?.trim();
    const body: Record<string, unknown> = {};
    if (cleanAlias) {
      body.alias = cleanAlias;
      body.repo = cleanAlias;
    }
    if (cleanMode) body.mode = cleanMode;
    if (cleanRef) body.ref = cleanRef;

    const raw = await this.request<Record<string, unknown>>(
      `/api/v1/workers/${encodeURIComponent(workerId)}/sync`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    );
    const payload = (raw.result as Record<string, unknown> | undefined) ?? raw;
    const reposRaw = Array.isArray(payload.repos)
      ? (payload.repos as Array<Record<string, unknown>>)
      : undefined;
    return {
      ok: payload.ok !== undefined ? Boolean(payload.ok) : !Boolean(payload.conflict),
      worker_id: payload.worker_id ? String(payload.worker_id) : workerId,
      status: payload.status ? String(payload.status) : 'synced',
      alias: payload.alias
        ? String(payload.alias)
        : payload.repo_alias
          ? String(payload.repo_alias)
          : undefined,
      repo_alias: payload.repo_alias ? String(payload.repo_alias) : undefined,
      branch: payload.branch ? String(payload.branch) : undefined,
      fetched_ref: payload.fetched_ref ? String(payload.fetched_ref) : undefined,
      head_sha: payload.head_sha ? String(payload.head_sha) : undefined,
      head_before: payload.head_before ? String(payload.head_before) : undefined,
      head_after: payload.head_after ? String(payload.head_after) : undefined,
      mode: payload.mode ? String(payload.mode) : cleanMode,
      merged: payload.merged !== undefined ? Boolean(payload.merged) : undefined,
      rebased: payload.rebased !== undefined ? Boolean(payload.rebased) : undefined,
      conflict: payload.conflict !== undefined ? Boolean(payload.conflict) : undefined,
      message: payload.message ? String(payload.message) : undefined,
      repos: reposRaw?.map((r) => ({
        alias: r.alias ? String(r.alias) : undefined,
        mount_path: r.mount_path ? String(r.mount_path) : undefined,
        branch: r.branch ? String(r.branch) : undefined,
        head_sha: r.head_sha ? String(r.head_sha) : undefined,
        head_before: r.head_before ? String(r.head_before) : undefined,
        head_after: r.head_after ? String(r.head_after) : undefined,
        status: r.status ? String(r.status) : undefined,
        conflict: r.conflict !== undefined ? Boolean(r.conflict) : undefined,
        message: r.message ? String(r.message) : undefined,
      })),
    };
  }

  async interruptWorker(workerId: string): Promise<InterruptWorkerResponse> {
    const raw = await this.request<Record<string, unknown>>(
      `/api/v1/workers/${encodeURIComponent(workerId)}/interrupt`,
      { method: 'POST', body: JSON.stringify({}) },
    );
    return {
      worker_id: String(raw.worker_id ?? workerId),
      interrupted: Boolean(raw.interrupted ?? false),
      active_turn: Boolean(raw.active_turn ?? false),
      queue_depth: Number(raw.queue_depth ?? 0),
    };
  }

  async steerWorker(
    workerId: string,
    prompt: string,
    options?: { model?: string; effort?: string },
  ): Promise<SteerWorkerResponse> {
    const raw = await this.request<Record<string, unknown>>(
      `/api/v1/workers/${encodeURIComponent(workerId)}/steer`,
      {
        method: 'POST',
        body: JSON.stringify({
          prompt,
          ...(options?.model?.trim() ? { model: options.model.trim() } : {}),
          ...(options?.effort?.trim() ? { effort: options.effort.trim() } : {}),
        }),
      },
    );
    const nested = (raw.result as Record<string, unknown> | undefined) ?? undefined;
    const mode = raw.mode ? String(raw.mode) : undefined;
    return {
      worker_id: String(raw.worker_id ?? workerId),
      steered: Boolean(raw.steered ?? true),
      interrupted:
        raw.interrupted !== undefined
          ? Boolean(raw.interrupted)
          : raw.interrupted_previous !== undefined
            ? Boolean(raw.interrupted_previous)
            : undefined,
      queued_next:
        raw.queued_next !== undefined
          ? Boolean(raw.queued_next)
          : mode === 'queued_next',
      stop_reason: raw.stop_reason
        ? String(raw.stop_reason)
        : nested?.stop_reason
          ? String(nested.stop_reason)
          : nested?.stopReason
            ? String(nested.stopReason)
            : undefined,
      output: raw.output ? String(raw.output) : nested?.output ? String(nested.output) : undefined,
      summary: raw.summary ? String(raw.summary) : nested?.summary ? String(nested.summary) : undefined,
      queue_depth: raw.queue_depth !== undefined ? Number(raw.queue_depth) : undefined,
    };
  }

  subscribeEvents(
    onEvent: (event: WorkspaceStreamEvent) => void,
    onError?: (err: unknown) => void,
  ): () => void {
    const controller = new AbortController();
    const headers: Record<string, string> = { Accept: 'text/event-stream' };
    if (this.accessToken) headers.Authorization = `Bearer ${this.accessToken}`;
    if (this.tenantId) headers['X-Tenant-Id'] = this.tenantId;

    void (async () => {
      try {
        const resp = await fetch(`${this.baseUrl}/api/v1/events`, {
          method: 'GET',
          headers,
          signal: controller.signal,
        });
        if (!resp.ok || !resp.body) {
          throw new Error(`SSE stream returned HTTP ${resp.status}`);
        }
        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let currentEvent = '';
        let dataLines: string[] = [];

        const dispatch = () => {
          if (dataLines.length === 0) {
            currentEvent = '';
            return;
          }
          const rawData = dataLines.join('\n');
          dataLines = [];
          try {
            const parsed = JSON.parse(rawData) as WorkspaceStreamEvent;
            if (!parsed.type && currentEvent) {
              parsed.type = currentEvent;
            }
            onEvent(parsed);
          } catch {
            if (currentEvent) {
              onEvent({ type: currentEvent, message: rawData });
            }
          }
          currentEvent = '';
        };

        while (!controller.signal.aborted) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? '';
          for (const line of lines) {
            if (line === '') {
              dispatch();
            } else if (line.startsWith(':')) {
              continue;
            } else if (line.startsWith('event:')) {
              currentEvent = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice(5).trim());
            }
          }
        }
        dispatch();
      } catch (err) {
        if (!controller.signal.aborted) {
          onError?.(err);
        }
      }
    })();

    return () => {
      controller.abort();
    };
  }

  async snapshotAndSwitchAgent(
    workerId: string,
    targetAgent?: AgentType,
    options?: { model?: string; effort?: string },
  ): Promise<WorkerRecord> {
    const raw = await this.request<Record<string, unknown>>(
      `/api/v1/workers/${encodeURIComponent(workerId)}/resume`,
      {
        method: 'POST',
        body: JSON.stringify({
          async: true,
          ...(targetAgent ? { agentProfile: targetAgent, agent: targetAgent } : {}),
          ...(options?.model?.trim() ? { model: options.model.trim() } : {}),
          ...(options?.effort?.trim() ? { effort: options.effort.trim() } : {}),
        }),
      },
    );
    return this.normalizeWorker((raw.worker as Record<string, unknown> | undefined) ?? raw);
  }

  async queueWorkerPrompts(
    workerId: string,
    prompts: Array<string | { prompt: string; model?: string; effort?: string }>,
  ): Promise<WorkerQueueResponse> {
    const raw = await this.request<Record<string, unknown>>(
      `/api/v1/workers/${encodeURIComponent(workerId)}/queue`,
      {
        method: 'POST',
        body: JSON.stringify({ prompts }),
      },
    );
    return this.normalizeQueueResponse(workerId, raw);
  }

  async getWorkerQueue(workerId: string): Promise<WorkerQueueResponse> {
    const raw = await this.request<Record<string, unknown>>(
      `/api/v1/workers/${encodeURIComponent(workerId)}/queue`,
    );
    return this.normalizeQueueResponse(workerId, raw);
  }

  async clearWorkerQueue(workerId: string): Promise<WorkerQueueResponse> {
    const raw = await this.request<Record<string, unknown>>(
      `/api/v1/workers/${encodeURIComponent(workerId)}/queue`,
      { method: 'DELETE' },
    );
    return this.normalizeQueueResponse(workerId, raw);
  }

  private normalizeActivePrompt(raw: unknown): ActivePromptInfo | null | undefined {
    if (raw === null) return null;
    if (!raw || typeof raw !== 'object') return undefined;
    const obj = raw as Record<string, unknown>;
    const prompt = obj.prompt ? String(obj.prompt) : '';
    const preview = obj.preview ? String(obj.preview) : undefined;
    if (!prompt && !preview) return null;
    return {
      prompt: prompt || preview || '',
      preview,
      started_at: obj.started_at
        ? String(obj.started_at)
        : obj.startedAt
          ? String(obj.startedAt)
          : undefined,
      elapsed_sec:
        obj.elapsed_sec !== undefined || obj.elapsedSec !== undefined
          ? Number(obj.elapsed_sec ?? obj.elapsedSec)
          : undefined,
    };
  }

  private normalizeQueueResponse(workerId: string, raw: Record<string, unknown>): WorkerQueueResponse {
    const rawItems = Array.isArray(raw.queue)
      ? (raw.queue as Array<Record<string, unknown>>)
      : Array.isArray(raw.pending)
        ? (raw.pending as Array<Record<string, unknown>>)
        : [];
    const normalized = rawItems.map((it) => ({
      id: String(it.id ?? ''),
      prompt: String(it.prompt ?? ''),
      model: it.model ? String(it.model) : undefined,
      effort: it.effort ? String(it.effort) : undefined,
      queued_at: it.queued_at ? String(it.queued_at) : it.queuedAt ? String(it.queuedAt) : undefined,
    }));
    return {
      worker_id: String(raw.worker_id ?? workerId),
      active_turn:
        raw.active_turn !== undefined
          ? Boolean(raw.active_turn)
          : raw.activeTurn !== undefined
            ? Boolean(raw.activeTurn)
            : undefined,
      active_prompt: this.normalizeActivePrompt(raw.active_prompt ?? raw.activePrompt),
      queued: raw.queued !== undefined ? Number(raw.queued) : undefined,
      cleared: raw.cleared !== undefined ? Number(raw.cleared) : undefined,
      pending: normalized,
      queue: normalized,
    };
  }

  async deleteWorker(
    workerId: string,
    opts?: { force?: boolean },
  ): Promise<DestroyWorkerResult> {
    const suffix = opts?.force ? '?force=true' : '';
    const raw = await this.request<Record<string, unknown> | undefined>(
      `/api/v1/workers/${encodeURIComponent(workerId)}${suffix}`,
      {
        method: 'DELETE',
      },
    );
    return {
      status: raw?.status ? String(raw.status) : 'deleted',
      worker_id: raw?.worker_id ? String(raw.worker_id) : workerId,
      deleted: true,
      force: raw?.force !== undefined ? Boolean(raw.force) : Boolean(opts?.force),
      cleanup_verified:
        raw?.cleanup_verified !== undefined ? Boolean(raw.cleanup_verified) : undefined,
      instance_state: raw?.instance_state ? String(raw.instance_state) : undefined,
      checked_volume_ids: Array.isArray(raw?.checked_volume_ids)
        ? (raw!.checked_volume_ids as unknown[]).map(String)
        : undefined,
      deleted_volume_ids: Array.isArray(raw?.deleted_volume_ids)
        ? (raw!.deleted_volume_ids as unknown[]).map(String)
        : undefined,
    };
  }

  async getWorkerTtl(workerId: string): Promise<WorkerTTLResponse> {
    return this.request<WorkerTTLResponse>(
      `/api/v1/workers/${encodeURIComponent(workerId)}/ttl`,
    );
  }

  async extendWorkerTtl(
    workerId: string,
    input: { add_minutes?: number; ttl_max_minutes?: number },
  ): Promise<ExtendWorkerTTLResponse> {
    const raw = await this.request<Record<string, unknown>>(
      `/api/v1/workers/${encodeURIComponent(workerId)}/extend`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
    const workerRaw = raw.worker as Record<string, unknown> | undefined;
    return {
      worker_id: String(raw.worker_id ?? workerId),
      deadline_at: raw.deadline_at ? String(raw.deadline_at) : undefined,
      ttl_max_minutes: Number(raw.ttl_max_minutes ?? 240),
      ttl_idle_minutes: Number(raw.ttl_idle_minutes ?? 20),
      remaining_seconds: Number(raw.remaining_seconds ?? 0),
      remaining_minutes: Number(raw.remaining_minutes ?? 0),
      warning_sent: Boolean(raw.warning_sent ?? false),
      ...(Array.isArray(raw.active_task_leases)
        ? { active_task_leases: raw.active_task_leases as WorkerTTLResponse['active_task_leases'] }
        : {}),
      ...(workerRaw ? { worker: this.normalizeWorker(workerRaw) } : {}),
    };
  }

  async listWorkerArtifacts(workerId: string): Promise<ListWorkerArtifactsResponse> {
    const raw = await this.request<Record<string, unknown>>(
      `/api/v1/workers/${encodeURIComponent(workerId)}/artifacts`,
    );
    return {
      worker_id: String(raw.worker_id ?? workerId),
      artifacts: Array.isArray(raw.artifacts)
        ? (raw.artifacts as ListWorkerArtifactsResponse['artifacts'])
        : [],
    };
  }

  async pullWorkerArtifact(
    workerId: string,
    path: string,
    filename?: string,
  ): Promise<PullWorkerArtifactResponse> {
    const raw = await this.request<Record<string, unknown>>(
      `/api/v1/workers/${encodeURIComponent(workerId)}/artifacts/pull`,
      {
        method: 'POST',
        body: JSON.stringify({
          path,
          ...(filename ? { filename } : {}),
        }),
      },
    );
    return {
      worker_id: String(raw.worker_id ?? workerId),
      key: String(raw.key ?? ''),
      filename: String(raw.filename ?? filename ?? ''),
      size_bytes: Number(raw.size_bytes ?? 0),
      content_type: String(raw.content_type ?? 'application/octet-stream'),
      preview_url: raw.preview_url ? String(raw.preview_url) : undefined,
    };
  }

  async pullWorkerArtifactsDir(
    workerId: string,
    input: PullWorkerArtifactsDirInput,
  ): Promise<PullWorkerArtifactsDirResponse> {
    const raw = await this.request<Record<string, unknown>>(
      `/api/v1/workers/${encodeURIComponent(workerId)}/artifacts/pull-dir`,
      {
        method: 'POST',
        body: JSON.stringify({
          dir: input.dir,
          ...(input.extensions && input.extensions.length > 0 ? { extensions: input.extensions } : {}),
          ...(input.max_files && input.max_files > 0 ? { max_files: input.max_files } : {}),
        }),
      },
    );
    const uploadedRaw = Array.isArray(raw.uploaded) ? (raw.uploaded as Array<Record<string, unknown>>) : [];
    const errorsRaw = Array.isArray(raw.errors) ? (raw.errors as Array<Record<string, unknown>>) : [];
    return {
      worker_id: String(raw.worker_id ?? workerId),
      dir: String(raw.dir ?? input.dir),
      uploaded: uploadedRaw.map((item) => ({
        key: String(item.key ?? ''),
        filename: String(item.filename ?? ''),
        size_bytes: Number(item.size_bytes ?? 0),
        content_type: String(item.content_type ?? 'application/octet-stream'),
        preview_url: item.preview_url ? String(item.preview_url) : undefined,
      })),
      errors: errorsRaw.map((errItem) => ({
        path: errItem.path ? String(errItem.path) : undefined,
        error: String(errItem.error ?? 'Unknown artifact error'),
      })),
    };
  }

  emergencyStopAll(): Promise<{ stopped_worker_ids?: string[]; stopped?: string[] }> {
    return this.request<{ stopped_worker_ids?: string[]; stopped?: string[] }>('/api/v1/emergency-stop', {
      method: 'POST',
    });
  }

  async requestDesktopSession(workerId: string): Promise<DisplayStreamTicket> {
    const raw = await this.request<Record<string, unknown>>(
      `/api/v1/workers/${encodeURIComponent(workerId)}/desktop-session`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      },
    );
    const t = (raw.session as Record<string, unknown> | undefined) ?? (raw.ticket as Record<string, unknown> | undefined) ?? raw;
    const streamUrl = String(t.url ?? t.dcv_url ?? t.stream_url ?? '');
    return {
      worker_id: workerId,
      machine_id: String(t.machine_id ?? t.machineId ?? ''),
      stream_url: streamUrl,
      url: streamUrl,
      username: t.username ? String(t.username) : undefined,
      password: t.password ? String(t.password) : undefined,
      auto_login: typeof t.auto_login === 'boolean' ? t.auto_login : Boolean(t.autoLogin),
      protocol: t.protocol ? String(t.protocol) : undefined,
      expires_at: String(t.expires_at ?? t.expiresAt ?? ''),
      max_bitrate_kbps: Number(t.max_bitrate_kbps ?? t.maxBitrateKbps ?? 12000),
      session_mode: 'virtual-gui',
    };
  }

  async getDcvSession(workerId: string): Promise<DisplayStreamTicket> {
    return this.requestDesktopSession(workerId);
  }

  async getDisplayStreamTicket(workerId: string): Promise<DisplayStreamTicket> {
    return this.requestDesktopSession(workerId);
  }

  async sendPrompt(workerId: string, agent: AgentType, prompt: string): Promise<ActivityEvent | null> {
    await this.request(`/api/v1/workers/${encodeURIComponent(workerId)}/prompt`, {
      method: 'POST',
      body: JSON.stringify({ prompt, agent }),
    });
    return null;
  }

  async listApprovals(): Promise<ApprovalRequest[]> {
    const raw = await this.request<ApprovalRequest[] | { approvals?: ApprovalRequest[] }>('/api/v1/approvals');
    return Array.isArray(raw) ? raw : raw.approvals ?? [];
  }

  async resolveApproval(
    workerId: string,
    requestId: string,
    decision: 'approved' | 'rejected',
  ): Promise<void> {
    await this.request(
      `/api/v1/workers/${encodeURIComponent(workerId)}/approvals/${encodeURIComponent(requestId)}`,
      {
        method: 'POST',
        body: JSON.stringify({
          outcome: decision === 'approved' ? 'approved' : 'denied',
          decision,
        }),
      },
    );
  }

  async listCheckpoints(projectId?: string): Promise<SemanticCheckpoint[]> {
    const query = projectId ? `?project_id=${encodeURIComponent(projectId)}` : '';
    const raw = await this.request<SemanticCheckpoint[] | { checkpoints?: SemanticCheckpoint[] }>(
      `/api/v1/checkpoints${query}`,
    );
    return Array.isArray(raw) ? raw : raw.checkpoints ?? [];
  }

  async listFileLocks(): Promise<FileLock[]> {
    const raw = await this.request<FileLock[] | { leases?: FileLock[] }>('/api/v1/leases');
    return Array.isArray(raw) ? raw : raw.leases ?? [];
  }

  async exportCheckpoint(
    checkpointId: string,
    projectId: string,
    repos: ProjectRepoMount[],
    overridePolicy?: LargeFilePolicy,
  ): Promise<CheckpointExportEntry[]> {
    const raw = await this.request<{
      exports?: CheckpointExportEntry[];
      pull_requests?: CheckpointExportEntry[];
    }>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/checkpoints/${encodeURIComponent(checkpointId)}/export`,
      {
        method: 'POST',
        body: JSON.stringify({
          project_id: projectId,
          repos: repos.map((r) => ({
            ...r,
            large_file_policy: overridePolicy ?? r.large_file_policy,
          })),
        }),
      },
    );
    return raw.exports ?? raw.pull_requests ?? [];
  }

  // --- Wave 28: Per-Project Append-Only Event Board & Account Overview ---

  async getBoardState(projectId: string, round?: number): Promise<BoardStateResponse> {
    const q = round && round > 0 ? `?round=${encodeURIComponent(String(round))}` : '';
    return this.request<BoardStateResponse>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/board/state${q}`,
    );
  }

  async readBoardEvents(
    projectId: string,
    options?: { since?: number; round?: number; limit?: number },
  ): Promise<BoardEventsResponse> {
    const params = new URLSearchParams();
    if (options?.since && options.since > 0) params.set('since', String(options.since));
    if (options?.round && options.round > 0) params.set('round', String(options.round));
    if (options?.limit && options.limit > 0) params.set('limit', String(options.limit));
    const q = params.toString();
    return this.request<BoardEventsResponse>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/board/events${q ? `?${q}` : ''}`,
    );
  }

  async postBoardEvent(
    projectId: string,
    input: {
      type?: 'note' | 'event.corrected';
      message: string;
      corrects_seq?: number;
      task_id?: string;
      round?: number;
      artifact_urls?: string[];
      idempotency_key?: string;
    },
  ): Promise<{ event: BoardEvent; deduplicated?: boolean; head_seq?: number }> {
    return this.request(
      `/api/v1/projects/${encodeURIComponent(projectId)}/board/events`,
      {
        method: 'POST',
        body: JSON.stringify({
          type: input.type ?? (input.corrects_seq ? 'event.corrected' : 'note'),
          message: input.message,
          ...(input.corrects_seq ? { corrects_seq: input.corrects_seq } : {}),
          ...(input.task_id ? { task_id: input.task_id } : {}),
          ...(input.round ? { round: input.round } : {}),
          ...(input.artifact_urls && input.artifact_urls.length > 0
            ? { artifact_urls: input.artifact_urls }
            : {}),
          ...(input.idempotency_key ? { idempotency_key: input.idempotency_key } : {}),
        }),
      },
    );
  }

  async createBoardTask(
    projectId: string,
    input: {
      title: string;
      description?: string;
      round?: number;
      base_revision?: string;
      lock_paths?: string[];
      artifact_urls?: string[];
      idempotency_key?: string;
    },
  ): Promise<{ task: BoardTask; event: BoardEvent; deduplicated?: boolean }> {
    return this.request(
      `/api/v1/projects/${encodeURIComponent(projectId)}/board/tasks`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
  }

  async acquireBoardLocks(
    projectId: string,
    input: {
      paths: string[];
      task_id?: string;
      lease_ttl_sec?: number;
      idempotency_key?: string;
    },
  ): Promise<{
    locks?: BoardPathLock[];
    acquired_locks?: BoardPathLock[];
    lease_token?: string;
    lease_expires_at?: string;
    event?: BoardEvent;
  }> {
    return this.request(
      `/api/v1/projects/${encodeURIComponent(projectId)}/board/locks/acquire`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
  }

  async releaseBoardLocks(
    projectId: string,
    input: {
      paths?: string[];
      lease_token?: string;
      task_id?: string;
    },
  ): Promise<{ released_paths?: string[]; released_count?: number; event?: BoardEvent }> {
    return this.request(
      `/api/v1/projects/${encodeURIComponent(projectId)}/board/locks/release`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
  }

  async reviewBoardTask(
    projectId: string,
    taskId: string,
    input: {
      decision: 'approved' | 'rejected' | 'cancelled';
      note?: string;
      reopen?: boolean;
      revision?: number;
      expected_revision?: number;
      commit?: string;
      expected_commit?: string;
      idempotency_key?: string;
    },
  ): Promise<{ task: BoardTask; event: BoardEvent; deduplicated?: boolean }> {
    return this.request(
      `/api/v1/projects/${encodeURIComponent(projectId)}/board/tasks/${encodeURIComponent(taskId)}/review`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
  }

  async manageBoardRound(
    projectId: string,
    input: {
      action: BoardRoundAction;
      round?: number;
      budget_usd?: number;
      note?: string;
      idempotency_key?: string;
    },
  ): Promise<{ round_state: BoardRoundState; event: BoardEvent; deduplicated?: boolean }> {
    return this.request(
      `/api/v1/projects/${encodeURIComponent(projectId)}/board/rounds`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
  }

  subscribeBoardEvents(
    projectId: string,
    since: number,
    onEvent: (event: BoardEvent) => void,
    onError?: (err: unknown) => void,
  ): () => void {
    const controller = new AbortController();
    const headers: Record<string, string> = { Accept: 'text/event-stream' };
    if (this.accessToken) headers.Authorization = `Bearer ${this.accessToken}`;
    if (this.tenantId) headers['X-Tenant-Id'] = this.tenantId;
    const q = since > 0 ? `?since=${encodeURIComponent(String(since))}` : '';

    void (async () => {
      try {
        const resp = await fetch(
          `${this.baseUrl}/api/v1/projects/${encodeURIComponent(projectId)}/board/stream${q}`,
          {
            method: 'GET',
            headers,
            signal: controller.signal,
          },
        );
        if (!resp.ok || !resp.body) {
          throw new Error(`Board stream returned HTTP ${resp.status}`);
        }
        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let dataLines: string[] = [];

        const dispatch = () => {
          if (dataLines.length === 0) return;
          const rawData = dataLines.join('\n');
          dataLines = [];
          try {
            const parsed = JSON.parse(rawData) as BoardEvent;
            if (parsed && (parsed.seq !== undefined || parsed.type)) {
              onEvent(parsed);
            }
          } catch {
            // ignore non-JSON frames
          }
        };

        while (!controller.signal.aborted) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? '';
          for (const line of lines) {
            if (line === '') {
              dispatch();
            } else if (line.startsWith(':')) {
              continue;
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice(5).trim());
            }
          }
        }
        dispatch();
      } catch (err) {
        if (!controller.signal.aborted) {
          onError?.(err);
        }
      }
    })();

    return () => {
      controller.abort();
    };
  }

  async getAccountOverview(): Promise<AccountOverviewResponse> {
    return this.request<AccountOverviewResponse>('/api/v1/account/overview');
  }

  // --- Wave 29: Zero-Leak Secret Store & Agent Tool Proxy ---

  async listConnectorTemplates(): Promise<ConnectorTemplate[]> {
    const raw = await this.request<ConnectorTemplate[] | { templates?: ConnectorTemplate[] }>(
      '/api/v1/connectors/templates',
    );
    return Array.isArray(raw) ? raw : raw.templates ?? [];
  }

  async listConnectors(): Promise<ConnectorRecord[]> {
    const raw = await this.request<ConnectorRecord[] | { connectors?: ConnectorRecord[] }>(
      '/api/v1/connectors',
    );
    return Array.isArray(raw) ? raw : raw.connectors ?? [];
  }

  async createConnector(input: CreateConnectorInput): Promise<ConnectorRecord> {
    const raw = await this.request<ConnectorRecord | { connector?: ConnectorRecord }>(
      '/api/v1/connectors',
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
    return 'connector' in raw && raw.connector ? raw.connector : (raw as ConnectorRecord);
  }

  async updateConnector(name: string, input: UpdateConnectorInput): Promise<ConnectorRecord> {
    const raw = await this.request<ConnectorRecord | { connector?: ConnectorRecord }>(
      `/api/v1/connectors/${encodeURIComponent(name)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(input),
      },
    );
    return 'connector' in raw && raw.connector ? raw.connector : (raw as ConnectorRecord);
  }

  async deleteConnector(name: string): Promise<void> {
    await this.request(`/api/v1/connectors/${encodeURIComponent(name)}`, {
      method: 'DELETE',
    });
  }

  async getConnectorAudit(name: string, limit = 50): Promise<ConnectorAuditEntry[]> {
    const raw = await this.request<
      ConnectorAuditEntry[] | { entries?: ConnectorAuditEntry[]; audit?: ConnectorAuditEntry[] }
    >(`/api/v1/connectors/${encodeURIComponent(name)}/audit?limit=${encodeURIComponent(String(limit))}`);
    if (Array.isArray(raw)) return raw;
    return raw.entries ?? raw.audit ?? [];
  }

  async listTools(): Promise<ToolDiscoveryEntry[]> {
    const raw = await this.request<ToolDiscoveryEntry[] | { tools?: ToolDiscoveryEntry[] }>(
      '/api/v1/tools',
    );
    return Array.isArray(raw) ? raw : raw.tools ?? [];
  }

  async getToolGuide(name: string): Promise<ToolGuideResponse> {
    return this.request<ToolGuideResponse>(
      `/api/v1/tools/${encodeURIComponent(name)}/guide`,
    );
  }

  // --- Wave 32: Per-Tenant Public Project Showcase ---

  private normalizeShowcaseProjectEntry(raw: Record<string, unknown>): ProjectShowcaseRecord {
    const nested = raw.showcase as Record<string, unknown> | null | undefined;
    const base = nested && typeof nested === 'object' ? nested : raw;
    const projectId = String(base.project_id ?? raw.project_id ?? '');
    const projectName = raw.name
      ? String(raw.name)
      : raw.project_name
        ? String(raw.project_name)
        : undefined;
    const fallbackTitle = projectName || projectId;
    return {
      tenant_id: base.tenant_id ? String(base.tenant_id) : undefined,
      project_id: projectId,
      project_name: projectName,
      slug: base.slug ? String(base.slug) : '',
      published: Boolean(base.published),
      agent_publish_mode: base.agent_publish_mode
        ? (String(base.agent_publish_mode) as AgentPublishMode)
        : undefined,
      title: base.title ? String(base.title) : fallbackTitle,
      tagline: base.tagline
        ? String(base.tagline)
        : !nested && raw.description
          ? String(raw.description)
          : undefined,
      description_markdown: base.description_markdown
        ? String(base.description_markdown)
        : undefined,
      tags: Array.isArray(base.tags) ? (base.tags as unknown[]).map(String) : [],
      cover_media_id: base.cover_media_id ? String(base.cover_media_id) : undefined,
      cover_url: base.cover_url ? String(base.cover_url) : undefined,
      media: Array.isArray(base.media) ? (base.media as ShowcaseMediaItem[]) : [],
      releases: Array.isArray(base.releases) ? (base.releases as ShowcaseReleaseItem[]) : [],
      posts: Array.isArray(base.posts) ? (base.posts as ShowcasePost[]) : [],
      published_at: base.published_at ? String(base.published_at) : undefined,
      created_at: base.created_at ? String(base.created_at) : undefined,
      updated_at: base.updated_at ? String(base.updated_at) : undefined,
    };
  }

  async getShowcaseOverview(): Promise<ShowcaseOverviewResponse> {
    const raw = await this.request<{
      profile: TenantShowcaseProfile;
      public_url?: string;
      projects?: Array<Record<string, unknown>>;
    }>('/api/v1/showcase');
    const projects = Array.isArray(raw.projects)
      ? raw.projects.map((entry) => this.normalizeShowcaseProjectEntry(entry))
      : [];
    return {
      profile: raw.profile,
      public_url:
        raw.public_url ||
        raw.profile?.public_url ||
        (raw.profile?.handle ? `https://${raw.profile.handle}.exorig.dev` : ''),
      projects,
    };
  }

  async updateShowcaseDesign(change: ShowcaseDesignChange): Promise<ShowcaseDesignState> {
    return this.request<ShowcaseDesignState>('/api/v1/showcase/design', {
      method: 'PUT',
      body: JSON.stringify(change),
    });
  }

  async updateShowcaseProfile(patch: {
    handle?: string;
    display_name?: string;
    bio?: string;
    avatar_url?: string;
    website_url?: string;
    accent_color?: string;
  }): Promise<{ profile: TenantShowcaseProfile; public_url: string }> {
    return this.request<{ profile: TenantShowcaseProfile; public_url: string }>(
      '/api/v1/showcase/profile',
      {
        method: 'PATCH',
        body: JSON.stringify(patch),
      },
    );
  }

  async getProjectShowcase(projectId: string): Promise<ProjectShowcaseRecord> {
    const raw = await this.request<Record<string, unknown>>(
      `/api/v1/showcase/projects/${encodeURIComponent(projectId)}`,
    );
    return this.normalizeShowcaseProjectEntry({ project_id: projectId, ...raw });
  }

  async upsertProjectShowcase(
    projectId: string,
    patch: {
      published?: boolean;
      agent_publish_mode?: AgentPublishMode;
      slug?: string;
      title?: string;
      tagline?: string;
      description_markdown?: string;
      tags?: string[];
      cover_media_id?: string;
    },
  ): Promise<ProjectShowcaseRecord> {
    const raw = await this.request<ProjectShowcaseRecord | { showcase?: ProjectShowcaseRecord }>(
      `/api/v1/showcase/projects/${encodeURIComponent(projectId)}`,
      {
        method: 'PUT',
        body: JSON.stringify(patch),
      },
    );
    return 'showcase' in raw && raw.showcase ? raw.showcase : (raw as ProjectShowcaseRecord);
  }

  async presignShowcaseProfileAsset(input: {
    slot: ShowcaseProfileAssetSlot;
    filename: string;
    content_type: string;
    size_bytes: number;
  }): Promise<ShowcasePresignResponse> {
    return this.request<ShowcasePresignResponse>('/api/v1/showcase/profile/assets/presign', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async registerShowcaseProfileAsset(input: {
    slot: ShowcaseProfileAssetSlot;
    s3_key: string;
    content_type: string;
    size_bytes: number;
  }): Promise<{ profile: TenantShowcaseProfile; public_url: string }> {
    return this.request<{ profile: TenantShowcaseProfile; public_url: string }>(
      '/api/v1/showcase/profile/assets',
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
  }

  async deleteShowcaseProfileAsset(
    slot: ShowcaseProfileAssetSlot,
  ): Promise<{ profile: TenantShowcaseProfile; public_url: string }> {
    return this.request<{ profile: TenantShowcaseProfile; public_url: string }>(
      `/api/v1/showcase/profile/assets/${encodeURIComponent(slot)}`,
      { method: 'DELETE' },
    );
  }

  async reorderShowcaseMedia(
    projectId: string,
    mediaIds: string[],
  ): Promise<ProjectShowcaseRecord> {
    const raw = await this.request<ProjectShowcaseRecord | { showcase?: ProjectShowcaseRecord }>(
      `/api/v1/showcase/projects/${encodeURIComponent(projectId)}/media/order`,
      {
        method: 'PUT',
        body: JSON.stringify({ media_ids: mediaIds }),
      },
    );
    return 'showcase' in raw && raw.showcase ? raw.showcase : (raw as ProjectShowcaseRecord);
  }

  async updateShowcaseMedia(
    projectId: string,
    mediaId: string,
    patch: {
      status?: ShowcaseItemStatus;
      title?: string;
      caption?: string;
      set_as_cover?: boolean;
    },
  ): Promise<{ media: ShowcaseMediaItem; showcase?: ProjectShowcaseRecord }> {
    return this.request<{ media: ShowcaseMediaItem; showcase?: ProjectShowcaseRecord }>(
      `/api/v1/showcase/projects/${encodeURIComponent(projectId)}/media/${encodeURIComponent(mediaId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(patch),
      },
    );
  }

  async updateShowcaseRelease(
    projectId: string,
    releaseId: string,
    patch: {
      status?: ShowcaseItemStatus;
      label?: string;
      release_notes?: string;
    },
  ): Promise<{ release: ShowcaseReleaseItem; showcase?: ProjectShowcaseRecord }> {
    return this.request<{ release: ShowcaseReleaseItem; showcase?: ProjectShowcaseRecord }>(
      `/api/v1/showcase/projects/${encodeURIComponent(projectId)}/releases/${encodeURIComponent(releaseId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(patch),
      },
    );
  }

  async listShowcasePosts(projectId: string): Promise<ShowcasePost[]> {
    const raw = await this.request<ShowcasePost[] | { posts?: ShowcasePost[] }>(
      `/api/v1/showcase/projects/${encodeURIComponent(projectId)}/posts`,
    );
    return Array.isArray(raw) ? raw : raw.posts ?? [];
  }

  async createShowcasePost(
    projectId: string,
    input: {
      title: string;
      slug?: string;
      body_markdown: string;
      status?: ShowcaseItemStatus;
      cover_media_id?: string;
      tags?: string[];
      author_label?: string;
    },
  ): Promise<{ post: ShowcasePost; showcase?: ProjectShowcaseRecord }> {
    return this.request<{ post: ShowcasePost; showcase?: ProjectShowcaseRecord }>(
      `/api/v1/showcase/projects/${encodeURIComponent(projectId)}/posts`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
  }

  async updateShowcasePost(
    projectId: string,
    postId: string,
    patch: {
      title?: string;
      slug?: string;
      body_markdown?: string;
      status?: ShowcaseItemStatus;
      cover_media_id?: string | null;
      tags?: string[];
      author_label?: string;
    },
  ): Promise<{ post: ShowcasePost; showcase?: ProjectShowcaseRecord }> {
    return this.request<{ post: ShowcasePost; showcase?: ProjectShowcaseRecord }>(
      `/api/v1/showcase/projects/${encodeURIComponent(projectId)}/posts/${encodeURIComponent(postId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(patch),
      },
    );
  }

  async deleteShowcasePost(projectId: string, postId: string): Promise<void> {
    await this.request(
      `/api/v1/showcase/projects/${encodeURIComponent(projectId)}/posts/${encodeURIComponent(postId)}`,
      { method: 'DELETE' },
    );
  }

  async presignShowcaseMedia(
    projectId: string,
    input: { filename: string; content_type: string; kind?: ShowcaseMediaKind },
  ): Promise<ShowcasePresignResponse> {
    return this.request<ShowcasePresignResponse>(
      `/api/v1/showcase/projects/${encodeURIComponent(projectId)}/media/presign`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
  }

  async registerShowcaseMedia(
    projectId: string,
    input: {
      media_id?: string;
      kind: ShowcaseMediaKind;
      s3_key: string;
      content_type: string;
      size_bytes: number;
      title?: string;
      caption?: string;
      set_as_cover?: boolean;
      set_cover?: boolean;
    },
  ): Promise<{ media: ShowcaseMediaItem; showcase?: ProjectShowcaseRecord }> {
    const { set_cover, set_as_cover, ...rest } = input;
    const shouldSetCover = set_as_cover ?? set_cover;
    return this.request<{ media: ShowcaseMediaItem; showcase?: ProjectShowcaseRecord }>(
      `/api/v1/showcase/projects/${encodeURIComponent(projectId)}/media`,
      {
        method: 'POST',
        body: JSON.stringify({
          ...rest,
          ...(shouldSetCover !== undefined ? { set_as_cover: shouldSetCover } : {}),
        }),
      },
    );
  }

  async deleteShowcaseMedia(projectId: string, mediaId: string): Promise<void> {
    await this.request(
      `/api/v1/showcase/projects/${encodeURIComponent(projectId)}/media/${encodeURIComponent(mediaId)}`,
      { method: 'DELETE' },
    );
  }

  async presignShowcaseRelease(
    projectId: string,
    input: {
      filename: string;
      content_type: string;
      version: string;
      platform: ShowcaseReleasePlatform;
    },
  ): Promise<ShowcasePresignResponse> {
    return this.request<ShowcasePresignResponse>(
      `/api/v1/showcase/projects/${encodeURIComponent(projectId)}/releases/presign`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
  }

  async registerShowcaseRelease(
    projectId: string,
    input: {
      release_id?: string;
      version: string;
      platform: ShowcaseReleasePlatform;
      label?: string;
      filename: string;
      s3_key: string;
      content_type: string;
      size_bytes: number;
      sha256?: string;
      release_notes?: string;
    },
  ): Promise<{ release: ShowcaseReleaseItem; showcase?: ProjectShowcaseRecord }> {
    return this.request<{ release: ShowcaseReleaseItem; showcase?: ProjectShowcaseRecord }>(
      `/api/v1/showcase/projects/${encodeURIComponent(projectId)}/releases`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
  }

  async deleteShowcaseRelease(projectId: string, releaseId: string): Promise<void> {
    await this.request(
      `/api/v1/showcase/projects/${encodeURIComponent(projectId)}/releases/${encodeURIComponent(releaseId)}`,
      { method: 'DELETE' },
    );
  }

  async uploadToPresignedS3(uploadUrl: string, body: Blob, contentType: string): Promise<void> {
    const resp = await fetch(uploadUrl, {
      method: 'PUT',
      headers: {
        'Content-Type': contentType || 'application/octet-stream',
      },
      body,
    });
    if (!resp.ok) {
      const txt = await resp.text().catch(() => '');
      throw new ApiError(resp.status, `Upload failed (${resp.status}): ${txt || resp.statusText}`);
    }
  }

  // --- Wave 39: Project Milestone Checkpoints & Cadence Policy ---

  async listProjectCheckpoints(projectId: string): Promise<ProjectCheckpointsResponse> {
    const raw = await this.request<Partial<ProjectCheckpointsResponse>>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/checkpoints`,
    );
    return {
      project_id: raw.project_id ?? projectId,
      checkpoints: Array.isArray(raw.checkpoints) ? raw.checkpoints : [],
      policy: raw.policy ?? { min_interval_hours: 5, target_interval_hours: 8 },
      hours_since_last:
        typeof raw.hours_since_last === 'number' && Number.isFinite(raw.hours_since_last)
          ? raw.hours_since_last
          : null,
      next_allowed_at: typeof raw.next_allowed_at === 'string' ? raw.next_allowed_at : null,
      milestone_due: Boolean(raw.milestone_due),
    };
  }

  async createProjectCheckpoint(
    projectId: string,
    input: CreateProjectCheckpointInput,
  ): Promise<{ checkpoint: ProjectCheckpointRecord; policy: CheckpointCadencePolicy }> {
    return this.request<{ checkpoint: ProjectCheckpointRecord; policy: CheckpointCadencePolicy }>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/checkpoints`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
  }

  async presignCheckpointArtifact(
    projectId: string,
    input: { filename: string; content_type?: string },
  ): Promise<PresignCheckpointArtifactResponse> {
    return this.request<PresignCheckpointArtifactResponse>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/checkpoints/presign`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
  }

  async uploadCheckpointArtifactToS3(
    uploadUrl: string,
    body: Blob,
    contentType?: string,
  ): Promise<void> {
    await this.uploadToPresignedS3(
      uploadUrl,
      body,
      contentType || body.type || 'application/octet-stream',
    );
  }

  async attachCheckpointArtifacts(
    projectId: string,
    cpId: string,
    artifacts: CheckpointArtifactInput[],
  ): Promise<{ checkpoint: ProjectCheckpointRecord }> {
    return this.request<{ checkpoint: ProjectCheckpointRecord }>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/checkpoints/${encodeURIComponent(cpId)}/artifacts`,
      {
        method: 'POST',
        body: JSON.stringify({ artifacts }),
      },
    );
  }

  async updateCheckpointPolicy(
    projectId: string,
    patch: { min_interval_hours?: number; target_interval_hours?: number },
  ): Promise<{ policy: CheckpointCadencePolicy }> {
    return this.request<{ policy: CheckpointCadencePolicy }>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/checkpoints/policy`,
      {
        method: 'PATCH',
        body: JSON.stringify(patch),
      },
    );
  }

  async promoteCheckpointToShowcase(
    projectId: string,
    cpId: string,
  ): Promise<PromoteCheckpointShowcaseResponse> {
    return this.request<PromoteCheckpointShowcaseResponse>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/checkpoints/${encodeURIComponent(cpId)}/promote-showcase`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      },
    );
  }

  async deleteProjectCheckpoint(
    projectId: string,
    cpId: string,
  ): Promise<{ deleted: true; checkpoint_id: string }> {
    return this.request<{ deleted: true; checkpoint_id: string }>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/checkpoints/${encodeURIComponent(cpId)}`,
      {
        method: 'DELETE',
      },
    );
  }

  // --- Wave 40: External Remote MCP Servers ---

  async listRemoteMcpServers(): Promise<RemoteMcpServerRecord[]> {
    const raw = await this.request<
      RemoteMcpServerRecord[] | { servers?: RemoteMcpServerRecord[] }
    >('/api/v1/mcp-servers');
    return Array.isArray(raw) ? raw : raw.servers ?? [];
  }

  async createRemoteMcpServer(
    input: CreateRemoteMcpServerInput,
  ): Promise<RemoteMcpServerRecord> {
    const raw = await this.request<
      RemoteMcpServerRecord | { server?: RemoteMcpServerRecord }
    >('/api/v1/mcp-servers', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    return 'server' in raw && raw.server ? raw.server : (raw as RemoteMcpServerRecord);
  }

  async updateRemoteMcpServer(
    name: string,
    input: UpdateRemoteMcpServerInput,
  ): Promise<RemoteMcpServerRecord> {
    const raw = await this.request<
      RemoteMcpServerRecord | { server?: RemoteMcpServerRecord }
    >(`/api/v1/mcp-servers/${encodeURIComponent(name)}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    });
    return 'server' in raw && raw.server ? raw.server : (raw as RemoteMcpServerRecord);
  }

  async deleteRemoteMcpServer(name: string): Promise<{ deleted: true; name: string }> {
    const raw = await this.request<{ deleted?: boolean; name?: string } | undefined>(
      `/api/v1/mcp-servers/${encodeURIComponent(name)}`,
      {
        method: 'DELETE',
      },
    );
    return {
      deleted: true,
      name: raw?.name ?? name,
    };
  }

  async testRemoteMcpServer(name: string): Promise<McpServerTestResult> {
    const raw = await this.request<Partial<McpServerTestResult>>(
      `/api/v1/mcp-servers/${encodeURIComponent(name)}/test`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      },
    );
    const toolNames = Array.isArray(raw.tool_names) ? raw.tool_names.map(String) : [];
    return {
      ok: Boolean(raw.ok),
      status: Number(raw.status ?? (raw.ok ? 200 : 500)),
      latency_ms: Number(raw.latency_ms ?? 0),
      protocol_version: raw.protocol_version ? String(raw.protocol_version) : undefined,
      server_info: raw.server_info,
      tools_count:
        typeof raw.tools_count === 'number' && Number.isFinite(raw.tools_count)
          ? raw.tools_count
          : toolNames.length,
      tool_names: toolNames,
      instructions_preview: raw.instructions_preview
        ? String(raw.instructions_preview)
        : undefined,
      error: raw.error ? String(raw.error) : undefined,
    };
  }

  async listRemoteMcpServerAudit(
    name: string,
    limit = 50,
  ): Promise<ConnectorAuditEntry[]> {
    const raw = await this.request<
      ConnectorAuditEntry[] | { entries?: ConnectorAuditEntry[]; audit?: ConnectorAuditEntry[] }
    >(
      `/api/v1/mcp-servers/${encodeURIComponent(name)}/audit?limit=${encodeURIComponent(String(limit))}`,
    );
    if (Array.isArray(raw)) return raw;
    return raw.entries ?? raw.audit ?? [];
  }
}

export async function fetchPublicShowcaseSite(
  handle: string,
  apiBaseUrl: string,
): Promise<PublicSiteResponse> {
  const base = apiBaseUrl.replace(/\/+$/, '');
  const resp = await fetch(`${base}/api/v1/public/sites/${encodeURIComponent(handle)}`);
  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    throw new ApiError(resp.status, `Public site error (${resp.status}): ${body || resp.statusText}`, {
      rawBody: body,
    });
  }
  return (await resp.json()) as PublicSiteResponse;
}

export async function fetchPublicShowcaseProject(
  handle: string,
  slug: string,
  apiBaseUrl: string,
): Promise<PublicProjectDetailResponse> {
  const base = apiBaseUrl.replace(/\/+$/, '');
  const resp = await fetch(
    `${base}/api/v1/public/sites/${encodeURIComponent(handle)}/projects/${encodeURIComponent(slug)}`,
  );
  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    throw new ApiError(resp.status, `Public project error (${resp.status}): ${body || resp.statusText}`, {
      rawBody: body,
    });
  }
  return (await resp.json()) as PublicProjectDetailResponse;
}

export async function getPublicShowcasePost(
  handle: string,
  slug: string,
  postSlug: string,
  apiBaseUrl: string,
): Promise<PublicPostDetailResponse> {
  const base = apiBaseUrl.replace(/\/+$/, '');
  const resp = await fetch(
    `${base}/api/v1/public/sites/${encodeURIComponent(handle)}/projects/${encodeURIComponent(slug)}/posts/${encodeURIComponent(postSlug)}`,
  );
  if (!resp.ok) {
    const body = await resp.text().catch(() => '');
    throw new ApiError(resp.status, `Public post error (${resp.status}): ${body || resp.statusText}`, {
      rawBody: body,
    });
  }
  return (await resp.json()) as PublicPostDetailResponse;
}
