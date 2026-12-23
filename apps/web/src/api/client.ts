import type {
  AcpStreamEvent,
  AgentType,
  ApprovalRequest,
  ByokProvider,
  ByokProviderStatus,
  DisplayStreamTicket,
  LargeFilePolicy,
  LeaseLock,
  MeResponse,
  RedeemInviteResult,
  SemanticCheckpoint,
  SpawnWorkerInput,
  TenantBudgetUsage,
  TenantInvite,
  TenantProfile,
  WorkerRecord,
} from '../types/exorig';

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
      throw new Error(`API ${resp.status} ${path}: ${body || resp.statusText}`);
    }
    if (resp.status === 204) {
      return undefined as T;
    }
    return (await resp.json()) as T;
  }

  getMe(): Promise<MeResponse> {
    return this.request<MeResponse>('/api/v1/me');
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
    const refreshReq = Boolean(raw.token_refresh_required ?? raw.requires_token_refresh ?? true);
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
      name: t.name ? String(t.name) : undefined,
      budget_usd_monthly: Number(t.budget_usd_monthly ?? 0),
      max_concurrent_machines: Number(t.max_concurrent_machines ?? 0),
      spent_usd: Number(t.spent_usd ?? t.spent_usd_current_month ?? 0),
      running_machines:
        t.running_machines !== undefined ? Number(t.running_machines) : undefined,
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
    const raw = await this.request<ByokProviderStatus[] | { providers?: ByokProviderStatus[]; items?: ByokProviderStatus[] }>(
      '/api/v1/tenant/byok',
    );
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
    return this.request<ByokProviderStatus | void>(`/api/v1/tenant/byok/${encodeURIComponent(provider)}`, {
      method: 'DELETE',
    });
  }

  getBudgetUsage(): Promise<TenantBudgetUsage> {
    return this.request<TenantBudgetUsage>('/v1/budget/realtime');
  }

  listWorkers(): Promise<WorkerRecord[]> {
    return this.request<WorkerRecord[]>('/v1/workers');
  }

  spawnWorker(input: SpawnWorkerInput): Promise<WorkerRecord> {
    return this.request<WorkerRecord>('/v1/workers', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  stopWorker(workerId: string): Promise<WorkerRecord> {
    return this.request<WorkerRecord>(`/v1/workers/${encodeURIComponent(workerId)}/stop`, {
      method: 'POST',
    });
  }

  snapshotAndSwitchAgent(workerId: string, targetAgent: AgentType): Promise<WorkerRecord> {
    return this.request<WorkerRecord>(`/v1/workers/${encodeURIComponent(workerId)}/resume`, {
      method: 'POST',
      body: JSON.stringify({ agent: targetAgent, force_snapshot: true }),
    });
  }

  emergencyStopAll(): Promise<{ stopped_worker_ids: string[] }> {
    return this.request<{ stopped_worker_ids: string[] }>('/v1/workers/emergency-stop-all', {
      method: 'POST',
    });
  }

  getDcvStreamTicket(workerId: string, ttlMinutes = 30): Promise<DisplayStreamTicket> {
    return this.request<DisplayStreamTicket>(
      `/v1/workers/${encodeURIComponent(workerId)}/dcv?ttl_minutes=${ttlMinutes}`,
      { method: 'POST' },
    );
  }

  sendPrompt(workerId: string, agent: AgentType, prompt: string): Promise<AcpStreamEvent> {
    return this.request<AcpStreamEvent>('/v1/acp/prompt', {
      method: 'POST',
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/prompt',
        params: { worker_id: workerId, agent, prompt },
      }),
    });
  }

  listApprovals(): Promise<ApprovalRequest[]> {
    return this.request<ApprovalRequest[]>('/v1/approvals');
  }

  resolveApproval(
    requestId: string,
    decision: 'approved' | 'rejected',
    note?: string,
  ): Promise<ApprovalRequest> {
    return this.request<ApprovalRequest>(`/v1/approvals/${encodeURIComponent(requestId)}`, {
      method: 'POST',
      body: JSON.stringify({ decision, note }),
    });
  }

  listCheckpoints(): Promise<SemanticCheckpoint[]> {
    return this.request<SemanticCheckpoint[]>('/v1/checkpoints');
  }

  listLeaseLocks(): Promise<LeaseLock[]> {
    return this.request<LeaseLock[]>('/v1/leases');
  }

  exportCheckpoint(
    checkpointId: string,
    policy: LargeFilePolicy,
    targetGitUrl: string,
  ): Promise<{ branch: string; pr_url: string; policy: LargeFilePolicy }> {
    return this.request<{ branch: string; pr_url: string; policy: LargeFilePolicy }>(
      `/v1/checkpoints/${encodeURIComponent(checkpointId)}/export`,
      {
        method: 'POST',
        body: JSON.stringify({ large_file_policy: policy, target_git_url: targetGitUrl }),
      },
    );
  }
}
