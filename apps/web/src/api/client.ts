import type {
  AcpStreamEvent,
  AgentType,
  ApprovalRequest,
  DisplayStreamTicket,
  LargeFilePolicy,
  LeaseLock,
  SemanticCheckpoint,
  SpawnWorkerInput,
  TenantBudgetUsage,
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
    const resp = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.accessToken}`,
        'X-Tenant-Id': this.tenantId,
        ...(init?.headers ?? {}),
      },
    });
    if (!resp.ok) {
      const body = await resp.text();
      throw new Error(`API ${resp.status} ${path}: ${body || resp.statusText}`);
    }
    return (await resp.json()) as T;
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
