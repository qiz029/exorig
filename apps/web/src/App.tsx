import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  Boxes,
  DollarSign,
  KeyRound,
  Layers,
  LogOut,
  OctagonAlert,
  Server,
  ShieldQuestion,
  Sliders,
  Terminal,
  ToggleLeft,
  ToggleRight,
} from 'lucide-react';
import { AuthProvider, useAuth } from './auth/AuthContext';
import { getApiBearerToken } from './auth/oidc';
import { CliAuthPage } from './auth/CliAuthPage';
import { ExoRigApiClient } from './api/client';
import { createInitialDemoDataset } from './api/demoData';
import { AcpStreamPanel } from './components/AcpStreamPanel';
import { ApprovalQueuePanel } from './components/ApprovalQueuePanel';
import { BudgetMeterPanel } from './components/BudgetMeterPanel';
import { CheckpointsPanel } from './components/CheckpointsPanel';
import { DcvStreamModal } from './components/DcvStreamModal';
import { InviteRedeemView } from './components/InviteRedeemView';
import { LoginScreen } from './components/LoginScreen';
import { TenantSettingsPanel } from './components/TenantSettingsPanel';
import { WorkersGridPanel } from './components/WorkersGridPanel';
import type {
  AcpStreamEvent,
  AgentType,
  ApprovalRequest,
  ByokProvider,
  ByokProviderStatus,
  DisplayStreamTicket,
  LargeFilePolicy,
  LeaseLock,
  SemanticCheckpoint,
  SpawnWorkerInput,
  TenantBudgetUsage,
  TenantInvite,
  TenantProfile,
  WorkerRecord,
} from './types/exorig';

type ConsoleTab = 'overview' | 'acp' | 'workers' | 'approvals' | 'checkpoints' | 'budget' | 'settings';

function nowTimeLabel(): string {
  return new Date().toISOString().slice(11, 19);
}

const ConsoleShell: React.FC = () => {
  const {
    session,
    config,
    loading,
    authError,
    toggleAuthMode,
    switchDemoTenant,
    logout,
    clearError,
  } = useAuth();

  const [routePath, setRoutePath] = useState<string>(() => window.location.pathname);
  const [activeTab, setActiveTab] = useState<ConsoleTab>('overview');
  const [selectedAgent, setSelectedAgent] = useState<AgentType>('claude-code');
  const [toast, setToast] = useState<string | null>(null);

  const tenantId = session?.user.tenant_id || 'tenant-alpha';
  const initialData = useMemo(() => createInitialDemoDataset(tenantId), [tenantId]);

  const [budget, setBudget] = useState<TenantBudgetUsage>(initialData.budget);
  const [tenantProfile, setTenantProfile] = useState<TenantProfile>(initialData.tenantProfile);
  const [invites, setInvites] = useState<TenantInvite[]>(initialData.invites);
  const [byokProviders, setByokProviders] = useState<ByokProviderStatus[]>(initialData.byokProviders);
  const [workers, setWorkers] = useState<WorkerRecord[]>(initialData.workers);
  const [acpEvents, setAcpEvents] = useState<AcpStreamEvent[]>(initialData.acpEvents);
  const [approvals, setApprovals] = useState<ApprovalRequest[]>(initialData.approvals);
  const [checkpoints, setCheckpoints] = useState<SemanticCheckpoint[]>(initialData.checkpoints);
  const [leases, setLeases] = useState<LeaseLock[]>(initialData.leases);

  const [dcvState, setDcvState] = useState<{ worker: WorkerRecord; ticket: DisplayStreamTicket } | null>(null);

  // Reset demo state when switching tenants
  useEffect(() => {
    setBudget(initialData.budget);
    setTenantProfile(initialData.tenantProfile);
    setInvites(initialData.invites);
    setByokProviders(initialData.byokProviders);
    setWorkers(initialData.workers);
    setAcpEvents(initialData.acpEvents);
    setApprovals(initialData.approvals);
    setCheckpoints(initialData.checkpoints);
    setLeases(initialData.leases);
  }, [initialData]);

  const apiClient = useMemo(() => {
    if (!session || session.mode !== 'oidc' || !config.apiBaseUrl) return null;
    return new ExoRigApiClient({
      baseUrl: config.apiBaseUrl,
      accessToken: getApiBearerToken(session),
      tenantId: session.user.tenant_id,
    });
  }, [config.apiBaseUrl, session]);

  // If connected to a live Control Plane API and onboarded, hydrate state from live endpoints
  useEffect(() => {
    if (!apiClient || session?.needs_onboarding) return;
    let cancelled = false;
    Promise.allSettled([
      apiClient.getBudgetUsage(),
      apiClient.getTenant(),
      apiClient.listByok(),
      apiClient.listWorkers(),
      apiClient.listApprovals(),
      apiClient.listCheckpoints(),
      apiClient.listLeaseLocks(),
    ]).then(([bRes, tRes, byokRes, wRes, aRes, cRes, lRes]) => {
      if (cancelled) return;
      if (bRes.status === 'fulfilled') setBudget(bRes.value);
      if (tRes.status === 'fulfilled') {
        setTenantProfile(tRes.value);
        setBudget((prev) => ({
          ...prev,
          tenant_id: tRes.value.tenant_id,
          budget_usd_monthly: tRes.value.budget_usd_monthly,
          max_concurrent_machines: tRes.value.max_concurrent_machines,
        }));
      }
      if (byokRes.status === 'fulfilled') setByokProviders(byokRes.value);
      if (wRes.status === 'fulfilled') setWorkers(wRes.value);
      if (aRes.status === 'fulfilled') setApprovals(aRes.value);
      if (cRes.status === 'fulfilled') setCheckpoints(cRes.value);
      if (lRes.status === 'fulfilled') setLeases(lRes.value);
    });
    return () => {
      cancelled = true;
    };
  }, [apiClient, session?.needs_onboarding]);

  const notify = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => {
      setToast((curr) => (curr === msg ? null : curr));
    }, 4200);
  }, []);

  const navigate = useCallback((path: string) => {
    window.history.pushState({}, '', path);
    setRoutePath(path);
  }, []);

  useEffect(() => {
    const onPop = () => setRoutePath(window.location.pathname);
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  if (routePath.startsWith('/cli-auth')) {
    return <CliAuthPage onReturnToConsole={() => navigate('/')} />;
  }

  if (loading) {
    return (
      <div className="min-h-screen bg-[#090b10] text-slate-300 flex items-center justify-center font-mono text-sm">
        Completing OIDC PKCE handshake...
      </div>
    );
  }

  if (!session) {
    return <LoginScreen />;
  }

  if (session.needs_onboarding) {
    return <InviteRedeemView />;
  }

  const isAdmin =
    session.user.roles.includes('admin') ||
    session.user.roles.includes('tenant-admin') ||
    tenantProfile.role === 'admin';

  const hardStopActive =
    budget.hard_stop_triggered || budget.spent_usd >= budget.budget_usd_monthly;

  const pendingApprovals = approvals.filter((a) => a.status === 'pending').length;

  const handleUpdateTenant = async (patch: {
    budget_usd_monthly: number;
    max_concurrent_machines: number;
  }) => {
    if (apiClient) {
      const updated = await apiClient.updateTenant(patch);
      setTenantProfile(updated);
      setBudget((prev) => ({
        ...prev,
        budget_usd_monthly: updated.budget_usd_monthly,
        max_concurrent_machines: updated.max_concurrent_machines,
      }));
      return;
    }
    setTenantProfile((prev) => ({ ...prev, ...patch }));
    setBudget((prev) => ({
      ...prev,
      budget_usd_monthly: patch.budget_usd_monthly,
      max_concurrent_machines: patch.max_concurrent_machines,
    }));
  };

  const handleCreateInvite = async (input: {
    budget_usd_monthly: number;
    max_concurrent_machines: number;
    expires_in_hours: number;
  }): Promise<TenantInvite> => {
    if (apiClient) {
      const created = await apiClient.createTenantInvite(input);
      setInvites((prev) => [created, ...prev]);
      return created;
    }
    const rand = Math.random().toString(36).slice(2, 6).toUpperCase();
    const rand2 = Math.random().toString(36).slice(2, 6).toUpperCase();
    const created: TenantInvite = {
      code: `EXOR-INV-${rand}-${rand2}`,
      budget_usd_monthly: input.budget_usd_monthly,
      max_concurrent_machines: input.max_concurrent_machines,
      expires_at: new Date(Date.now() + input.expires_in_hours * 3600 * 1000).toISOString(),
      created_by: session.user.email,
      redeemed: false,
    };
    setInvites((prev) => [created, ...prev]);
    return created;
  };

  const handleSetByok = async (provider: ByokProvider, apiKey: string) => {
    if (apiClient) {
      const status = await apiClient.setByok(provider, apiKey);
      setByokProviders((prev) => {
        const rest = prev.filter((p) => p.provider !== provider);
        return [...rest, status];
      });
      return;
    }
    const last4 = apiKey.slice(-4);
    const updated: ByokProviderStatus = {
      provider,
      configured: true,
      last4,
      updated_at: new Date().toISOString(),
    };
    setByokProviders((prev) => {
      const rest = prev.filter((p) => p.provider !== provider);
      return [...rest, updated];
    });
  };

  const handleDeleteByok = async (provider: ByokProvider) => {
    if (apiClient) {
      await apiClient.deleteByok(provider);
    }
    setByokProviders((prev) => {
      const rest = prev.filter((p) => p.provider !== provider);
      return [...rest, { provider, configured: false }];
    });
  };

  const handleSendPrompt = (workerId: string, agent: AgentType, prompt: string) => {
    const worker = workers.find((w) => w.worker_id === workerId);
    const workerName = worker?.name ?? workerId;
    const sessionId = worker?.acp_session_id ?? 'ses_acp_coord';

    const userEvent: AcpStreamEvent = {
      id: `evt-${Date.now()}-prompt`,
      jsonrpc: '2.0',
      method: 'session/prompt',
      timestamp: nowTimeLabel(),
      worker_id: workerId,
      worker_name: workerName,
      agent,
      session_id: sessionId,
      kind: 'message',
      title: 'Operator prompt dispatched',
      body: prompt,
    };
    setAcpEvents((prev) => [userEvent, ...prev]);

    if (apiClient) {
      void apiClient.sendPrompt(workerId, agent, prompt).then((reply) => {
        setAcpEvents((prev) => [reply, ...prev]);
      });
      return;
    }

    window.setTimeout(() => {
      const ackEvent: AcpStreamEvent = {
        id: `evt-${Date.now()}-ack`,
        jsonrpc: '2.0',
        method: 'session/update',
        timestamp: nowTimeLabel(),
        worker_id: workerId,
        worker_name: workerName,
        agent,
        session_id: sessionId,
        kind: 'plan',
        title: `${agent} acknowledged prompt via ACP stream`,
        body: `Scheduled task on ${workerName}. Incremental S3 snapshot armed before workspace mutation.`,
        plan_steps: [
          { label: 'Validate active L2 lease locks on target paths', status: 'done' },
          { label: `Execute requested instruction: "${prompt.slice(0, 64)}"`, status: 'active' },
          { label: 'Capture verification artifacts & update checkpoint draft', status: 'pending' },
        ],
      };
      setAcpEvents((prev) => [ackEvent, ...prev]);
    }, 350);
  };

  const handleOpenDcv = async (worker: WorkerRecord) => {
    if (apiClient) {
      try {
        const ticket = await apiClient.getDcvStreamTicket(worker.worker_id, 30);
        setDcvState({ worker, ticket });
        return;
      } catch (err: unknown) {
        notify(err instanceof Error ? err.message : 'Failed to fetch NICE DCV ticket');
        return;
      }
    }

    const demoTicket: DisplayStreamTicket = {
      worker_id: worker.worker_id,
      machine_id: worker.machine_id ?? 'i-0demo9910',
      dcv_url: `https://dcv.exorig.dev/session/${worker.worker_id}?authToken=oidc-scoped-30m`,
      expires_at: '30m TTL',
      max_bitrate_kbps: 12000,
      session_mode: worker.spec.display,
    };
    setDcvState({ worker, ticket: demoTicket });
  };

  const handleSnapshotAndSwitch = (workerId: string, nextAgent: AgentType) => {
    const existing = workers.find((w) => w.worker_id === workerId);
    if (!existing) return;

    const isSameAgent = existing.agent === nextAgent;
    setWorkers((prev) =>
      prev.map((w) =>
        w.worker_id === workerId
          ? {
              ...w,
              state: 'snapshotting',
              current_task: `Uploading dual-track snapshot #${w.snapshot_seq + 1} to S3 & switching to ${nextAgent}...`,
            }
          : w,
      ),
    );

    if (apiClient) {
      void apiClient.snapshotAndSwitchAgent(workerId, nextAgent).then((updated) => {
        setWorkers((prev) => prev.map((w) => (w.worker_id === workerId ? updated : w)));
      });
      return;
    }

    window.setTimeout(() => {
      setWorkers((prev) =>
        prev.map((w) =>
          w.worker_id === workerId
            ? {
                ...w,
                agent: nextAgent,
                state: 'running',
                gpu_paused: false,
                dcv_available: w.spec.display === 'virtual-gui',
                snapshot_seq: w.snapshot_seq + 1,
                current_task: isSameAgent
                  ? `Resumed ${nextAgent} losslessly via ACP session/load (snapshot #${w.snapshot_seq + 1})`
                  : `Switched to ${nextAgent} via ACP session/new + handoff.json (snapshot #${w.snapshot_seq + 1})`,
              }
            : w,
        ),
      );

      setAcpEvents((prev) => [
        {
          id: `evt-${Date.now()}-switch`,
          jsonrpc: '2.0',
          method: 'session/update',
          timestamp: nowTimeLabel(),
          worker_id: workerId,
          worker_name: existing.name,
          agent: nextAgent,
          session_id: existing.acp_session_id,
          kind: 'system',
          title: `Snapshot #${existing.snapshot_seq + 1} complete -> switched to ${nextAgent}`,
          body: isSameAgent
            ? 'Same-agent lossless restore executed via ACP session/load.'
            : 'Cross-agent handoff executed via ACP session/new with injected handoff.json summary.',
        },
        ...prev,
      ]);
      notify(`Worker ${existing.name} snapshotted and switched to ${nextAgent}.`);
    }, 650);
  };

  const handleStopWorker = (workerId: string) => {
    setWorkers((prev) =>
      prev.map((w) =>
        w.worker_id === workerId
          ? {
              ...w,
              state: 'stopped',
              gpu_paused: true,
              dcv_available: false,
              hourly_rate_usd: 0,
              current_task: 'Stopped cleanly after S3 state snapshot',
            }
          : w,
      ),
    );
    setBudget((prev) => ({
      ...prev,
      running_machines: Math.max(0, prev.running_machines - 1),
    }));
    if (apiClient) void apiClient.stopWorker(workerId);
    notify(`Worker ${workerId} snapshotted and stopped.`);
  };

  const handleResumeWorker = (workerId: string) => {
    setWorkers((prev) =>
      prev.map((w) =>
        w.worker_id === workerId
          ? {
              ...w,
              state: 'running',
              gpu_paused: false,
              dcv_available: w.spec.display === 'virtual-gui',
              hourly_rate_usd: w.spec.compute === 'gpu-a10g' ? 1.21 : w.spec.compute === 'gpu-l4' ? 0.98 : 0.18,
              current_task: `Restored from S3 snapshot #${w.snapshot_seq} via ACP session/load`,
            }
          : w,
      ),
    );
    setBudget((prev) => ({
      ...prev,
      running_machines: Math.min(prev.max_concurrent_machines, prev.running_machines + 1),
    }));
    notify(`Worker ${workerId} resumed on fresh L1 compute.`);
  };

  const handleEmergencyStopAll = () => {
    setWorkers((prev) =>
      prev.map((w) => ({
        ...w,
        state: 'stopped',
        gpu_paused: true,
        dcv_available: false,
        hourly_rate_usd: 0,
        current_task: 'Emergency Stop All executed · WIP saved to S3 & L2 Lore',
      })),
    );
    setBudget((prev) => ({ ...prev, running_machines: 0 }));
    setAcpEvents((prev) => [
      {
        id: `evt-${Date.now()}-estop`,
        jsonrpc: '2.0',
        method: 'session/update',
        timestamp: nowTimeLabel(),
        worker_id: 'coordinator',
        worker_name: 'hub-coordinator',
        agent: selectedAgent,
        session_id: 'ses_hub',
        kind: 'system',
        title: 'EMERGENCY STOP ALL triggered by operator',
        body: 'All running L1 EC2 worker instances stopped after emergency S3 snapshot upload. Compute burn rate is now $0.00/hr.',
      },
      ...prev,
    ]);
    if (apiClient) void apiClient.emergencyStopAll();
    notify('Emergency Stop All complete: all workers snapshotted & stopped ($0/hr compute).');
  };

  const handleSpawnWorker = (input: SpawnWorkerInput) => {
    const newId = `wrk-${input.os.slice(0, 3)}-${Math.floor(10 + Math.random() * 89)}`;
    const rateMap = {
      'cpu-small': 0.18,
      'cpu-large': 0.71,
      'gpu-l4': 0.98,
      'gpu-a10g': 1.21,
    };
    const instanceMap = {
      'cpu-small': 'c7i.xlarge',
      'cpu-large': 'c7i.4xlarge',
      'gpu-l4': 'g6.2xlarge',
      'gpu-a10g': 'g5.2xlarge',
    };

    const created: WorkerRecord = {
      worker_id: newId,
      name: input.name,
      tenant_id: tenantId,
      agent: input.agent,
      state: 'running',
      machine_id: `i-0${Math.random().toString(16).slice(2, 14)}`,
      instance_type: instanceMap[input.compute],
      hourly_rate_usd: rateMap[input.compute],
      spec: {
        os: input.os,
        compute: input.compute,
        display: input.display,
        scratch_nvme: input.scratch_nvme,
        pricing: input.pricing,
        image_id: input.os === 'windows' ? 'ami-08f4c12a9e33b7101' : 'ami-02e19c4410b9022a9',
        ttl_idle_minutes: input.ttl_idle_minutes,
        ttl_max_minutes: input.ttl_max_minutes,
      },
      acp_session_id: `ses_acp_${Math.random().toString(16).slice(2, 7)}`,
      load_session_supported: true,
      snapshot_seq: 1,
      current_task: 'Hydrated L2 workspace · Ready for ACP session/prompt',
      uptime_minutes: 1,
      gpu_paused: false,
      dcv_available: input.display === 'virtual-gui',
      region: 'us-east-2',
    };

    setWorkers((prev) => [created, ...prev]);
    setBudget((prev) => ({
      ...prev,
      running_machines: Math.min(prev.max_concurrent_machines, prev.running_machines + 1),
    }));
    if (apiClient) void apiClient.spawnWorker(input);
    notify(`Provisioned ${created.name} (${created.spec.os} / ${created.spec.compute} / ${created.spec.display}).`);
  };

  const handleResolveApproval = (requestId: string, decision: 'approved' | 'rejected') => {
    const target = approvals.find((a) => a.request_id === requestId);
    setApprovals((prev) =>
      prev.map((a) =>
        a.request_id === requestId
          ? {
              ...a,
              status: decision,
              decision_note:
                decision === 'approved'
                  ? `Approved by ${session.user.email} at ${nowTimeLabel()} UTC · Resuming worker compute`
                  : `Rejected by ${session.user.email} at ${nowTimeLabel()} UTC · Compute remains paused`,
            }
          : a,
      ),
    );

    if (target && decision === 'approved') {
      setWorkers((prev) =>
        prev.map((w) =>
          w.worker_id === target.worker_id
            ? {
                ...w,
                state: 'running',
                gpu_paused: false,
                dcv_available: w.spec.display === 'virtual-gui',
                current_task: `Permission granted (${target.jsonrpc_id}) · Resuming execution`,
              }
            : w,
        ),
      );
    }

    if (apiClient) void apiClient.resolveApproval(requestId, decision);
    notify(`Approval ${requestId} marked ${decision}.`);
  };

  const handleExportCheckpoint = (
    checkpointId: string,
    policy: LargeFilePolicy,
    targetGitUrl: string,
  ) => {
    const prNumber = 185 + Math.floor(Math.random() * 40);
    const branch = `exorig/${checkpointId}`;
    setCheckpoints((prev) =>
      prev.map((cp) =>
        cp.checkpoint_id === checkpointId
          ? {
              ...cp,
              exported_pr: {
                branch,
                pr_url: `${targetGitUrl.replace(/\.git$/, '')}/pull/${prNumber}`,
                policy,
                exported_at: `${nowTimeLabel()} UTC`,
              },
            }
          : cp,
      ),
    );
    if (apiClient) void apiClient.exportCheckpoint(checkpointId, policy, targetGitUrl);
    notify(`Exported ${checkpointId} to branch ${branch} (${policy}) and opened Git PR.`);
  };

  const handleSimulateBudgetLevel = (pct: number) => {
    const newSpent = Number(((budget.budget_usd_monthly * pct) / 100).toFixed(2));
    const triggered = pct >= 100;
    setBudget((prev) => ({
      ...prev,
      spent_usd: newSpent,
      hard_stop_triggered: triggered,
      running_machines: triggered ? 0 : prev.running_machines,
    }));
    if (triggered) {
      setWorkers((prev) =>
        prev.map((w) => ({
          ...w,
          state: 'stopped',
          gpu_paused: true,
          dcv_available: false,
          hourly_rate_usd: 0,
          current_task: 'Stopped by L0 100% Budget Hard-Stop Guard after S3 snapshot',
        })),
      );
      notify('L0 100% Budget Hard-Stop simulated: all machines stopped & protected.');
    }
  };

  const navItems: Array<{ id: ConsoleTab; label: string; icon: React.ReactNode; badge?: number }> = [
    { id: 'overview', label: 'Control Overview', icon: <Boxes className="w-4 h-4" /> },
    { id: 'acp', label: 'ACP Live Stream', icon: <Activity className="w-4 h-4" /> },
    { id: 'workers', label: 'Workers & Machines', icon: <Server className="w-4 h-4" />, badge: workers.length },
    {
      id: 'approvals',
      label: 'Approval Queue',
      icon: <ShieldQuestion className="w-4 h-4" />,
      badge: pendingApprovals || undefined,
    },
    { id: 'checkpoints', label: 'L2 Checkpoints', icon: <Layers className="w-4 h-4" /> },
    { id: 'budget', label: 'L0 Budget Meter', icon: <DollarSign className="w-4 h-4" /> },
    { id: 'settings', label: 'Tenant & BYOK', icon: <Sliders className="w-4 h-4" /> },
  ];

  const budgetPct = Math.min(100, (budget.spent_usd / Math.max(budget.budget_usd_monthly, 1)) * 100);

  return (
    <div className="min-h-screen bg-[#090b10] text-slate-100 flex flex-col lg:flex-row">
      {/* Sidebar */}
      <aside className="w-full lg:w-64 shrink-0 border-b lg:border-b-0 lg:border-r border-slate-800/90 bg-[#0c1018] flex flex-col justify-between">
        <div className="p-4 space-y-5">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <div className="h-8 w-8 rounded-lg bg-cyan-500/15 border border-cyan-500/35 flex items-center justify-center text-cyan-400">
                <Boxes className="w-4 h-4" />
              </div>
              <div>
                <div className="text-sm font-bold tracking-tight text-white">ExoRig</div>
                <div className="text-[10px] font-mono text-slate-400">exorig.dev · us-east-2</div>
              </div>
            </div>
            <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-800 text-cyan-300 border border-slate-700">
              v0.2
            </span>
          </div>

          {/* Tenant Context Selector */}
          <div className="rounded-lg border border-slate-800 bg-[#090b10] p-2.5 space-y-1.5">
            <div className="text-[10px] font-mono uppercase tracking-wider text-slate-500">Active Tenant Scope</div>
            {session.mode === 'demo' ? (
              <select
                aria-label="Switch demo tenant"
                value={session.user.tenant_id}
                onChange={(e) => switchDemoTenant(e.target.value)}
                className="w-full bg-[#111622] border border-slate-700 rounded px-2 py-1 text-xs font-mono text-cyan-300 focus:outline-none focus:border-cyan-500"
              >
                <option value="tenant-alpha">tenant-alpha (57% spend)</option>
                <option value="tenant-beta">tenant-beta (84% warning)</option>
              </select>
            ) : (
              <div className="text-xs font-mono text-cyan-300">{session.user.tenant_id}</div>
            )}
          </div>

          {/* Navigation */}
          <nav className="space-y-1">
            {navItems.map((item) => {
              const active = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveTab(item.id)}
                  className={`w-full flex items-center justify-between px-3 py-2 rounded-lg text-xs font-medium transition cursor-pointer ${
                    active
                      ? 'bg-cyan-500/15 text-cyan-200 border border-cyan-500/30'
                      : 'text-slate-400 hover:text-slate-100 hover:bg-slate-800/50 border border-transparent'
                  }`}
                >
                  <span className="flex items-center gap-2.5">
                    {item.icon}
                    {item.label}
                  </span>
                  {item.badge !== undefined && (
                    <span
                      className={`text-[10px] font-mono px-1.5 py-0.5 rounded-full ${
                        item.id === 'approvals'
                          ? 'bg-amber-500/20 text-amber-300'
                          : 'bg-slate-800 text-slate-300'
                      }`}
                    >
                      {item.badge}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>
        </div>

        {/* Bottom Auth / CLI Auth links */}
        <div className="p-4 border-t border-slate-800/80 space-y-2.5">
          <button
            type="button"
            onClick={() => navigate('/cli-auth?user_code=DEMO-7742&client_name=exorig-cli')}
            className="w-full flex items-center gap-2 px-3 py-2 rounded-lg border border-slate-800 bg-[#090b10] hover:border-cyan-500/40 text-xs text-slate-300 hover:text-cyan-200 transition cursor-pointer"
          >
            <Terminal className="w-3.5 h-3.5 text-cyan-400" />
            <span>Open /cli-auth Approval Page</span>
          </button>

          <div className="flex items-center justify-between px-1 pt-1">
            <div className="min-w-0">
              <div className="text-xs font-medium text-slate-200 truncate">{session.user.name}</div>
              <div className="text-[11px] font-mono text-slate-500 truncate">{session.user.email}</div>
            </div>
            <button
              type="button"
              onClick={logout}
              title="Sign out"
              className="p-1.5 rounded-lg text-slate-400 hover:text-rose-300 hover:bg-slate-800 transition cursor-pointer"
            >
              <LogOut className="w-4 h-4" />
            </button>
          </div>
        </div>
      </aside>

      {/* Main Content */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Top Bar */}
        <header className="sticky top-0 z-30 border-b border-slate-800/90 bg-[#090b10]/90 backdrop-blur-md px-5 py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <h1 className="text-sm font-semibold text-white tracking-tight">
              {navItems.find((i) => i.id === activeTab)?.label}
            </h1>
            <span className="hidden sm:inline-flex items-center gap-1.5 text-[11px] font-mono px-2.5 py-0.5 rounded-full bg-slate-900 border border-slate-800 text-slate-300">
              <DollarSign className="w-3 h-3 text-cyan-400" />
              ${budget.spent_usd.toFixed(2)} / ${budget.budget_usd_monthly} ({budgetPct.toFixed(0)}%)
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {/* Demo / OIDC Mode Toggle */}
            <button
              type="button"
              onClick={() => void toggleAuthMode()}
              className={`inline-flex items-center gap-2 px-3 py-1.5 rounded-lg border text-xs font-mono transition cursor-pointer ${
                session.mode === 'demo'
                  ? 'bg-amber-500/10 border-amber-500/35 text-amber-200 hover:bg-amber-500/20'
                  : 'bg-emerald-500/10 border-emerald-500/35 text-emerald-200 hover:bg-emerald-500/20'
              }`}
              title="Toggle between Local Demo/Dev Mode and Live Cognito OIDC"
            >
              {session.mode === 'demo' ? (
                <>
                  <ToggleLeft className="w-4 h-4 text-amber-400" />
                  Local Demo Mode
                </>
              ) : (
                <>
                  <ToggleRight className="w-4 h-4 text-emerald-400" />
                  <KeyRound className="w-3.5 h-3.5" />
                  {(session.auth_provider ?? config.authProvider) === 'workos'
                    ? 'Live WorkOS SSO'
                    : 'Live Cognito OIDC'}
                </>
              )}
            </button>

            <button
              type="button"
              onClick={handleEmergencyStopAll}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/45 text-rose-200 text-xs font-semibold transition cursor-pointer"
            >
              <OctagonAlert className="w-3.5 h-3.5" />
              Emergency Stop All
            </button>
          </div>
        </header>

        {/* Alerts & Toast */}
        <div className="px-5 pt-4 space-y-2">
          {authError && (
            <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-200 flex items-center justify-between gap-2">
              <span>{authError}</span>
              <button type="button" onClick={clearError} className="text-amber-300 hover:text-white cursor-pointer">
                ✕
              </button>
            </div>
          )}
          {toast && (
            <div className="rounded-lg border border-cyan-500/35 bg-cyan-500/10 px-4 py-2.5 text-xs font-mono text-cyan-200">
              {toast}
            </div>
          )}
        </div>

        {/* Workspace Panels */}
        <main className="p-5 space-y-5 flex-1">
          {(activeTab === 'overview' || activeTab === 'budget') && (
            <BudgetMeterPanel
              budget={budget}
              demoMode={session.mode === 'demo'}
              onSimulateBudgetLevel={handleSimulateBudgetLevel}
            />
          )}

          {activeTab === 'overview' && (
            <div className="grid grid-cols-1 2xl:grid-cols-12 gap-5">
              <div className="2xl:col-span-7 space-y-5">
                <AcpStreamPanel
                  events={acpEvents}
                  workers={workers}
                  selectedAgent={selectedAgent}
                  onSelectAgent={setSelectedAgent}
                  onSendPrompt={handleSendPrompt}
                  disabled={hardStopActive}
                />
                <WorkersGridPanel
                  workers={workers}
                  hardStopActive={hardStopActive}
                  onOpenDcv={(w) => void handleOpenDcv(w)}
                  onSnapshotAndSwitch={handleSnapshotAndSwitch}
                  onStopWorker={handleStopWorker}
                  onResumeWorker={handleResumeWorker}
                  onEmergencyStopAll={handleEmergencyStopAll}
                  onSpawnWorker={handleSpawnWorker}
                />
              </div>

              <div className="2xl:col-span-5 space-y-5">
                <ApprovalQueuePanel approvals={approvals} onResolve={handleResolveApproval} />
                <CheckpointsPanel
                  checkpoints={checkpoints}
                  leases={leases}
                  onExportCheckpoint={handleExportCheckpoint}
                />
              </div>
            </div>
          )}

          {activeTab === 'acp' && (
            <AcpStreamPanel
              events={acpEvents}
              workers={workers}
              selectedAgent={selectedAgent}
              onSelectAgent={setSelectedAgent}
              onSendPrompt={handleSendPrompt}
              disabled={hardStopActive}
            />
          )}

          {activeTab === 'workers' && (
            <WorkersGridPanel
              workers={workers}
              hardStopActive={hardStopActive}
              onOpenDcv={(w) => void handleOpenDcv(w)}
              onSnapshotAndSwitch={handleSnapshotAndSwitch}
              onStopWorker={handleStopWorker}
              onResumeWorker={handleResumeWorker}
              onEmergencyStopAll={handleEmergencyStopAll}
              onSpawnWorker={handleSpawnWorker}
            />
          )}

          {activeTab === 'approvals' && (
            <ApprovalQueuePanel approvals={approvals} onResolve={handleResolveApproval} />
          )}

          {activeTab === 'checkpoints' && (
            <CheckpointsPanel
              checkpoints={checkpoints}
              leases={leases}
              onExportCheckpoint={handleExportCheckpoint}
            />
          )}

          {activeTab === 'settings' && (
            <TenantSettingsPanel
              tenant={tenantProfile}
              isAdmin={isAdmin}
              invites={invites}
              byokProviders={byokProviders}
              onUpdateTenant={handleUpdateTenant}
              onCreateInvite={handleCreateInvite}
              onSetByok={handleSetByok}
              onDeleteByok={handleDeleteByok}
            />
          )}
        </main>
      </div>

      <DcvStreamModal
        worker={dcvState?.worker ?? null}
        ticket={dcvState?.ticket ?? null}
        onClose={() => setDcvState(null)}
      />
    </div>
  );
};

export const App: React.FC = () => (
  <AuthProvider>
    <ConsoleShell />
  </AuthProvider>
);

export default App;
