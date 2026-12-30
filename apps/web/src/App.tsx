import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { LayoutGroup, motion } from 'motion/react';
import {
  ArrowRight,
  ArrowUpRight,
  BookOpen,
  CheckCircle2,
  Circle,
  ClipboardList,
  DollarSign,
  FolderGit2,
  Globe,
  Layers,
  LogOut,
  OctagonAlert,
  Plus,
  Search,
  Sliders,
  Sparkles,
  ToggleLeft,
  ToggleRight,
  Wrench,
} from 'lucide-react';
import { AuthProvider, useAuth } from './auth/AuthContext';
import { CliAuthPage } from './auth/CliAuthPage';
import { getApiBearerToken } from './auth/oidc';
import { ApiError, ExoRigApiClient } from './api/client';
import { createEmptyLiveDataset, createInitialDemoDataset } from './api/demoData';
import { AcpStreamPanel } from './components/AcpStreamPanel';
import { BoardPanel } from './components/BoardPanel';
import { BudgetMeterPanel } from './components/BudgetMeterPanel';
import { CheckpointsPanel, type ProjectWorkerArtifactOption } from './components/CheckpointsPanel';
import { CommandPalette } from './components/CommandPalette';
import { ConnectorsPanel } from './components/ConnectorsPanel';
import { DcvStreamModal } from './components/DcvStreamModal';
import { DocsPage } from './components/DocsPage';
import { ErrorBoundary } from './components/ErrorBoundary';
import { ExoRigWordmark } from './components/ExoRigLogo';
import { EXORIG_EASE, EXORIG_PILL_SPRING, ScaleBar } from './components/MotionPrimitives';
import { FleetSummaryBar } from './components/FleetSummaryBar';
import { GitHubCallbackPage } from './components/GitHubCallbackPage';
import { EXORIG_GITHUB_REPO_URL, GitHubRepoLink } from './components/GitHubRepoLink';
import { InviteRedeemView } from './components/InviteRedeemView';
import { LanguageToggle } from './components/LanguageToggle';
import { LoginScreen } from './components/LoginScreen';
import { NewProjectModal } from './components/NewProjectModal';
import { ReposPanel } from './components/ReposPanel';
import { AssetLibrary } from './components/AssetLibrary';
import { ShowcaseManagerPanel } from './components/ShowcaseManagerPanel';
import { TenantSettingsPanel } from './components/TenantSettingsPanel';
import { WorkersGridPanel } from './components/WorkersGridPanel';
import { useI18n } from './i18n/I18nContext';
import { formatUsd } from './utils/numericInput';
import type {
  AccountOverviewResponse,
  ActivityEvent,
  AddRepoInput,
  AgentType,
  ApprovalRequest,
  BoardEvent,
  BoardRoundAction,
  BoardStateResponse,
  BoardTask,
  ByokProviderStatus,
  CheckpointArtifactInput,
  CheckpointCadencePolicy,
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
  DisplayStreamTicket,
  FileLock,
  GitHubAccessibleRepo,
  GitHubConnectionStatus,
  ListWorkerArtifactsResponse,
  McpServerTestResult,
  Project,
  ProjectCheckpointRecord,
  ProjectRepoMount,
  PromoteCheckpointShowcaseResponse,
  PullWorkerArtifactResponse,
  PullWorkerArtifactsDirResponse,
  InterruptWorkerResponse,
  PushWorkerResult,
  RemoteMcpServerRecord,
  SteerWorkerResponse,
  SyncWorkerMode,
  SyncWorkerResult,
  SemanticCheckpoint,
  SpawnWorkerInput,
  TenantInvite,
  TenantProfile,
  UpdateConnectorInput,
  UpdateProjectInput,
  UpdateRemoteMcpServerInput,
  WorkerLogsResponse,
  WorkerRecord,
  WorkspaceBudgetUsage,
} from './types/exorig';

type ConsoleTab = 'studio' | 'board' | 'assets' | 'showcase' | 'connectors' | 'checkpoints' | 'repos' | 'settings';

function nowTimeLabel(): string {
  return new Date().toISOString().slice(11, 19);
}

function adaptDemoCheckpoints(items: SemanticCheckpoint[]): ProjectCheckpointRecord[] {
  return items.map((cp, idx) => {
    const hoursAgo = 6.4 + idx * 8;
    const createdAt = new Date(Date.now() - hoursAgo * 3600 * 1000).toISOString();
    return {
      checkpoint_id: cp.checkpoint_id,
      project_id: cp.project_id || 'prj-render-01',
      title: cp.intent,
      explanation_md: `## Summary\n${cp.summary}\n\n- Changed **${cp.changed_files}** files on \`${cp.branch}\`\n- Verification status: \`${cp.test_status}\``,
      author_role: 'foreman',
      author_label: 'Cloud Foreman',
      created_at: createdAt,
      window_hours: 6.4,
      round_id: idx + 1,
      branch: cp.branch,
      commit_shas: cp.revision ? [cp.revision] : [],
      task_ids: cp.task_id ? [cp.task_id] : [],
      spend_usd: 12.4,
      artifacts: cp.previews.map((p) => ({
        key: p.artifact_uri,
        filename: p.artifact_uri.split('/').pop() || `${p.id}.png`,
        content_type: p.kind === 'recording' ? 'video/mp4' : 'image/png',
        kind: p.kind === 'recording' ? 'video' : 'image',
        caption: `${p.label} (${p.metrics})`,
      })),
    };
  });
}

export const ConsoleShell: React.FC = () => {
  const { isZh, tx } = useI18n();
  const {
    session,
    config,
    isLocalHost,
    loading,
    authError,
    toggleAuthMode,
    switchDemoTenant,
    logout,
    clearError,
  } = useAuth();

  const [routePath, setRoutePath] = useState<string>(() => window.location.pathname);
  const [activeTab, setActiveTab] = useState<ConsoleTab>('studio');
  const [selectedAgent, setSelectedAgent] = useState<AgentType>('claude-code');
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [requestSpawnOpen, setRequestSpawnOpen] = useState(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [showcaseHandle, setShowcaseHandle] = useState<string>('');
  const [toast, setToast] = useState<string | null>(null);

  const isDemo = session?.mode === 'demo' && isLocalHost;
  const tenantId = session?.user.tenant_id || '';

  // CRITICAL: Live OIDC workspaces ALWAYS initialize empty — never leak demo fixtures!
  const initialData = useMemo(
    () => (isDemo ? createInitialDemoDataset(tenantId || 'tenant-alpha') : createEmptyLiveDataset(tenantId)),
    [isDemo, tenantId],
  );

  const [budget, setBudget] = useState<WorkspaceBudgetUsage>(initialData.budget);
  const [tenantProfile, setTenantProfile] = useState<TenantProfile>(initialData.tenantProfile);
  const [projects, setProjects] = useState<Project[]>(initialData.projects);
  const [activeProjectId, setActiveProjectId] = useState<string>(initialData.projects[0]?.project_id ?? '');
  const [invites, setInvites] = useState<TenantInvite[]>(initialData.invites);
  const [byokProviders, setByokProviders] = useState<ByokProviderStatus[]>(initialData.byokProviders);
  const [credentials, setCredentials] = useState<CredentialProfileMetadata[]>(initialData.credentials);
  const [githubStatus, setGitHubStatus] = useState<GitHubConnectionStatus>(initialData.githubStatus);
  const [githubRepos, setGitHubRepos] = useState<GitHubAccessibleRepo[]>(initialData.githubRepos);
  const [workers, setWorkers] = useState<WorkerRecord[]>(initialData.workers);
  const [events, setEvents] = useState<ActivityEvent[]>(initialData.events);
  const [approvals, setApprovals] = useState<ApprovalRequest[]>(initialData.approvals);
  const [checkpoints, setCheckpoints] = useState<ProjectCheckpointRecord[]>(() =>
    adaptDemoCheckpoints(initialData.checkpoints),
  );
  const [checkpointPolicy, setCheckpointPolicy] = useState<CheckpointCadencePolicy>({
    min_interval_hours: 5,
    target_interval_hours: 8,
  });
  const [checkpointHoursSinceLast, setCheckpointHoursSinceLast] = useState<number | null>(
    initialData.checkpoints.length > 0 ? 6.4 : null,
  );
  const [checkpointNextAllowedAt, setCheckpointNextAllowedAt] = useState<string | null>(null);
  const [checkpointMilestoneDue, setCheckpointMilestoneDue] = useState<boolean>(false);
  const [checkpointsLoading, setCheckpointsLoading] = useState<boolean>(false);
  const [locks, setLocks] = useState<FileLock[]>(initialData.locks);
  const [studioBoardState, setStudioBoardState] = useState<BoardStateResponse | null>(null);
  const [studioBoardEvents, setStudioBoardEvents] = useState<BoardEvent[]>([]);

  const [dcvState, setDcvState] = useState<{ worker: WorkerRecord; ticket: DisplayStreamTicket } | null>(null);

  // Dynamic browser tab title (<View> · <ProjectName> — ExoRig)
  useEffect(() => {
    if (typeof document === 'undefined') return;
    if (routePath === '/docs') return;
    if (!session) {
      document.title = tx('Sign In — ExoRig', '登录 — ExoRig');
      return;
    }
    const tabLabels: Record<ConsoleTab, string> = {
      studio: tx('Studio', '工作室'),
      board: tx('Board', '任务看板'),
      assets: tx('Assets', '素材库'),
      showcase: tx('Showcase', '公开展示'),
      repos: tx('Repos', '代码仓库'),
      connectors: tx('Connectors', '工具代理'),
      checkpoints: tx('Checkpoints', '里程碑'),
      settings: tx('Settings', '设置'),
    };
    const projName =
      projects.find((p) => p.project_id === activeProjectId)?.name ||
      projects[0]?.name ||
      tx('Workspace', '工作空间');
    document.title = `${tabLabels[activeTab]} · ${projName} — ExoRig`;
  }, [activeTab, activeProjectId, projects, routePath, session, tx]);

  // Reset dataset cleanly whenever auth mode or tenant changes
  useEffect(() => {
    setBudget(initialData.budget);
    setTenantProfile(initialData.tenantProfile);
    setProjects(initialData.projects);
    setActiveProjectId(initialData.projects[0]?.project_id ?? '');
    setInvites(initialData.invites);
    setByokProviders(initialData.byokProviders);
    setCredentials(initialData.credentials);
    setGitHubStatus(initialData.githubStatus);
    setGitHubRepos(initialData.githubRepos);
    setWorkers(initialData.workers);
    setEvents(initialData.events);
    setApprovals(initialData.approvals);
    setCheckpoints(adaptDemoCheckpoints(initialData.checkpoints));
    setCheckpointPolicy({ min_interval_hours: 5, target_interval_hours: 8 });
    setCheckpointHoursSinceLast(initialData.checkpoints.length > 0 ? 6.4 : null);
    setCheckpointNextAllowedAt(null);
    setCheckpointMilestoneDue(false);
    setLocks(initialData.locks);
  }, [initialData]);

  const apiClient = useMemo(() => {
    if (!session || session.mode !== 'oidc' || !config.apiBaseUrl) return null;
    return new ExoRigApiClient({
      baseUrl: config.apiBaseUrl,
      accessToken: getApiBearerToken(session),
      tenantId: session.user.tenant_id,
    });
  }, [config.apiBaseUrl, session]);

  // Hydrate live workspace from real Control Plane APIs
  useEffect(() => {
    if (!apiClient || session?.needs_onboarding) return;
    let cancelled = false;
    Promise.allSettled([
      apiClient.getTenant(),
      apiClient.getBudgetUsage(),
      apiClient.listByok(),
      apiClient.listCredentials(),
      apiClient.getGitHubStatus(),
      apiClient.listGitHubRepos(),
      apiClient.listProjects(),
      apiClient.listWorkers(),
      apiClient.listApprovals(),
      apiClient.listFileLocks(),
    ]).then(([tRes, bRes, byokRes, credRes, ghStRes, ghRepoRes, pRes, wRes, aRes, lRes]) => {
      if (cancelled) return;
      if (bRes.status === 'fulfilled') setBudget(bRes.value);
      if (tRes.status === 'fulfilled') {
        setTenantProfile(tRes.value);
        setBudget((prev) => ({
          ...prev,
          tenant_id: tRes.value.tenant_id || prev.tenant_id,
          tenant_name: tRes.value.name || prev.tenant_name,
          budget_usd_monthly: tRes.value.budget_usd_monthly,
          max_concurrent_machines: tRes.value.max_concurrent_machines,
          spent_usd: tRes.value.spent_usd ?? prev.spent_usd,
        }));
      }
      if (byokRes.status === 'fulfilled') setByokProviders(byokRes.value);
      if (credRes.status === 'fulfilled') setCredentials(credRes.value);
      if (ghStRes.status === 'fulfilled') setGitHubStatus(ghStRes.value);
      if (ghRepoRes.status === 'fulfilled') setGitHubRepos(ghRepoRes.value);
      if (pRes.status === 'fulfilled') {
        setProjects(pRes.value);
        setActiveProjectId((curr) =>
          pRes.value.some((p) => p.project_id === curr) ? curr : (pRes.value[0]?.project_id ?? ''),
        );
      }
      if (wRes.status === 'fulfilled') setWorkers(wRes.value);
      if (aRes.status === 'fulfilled') setApprovals(aRes.value);
      if (lRes.status === 'fulfilled') setLocks(lRes.value);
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
    window.dispatchEvent(new PopStateEvent('popstate'));
    setRoutePath(path);
  }, []);

  useEffect(() => {
    const onPop = () => setRoutePath(window.location.pathname);
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const hasBootingWorkers = useMemo(
    () => workers.some((w) => w.state === 'booting' || w.state === 'provisioning' || w.state === 'snapshotting'),
    [workers],
  );

  // Hydrate & live-stream active project's Board state & events for Studio Foreman Command Center
  useEffect(() => {
    if (!activeProjectId || session?.needs_onboarding) {
      setStudioBoardState(null);
      setStudioBoardEvents([]);
      return;
    }
    if (!apiClient) {
      setStudioBoardState({
        project_id: activeProjectId,
        head_seq: 1,
        current_round: 1,
        round_state: { round: 1, paused: false, budget_usd: 50, spent_usd: 0 },
        counts: { open: 0, in_progress: 0, pending_review: 0, approved: 0, rejected: 0, cancelled: 0 },
        open_tasks: [],
        in_progress_tasks: [],
        pending_review_tasks: [],
      });
      setStudioBoardEvents([]);
      return;
    }
    let cancelled = false;
    let unsub: (() => void) | undefined;
    void (async () => {
      try {
        const [st, evRes] = await Promise.all([
          apiClient.getBoardState(activeProjectId),
          apiClient.readBoardEvents(activeProjectId, { since: 0, limit: 60 }),
        ]);
        if (cancelled) return;
        setStudioBoardState(st);
        setStudioBoardEvents(evRes.events);
        unsub = apiClient.subscribeBoardEvents(activeProjectId, st.head_seq, (incoming) => {
          if (cancelled) return;
          setStudioBoardEvents((prev) =>
            prev.some((e) => e.seq === incoming.seq) ? prev : [...prev, incoming],
          );
          void apiClient
            .getBoardState(activeProjectId)
            .then((nextState) => {
              if (!cancelled) setStudioBoardState(nextState);
            })
            .catch(() => undefined);
        });
      } catch {
        // non-fatal if board hasn't been initialized yet
      }
    })();
    return () => {
      cancelled = true;
      unsub?.();
    };
  }, [apiClient, activeProjectId, session?.needs_onboarding]);

  // Auto-refresh live workers & spend while any machine is booting asynchronously
  useEffect(() => {
    if (!apiClient || session?.needs_onboarding || !hasBootingWorkers) return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      void Promise.allSettled([apiClient.listWorkers(), apiClient.getBudgetUsage()]).then(([wRes, bRes]) => {
        if (cancelled) return;
        if (wRes.status === 'fulfilled') setWorkers(wRes.value);
        if (bRes.status === 'fulfilled') setBudget(bRes.value);
      });
    }, 4000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [apiClient, hasBootingWorkers, session?.needs_onboarding]);

  // Live SSE workspace event stream (gracefully falls back to polling on disconnect/error)
  useEffect(() => {
    if (!apiClient || session?.needs_onboarding) return;
    let disposed = false;
    let refreshTimer: number | null = null;

    const scheduleRefresh = () => {
      if (disposed || refreshTimer !== null) return;
      refreshTimer = window.setTimeout(() => {
        refreshTimer = null;
        if (disposed) return;
        void Promise.allSettled([apiClient.listWorkers(), apiClient.getBudgetUsage()]).then(([wRes, bRes]) => {
          if (disposed) return;
          if (wRes.status === 'fulfilled') setWorkers(wRes.value);
          if (bRes.status === 'fulfilled') setBudget(bRes.value);
        });
      }, 250);
    };

    const unsubscribe = apiClient.subscribeEvents((ev) => {
      if (disposed) return;
      scheduleRefresh();
      if (ev.type === 'foreman_alert') {
        const detail =
          ev.message ||
          ev.summary ||
          tx('Cloud Foreman requires operator attention.', '云端总控需要运维关注。');
        notify(
          isZh
            ? `总控告警${ev.worker_id ? ` (${ev.worker_id})` : ''}：${detail}`
            : `Foreman Alert${ev.worker_id ? ` (${ev.worker_id})` : ''}: ${detail}`,
        );
      } else if (ev.type === 'turn_completed' && ev.worker_id) {
        notify(
          isZh
            ? `${ev.worker_id} 已完成当前轮次${ev.summary ? `：${ev.summary}` : '。'}`
            : `Turn finished on ${ev.worker_id}${ev.summary ? `: ${ev.summary}` : '.'}`,
        );
      } else if (ev.type === 'turn_interrupted' && ev.worker_id) {
        notify(
          isZh
            ? `已中断 ${ev.worker_id} 上的运行轮次。`
            : `Interrupted active turn on ${ev.worker_id}.`,
        );
      } else if (ev.type === 'worker_unreachable' && ev.worker_id) {
        notify(
          isZh
            ? `机器 ${ev.worker_id} 已失联（已停止计费）。`
            : `Worker ${ev.worker_id} became unreachable (billing stopped).`,
        );
      }
    });

    return () => {
      disposed = true;
      if (refreshTimer !== null) window.clearTimeout(refreshTimer);
      unsubscribe();
    };
  }, [apiClient, session?.needs_onboarding, notify, isZh, tx]);

  const activeProject = useMemo(
    () => projects.find((p) => p.project_id === activeProjectId) ?? projects[0] ?? null,
    [activeProjectId, projects],
  );

  const projectWorkers = useMemo(() => {
    if (!activeProject) return workers;
    return workers.filter((w) => !w.project_id || w.project_id === activeProject.project_id);
  }, [activeProject, workers]);

  const projectEvents = useMemo(() => {
    if (!activeProject) return events;
    return events.filter((e) => !e.project_id || e.project_id === activeProject.project_id);
  }, [activeProject, events]);

  const projectApprovals = useMemo(() => {
    if (!activeProject) return approvals;
    return approvals.filter((a) => !a.project_id || a.project_id === activeProject.project_id);
  }, [activeProject, approvals]);

  const projectCheckpoints = useMemo(() => {
    if (!activeProject) return checkpoints;
    return checkpoints.filter((c) => !c.project_id || c.project_id === activeProject.project_id);
  }, [activeProject, checkpoints]);

  const projectLocks = useMemo(() => {
    if (!activeProject) return locks;
    return locks.filter((l) => !l.project_id || l.project_id === activeProject.project_id);
  }, [activeProject, locks]);

  const refreshProjectCheckpoints = useCallback(async () => {
    if (!apiClient || !activeProject || session?.needs_onboarding) return;
    setCheckpointsLoading(true);
    try {
      const [cpRes, locksRes] = await Promise.allSettled([
        apiClient.listProjectCheckpoints(activeProject.project_id),
        apiClient.listFileLocks(),
      ]);
      if (cpRes.status === 'fulfilled') {
        setCheckpoints(cpRes.value.checkpoints);
        setCheckpointPolicy(cpRes.value.policy);
        setCheckpointHoursSinceLast(cpRes.value.hours_since_last);
        setCheckpointNextAllowedAt(cpRes.value.next_allowed_at);
        setCheckpointMilestoneDue(cpRes.value.milestone_due);
      }
      if (locksRes.status === 'fulfilled') {
        setLocks(locksRes.value);
      }
    } finally {
      setCheckpointsLoading(false);
    }
  }, [apiClient, activeProject, session?.needs_onboarding]);

  // Fetch real Wave 39 project milestone checkpoints when activeProject changes or checkpoints tab opens
  useEffect(() => {
    if (!apiClient || !activeProject || session?.needs_onboarding) return;
    let cancelled = false;
    setCheckpointsLoading(true);
    void apiClient
      .listProjectCheckpoints(activeProject.project_id)
      .then((res) => {
        if (cancelled) return;
        setCheckpoints(res.checkpoints);
        setCheckpointPolicy(res.policy);
        setCheckpointHoursSinceLast(res.hours_since_last);
        setCheckpointNextAllowedAt(res.next_allowed_at);
        setCheckpointMilestoneDue(res.milestone_due);
      })
      .catch(() => {
        // non-fatal if checkpoints endpoint is not yet populated
      })
      .finally(() => {
        if (!cancelled) setCheckpointsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [apiClient, activeProject?.project_id, activeTab === 'checkpoints', session?.needs_onboarding]);

  const handleLoadProjectWorkerArtifacts = useCallback(async (): Promise<
    ProjectWorkerArtifactOption[]
  > => {
    if (!apiClient) return [];
    const results = await Promise.allSettled(
      projectWorkers.map(async (w) => {
        const listed = await apiClient.listWorkerArtifacts(w.worker_id);
        return listed.artifacts.map((art) => ({
          ...art,
          worker_id: w.worker_id,
          worker_name: w.name,
        }));
      }),
    );
    const seen = new Set<string>();
    const merged: ProjectWorkerArtifactOption[] = [];
    for (const res of results) {
      if (res.status !== 'fulfilled') continue;
      for (const item of res.value) {
        if (seen.has(item.key)) continue;
        seen.add(item.key);
        merged.push(item);
      }
    }
    return merged;
  }, [apiClient, projectWorkers]);

  if (routePath.startsWith('/docs')) {
    return (
      <DocsPage
        isAuthenticated={Boolean(session && !session.needs_onboarding)}
        onBackToConsole={() => navigate('/')}
      />
    );
  }

  if (routePath.startsWith('/cli-auth')) {
    return <CliAuthPage onReturnToConsole={() => navigate('/')} />;
  }

  if (routePath.startsWith('/github/callback')) {
    return (
      <GitHubCallbackPage
        onReturnToConsole={(openRepos) => {
          navigate('/');
          if (openRepos) setActiveTab('repos');
          if (apiClient) {
            void Promise.allSettled([apiClient.getGitHubStatus(), apiClient.listGitHubRepos()]).then(
              ([st, rp]) => {
                if (st.status === 'fulfilled') setGitHubStatus(st.value);
                if (rp.status === 'fulfilled') setGitHubRepos(rp.value);
              },
            );
          }
        }}
      />
    );
  }

  if (loading) {
    return (
      <div className="min-h-screen bg-[#07090D] text-slate-300 flex items-center justify-center font-mono text-sm">
        {tx('Signing you in...', '正在登录...')}
      </div>
    );
  }

  if (!session) {
    return <LoginScreen onOpenDocs={() => navigate('/docs')} />;
  }

  if (session.needs_onboarding) {
    return <InviteRedeemView onOpenDocs={() => navigate('/docs')} />;
  }

  const runningWorkers = workers.filter(
    (w) => w.state === 'running' || w.state === 'snapshotting' || w.state === 'booting' || w.state === 'provisioning',
  );
  const liveBurnRateUsdPerHour = runningWorkers.reduce((sum, w) => sum + (w.gpu_paused ? 0 : w.hourly_rate_usd), 0);

  const isAdmin = Boolean(
    session.user.is_admin ||
      session.user.roles.includes('admin') ||
      session.user.roles.includes('tenant-admin') ||
      tenantProfile.role === 'admin',
  );

  const hardStopActive =
    budget.hard_stop_triggered || budget.spent_usd >= budget.budget_usd_monthly;

  // 3-step Getting Started checklist status
  const hasAnyCredential = credentials.length > 0 || byokProviders.some((p) => p.configured);
  const hasProjectWithRepo = projects.some((p) => p.repos.length > 0);
  const hasAnyWorker = workers.length > 0;
  const showGettingStarted = !hasAnyCredential || !hasProjectWithRepo || !hasAnyWorker;

  const cliLoginSnippet =
    config.authProvider === 'workos'
      ? `exorig login --auth-provider workos --authority ${config.authority || 'https://your-subdomain.authkit.app'} --client-id ${config.clientId || 'client_...'} --device`
      : 'exorig login';

  // --- Handlers ---
  const handleCreateProject = async (input: CreateProjectInput) => {
    if (apiClient) {
      const created = await apiClient.createProject(input);
      setProjects((prev) => [created, ...prev]);
      setActiveProjectId(created.project_id);
      setSelectedAgent(created.default_agent);
      notify(isZh ? `已创建项目“${created.name}”。` : `Created project "${created.name}".`);
      return;
    }

    const id = `prj-${Math.random().toString(36).slice(2, 8)}`;
    const nowIso = new Date().toISOString();
    const created: Project = {
      project_id: id,
      tenant_id: tenantId || 'tenant-alpha',
      name: input.name,
      slug: input.name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
      description: input.description,
      default_machine_preset: input.default_machine_preset,
      default_agent: input.default_agent,
      repos: (input.repos ?? []).map((r, idx) => ({
        ...r,
        repo_id: `rep-${idx + 1}-${Math.random().toString(36).slice(2, 6)}`,
      })),
      created_at: nowIso,
      updated_at: nowIso,
    };
    setProjects((prev) => [created, ...prev]);
    setActiveProjectId(created.project_id);
    setSelectedAgent(created.default_agent);
    notify(isZh ? `已创建项目“${created.name}”。` : `Created project "${created.name}".`);
  };

  const handleAddRepo = async (projectId: string, input: AddRepoInput) => {
    if (apiClient) {
      const added = await apiClient.addProjectRepo(projectId, input);
      setProjects((prev) =>
        prev.map((p) => (p.project_id === projectId ? { ...p, repos: [...p.repos, added] } : p)),
      );
      notify(
        isZh
          ? `已将仓库“${added.alias}”挂载到 /workspace/${added.mount_path}。`
          : `Attached repository "${added.alias}" at /workspace/${added.mount_path}.`,
      );
      return;
    }

    const added: ProjectRepoMount = {
      ...input,
      repo_id: `rep-${Math.random().toString(36).slice(2, 7)}`,
      last_synced_at: tx('just now', '刚刚'),
    };
    setProjects((prev) =>
      prev.map((p) => (p.project_id === projectId ? { ...p, repos: [...p.repos, added] } : p)),
    );
    notify(
      isZh
        ? `已将仓库“${added.alias}”挂载到 /workspace/${added.mount_path}。`
        : `Attached repository "${added.alias}" at /workspace/${added.mount_path}.`,
    );
  };

  const handleDeleteRepo = async (projectId: string, repoId: string) => {
    if (apiClient) {
      await apiClient.deleteProjectRepo(projectId, repoId);
    }
    setProjects((prev) =>
      prev.map((p) =>
        p.project_id === projectId ? { ...p, repos: p.repos.filter((r) => r.repo_id !== repoId) } : p,
      ),
    );
    notify(tx('Detached repository from project.', '已从项目中移除该仓库。'));
  };

  const handleSyncRepos = async (projectId: string) => {
    if (apiClient) {
      await apiClient.syncProjectRepos(projectId);
    }
    setProjects((prev) =>
      prev.map((p) =>
        p.project_id === projectId
          ? {
              ...p,
              repos: p.repos.map((r) => ({ ...r, last_synced_at: tx('just now', '刚刚') })),
            }
          : p,
      ),
    );
    notify(tx('Synchronized mounted repositories into workspace.', '已将挂载的代码仓库同步到工作区。'));
  };

  const handleUpdateProject = async (projectId: string, patch: UpdateProjectInput) => {
    if (apiClient) {
      const updated = await apiClient.updateProject(projectId, patch);
      setProjects((prev) => prev.map((p) => (p.project_id === projectId ? updated : p)));
      notify(
        updated.default_image_id
          ? isZh
            ? `默认环境镜像已设为 ${updated.default_image_id}。`
            : `Default environment image set to ${updated.default_image_id}.`
          : tx(
              'Default environment image reset to Platform Default.',
              '默认环境镜像已重置为平台默认。',
            ),
      );
      return;
    }
    setProjects((prev) =>
      prev.map((p) =>
        p.project_id === projectId
          ? {
              ...p,
              ...(patch.name !== undefined ? { name: patch.name } : {}),
              ...(patch.default_image_id !== undefined
                ? { default_image_id: patch.default_image_id.trim() || undefined }
                : {}),
            }
          : p,
      ),
    );
    notify(
      patch.default_image_id?.trim()
        ? isZh
          ? `默认环境镜像已设为 ${patch.default_image_id.trim()}。`
          : `Default environment image set to ${patch.default_image_id.trim()}.`
        : tx(
            'Default environment image reset to Platform Default.',
            '默认环境镜像已重置为平台默认。',
          ),
    );
  };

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

  const handleCreateCredential = async (input: CreateCredentialInput) => {
    if (apiClient) {
      const created = await apiClient.createCredential(input);
      setCredentials((prev) => {
        const updated = created.is_default
          ? prev.map((c) => (c.provider === created.provider ? { ...c, is_default: false } : c))
          : prev;
        return [created, ...updated];
      });
      return;
    }
    const rawTail = (input.secret_value ?? input.auth_bundle_json ?? '').replace(/[^a-zA-Z0-9]/g, '');
    const created: CredentialProfileMetadata = {
      credential_id: `cred-${input.provider}-${Math.random().toString(36).slice(2, 6)}`,
      provider: input.provider,
      label: input.label,
      auth_mode: input.auth_mode,
      is_default: Boolean(input.is_default),
      last4: rawTail.slice(-4) || '9999',
      updated_at: new Date().toISOString(),
      active_workers: 0,
      status: 'active',
    };
    setCredentials((prev) => {
      const updated = created.is_default
        ? prev.map((c) => (c.provider === created.provider ? { ...c, is_default: false } : c))
        : prev;
      return [created, ...updated];
    });
  };

  const handleSetDefaultCredential = async (credentialId: string) => {
    if (apiClient) {
      const updated = await apiClient.updateCredential(credentialId, { is_default: true });
      setCredentials((prev) =>
        prev.map((c) =>
          c.provider === updated.provider
            ? { ...c, is_default: c.credential_id === updated.credential_id }
            : c,
        ),
      );
      return;
    }
    const target = credentials.find((c) => c.credential_id === credentialId);
    if (!target) return;
    setCredentials((prev) =>
      prev.map((c) =>
        c.provider === target.provider ? { ...c, is_default: c.credential_id === credentialId } : c,
      ),
    );
  };

  const handleDeleteCredential = async (credentialId: string) => {
    if (apiClient) {
      await apiClient.deleteCredential(credentialId);
    }
    setCredentials((prev) => prev.filter((c) => c.credential_id !== credentialId));
  };

  const handleDisconnectGitHub = async (installationId: number) => {
    if (apiClient) {
      await apiClient.disconnectGitHubInstallation(installationId);
      const [st, rp] = await Promise.allSettled([apiClient.getGitHubStatus(), apiClient.listGitHubRepos()]);
      if (st.status === 'fulfilled') setGitHubStatus(st.value);
      if (rp.status === 'fulfilled') setGitHubRepos(rp.value);
      return;
    }
    setGitHubStatus((prev) => ({
      ...prev,
      installations: prev.installations.filter((i) => i.installation_id !== installationId),
    }));
  };

  const handleSaveGitHubPat = async (token: string) => {
    if (apiClient) {
      const res = await apiClient.setGitHubPat(token);
      setGitHubStatus((prev) => ({
        ...prev,
        pat_configured: res.pat_configured,
        pat_last4: res.pat_last4,
      }));
      const rp = await apiClient.listGitHubRepos().catch(() => []);
      if (rp.length > 0) setGitHubRepos(rp);
      return;
    }
    setGitHubStatus((prev) => ({
      ...prev,
      pat_configured: true,
      pat_last4: token.slice(-4),
    }));
  };

  const handleDeleteGitHubPat = async () => {
    if (apiClient) {
      await apiClient.deleteGitHubPat();
    }
    setGitHubStatus((prev) => ({
      ...prev,
      pat_configured: false,
      pat_last4: undefined,
    }));
  };

  const handleSendPrompt = (workerId: string, agent: AgentType, prompt: string) => {
    const worker = workers.find((w) => w.worker_id === workerId);
    const workerName = worker?.name ?? 'coordinator';
    const sessionId = worker?.session_id ?? 'ses_coord';

    const userEvent: ActivityEvent = {
      id: `evt-${Date.now()}-prompt`,
      project_id: activeProject?.project_id,
      timestamp: nowTimeLabel(),
      worker_id: workerId,
      worker_name: workerName,
      agent,
      session_id: sessionId,
      kind: 'message',
      title: tx('Instruction sent', '已发送指令'),
      body: prompt,
    };
    setEvents((prev) => [userEvent, ...prev]);

    if (apiClient && worker) {
      void apiClient.sendPrompt(workerId, agent, prompt).catch((err: unknown) => {
        notify(err instanceof Error ? err.message : tx('Failed to send instruction', '发送指令失败'));
      });
      return;
    }

    if (isDemo) {
      window.setTimeout(() => {
        setEvents((prev) => [
          {
            id: `evt-${Date.now()}-ack`,
            project_id: activeProject?.project_id,
            timestamp: nowTimeLabel(),
            worker_id: workerId,
            worker_name: workerName,
            agent,
            session_id: sessionId,
            kind: 'plan',
            title: isZh ? `${agent} 已更新任务计划` : `${agent} updated task plan`,
            body: isZh
              ? `正在 ${workerName} 上处理“${prompt.slice(0, 80)}”。`
              : `Working on "${prompt.slice(0, 80)}" in ${workerName}.`,
            plan_steps: [
              { label: tx('Sync mounted project repositories', '同步项目挂载的代码仓库'), status: 'done' },
              {
                label: isZh
                  ? `执行任务：“${prompt.slice(0, 60)}”`
                  : `Execute task: "${prompt.slice(0, 60)}"`,
                status: 'active',
              },
              { label: tx('Verify checks & save checkpoint', '验证检查项并保存检查点'), status: 'pending' },
            ],
          },
          ...prev,
        ]);
      }, 350);
    }
  };

  const handleOpenDesktop = async (worker: WorkerRecord) => {
    if (apiClient) {
      try {
        const ticket = await apiClient.requestDesktopSession(worker.worker_id);
        setDcvState({ worker, ticket });
        return;
      } catch (err: unknown) {
        notify(err instanceof Error ? err.message : tx('Failed to open remote desktop', '打开远程桌面失败'));
        return;
      }
    }

    const demoExpires = new Date(Date.now() + 30 * 60 * 1000).toISOString();
    const demoUrl = `https://api.exorig.dev/dcv/demo-${worker.worker_id}/`;
    const demoTicket: DisplayStreamTicket = {
      worker_id: worker.worker_id,
      machine_id: worker.machine_id ?? worker.worker_id,
      stream_url: demoUrl,
      url: demoUrl,
      username: 'Administrator',
      password: 'ExoRig-Demo-Session!',
      protocol: 'remote-desktop',
      expires_at: demoExpires,
      max_bitrate_kbps: 12000,
      session_mode: worker.spec.display,
    };
    setDcvState({ worker, ticket: demoTicket });
  };

  const handleSnapshotAndSwitch = (
    workerId: string,
    nextAgent: AgentType,
    options?: { model?: string; effort?: string },
  ) => {
    const existing = workers.find((w) => w.worker_id === workerId);
    if (!existing) return;

    setWorkers((prev) =>
      prev.map((w) =>
        w.worker_id === workerId
          ? {
              ...w,
              state: 'snapshotting',
              current_task: isZh
                ? `正在保存快照并切换至 ${nextAgent}...`
                : `Saving snapshot & switching to ${nextAgent}...`,
            }
          : w,
      ),
    );

    if (apiClient) {
      void apiClient
        .snapshotAndSwitchAgent(workerId, nextAgent, options)
        .then((updated) => {
          setWorkers((prev) => prev.map((w) => (w.worker_id === workerId ? updated : w)));
          notify(isZh ? `已将 ${existing.name} 切换至 ${nextAgent}。` : `Switched ${existing.name} to ${nextAgent}.`);
        })
        .catch((err: unknown) => {
          notify(err instanceof Error ? err.message : tx('Failed to switch agent', '切换智能体失败'));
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
                ...(options?.model !== undefined ? { model: options.model || undefined } : {}),
                ...(options?.effort !== undefined ? { effort: options.effort || undefined } : {}),
                state: 'running',
                gpu_paused: false,
                desktop_available: w.spec.display === 'virtual-gui',
                snapshot_seq: w.snapshot_seq + 1,
                current_task: isZh
                  ? `已从快照 #${w.snapshot_seq + 1} 恢复至 ${nextAgent}`
                  : `Resumed on ${nextAgent} from snapshot #${w.snapshot_seq + 1}`,
              }
            : w,
        ),
      );
      notify(
        isZh
          ? `已为 ${existing.name} 保存快照并切换至 ${nextAgent}。`
          : `Snapshotted ${existing.name} and switched to ${nextAgent}.`,
      );
    }, 600);
  };

  const handleQueueWorkerPrompt = async (workerId: string, prompt: string) => {
    const trimmed = prompt.trim();
    if (!trimmed) return;
    if (apiClient) {
      const res = await apiClient.queueWorkerPrompts(workerId, [trimmed]);
      setWorkers((prev) =>
        prev.map((w) => (w.worker_id === workerId ? { ...w, prompt_queue: res.queue } : w)),
      );
      notify(
        isZh
          ? `已在 ${workerId} 加入指令队列（待执行 ${res.queue.length} 条）。`
          : `Queued prompt on ${workerId} (${res.queue.length} pending).`,
      );
      return;
    }
    setWorkers((prev) =>
      prev.map((w) =>
        w.worker_id === workerId
          ? {
              ...w,
              prompt_queue: [
                ...(w.prompt_queue ?? []),
                {
                  id: `q-${Date.now()}`,
                  prompt: trimmed,
                  queued_at: new Date().toISOString(),
                },
              ],
            }
          : w,
      ),
    );
    notify(isZh ? `已在 ${workerId} 加入指令队列。` : `Queued prompt on ${workerId}.`);
  };

  const handleClearWorkerQueue = async (workerId: string) => {
    if (apiClient) {
      const res = await apiClient.clearWorkerQueue(workerId);
      setWorkers((prev) =>
        prev.map((w) => (w.worker_id === workerId ? { ...w, prompt_queue: res.queue } : w)),
      );
      notify(isZh ? `已清空 ${workerId} 的指令队列。` : `Cleared prompt queue on ${workerId}.`);
      return;
    }
    setWorkers((prev) =>
      prev.map((w) => (w.worker_id === workerId ? { ...w, prompt_queue: [] } : w)),
    );
    notify(isZh ? `已清空 ${workerId} 的指令队列。` : `Cleared prompt queue on ${workerId}.`);
  };

  const handlePushWorker = async (
    workerId: string,
    opts?: { committed_only?: boolean; create_pr?: boolean; include_dirty?: boolean; dry_run?: boolean },
  ): Promise<PushWorkerResult> => {
    const pushOpts = {
      committed_only: opts?.include_dirty ? false : (opts?.committed_only ?? true),
      create_pr: Boolean(opts?.create_pr),
      ...(opts?.include_dirty !== undefined ? { include_dirty: opts.include_dirty } : {}),
      ...(opts?.dry_run !== undefined ? { dry_run: opts.dry_run } : {}),
    };
    if (apiClient) {
      const res = await apiClient.pushWorker(workerId, pushOpts);
      if (res.status === 'no_changes') {
        notify(
          isZh
            ? `机器 ${workerId} 没有可推送的已提交改动。`
            : `Worker ${workerId} has no committed changes to push.`,
        );
      } else {
        notify(
          res.pr_url
            ? isZh
              ? `已推送 ${res.branch ?? '分支'} 并创建 PR #${res.pr_number ?? ''}。`
              : `Pushed ${res.branch ?? 'branch'} and opened PR #${res.pr_number ?? ''}.`
            : isZh
              ? `已推送 ${res.branch ?? '分支'} (${res.commit_sha?.slice(0, 7) ?? 'ok'})。`
              : `Pushed ${res.branch ?? 'branch'} (${res.commit_sha?.slice(0, 7) ?? 'ok'}).`,
        );
      }
      return res;
    }

    const demoBranch = `exorig/${workerId}`;
    const demoResult: PushWorkerResult = {
      status: 'pushed',
      branch: demoBranch,
      target_branch: demoBranch,
      commit_sha: 'a1b2c3d',
      files_changed: 3,
      commits_to_push: 1,
      uncommitted_files_count: 0,
      create_pr: pushOpts.create_pr,
      ...(pushOpts.create_pr
        ? { pr_url: 'https://github.com/org/repo/pull/101', pr_number: 101 }
        : {}),
    };
    notify(
      pushOpts.create_pr
        ? isZh
          ? `已推送 ${demoBranch} 并创建 PR #101。`
          : `Pushed ${demoBranch} and opened PR #101.`
        : isZh
          ? `已将已提交改动推送至 ${demoBranch}。`
          : `Pushed committed changes to ${demoBranch}.`,
    );
    return demoResult;
  };

  const handleFetchWorkerLogs = async (
    workerId: string,
    since: number,
    tail = 200,
  ): Promise<WorkerLogsResponse> => {
    if (apiClient) {
      return apiClient.getWorkerLogs(workerId, since, tail);
    }
    const existing = workers.find((w) => w.worker_id === workerId);
    const entries =
      since === 0
        ? [
            {
              seq: 1,
              timestamp: nowTimeLabel(),
              source: 'hub',
              level: 'info',
              message: `Worker ${workerId} state=${existing?.state ?? 'running'} snapshot=#${existing?.snapshot_seq ?? 0}`,
            },
          ]
        : [];
    return {
      worker_id: workerId,
      state: existing?.state ?? 'running',
      running: existing?.state === 'running',
      snapshot_seq: existing?.snapshot_seq ?? 0,
      last_snapshot_error: existing?.last_snapshot_error,
      next_since: Math.max(since, 1),
      entries,
    };
  };

  const handleStopWorker = (workerId: string) => {
    if (apiClient) {
      void apiClient
        .stopWorker(workerId)
        .then((stopped) => {
          setWorkers((prev) => prev.map((w) => (w.worker_id === workerId ? stopped : w)));
          setBudget((prev) => ({
            ...prev,
            running_machines: Math.max(0, prev.running_machines - 1),
          }));
          if (stopped.last_snapshot_error) {
            notify(
              isZh
                ? `已停止 ${workerId}（警告：快照失败 — ${stopped.last_snapshot_error}）`
                : `Stopped ${workerId} (WARNING: snapshot failed — ${stopped.last_snapshot_error})`,
            );
          } else {
            notify(
              isZh
                ? `已停止 ${workerId}（快照 #${stopped.snapshot_seq}）。`
                : `Stopped ${workerId} (snapshot #${stopped.snapshot_seq}).`,
            );
          }
        })
        .catch((err: unknown) => {
          notify(
            err instanceof Error
              ? err.message
              : isZh
                ? `停止 ${workerId} 失败`
                : `Failed to stop ${workerId}`,
          );
        });
      return;
    }

    setWorkers((prev) =>
      prev.map((w) =>
        w.worker_id === workerId
          ? {
              ...w,
              state: 'stopped',
              gpu_paused: true,
              desktop_available: false,
              hourly_rate_usd: 0,
              current_task: tx('Stopped cleanly after state snapshot', '状态快照保存后已安全停止'),
            }
          : w,
      ),
    );
    setBudget((prev) => ({
      ...prev,
      running_machines: Math.max(0, prev.running_machines - 1),
    }));
    notify(isZh ? `已停止 ${workerId}。` : `Stopped ${workerId}.`);
  };

  const handleResumeWorker = (workerId: string) => {
    const existing = workers.find((w) => w.worker_id === workerId);
    if (apiClient && existing) {
      void apiClient
        .snapshotAndSwitchAgent(workerId, existing.agent)
        .then((updated) => {
          setWorkers((prev) => prev.map((w) => (w.worker_id === workerId ? updated : w)));
          notify(
            updated.state === 'booting'
              ? isZh
                ? `正在从快照恢复 ${existing.name}...`
                : `Resuming ${existing.name} from snapshot...`
              : isZh
                ? `已恢复 ${existing.name}。`
                : `Resumed ${existing.name}.`,
          );
        })
        .catch((err: unknown) =>
          notify(err instanceof Error ? err.message : tx('Resume failed', '恢复失败')),
        );
      return;
    }

    setWorkers((prev) =>
      prev.map((w) =>
        w.worker_id === workerId
          ? {
              ...w,
              state: 'running',
              gpu_paused: false,
              desktop_available: w.spec.display === 'virtual-gui',
              hourly_rate_usd: w.spec.display === 'virtual-gui' ? 1.35 : w.spec.compute === 'gpu-l4' ? 0.98 : 0.18,
              current_task: isZh
                ? `已从快照 #${w.snapshot_seq} 恢复`
                : `Restored from snapshot #${w.snapshot_seq}`,
            }
          : w,
      ),
    );
    setBudget((prev) => ({
      ...prev,
      running_machines: Math.min(prev.max_concurrent_machines, prev.running_machines + 1),
    }));
    notify(isZh ? `已恢复 ${workerId}。` : `Resumed ${workerId}.`);
  };

  const handleDeleteWorker = async (workerId: string, opts?: { force?: boolean }) => {
    if (apiClient) {
      try {
        const res = await apiClient.deleteWorker(workerId, opts);
        setWorkers((prev) => prev.filter((w) => w.worker_id !== workerId));
        notify(
          res.cleanup_verified
            ? isZh
              ? `已删除机器 ${workerId}（实例已销毁，磁盘卷已确认清理）。`
              : `Deleted worker ${workerId} (instance terminated, volumes verified removed).`
            : isZh
              ? `已删除机器 ${workerId}。`
              : `Deleted worker ${workerId}.`,
        );
      } catch (err: unknown) {
        if (err instanceof ApiError && err.status === 409 && err.code === 'unpushed_commits_present') {
          throw err;
        }
        notify(
          err instanceof Error
            ? err.message
            : isZh
              ? `删除 ${workerId} 失败`
              : `Failed to delete ${workerId}`,
        );
      }
      return;
    }
    setWorkers((prev) => prev.filter((w) => w.worker_id !== workerId));
    notify(isZh ? `已删除机器 ${workerId}。` : `Deleted worker ${workerId}.`);
  };

  const handleQuickWorkerPrompt = async (workerId: string, prompt: string) => {
    const trimmed = prompt.trim();
    if (!trimmed) return;
    const target = workers.find((w) => w.worker_id === workerId);
    const agent = target?.agent ?? selectedAgent;
    const workerName = target?.name ?? workerId;
    const sessionId = target?.session_id ?? `sess-${workerId}`;

    if (apiClient) {
      await apiClient.sendPrompt(workerId, agent, trimmed);
    }
    setEvents((prev) => [
      ...prev,
      {
        id: `evt-prompt-${Date.now()}`,
        project_id: activeProject?.project_id,
        worker_id: workerId,
        worker_name: workerName,
        session_id: sessionId,
        timestamp: nowTimeLabel(),
        agent,
        kind: 'message',
        title: isZh ? `后续指令 -> ${workerName}` : `Follow-up prompt -> ${workerName}`,
        body: trimmed,
      },
    ]);
    notify(isZh ? `已向 ${workerName} 派发后续指令。` : `Dispatched follow-up prompt to ${workerName}.`);
  };

  const handleListWorkerArtifacts = async (workerId: string): Promise<ListWorkerArtifactsResponse> => {
    if (apiClient) {
      return apiClient.listWorkerArtifacts(workerId);
    }
    return {
      worker_id: workerId,
      artifacts: [],
    };
  };

  const handlePullWorkerArtifact = async (
    workerId: string,
    path: string,
    filename?: string,
  ): Promise<PullWorkerArtifactResponse> => {
    if (apiClient) {
      const pulled = await apiClient.pullWorkerArtifact(workerId, path, filename);
      notify(
        isZh
          ? `已从 ${workerId} 拉取产物 ${pulled.filename}。`
          : `Pulled artifact ${pulled.filename} from ${workerId}.`,
      );
      return pulled;
    }
    const base = filename?.trim() || path.split('/').pop() || 'artifact.bin';
    const pulled: PullWorkerArtifactResponse = {
      worker_id: workerId,
      key: `demo/${workerId}/${base}`,
      filename: base,
      size_bytes: 1024,
      content_type: base.endsWith('.png') ? 'image/png' : 'application/octet-stream',
      preview_url: `https://example.invalid/demo/${workerId}/${encodeURIComponent(base)}`,
    };
    notify(
      isZh
        ? `已从 ${workerId} 拉取产物 ${pulled.filename}。`
        : `Pulled artifact ${pulled.filename} from ${workerId}.`,
    );
    return pulled;
  };

  const handlePullWorkerArtifactsDir = async (
    workerId: string,
    dir: string,
    options?: { extensions?: string[]; max_files?: number },
  ): Promise<PullWorkerArtifactsDirResponse> => {
    if (apiClient) {
      const pulled = await apiClient.pullWorkerArtifactsDir(workerId, {
        dir,
        extensions: options?.extensions,
        max_files: options?.max_files,
      });
      notify(
        isZh
          ? `已从 ${workerId} 的 ${pulled.dir} 拉取 ${pulled.uploaded.length} 个产物。`
          : `Pulled ${pulled.uploaded.length} artifact(s) from ${pulled.dir} on ${workerId}.`,
      );
      return pulled;
    }
    const pulled: PullWorkerArtifactsDirResponse = {
      worker_id: workerId,
      dir,
      uploaded: [],
      errors: [],
    };
    notify(isZh ? `已从 ${workerId} 拉取目录 ${dir}。` : `Pulled folder ${dir} from ${workerId}.`);
    return pulled;
  };

  const handleSyncWorker = async (
    workerId: string,
    mode: SyncWorkerMode = 'fetch',
  ): Promise<SyncWorkerResult> => {
    if (apiClient) {
      const synced = await apiClient.syncWorker(workerId, { mode });
      notify(
        synced.conflict
          ? isZh
            ? `${workerId} 同步冲突：${synced.message ?? '工作树存在冲突'}`
            : `Sync conflict on ${workerId}: ${synced.message ?? 'working tree conflict'}`
          : isZh
            ? `已在 ${workerId} 完成同步（${synced.mode ?? mode}）。`
            : `Synced (${synced.mode ?? mode}) on ${workerId}.`,
      );
      return synced;
    }
    const simulated: SyncWorkerResult = {
      ok: true,
      worker_id: workerId,
      status: 'synced',
      mode,
      branch: 'main',
      merged: mode === 'merge',
      rebased: mode === 'rebase',
      message: mode === 'merge' ? 'Merged latest origin/main' : 'Fetched latest origin/main',
    };
    notify(isZh ? `已在 ${workerId} 完成同步（${mode}）。` : `Synced (${mode}) on ${workerId}.`);
    return simulated;
  };

  const handleInterruptWorker = async (workerId: string): Promise<InterruptWorkerResponse> => {
    if (apiClient) {
      const res = await apiClient.interruptWorker(workerId);
      setWorkers((prev) =>
        prev.map((w) =>
          w.worker_id === workerId
            ? { ...w, active_turn: res.active_turn, active_prompt: res.active_turn ? w.active_prompt : null }
            : w,
        ),
      );
      notify(
        res.interrupted
          ? isZh
            ? `已中断 ${workerId} 上的运行轮次。`
            : `Interrupted active turn on ${workerId}.`
          : isZh
            ? `${workerId} 当前没有正在运行的轮次。`
            : `No active turn running on ${workerId}.`,
      );
      return res;
    }
    setWorkers((prev) =>
      prev.map((w) =>
        w.worker_id === workerId ? { ...w, active_turn: false, active_prompt: null } : w,
      ),
    );
    notify(isZh ? `已中断 ${workerId} 上的运行轮次。` : `Interrupted active turn on ${workerId}.`);
    return { worker_id: workerId, interrupted: true, active_turn: false, queue_depth: 0 };
  };

  const handleSteerWorker = async (workerId: string, prompt: string): Promise<SteerWorkerResponse> => {
    const trimmed = prompt.trim();
    if (apiClient) {
      const res = await apiClient.steerWorker(workerId, trimmed);
      notify(isZh ? `已引导 ${workerId} 转向新任务。` : `Steered ${workerId} onto new direction.`);
      return res;
    }
    setWorkers((prev) =>
      prev.map((w) =>
        w.worker_id === workerId
          ? {
              ...w,
              active_turn: true,
              active_prompt: { prompt: trimmed, preview: trimmed, elapsed_sec: 0 },
              current_task: trimmed,
            }
          : w,
      ),
    );
    notify(isZh ? `已引导 ${workerId} 转向新任务。` : `Steered ${workerId} onto new direction.`);
    return { worker_id: workerId, steered: true, interrupted: true };
  };

  const handleExtendWorkerTtl = async (workerId: string, addMinutes: number): Promise<void> => {
    if (apiClient) {
      const res = await apiClient.extendWorkerTtl(workerId, { add_minutes: addMinutes });
      setWorkers((prev) =>
        prev.map((w) =>
          w.worker_id === workerId
            ? res.worker ?? {
                ...w,
                deadline_at: res.deadline_at ?? w.deadline_at,
                ttl_warning_sent_at: res.warning_sent ? w.ttl_warning_sent_at : undefined,
              }
            : w,
        ),
      );
      notify(
        isZh
          ? `已将 ${workerId} 的到期时间延长 +${addMinutes} 分钟。`
          : `Extended ${workerId} deadline (+${addMinutes}m).`,
      );
      return;
    }
    setWorkers((prev) =>
      prev.map((w) => {
        if (w.worker_id !== workerId) return w;
        const baseMs = w.deadline_at ? Date.parse(w.deadline_at) : Date.now();
        const nextIso = new Date((Number.isFinite(baseMs) ? baseMs : Date.now()) + addMinutes * 60_000).toISOString();
        return { ...w, deadline_at: nextIso, ttl_warning_sent_at: undefined };
      }),
    );
    notify(
      isZh
        ? `已将 ${workerId} 的到期时间延长 +${addMinutes} 分钟。`
        : `Extended ${workerId} deadline (+${addMinutes}m).`,
    );
  };

  const handleEmergencyStopAll = () => {
    setWorkers((prev) =>
      prev.map((w) => ({
        ...w,
        state: 'stopped',
        gpu_paused: true,
        desktop_available: false,
        hourly_rate_usd: 0,
        current_task: tx('Stopped via Stop All · State saved safely', '已全部紧急停止 · 状态已安全保存'),
      })),
    );
    setBudget((prev) => ({ ...prev, running_machines: 0 }));
    if (apiClient) void apiClient.emergencyStopAll();
    notify(tx('All running machines stopped ($0.00/h compute).', '已停止所有运行中的机器（当前算力费率 $0.00/h）。'));
  };

  const handleSpawnWorker = async (input: SpawnWorkerInput) => {
    if (apiClient) {
      try {
        const created = await apiClient.spawnWorker(input);
        setWorkers((prev) => [created, ...prev]);
        setBudget((prev) => ({ ...prev, running_machines: prev.running_machines + 1 }));
        notify(isZh ? `已启动 ${created.name}。` : `Launched ${created.name}.`);
      } catch (err: unknown) {
        notify(err instanceof Error ? err.message : tx('Failed to launch cloud agent', '启动云端智能体失败'));
      }
      return;
    }

    const rateMap = {
      'cpu-small': 0.18,
      'cpu-large': 0.71,
      'gpu-l4': input.display === 'virtual-gui' ? 1.35 : 0.98,
      'gpu-a10g': 1.55,
    };
    const instanceMap = {
      'cpu-small': 'c7i.xlarge',
      'cpu-large': 'c7i.4xlarge',
      'gpu-l4': 'g6.2xlarge',
      'gpu-a10g': 'g5.2xlarge',
    };
    const providerMap: Record<AgentType, CredentialProvider> = {
      'claude-code': 'anthropic',
      codex: 'openai',
      antigravity: 'google',
    };
    const matchingCreds = credentials.filter((c) => c.provider === providerMap[input.agent]);
    const pickedCred =
      input.credential_id && input.credential_id !== 'auto'
        ? matchingCreds.find((c) => c.credential_id === input.credential_id)
        : [...matchingCreds].sort((a, b) => {
            const diff = (a.active_workers ?? 0) - (b.active_workers ?? 0);
            if (diff !== 0) return diff;
            return Number(b.is_default) - Number(a.is_default);
          })[0];

    const resolvedProvider: WorkerRecord['actual_provider'] =
      input.provider === 'modal'
        ? 'modal'
        : input.provider === 'aws-ec2'
          ? 'aws-ec2'
          : input.os === 'windows' && input.display === 'virtual-gui'
            ? 'aws-ec2'
            : 'modal';
    const resolvedReason =
      input.provider === 'auto'
        ? resolvedProvider === 'aws-ec2'
          ? 'windows_virtual_gui_requires_aws_ec2'
          : 'auto_routed_to_modal_capacity'
        : `explicit_provider_${input.provider}`;

    const created: WorkerRecord = {
      worker_id: `wrk-${Math.floor(100 + Math.random() * 899)}`,
      project_id: input.project_id ?? activeProject?.project_id,
      name: input.name,
      tenant_id: tenantId || 'tenant-alpha',
      agent: input.agent,
      credential_id: pickedCred?.credential_id,
      credential_label: pickedCred?.label,
      actual_provider: resolvedProvider,
      routing_reason: resolvedReason,
      state: 'running',
      machine_id: `i-0${Math.random().toString(16).slice(2, 12)}`,
      instance_type: instanceMap[input.compute],
      hourly_rate_usd: rateMap[input.compute],
      spec: {
        os: input.os,
        compute: input.compute,
        display: input.display,
        scratch_nvme: input.scratch_nvme,
        pricing: input.pricing,
        image_id: input.image_id?.trim() || '',
        vcpu: input.vcpu,
        memory_gb: input.memory_gb,
        ttl_idle_minutes: input.ttl_idle_minutes,
        ttl_max_minutes: input.ttl_max_minutes,
      },
      session_id: `ses_${Math.random().toString(16).slice(2, 7)}`,
      load_session_supported: true,
      snapshot_seq: 1,
      current_task: tx('Workspace ready for instructions', '工作区已就绪，等待指令'),
      uptime_minutes: 1,
      gpu_paused: false,
      desktop_available: input.display === 'virtual-gui',
      region: 'us-east-2',
    };

    setWorkers((prev) => [created, ...prev]);
    setBudget((prev) => ({
      ...prev,
      running_machines: Math.min(prev.max_concurrent_machines, prev.running_machines + 1),
    }));
    notify(isZh ? `已启动 ${created.name}（${input.preset}）。` : `Launched ${created.name} (${input.preset}).`);
  };

  const handleResolveApproval = (requestId: string, decision: 'approved' | 'rejected') => {
    const target = approvals.find((a) => a.request_id === requestId);
    setApprovals((prev) =>
      prev.map((a) =>
        a.request_id === requestId
          ? {
              ...a,
              status: decision,
              decision_note: `${decision} at ${nowTimeLabel()} UTC`,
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
                desktop_available: w.spec.display === 'virtual-gui',
                current_task: tx('Approved · Resuming work', '已批准 · 正在恢复执行'),
              }
            : w,
        ),
      );
    }
    if (apiClient && target) {
      void apiClient.resolveApproval(target.worker_id, requestId, decision);
    }
    notify(
      isZh
        ? decision === 'approved'
          ? '审批请求已批准。'
          : '审批请求已拒绝。'
        : `Request ${decision}.`,
    );
  };

  const handleCreateProjectCheckpoint = async (
    input: CreateProjectCheckpointInput,
  ): Promise<{ checkpoint: ProjectCheckpointRecord; policy?: CheckpointCadencePolicy }> => {
    const pid = activeProject?.project_id || 'prj-default';
    if (apiClient && activeProject) {
      const res = await apiClient.createProjectCheckpoint(activeProject.project_id, input);
      setCheckpoints((prev) => [
        res.checkpoint,
        ...prev.filter((c) => c.checkpoint_id !== res.checkpoint.checkpoint_id),
      ]);
      if (res.policy) setCheckpointPolicy(res.policy);
      setCheckpointHoursSinceLast(0);
      setCheckpointMilestoneDue(false);
      const minH = res.policy?.min_interval_hours ?? checkpointPolicy.min_interval_hours;
      setCheckpointNextAllowedAt(new Date(Date.now() + minH * 3600 * 1000).toISOString());
      notify(
        isZh
          ? `已记录里程碑「${res.checkpoint.title}」。`
          : `Recorded milestone "${res.checkpoint.title}".`,
      );
      return res;
    }

    // Demo / local fallback with cadence enforcement
    if (
      !input.force &&
      checkpointHoursSinceLast !== null &&
      checkpointHoursSinceLast < checkpointPolicy.min_interval_hours
    ) {
      const remaining = Math.max(0.1, checkpointPolicy.min_interval_hours - checkpointHoursSinceLast);
      throw new ApiError(409, 'Milestone cooldown active', {
        code: 'milestone_too_soon',
        details: {
          error: 'milestone_too_soon',
          message: isZh
            ? `距上次里程碑不足 ${checkpointPolicy.min_interval_hours} 小时，还需等待 ${remaining.toFixed(1)} 小时。`
            : `Only ${checkpointHoursSinceLast.toFixed(1)}h elapsed; wait ${remaining.toFixed(1)}h or force-create as owner.`,
          min_interval_hours: checkpointPolicy.min_interval_hours,
          remaining_hours: remaining,
          next_allowed_at: new Date(Date.now() + remaining * 3600 * 1000).toISOString(),
        },
      });
    }

    const demoRecord: ProjectCheckpointRecord = {
      checkpoint_id: `cp-${Math.random().toString(36).slice(2, 10)}`,
      project_id: pid,
      title: input.title,
      explanation_md: input.explanation_md,
      author_role: 'owner',
      author_label: session.user.name || tx('Owner', '项目负责人'),
      created_at: new Date().toISOString(),
      window_hours: checkpointHoursSinceLast ?? undefined,
      branch: input.branch,
      commit_shas: input.commit_shas,
      task_ids: input.task_ids,
      spend_usd: input.spend_usd,
      forced: Boolean(input.force),
      artifacts: (input.artifacts ?? []).map((a) => ({
        key: a.key,
        filename: a.filename || a.key.split('/').pop() || 'artifact',
        content_type: a.content_type || 'application/octet-stream',
        size_bytes: a.size_bytes,
        worker_id: a.worker_id,
        caption: a.caption,
      })),
    };
    setCheckpoints((prev) => [demoRecord, ...prev]);
    setCheckpointHoursSinceLast(0);
    setCheckpointMilestoneDue(false);
    setCheckpointNextAllowedAt(
      new Date(Date.now() + checkpointPolicy.min_interval_hours * 3600 * 1000).toISOString(),
    );
    notify(
      isZh
        ? `已记录里程碑「${demoRecord.title}」（演示）。`
        : `Recorded milestone "${demoRecord.title}" (demo).`,
    );
    return { checkpoint: demoRecord, policy: checkpointPolicy };
  };

  const handlePresignAndUploadCheckpointArtifact = async (
    file: File,
  ): Promise<CheckpointArtifactInput & { preview_url?: string }> => {
    const contentType = file.type || 'application/octet-stream';
    if (apiClient && activeProject) {
      const presigned = await apiClient.presignCheckpointArtifact(activeProject.project_id, {
        filename: file.name,
        content_type: contentType,
      });
      await apiClient.uploadCheckpointArtifactToS3(
        presigned.upload_url,
        file,
        presigned.content_type || contentType,
      );
      return {
        key: presigned.key,
        filename: presigned.filename || file.name,
        content_type: presigned.content_type || contentType,
        size_bytes: file.size,
        preview_url: typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
          ? URL.createObjectURL(file)
          : undefined,
      };
    }

    return {
      key: `demo/checkpoints/${Date.now()}-${file.name}`,
      filename: file.name,
      content_type: contentType,
      size_bytes: file.size,
      preview_url:
        typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
          ? URL.createObjectURL(file)
          : undefined,
    };
  };

  const handleAttachCheckpointArtifacts = async (
    cpId: string,
    artifacts: CheckpointArtifactInput[],
  ): Promise<ProjectCheckpointRecord> => {
    if (apiClient && activeProject) {
      const res = await apiClient.attachCheckpointArtifacts(
        activeProject.project_id,
        cpId,
        artifacts,
      );
      setCheckpoints((prev) =>
        prev.map((c) => (c.checkpoint_id === cpId ? res.checkpoint : c)),
      );
      notify(
        isZh
          ? `已追加 ${artifacts.length} 个里程碑产物。`
          : `Attached ${artifacts.length} artifact(s) to milestone.`,
      );
      return res.checkpoint;
    }

    let updated: ProjectCheckpointRecord | null = null;
    setCheckpoints((prev) =>
      prev.map((c) => {
        if (c.checkpoint_id !== cpId) return c;
        const merged = [
          ...c.artifacts,
          ...artifacts.map((a) => ({
            key: a.key,
            filename: a.filename || a.key.split('/').pop() || 'artifact',
            content_type: a.content_type || 'application/octet-stream',
            size_bytes: a.size_bytes,
            worker_id: a.worker_id,
            caption: a.caption,
          })),
        ];
        updated = { ...c, artifacts: merged };
        return updated;
      }),
    );
    notify(
      isZh
        ? `已追加 ${artifacts.length} 个产物（演示）。`
        : `Attached ${artifacts.length} artifact(s) (demo).`,
    );
    return (
      updated ??
      checkpoints.find((c) => c.checkpoint_id === cpId) ?? {
        checkpoint_id: cpId,
        project_id: activeProject?.project_id || 'prj-default',
        title: '',
        explanation_md: '',
        created_at: new Date().toISOString(),
        artifacts: [],
      }
    );
  };

  const handleUpdateCheckpointPolicy = async (patch: {
    min_interval_hours?: number;
    target_interval_hours?: number;
  }): Promise<CheckpointCadencePolicy> => {
    if (apiClient && activeProject) {
      const res = await apiClient.updateCheckpointPolicy(activeProject.project_id, patch);
      setCheckpointPolicy(res.policy);
      if (checkpointHoursSinceLast !== null) {
        setCheckpointMilestoneDue(checkpointHoursSinceLast >= res.policy.target_interval_hours);
      }
      notify(
        isZh
          ? `里程碑节奏已更新：最小 ${res.policy.min_interval_hours}h · 目标 ${res.policy.target_interval_hours}h。`
          : `Updated cadence policy: Min ${res.policy.min_interval_hours}h · Target ${res.policy.target_interval_hours}h.`,
      );
      return res.policy;
    }

    const nextPolicy: CheckpointCadencePolicy = {
      min_interval_hours: patch.min_interval_hours ?? checkpointPolicy.min_interval_hours,
      target_interval_hours: patch.target_interval_hours ?? checkpointPolicy.target_interval_hours,
      updated_at: new Date().toISOString(),
    };
    setCheckpointPolicy(nextPolicy);
    if (checkpointHoursSinceLast !== null) {
      setCheckpointMilestoneDue(checkpointHoursSinceLast >= nextPolicy.target_interval_hours);
    }
    notify(
      isZh
        ? `里程碑节奏已更新（演示）：最小 ${nextPolicy.min_interval_hours}h · 目标 ${nextPolicy.target_interval_hours}h。`
        : `Updated cadence policy (demo): Min ${nextPolicy.min_interval_hours}h · Target ${nextPolicy.target_interval_hours}h.`,
    );
    return nextPolicy;
  };

  const handlePromoteCheckpointToShowcase = async (
    cpId: string,
  ): Promise<PromoteCheckpointShowcaseResponse> => {
    if (apiClient && activeProject) {
      const res = await apiClient.promoteCheckpointToShowcase(activeProject.project_id, cpId);
      setCheckpoints((prev) =>
        prev.map((c) => (c.checkpoint_id === cpId ? res.checkpoint : c)),
      );
      notify(
        isZh
          ? `已转存为展示页草稿（含 ${res.staged_media_count} 个媒体文件）。`
          : `Promoted milestone to Showcase draft (${res.staged_media_count} media staged).`,
      );
      return res;
    }

    const target = checkpoints.find((c) => c.checkpoint_id === cpId);
    const postId = `post-${Math.random().toString(36).slice(2, 8)}`;
    const updated: ProjectCheckpointRecord = target
      ? {
          ...target,
          promoted_showcase_post_id: postId,
          promoted_at: new Date().toISOString(),
        }
      : {
          checkpoint_id: cpId,
          project_id: activeProject?.project_id || 'prj-default',
          title: 'Milestone',
          explanation_md: '',
          created_at: new Date().toISOString(),
          artifacts: [],
          promoted_showcase_post_id: postId,
          promoted_at: new Date().toISOString(),
        };
    setCheckpoints((prev) => prev.map((c) => (c.checkpoint_id === cpId ? updated : c)));
    const stagedMediaCount = updated.artifacts.length;
    notify(
      isZh
        ? `已转存为展示页草稿（演示，${stagedMediaCount} 个媒体文件）。`
        : `Promoted to Showcase draft (demo, ${stagedMediaCount} media staged).`,
    );
    return {
      checkpoint: updated,
      post: {
        post_id: postId,
        slug: cpId,
        title: updated.title,
        body_markdown: updated.explanation_md,
        status: 'draft',
        tags: ['milestone'],
      },
      staged_media_count: stagedMediaCount,
    };
  };

  const handleDeleteProjectCheckpoint = async (cpId: string): Promise<void> => {
    if (apiClient && activeProject) {
      await apiClient.deleteProjectCheckpoint(activeProject.project_id, cpId);
      setCheckpoints((prev) => prev.filter((c) => c.checkpoint_id !== cpId));
      void refreshProjectCheckpoints();
      notify(tx('Deleted milestone checkpoint.', '已删除该里程碑检查点。'));
      return;
    }
    setCheckpoints((prev) => prev.filter((c) => c.checkpoint_id !== cpId));
    notify(tx('Deleted milestone checkpoint (demo).', '已删除该里程碑检查点（演示）。'));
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
          desktop_available: false,
          hourly_rate_usd: 0,
          current_task: tx('Auto-stopped at 100% monthly budget cap', '达到 100% 月度预算上限已自动停机'),
        })),
      );
    }
  };

  type SidebarNavGroup = 'WORKSPACE' | 'INFRASTRUCTURE' | 'ACCOUNT';

  type SidebarNavItem = {
    id: ConsoleTab | 'docs';
    group: SidebarNavGroup;
    label: string;
    icon: React.ReactNode;
    badge?: number;
  };

  const navGroupLabels: Record<SidebarNavGroup, string> = {
    WORKSPACE: tx('WORKSPACE', '工作区'),
    INFRASTRUCTURE: tx('INFRASTRUCTURE', '基础设施'),
    ACCOUNT: tx('ACCOUNT', '账户'),
  };

  const navItems: SidebarNavItem[] = [
    {
      id: 'studio',
      group: 'WORKSPACE',
      label: tx('Studio', '工作室'),
      icon: <Sparkles className="w-4 h-4" />,
      badge: projectApprovals.filter((a) => a.status === 'pending').length || undefined,
    },
    {
      id: 'board',
      group: 'WORKSPACE',
      label: tx('Board', '任务看板'),
      icon: <ClipboardList className="w-4 h-4" />,
    },
    {
      id: 'assets',
      group: 'WORKSPACE',
      label: tx('Assets', '素材库'),
      icon: <Layers className="w-4 h-4" />,
    },
    {
      id: 'showcase',
      group: 'WORKSPACE',
      label: tx('Showcase', '公开展示'),
      icon: <Globe className="w-4 h-4" />,
    },
    {
      id: 'repos',
      group: 'INFRASTRUCTURE',
      label: tx('Repos', '代码仓库'),
      icon: <FolderGit2 className="w-4 h-4" />,
      badge: activeProject?.repos.length || undefined,
    },
    {
      id: 'connectors',
      group: 'INFRASTRUCTURE',
      label: tx('Tools / Connectors', '工具代理'),
      icon: <Wrench className="w-4 h-4" />,
    },
    {
      id: 'checkpoints',
      group: 'INFRASTRUCTURE',
      label: tx('Checkpoints', '里程碑'),
      icon: <Layers className="w-4 h-4" />,
      badge: projectCheckpoints.length || undefined,
    },
    {
      id: 'settings',
      group: 'ACCOUNT',
      label: tx('Billing & Settings', '预算与设置'),
      icon: <Sliders className="w-4 h-4" />,
    },
    {
      id: 'docs',
      group: 'ACCOUNT',
      label: tx('Docs & CLI', '文档与 CLI'),
      icon: <BookOpen className="w-4 h-4" />,
    },
  ];

  const navGroups: SidebarNavGroup[] = ['WORKSPACE', 'INFRASTRUCTURE', 'ACCOUNT'];

  const budgetPct = Math.min(100, (budget.spent_usd / Math.max(budget.budget_usd_monthly, 1)) * 100);
  const currentTabLabel = navItems.find((i) => i.id === activeTab)?.label ?? tx('Studio', '工作室');

  return (
    <div className="min-h-screen bg-[#07090D] text-slate-100 flex flex-col lg:flex-row">
      {/* Grouped 228px Linear/Vercel Sidebar */}
      <aside
        data-testid="console-sidebar"
        className="w-full lg:w-[228px] shrink-0 border-b lg:border-b-0 lg:border-r border-white/[0.07] bg-[#0A0D13] flex flex-col justify-between"
      >
        <div className="p-3.5 space-y-5">
          {/* Brand */}
          <div className="px-1">
            <ExoRigWordmark
              size="sm"
              subtitle={tenantProfile.name || budget.tenant_name || tx('Workspace', '工作空间')}
            />
          </div>

          {/* Projects Section */}
          <div className="space-y-2">
            <div className="flex items-center justify-between px-1">
              <span className="text-[10px] font-mono uppercase tracking-[0.12em] text-slate-500">
                {isZh ? `项目 (${projects.length})` : `Projects (${projects.length})`}
              </span>
              <button
                type="button"
                onClick={() => setNewProjectOpen(true)}
                className="inline-flex items-center gap-1 text-[11px] font-medium text-cyan-400 hover:text-cyan-300 transition cursor-pointer"
              >
                <Plus className="w-3 h-3" />
                {tx('New Project', '新建项目')}
              </button>
            </div>

            <div className="exorig-well rounded-md p-2 space-y-2">
              {projects.length > 0 ? (
                <select
                  aria-label={tx('Switch active project', '切换当前项目')}
                  value={activeProject?.project_id ?? ''}
                  onChange={(e) => setActiveProjectId(e.target.value)}
                  className="w-full bg-[#0E1218] border border-white/[0.09] rounded-md px-2.5 py-1.5 text-xs font-medium text-white focus:outline-none focus:border-cyan-400/70 focus:ring-1 focus:ring-cyan-400/30"
                >
                  {projects.map((p) => (
                    <option key={p.project_id} value={p.project_id}>
                      {isZh
                        ? `${p.name} (${p.repos.length} 个仓库)`
                        : `${p.name} (${p.repos.length} ${p.repos.length === 1 ? 'repo' : 'repos'})`}
                    </option>
                  ))}
                </select>
              ) : (
                <button
                  type="button"
                  onClick={() => setNewProjectOpen(true)}
                  className="w-full py-1.5 px-2.5 rounded-md border border-dashed border-white/[0.12] hover:border-cyan-400/50 text-xs text-slate-400 hover:text-cyan-300 transition cursor-pointer"
                >
                  {tx('+ Create your first project', '+ 创建你的第一个项目')}
                </button>
              )}

              {isDemo && (
                <div className="pt-1.5 border-t border-white/[0.06]">
                  <select
                    aria-label={tx('Switch sandbox workspace', '切换沙箱工作空间')}
                    value={session.user.tenant_id}
                    onChange={(e) => switchDemoTenant(e.target.value)}
                    className="w-full bg-[#0E1218] border border-white/[0.08] rounded px-2 py-1 text-[11px] font-mono text-amber-300 focus:outline-none focus:border-cyan-400/70"
                  >
                    <option value="tenant-alpha">
                      {tx('Demo: Alpha (57% spend)', '演示：Alpha（已用 57%）')}
                    </option>
                    <option value="tenant-beta">
                      {tx('Demo: Beta (84% warning)', '演示：Beta（84% 预警）')}
                    </option>
                  </select>
                </div>
              )}
            </div>
          </div>

          {/* Grouped Navigation with Shared-Element Sliding Capsule (C1) */}
          <LayoutGroup id="console-sidebar-nav">
            <nav aria-label={tx('Workspace sections', '工作区导航')} className="space-y-4">
              {navGroups.map((group) => (
                <div key={group} className="space-y-1">
                  <div className="px-1.5 text-[10px] font-mono uppercase tracking-[0.12em] text-slate-500">
                    {navGroupLabels[group]}
                  </div>
                  <div className="space-y-0.5">
                    {navItems
                      .filter((item) => item.group === group)
                      .map((item) => {
                        const active = item.id !== 'docs' && activeTab === item.id;
                        return (
                          <button
                            key={item.id}
                            type="button"
                            onClick={() => {
                              if (item.id === 'docs') {
                                navigate('/docs');
                              } else {
                                setActiveTab(item.id);
                              }
                            }}
                            className={`relative w-full flex items-center justify-between px-2.5 py-1.5 rounded-md text-xs font-medium transition cursor-pointer ${
                              active
                                ? 'text-white'
                                : 'text-slate-400 hover:text-slate-100 hover:bg-white/[0.03]'
                            }`}
                          >
                            {active && (
                              <motion.span
                                layoutId="console-nav-active-pill"
                                transition={EXORIG_PILL_SPRING}
                                aria-hidden="true"
                                className="absolute inset-0 rounded-md bg-white/[0.06] border-l-2 border-cyan-400"
                              />
                            )}
                            <span className="relative z-10 flex items-center gap-2.5 min-w-0">
                              <span className={active ? 'text-cyan-400' : 'text-slate-500'}>
                                {item.icon}
                              </span>
                              <span className="truncate">{item.label}</span>
                            </span>
                            {item.badge !== undefined && (
                              <span
                                className={`relative z-10 text-[10px] font-mono tabular-nums px-1.5 py-0.5 rounded ${
                                  item.id === 'studio'
                                    ? 'bg-amber-500/15 text-amber-300 border border-amber-500/30'
                                    : 'bg-white/[0.05] text-slate-300 border border-white/[0.08]'
                                }`}
                              >
                                {item.badge}
                              </span>
                            )}
                          </button>
                        );
                      })}
                  </div>
                </div>
              ))}
            </nav>
          </LayoutGroup>
        </div>

        {/* Pinned Fleet & Budget Status Pill + User Footer */}
        <div className="p-3 border-t border-white/[0.07] space-y-2.5">
          <button
            type="button"
            onClick={() => setActiveTab('settings')}
            data-testid="sidebar-fleet-budget-pill"
            className="w-full exorig-well rounded-md p-2.5 text-left space-y-1.5 hover:border-white/[0.14] transition cursor-pointer"
          >
            <div className="flex items-center justify-between text-[10px] font-mono tabular-nums">
              <span className="inline-flex items-center gap-1.5 text-slate-300">
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    runningWorkers.length > 0 ? 'bg-emerald-400 animate-pulse' : 'bg-slate-500'
                  }`}
                />
                {isZh ? `${runningWorkers.length} 台运行中` : `${runningWorkers.length} running`}
              </span>
              <span className="text-cyan-300">${liveBurnRateUsdPerHour.toFixed(2)}/h</span>
            </div>
            <ScaleBar
              ratio={budgetPct / 100}
              trackClassName="h-1 w-full rounded-full bg-white/[0.06] overflow-hidden"
              barClassName={
                budgetPct >= 100
                  ? 'bg-rose-400'
                  : budgetPct >= 80
                    ? 'bg-amber-400'
                    : 'bg-gradient-to-r from-cyan-400 to-emerald-400'
              }
            />
            <div className="flex items-center justify-between text-[10px] font-mono tabular-nums text-slate-500">
              <span>
                {formatUsd(budget.spent_usd)} / ${budget.budget_usd_monthly}
              </span>
              <span>{budgetPct.toFixed(0)}%</span>
            </div>
          </button>

          <div className="flex items-center justify-between gap-2 px-0.5">
            <div className="min-w-0">
              <div className="text-xs font-medium text-slate-200 truncate">{session.user.name}</div>
              <div className="text-[11px] font-mono text-slate-500 truncate">{session.user.email}</div>
            </div>
            <button
              type="button"
              onClick={logout}
              title={tx('Sign out', '退出登录')}
              className="p-1.5 rounded-md text-slate-400 hover:text-rose-300 hover:bg-white/[0.05] transition cursor-pointer"
            >
              <LogOut className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="flex items-center justify-between px-0.5 pt-1 border-t border-white/[0.05] text-[10px] font-mono text-slate-500">
            <a
              href="https://exorig.dev"
              target="_blank"
              rel="noreferrer"
              className="hover:text-cyan-300 transition"
            >
              exorig.dev
            </a>
            <a
              href={EXORIG_GITHUB_REPO_URL}
              target="_blank"
              rel="noreferrer"
              className="hover:text-slate-200 transition"
            >
              GitHub
            </a>
          </div>
        </div>
      </aside>

      {/* Main Content */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* 52px Sticky Frosted Breadcrumb Header */}
        <header className="sticky top-0 z-30 min-h-[52px] border-b border-white/[0.07] bg-[#0A0D13]/90 backdrop-blur-md px-5 py-2 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <span
              className={`h-2 w-2 rounded-full shrink-0 ${
                runningWorkers.length > 0 ? 'bg-emerald-400 animate-pulse' : 'bg-cyan-400/60'
              }`}
              title={tx('Live control stream', '实时控制流')}
            />
            <h1 className="text-xs sm:text-sm font-semibold text-white tracking-tight">
              {activeProject ? activeProject.name : tx('Workspace', '工作空间')}
              <span className="text-slate-500 font-normal"> / {currentTabLabel}</span>
            </h1>

            <button
              type="button"
              onClick={() => setActiveTab('settings')}
              className="hidden xl:inline-flex items-center gap-1.5 text-[11px] font-mono tabular-nums px-2 py-0.5 rounded bg-white/[0.03] hover:bg-white/[0.06] border border-white/[0.08] hover:border-white/[0.14] text-slate-300 transition cursor-pointer"
            >
              <DollarSign className="w-3 h-3 text-cyan-400" />
              {formatUsd(budget.spent_usd)} / ${budget.budget_usd_monthly} ({budgetPct.toFixed(0)}%)
            </button>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              data-testid="command-palette-trigger"
              onClick={() => setCommandPaletteOpen(true)}
              className="inline-flex items-center gap-2 px-2.5 py-1 rounded-md border border-white/[0.09] bg-[#080A0F] hover:border-white/[0.18] text-slate-400 hover:text-slate-200 text-xs transition cursor-pointer"
            >
              <Search className="w-3.5 h-3.5 text-slate-500" />
              <span className="hidden sm:inline">{tx('Search', '搜索')}</span>
              <kbd className="px-1 py-0.5 rounded bg-white/[0.06] border border-white/[0.08] font-mono text-[10px] text-slate-300">
                ⌘K
              </kbd>
            </button>

            {showcaseHandle && (
              <a
                href={`https://${showcaseHandle}.exorig.dev`}
                target="_blank"
                rel="noreferrer"
                data-testid="header-open-showcase-link"
                className="hidden md:inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-white/[0.08] bg-white/[0.03] hover:bg-white/[0.06] text-slate-300 hover:text-cyan-200 text-xs font-medium transition"
              >
                {tx('Open Showcase', '打开公开展示')}
                <ArrowUpRight className="w-3.5 h-3.5 text-cyan-400" />
              </a>
            )}

            {/* Localhost-only sandbox toggle — NEVER rendered on production hostnames */}
            {isLocalHost && (
              <button
                type="button"
                onClick={() => void toggleAuthMode()}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-amber-500/30 bg-amber-500/[0.08] text-amber-200 text-xs font-mono cursor-pointer"
              >
                {isDemo ? <ToggleLeft className="w-3.5 h-3.5 text-amber-400" /> : <ToggleRight className="w-3.5 h-3.5 text-emerald-400" />}
                {isDemo ? tx('Local Demo', '本地演示') : tx('Live Mode', '在线模式')}
              </button>
            )}

            <button
              type="button"
              onClick={() => navigate('/docs')}
              className="hidden lg:inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-white/[0.08] bg-white/[0.03] hover:bg-white/[0.06] hover:border-white/[0.14] text-slate-300 hover:text-white text-xs font-medium transition cursor-pointer"
            >
              <BookOpen className="w-3.5 h-3.5 text-cyan-400" />
              {tx('Docs & CLI', '文档与 CLI')}
            </button>

            <GitHubRepoLink compactLabelOnMobile />

            <LanguageToggle compact />

            <button
              type="button"
              data-testid="header-spawn-machine-btn"
              onClick={() => {
                setActiveTab('studio');
                setRequestSpawnOpen(true);
              }}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-cyan-400 hover:bg-cyan-300 text-slate-950 text-xs font-semibold transition cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              {tx('Spawn Machine', '启动云主机')}
            </button>

            <button
              type="button"
              onClick={handleEmergencyStopAll}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-rose-500/[0.08] hover:bg-rose-500/[0.16] border border-rose-500/30 hover:border-rose-500/45 text-rose-300 text-xs font-medium transition cursor-pointer"
            >
              <OctagonAlert className="w-3.5 h-3.5" />
              {tx('Stop All', '全部停止')}
            </button>
          </div>
        </header>

        {/* Alerts, Toast & Getting Started Checklist */}
        <div className="px-5 pt-4 space-y-3">
          {authError && (
            <div className="rounded-md border border-amber-500/30 bg-amber-500/[0.08] px-3.5 py-2 text-xs text-amber-200 flex items-center justify-between gap-2">
              <span>{authError}</span>
              <button type="button" onClick={clearError} className="text-amber-300 hover:text-white cursor-pointer">
                ✕
              </button>
            </div>
          )}

          {toast && (
            <div className="rounded-md border border-cyan-400/30 bg-cyan-400/[0.08] px-3.5 py-2 text-xs font-mono text-cyan-200">
              {toast}
            </div>
          )}

          {/* 3-Step Getting Started Checklist for fresh workspaces */}
          {showGettingStarted && activeTab === 'studio' && (
            <div className="exorig-panel rounded-lg p-4 space-y-3">
              <div className="flex items-center justify-between">
                <div className="text-xs font-semibold tracking-tight text-white">
                  {tx('Getting Started with Your Workspace', '快速开始使用工作空间')}
                </div>
                <span className="text-[11px] font-mono tabular-nums text-cyan-400">
                  {isZh
                    ? `已完成 ${[hasAnyCredential, hasProjectWithRepo, hasAnyWorker].filter(Boolean).length} / 3`
                    : `${[hasAnyCredential, hasProjectWithRepo, hasAnyWorker].filter(Boolean).length} / 3 complete`}
                </span>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
                <button
                  type="button"
                  onClick={() => setActiveTab('settings')}
                  className="exorig-well flex items-center justify-between gap-2 p-3 rounded-md hover:border-white/[0.14] text-left transition cursor-pointer"
                >
                  <div className="flex items-center gap-2.5">
                    {hasAnyCredential ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                    ) : (
                      <Circle className="w-4 h-4 text-slate-600 shrink-0" />
                    )}
                    <div>
                      <div className="text-xs font-medium text-white">
                        {tx('1. Connect an AI Account', '1. 连接 AI 账号')}
                      </div>
                      <div className="text-[11px] text-slate-500">
                        {tx('Subscription or API Key', '订阅账号或 API 密钥')}
                      </div>
                    </div>
                  </div>
                  <ArrowRight className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                </button>

                <button
                  type="button"
                  onClick={() => (projects.length === 0 ? setNewProjectOpen(true) : setActiveTab('repos'))}
                  className="exorig-well flex items-center justify-between gap-2 p-3 rounded-md hover:border-white/[0.14] text-left transition cursor-pointer"
                >
                  <div className="flex items-center gap-2.5">
                    {hasProjectWithRepo ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                    ) : (
                      <Circle className="w-4 h-4 text-slate-600 shrink-0" />
                    )}
                    <div>
                      <div className="text-xs font-medium text-white">
                        {tx('2. Create Project & Repos', '2. 创建项目与仓库')}
                      </div>
                      <div className="text-[11px] text-slate-500">
                        {tx('Mount 1..N Git repositories', '挂载 1..N 个 Git 仓库')}
                      </div>
                    </div>
                  </div>
                  <ArrowRight className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                </button>

                <button
                  type="button"
                  onClick={() => setRequestSpawnOpen(true)}
                  className="exorig-well flex items-center justify-between gap-2 p-3 rounded-md hover:border-white/[0.14] text-left transition cursor-pointer"
                >
                  <div className="flex items-center gap-2.5">
                    {hasAnyWorker ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                    ) : (
                      <Circle className="w-4 h-4 text-slate-600 shrink-0" />
                    )}
                    <div>
                      <div className="text-xs font-medium text-white">
                        {tx('3. Launch your first Agent', '3. 启动首个智能体')}
                      </div>
                      <div className="text-[11px] text-slate-500">
                        {tx('Code CPU, GPU Render, or Desktop', '代码 CPU、GPU 渲染或远程桌面')}
                      </div>
                    </div>
                  </div>
                  <ArrowRight className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                </button>
              </div>
            </div>
          )}
        </div>

        {/* 4 Clean Views */}
        <main className="p-5 space-y-4 flex-1">
          <motion.div
            key={activeTab}
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.18, ease: EXORIG_EASE }}
            className="space-y-4"
          >
          {activeTab === 'studio' && (
            <div className="space-y-4">
              <FleetSummaryBar
                projectName={activeProject?.name}
                workers={projectWorkers}
                budget={budget}
                boardState={studioBoardState}
                hardStopActive={hardStopActive}
                onNewAgent={() => setRequestSpawnOpen(true)}
                onEmergencyStopAll={handleEmergencyStopAll}
                onOpenBoard={() => setActiveTab('board')}
              />

              <div className="grid grid-cols-1 2xl:grid-cols-12 gap-4">
                <div className="2xl:col-span-7">
                  <AcpStreamPanel
                    events={projectEvents}
                    approvals={projectApprovals}
                    workers={projectWorkers}
                    selectedAgent={selectedAgent}
                    projectId={activeProject?.project_id}
                    projectName={activeProject?.name}
                    boardState={studioBoardState}
                    boardEvents={studioBoardEvents}
                    onSelectAgent={setSelectedAgent}
                    onSendPrompt={handleSendPrompt}
                    onMessageForeman={async (message: string, asTask = false) => {
                      const pid = activeProject?.project_id;
                      if (!pid) return;
                      if (apiClient) {
                        if (asTask) {
                          const res = await apiClient.createBoardTask(pid, { title: message });
                          setStudioBoardEvents((prev) =>
                            prev.some((e) => e.seq === res.event.seq) ? prev : [...prev, res.event],
                          );
                          const st = await apiClient.getBoardState(pid);
                          setStudioBoardState(st);
                          notify(
                            isZh
                              ? `已向总控看板派发任务 ${res.task.task_id}。`
                              : `Dispatched task ${res.task.task_id} to Foreman board.`,
                          );
                        } else {
                          const res = await apiClient.postBoardEvent(pid, {
                            type: 'note',
                            message,
                          });
                          setStudioBoardEvents((prev) =>
                            prev.some((e) => e.seq === res.event.seq) ? prev : [...prev, res.event],
                          );
                          notify(
                            tx(
                              'Sent directive to Foreman via project board.',
                              '已通过项目看板向总控发送指令。',
                            ),
                          );
                        }
                        return;
                      }
                      const demoEv: BoardEvent = {
                        seq: Date.now() % 10000,
                        timestamp: new Date().toISOString(),
                        type: asTask ? 'task.created' : 'note',
                        actor_id: session.user.email,
                        actor_role: 'owner',
                        message,
                      };
                      setStudioBoardEvents((prev) => [...prev, demoEv]);
                      notify(
                        asTask
                          ? tx('Dispatched task to Foreman board.', '已向总控看板派发任务。')
                          : tx('Sent message to Foreman.', '已向总控发送消息。'),
                      );
                    }}
                    onPauseRound={async () => {
                      const pid = activeProject?.project_id;
                      if (!pid) return;
                      if (apiClient) {
                        await apiClient.manageBoardRound(pid, { action: 'pause' });
                        const st = await apiClient.getBoardState(pid);
                        setStudioBoardState(st);
                      }
                      notify(tx('Paused current project board round.', '已暂停当前项目看板轮次。'));
                    }}
                    onOpenBoard={() => setActiveTab('board')}
                    onResolveApproval={handleResolveApproval}
                    disabled={hardStopActive}
                  />
                </div>

                <div className="2xl:col-span-5">
                  <WorkersGridPanel
                    workers={projectWorkers}
                    credentials={credentials}
                    activeProjectId={activeProject?.project_id}
                    projectDefaultImage={activeProject?.default_image_id}
                    defaultPreset={activeProject?.default_machine_preset}
                    defaultAgent={activeProject?.default_agent}
                    hardStopActive={hardStopActive}
                    externalOpenSpawn={requestSpawnOpen}
                    onExternalSpawnHandled={() => setRequestSpawnOpen(false)}
                    onOpenDesktop={(w) => void handleOpenDesktop(w)}
                    onSnapshotAndSwitch={handleSnapshotAndSwitch}
                    onPushWorker={handlePushWorker}
                    onSyncWorker={handleSyncWorker}
                    onInterruptWorker={handleInterruptWorker}
                    onSteerWorker={handleSteerWorker}
                    onFetchWorkerLogs={handleFetchWorkerLogs}
                    onSendPrompt={handleQuickWorkerPrompt}
                    onQueuePrompt={handleQueueWorkerPrompt}
                    onClearQueue={handleClearWorkerQueue}
                    onListArtifacts={handleListWorkerArtifacts}
                    onPullArtifact={handlePullWorkerArtifact}
                    onPullArtifactsDir={handlePullWorkerArtifactsDir}
                    onStopWorker={handleStopWorker}
                    onExtendWorkerTtl={handleExtendWorkerTtl}
                    onResumeWorker={handleResumeWorker}
                    onDeleteWorker={handleDeleteWorker}
                    onSpawnWorker={(inp) => void handleSpawnWorker(inp)}
                  />
                </div>
              </div>
            </div>
          )}

          {activeTab === 'board' && activeProject && (
            <BoardPanel
              projectId={activeProject.project_id}
              projectName={activeProject.name}
              onFetchBoardState={async (pid): Promise<BoardStateResponse> => {
                if (apiClient) return apiClient.getBoardState(pid);
                return {
                  project_id: pid,
                  head_seq: 1,
                  current_round: 1,
                  round_state: { round: 1, paused: false, budget_usd: 50, spent_usd: 0 },
                  counts: { open: 0, in_progress: 0, pending_review: 0, approved: 0, rejected: 0, cancelled: 0 },
                  open_tasks: [],
                  in_progress_tasks: [],
                  pending_review_tasks: [],
                };
              }}
              onFetchBoardEvents={async (pid, since): Promise<{ events: BoardEvent[]; head_seq: number }> => {
                if (apiClient) return apiClient.readBoardEvents(pid, { since });
                return { events: [], head_seq: 0 };
              }}
              onSubscribeBoardStream={
                apiClient
                  ? (pid, since, onEv) => apiClient.subscribeBoardEvents(pid, since, onEv)
                  : undefined
              }
              onPostBoardNote={async (pid, message): Promise<BoardEvent> => {
                if (apiClient) {
                  const res = await apiClient.postBoardEvent(pid, { type: 'note', message });
                  notify(tx('Posted note to project board.', '已向项目看板发布备注。'));
                  return res.event;
                }
                return {
                  seq: Date.now() % 10000,
                  timestamp: new Date().toISOString(),
                  type: 'note',
                  actor_id: session.user.email,
                  actor_role: 'owner',
                  message,
                };
              }}
              onCreateTask={async (pid, input): Promise<BoardTask> => {
                if (apiClient) {
                  const res = await apiClient.createBoardTask(pid, input);
                  notify(isZh ? `已创建任务 ${res.task.task_id}。` : `Created task ${res.task.task_id}.`);
                  return res.task;
                }
                return {
                  task_id: `tsk-${Math.random().toString(36).slice(2, 8)}`,
                  title: input.title,
                  description: input.description,
                  base_revision: input.base_revision,
                  lock_paths: input.lock_paths,
                  status: 'open',
                };
              }}
              onReviewTask={async (pid, taskId, decision, note, opts): Promise<BoardTask> => {
                if (apiClient) {
                  const res = await apiClient.reviewBoardTask(pid, taskId, {
                    decision,
                    note,
                    ...(opts?.revision ? { revision: opts.revision } : {}),
                    ...(opts?.commit ? { commit: opts.commit } : {}),
                  });
                  notify(
                    opts?.revision && decision === 'approved'
                      ? isZh
                        ? `已批准任务 ${taskId}（修订 #${opts.revision}）。`
                        : `Task ${taskId} approved (rev #${opts.revision}).`
                      : isZh
                        ? `任务 ${taskId} 状态已更新为 ${decision}。`
                        : `Task ${taskId} ${decision}.`,
                  );
                  return res.task;
                }
                return { task_id: taskId, title: taskId, status: decision };
              }}
              onManageRound={async (pid, input: { action: BoardRoundAction; budget_usd?: number; note?: string }) => {
                if (apiClient) {
                  await apiClient.manageBoardRound(pid, input);
                  notify(isZh ? `轮次已更新（${input.action}）。` : `Round updated (${input.action}).`);
                }
              }}
              onReleaseLock={async (pid, path) => {
                if (apiClient) {
                  await apiClient.releaseBoardLocks(pid, { paths: [path] });
                  notify(isZh ? `已释放 ${path} 的文件锁。` : `Released lock on ${path}.`);
                }
              }}
              onFetchAccountOverview={async (): Promise<AccountOverviewResponse> => {
                if (apiClient) return apiClient.getAccountOverview();
                return {
                  tenant_id: budget.tenant_id,
                  max_concurrent_machines: budget.max_concurrent_machines,
                  running_machines: budget.running_machines,
                  budget_usd_monthly: budget.budget_usd_monthly,
                  spent_usd_monthly: budget.spent_usd,
                  hard_stop_triggered: budget.hard_stop_triggered,
                  projects: projects.map((p) => ({
                    project_id: p.project_id,
                    name: p.name,
                    current_round: 1,
                    paused: false,
                    running_workers: workers.filter((w) => w.project_id === p.project_id && w.state === 'running').length,
                    open_tasks: 0,
                    in_progress_tasks: 0,
                    pending_review_tasks: 0,
                    head_seq: 0,
                  })),
                };
              }}
            />
          )}

          {activeTab === 'assets' && <AssetLibrary key={session?.user.tenant_id} client={apiClient} />}

          {activeTab === 'showcase' && (
            <ShowcaseManagerPanel
              projects={projects}
              activeProjectId={activeProject?.project_id}
              onFetchOverview={async () => {
                if (apiClient) {
                  const ov = await apiClient.getShowcaseOverview();
                  if (ov.profile?.handle) setShowcaseHandle(ov.profile.handle);
                  return ov;
                }
                const fallbackHandle = (session?.user.email?.split('@')[0] || 'studio')
                  .toLowerCase()
                  .replace(/[^a-z0-9]+/g, '-');
                setShowcaseHandle(fallbackHandle);
                return {
                  profile: {
                    handle: fallbackHandle,
                    display_name: session?.user.name || 'Workspace Showcase',
                    bio: 'Public project showcase powered by ExoRig.',
                    public_url: `https://${fallbackHandle}.exorig.dev`,
                  },
                  public_url: `https://${fallbackHandle}.exorig.dev`,
                  projects: projects.map((p) => ({
                    project_id: p.project_id,
                    project_name: p.name,
                    slug: p.slug || p.project_id,
                    published: false,
                    title: p.name,
                    tagline: p.description || '',
                    tags: [],
                    media: [],
                    releases: [],
                  })),
                };
              }}
              onUpdateProfile={async (patch) => {
                if (apiClient) {
                  const res = await apiClient.updateShowcaseProfile(patch);
                  if (res.profile?.handle) setShowcaseHandle(res.profile.handle);
                  notify(
                    isZh
                      ? `已保存公开展示主页资料（@${res.profile.handle}）。`
                      : `Saved showcase profile (@${res.profile.handle}).`,
                  );
                  return res;
                }
                const h = patch.handle || 'studio';
                setShowcaseHandle(h);
                return {
                  profile: {
                    handle: h,
                    display_name: patch.display_name || h,
                    bio: patch.bio,
                    website_url: patch.website_url,
                    public_url: `https://${h}.exorig.dev`,
                  },
                  public_url: `https://${h}.exorig.dev`,
                };
              }}
              onUploadProfileAsset={async (slot, file) => {
                if (!apiClient) {
                  throw new Error(
                    tx(
                      'Profile image upload requires a live ExoRig workspace connection.',
                      '上传主页图片需要连接在线 ExoRig 工作空间。',
                    ),
                  );
                }
                const ct = file.type || 'image/png';
                const presigned = await apiClient.presignShowcaseProfileAsset({
                  slot,
                  filename: file.name,
                  content_type: ct,
                  size_bytes: file.size,
                });
                await apiClient.uploadToPresignedS3(
                  presigned.upload_url,
                  file,
                  presigned.content_type || ct,
                );
                const updated = await apiClient.registerShowcaseProfileAsset({
                  slot,
                  s3_key: presigned.s3_key,
                  content_type: presigned.content_type || ct,
                  size_bytes: file.size,
                });
                notify(isZh ? `已更新公开展示 ${slot}。` : `Updated showcase ${slot}.`);
                return updated;
              }}
              onDeleteProfileAsset={async (slot) => {
                if (!apiClient) {
                  throw new Error(
                    tx(
                      'Profile image removal requires a live ExoRig workspace connection.',
                      '移除主页图片需要连接在线 ExoRig 工作空间。',
                    ),
                  );
                }
                const updated = await apiClient.deleteShowcaseProfileAsset(slot);
                notify(isZh ? `已移除公开展示 ${slot}。` : `Removed showcase ${slot}.`);
                return updated;
              }}
              onSaveProjectShowcase={async (pid, patch) => {
                if (apiClient) {
                  const saved = await apiClient.upsertProjectShowcase(pid, patch);
                  notify(
                    saved.published
                      ? isZh
                        ? `已将 ${saved.title} 发布到公开展示。`
                        : `Published ${saved.title} to your public showcase.`
                      : isZh
                        ? `已保存 ${saved.title} 的公开展示配置。`
                        : `Saved showcase settings for ${saved.title}.`,
                  );
                  return saved;
                }
                const meta = projects.find((p) => p.project_id === pid);
                return {
                  project_id: pid,
                  slug: patch.slug || meta?.slug || pid,
                  published: Boolean(patch.published),
                  agent_publish_mode: patch.agent_publish_mode ?? 'disabled',
                  title: patch.title || meta?.name || pid,
                  tagline: patch.tagline,
                  description_markdown: patch.description_markdown,
                  tags: patch.tags ?? [],
                  cover_media_id: patch.cover_media_id,
                  media: [],
                  releases: [],
                  posts: [],
                };
              }}
              onUploadMedia={async (pid, file, opts) => {
                if (!apiClient) {
                  throw new Error(
                    tx(
                      'Media upload requires a live ExoRig workspace connection.',
                      '上传媒体文件需要连接在线 ExoRig 工作空间。',
                    ),
                  );
                }
                const ct = file.type || 'application/octet-stream';
                const presigned = await apiClient.presignShowcaseMedia(pid, {
                  filename: file.name,
                  content_type: ct,
                  kind: opts.kind,
                });
                await apiClient.uploadToPresignedS3(
                  presigned.upload_url,
                  file,
                  presigned.content_type || ct,
                );
                const reg = await apiClient.registerShowcaseMedia(pid, {
                  media_id: presigned.media_id,
                  kind: opts.kind,
                  s3_key: presigned.s3_key,
                  content_type: presigned.content_type || ct,
                  size_bytes: file.size,
                  title: opts.title,
                  caption: opts.caption,
                  set_as_cover: opts.set_cover,
                });
                notify(isZh ? `已上传公开展示媒体 ${file.name}。` : `Uploaded showcase media ${file.name}.`);
                return reg.showcase ?? (await apiClient.getProjectShowcase(pid));
              }}
              onReorderMedia={async (pid, mediaIds) => {
                if (!apiClient) {
                  throw new Error(
                    tx(
                      'Reordering media requires a live ExoRig workspace connection.',
                      '调整媒体排序需要连接在线 ExoRig 工作空间。',
                    ),
                  );
                }
                const saved = await apiClient.reorderShowcaseMedia(pid, mediaIds);
                notify(tx('Updated media gallery order.', '已更新媒体画廊排序。'));
                return saved;
              }}
              onApproveMedia={async (pid, mediaId) => {
                if (!apiClient) {
                  throw new Error(
                    tx(
                      'Approving drafts requires a live ExoRig workspace connection.',
                      '审核草稿需要连接在线 ExoRig 工作空间。',
                    ),
                  );
                }
                const res = await apiClient.updateShowcaseMedia(pid, mediaId, {
                  status: 'published',
                });
                notify(tx('Approved and published showcase media.', '已批准并发布公开展示媒体。'));
                return res.showcase ?? (await apiClient.getProjectShowcase(pid));
              }}
              onDeleteMedia={async (pid, mediaId) => {
                if (apiClient) {
                  await apiClient.deleteShowcaseMedia(pid, mediaId);
                  notify(tx('Removed showcase media.', '已移除公开展示媒体。'));
                }
              }}
              onUploadRelease={async (pid, file, opts) => {
                if (!apiClient) {
                  throw new Error(
                    tx(
                      'Release upload requires a live ExoRig workspace connection.',
                      '上传发布包需要连接在线 ExoRig 工作空间。',
                    ),
                  );
                }
                const ct = file.type || 'application/octet-stream';
                const presigned = await apiClient.presignShowcaseRelease(pid, {
                  filename: file.name,
                  content_type: ct,
                  version: opts.version,
                  platform: opts.platform,
                });
                await apiClient.uploadToPresignedS3(
                  presigned.upload_url,
                  file,
                  presigned.content_type || ct,
                );
                const reg = await apiClient.registerShowcaseRelease(pid, {
                  release_id: presigned.release_id,
                  version: opts.version,
                  platform: opts.platform,
                  label: opts.label,
                  filename: file.name,
                  s3_key: presigned.s3_key,
                  content_type: presigned.content_type || ct,
                  size_bytes: file.size,
                  release_notes: opts.release_notes,
                });
                notify(
                  isZh
                    ? `已发布版本 v${opts.version}（${opts.platform}）。`
                    : `Published release v${opts.version} (${opts.platform}).`,
                );
                return reg.showcase ?? (await apiClient.getProjectShowcase(pid));
              }}
              onApproveRelease={async (pid, releaseId) => {
                if (!apiClient) {
                  throw new Error(
                    tx(
                      'Approving drafts requires a live ExoRig workspace connection.',
                      '审核草稿需要连接在线 ExoRig 工作空间。',
                    ),
                  );
                }
                const res = await apiClient.updateShowcaseRelease(pid, releaseId, {
                  status: 'published',
                });
                notify(tx('Approved and published showcase release.', '已批准并发布公开展示版本。'));
                return res.showcase ?? (await apiClient.getProjectShowcase(pid));
              }}
              onDeleteRelease={async (pid, releaseId) => {
                if (apiClient) {
                  await apiClient.deleteShowcaseRelease(pid, releaseId);
                  notify(tx('Removed showcase release.', '已移除公开展示版本。'));
                }
              }}
              onCreatePost={async (pid, input) => {
                if (!apiClient) {
                  throw new Error(
                    tx(
                      'Creating updates requires a live ExoRig workspace connection.',
                      '发布动态需要连接在线 ExoRig 工作空间。',
                    ),
                  );
                }
                const res = await apiClient.createShowcasePost(pid, input);
                notify(isZh ? `已保存动态“${res.post.title}”。` : `Saved update "${res.post.title}".`);
                return res;
              }}
              onUpdatePost={async (pid, postId, patch) => {
                if (!apiClient) {
                  throw new Error(
                    tx(
                      'Updating posts requires a live ExoRig workspace connection.',
                      '更新动态需要连接在线 ExoRig 工作空间。',
                    ),
                  );
                }
                const res = await apiClient.updateShowcasePost(pid, postId, patch);
                notify(isZh ? `已更新“${res.post.title}”。` : `Updated "${res.post.title}".`);
                return res;
              }}
              onDeletePost={async (pid, postId) => {
                if (apiClient) {
                  await apiClient.deleteShowcasePost(pid, postId);
                  notify(tx('Removed update post.', '已删除动态文章。'));
                }
              }}
            />
          )}

          {activeTab === 'connectors' && (
            <ConnectorsPanel
              projects={projects}
              onFetchTemplates={async (): Promise<ConnectorTemplate[]> => {
                if (apiClient) return apiClient.listConnectorTemplates();
                return [];
              }}
              onFetchConnectors={async (): Promise<ConnectorRecord[]> => {
                if (apiClient) return apiClient.listConnectors();
                return [];
              }}
              onCreateConnector={async (input: CreateConnectorInput): Promise<ConnectorRecord> => {
                if (apiClient) {
                  const created = await apiClient.createConnector(input);
                  notify(isZh ? `已保存工具代理 ${created.name}。` : `Saved connector ${created.name}.`);
                  return created;
                }
                const hint = `••••${input.secret.slice(-4)}`;
                notify(isZh ? `已保存工具代理 ${input.name}（演示）。` : `Saved connector ${input.name} (demo).`);
                return {
                  name: input.name,
                  template: input.template,
                  description: input.description,
                  default_host: input.default_host || 'queue.fal.run',
                  allowed_hosts: input.allowed_hosts?.length ? input.allowed_hosts : ['queue.fal.run'],
                  auth_scheme: input.auth_scheme || 'header',
                  enabled: input.enabled ?? true,
                  project_ids: input.project_ids ?? [],
                  rate_limit_rpm: input.rate_limit_rpm ?? 60,
                  daily_call_limit: input.daily_call_limit ?? 1000,
                  calls_today: 0,
                  secret_hint: hint,
                };
              }}
              onUpdateConnector={async (
                name: string,
                input: UpdateConnectorInput,
              ): Promise<ConnectorRecord> => {
                if (apiClient) {
                  const updated = await apiClient.updateConnector(name, input);
                  notify(isZh ? `已更新工具代理 ${updated.name}。` : `Updated connector ${updated.name}.`);
                  return updated;
                }
                notify(isZh ? `已更新工具代理 ${name}（演示）。` : `Updated connector ${name} (demo).`);
                return {
                  name,
                  template: 'custom',
                  default_host: input.default_host || 'queue.fal.run',
                  allowed_hosts: input.allowed_hosts ?? ['queue.fal.run'],
                  auth_scheme: input.auth_scheme || 'bearer',
                  enabled: input.enabled ?? true,
                  project_ids: input.project_ids ?? [],
                  rate_limit_rpm: input.rate_limit_rpm ?? 60,
                  daily_call_limit: input.daily_call_limit ?? 1000,
                  calls_today: 0,
                  secret_hint: input.secret ? `••••${input.secret.slice(-4)}` : '••••demo',
                };
              }}
              onDeleteConnector={async (name: string) => {
                if (apiClient) {
                  await apiClient.deleteConnector(name);
                }
                notify(isZh ? `已删除工具代理 ${name}。` : `Deleted connector ${name}.`);
              }}
              onFetchAudit={async (name: string, limit = 50): Promise<ConnectorAuditEntry[]> => {
                if (apiClient) return apiClient.getConnectorAudit(name, limit);
                return [];
              }}
              apiClient={apiClient}
              onFetchMcpServers={async (): Promise<RemoteMcpServerRecord[]> => {
                if (apiClient) return apiClient.listRemoteMcpServers();
                return [];
              }}
              onCreateMcpServer={async (
                input: CreateRemoteMcpServerInput,
              ): Promise<RemoteMcpServerRecord> => {
                if (apiClient) {
                  const created = await apiClient.createRemoteMcpServer(input);
                  notify(
                    isZh
                      ? `已添加外部 MCP 服务 ${created.name}。`
                      : `Saved external MCP server ${created.name}.`,
                  );
                  return created;
                }
                notify(
                  isZh
                    ? `已添加外部 MCP 服务 ${input.name}（演示）。`
                    : `Saved external MCP server ${input.name} (demo).`,
                );
                return {
                  name: input.name,
                  endpoint_url: input.endpoint_url,
                  transport: input.transport || 'streamable-http',
                  description: input.description,
                  auth_scheme: input.auth_scheme || 'none',
                  header_name: input.header_name,
                  header_prefix: input.header_prefix,
                  query_param: input.query_param,
                  enabled: input.enabled ?? true,
                  project_ids: input.project_ids ?? [],
                  rate_limit_rpm: input.rate_limit_rpm ?? 60,
                  daily_call_limit: input.daily_call_limit ?? 1000,
                  calls_today: 0,
                  cost_per_call_usd: input.cost_per_call_usd,
                  secret_hint: input.secret ? `••••${input.secret.slice(-4)}` : undefined,
                  proxy_url: `/mcp-proxy/${input.name}`,
                };
              }}
              onUpdateMcpServer={async (
                name: string,
                input: UpdateRemoteMcpServerInput,
              ): Promise<RemoteMcpServerRecord> => {
                if (apiClient) {
                  const updated = await apiClient.updateRemoteMcpServer(name, input);
                  notify(
                    isZh
                      ? `已更新外部 MCP 服务 ${updated.name}。`
                      : `Updated external MCP server ${updated.name}.`,
                  );
                  return updated;
                }
                notify(
                  isZh
                    ? `已更新外部 MCP 服务 ${name}（演示）。`
                    : `Updated external MCP server ${name} (demo).`,
                );
                return {
                  name,
                  endpoint_url: input.endpoint_url || 'https://mcp.example.com/mcp',
                  transport: input.transport || 'streamable-http',
                  description: input.description,
                  auth_scheme: input.auth_scheme || 'none',
                  header_name: input.header_name,
                  header_prefix: input.header_prefix,
                  query_param: input.query_param,
                  enabled: input.enabled ?? true,
                  project_ids: input.project_ids ?? [],
                  rate_limit_rpm: input.rate_limit_rpm ?? 60,
                  daily_call_limit: input.daily_call_limit ?? 1000,
                  calls_today: 0,
                  cost_per_call_usd: input.cost_per_call_usd,
                  secret_hint: input.secret ? `••••${input.secret.slice(-4)}` : undefined,
                  proxy_url: `/mcp-proxy/${name}`,
                };
              }}
              onDeleteMcpServer={async (name: string) => {
                if (apiClient) {
                  await apiClient.deleteRemoteMcpServer(name);
                }
                notify(
                  isZh
                    ? `已删除外部 MCP 服务 ${name}。`
                    : `Deleted external MCP server ${name}.`,
                );
              }}
              onTestMcpServer={async (name: string): Promise<McpServerTestResult> => {
                if (apiClient) return apiClient.testRemoteMcpServer(name);
                return {
                  ok: true,
                  status: 200,
                  latency_ms: 42,
                  protocol_version: '2025-03-26',
                  server_info: { name, version: '1.0.0' },
                  tools_count: 2,
                  tool_names: ['search_docs', 'get_page'],
                };
              }}
              onFetchMcpServerAudit={async (
                name: string,
                limit = 50,
              ): Promise<ConnectorAuditEntry[]> => {
                if (apiClient) return apiClient.listRemoteMcpServerAudit(name, limit);
                return [];
              }}
            />
          )}

          {activeTab === 'checkpoints' && (
            <CheckpointsPanel
              projectId={activeProject?.project_id}
              projectName={activeProject?.name}
              checkpoints={projectCheckpoints}
              policy={checkpointPolicy}
              hoursSinceLast={checkpointHoursSinceLast}
              nextAllowedAt={checkpointNextAllowedAt}
              milestoneDue={checkpointMilestoneDue}
              loading={checkpointsLoading}
              locks={projectLocks}
              onLoadWorkerArtifacts={handleLoadProjectWorkerArtifacts}
              onCreateCheckpoint={handleCreateProjectCheckpoint}
              onPresignAndUpload={handlePresignAndUploadCheckpointArtifact}
              onAttachArtifacts={handleAttachCheckpointArtifacts}
              onUpdatePolicy={handleUpdateCheckpointPolicy}
              onPromoteToShowcase={handlePromoteCheckpointToShowcase}
              onDeleteCheckpoint={handleDeleteProjectCheckpoint}
              onRefresh={refreshProjectCheckpoints}
            />
          )}

          {activeTab === 'repos' && (
            <ReposPanel
              project={activeProject}
              githubStatus={githubStatus}
              githubRepos={githubRepos}
              onDisconnectGitHub={handleDisconnectGitHub}
              onSaveGitHubPat={handleSaveGitHubPat}
              onDeleteGitHubPat={handleDeleteGitHubPat}
              onCreateProjectClick={() => setNewProjectOpen(true)}
              onUpdateProject={handleUpdateProject}
              onAddRepo={handleAddRepo}
              onDeleteRepo={handleDeleteRepo}
              onSyncRepos={handleSyncRepos}
            />
          )}

          {activeTab === 'settings' && (
            <div className="space-y-5">
              <BudgetMeterPanel
                budget={budget}
                liveBurnRateUsdPerHour={liveBurnRateUsdPerHour}
                demoMode={isDemo}
                onSimulateBudgetLevel={handleSimulateBudgetLevel}
              />
              <TenantSettingsPanel
                tenant={tenantProfile}
                isAdmin={isAdmin}
                invites={invites}
                credentials={credentials}
                githubStatus={githubStatus}
                cliLoginSnippet={cliLoginSnippet}
                onOpenDocs={() => navigate('/docs')}
                onUpdateTenant={handleUpdateTenant}
                onCreateInvite={handleCreateInvite}
                onCreateCredential={handleCreateCredential}
                onSetDefaultCredential={handleSetDefaultCredential}
                onDeleteCredential={handleDeleteCredential}
                onDisconnectGitHub={handleDisconnectGitHub}
                onSaveGitHubPat={handleSaveGitHubPat}
                onDeleteGitHubPat={handleDeleteGitHubPat}
              />
            </div>
          )}
          </motion.div>
        </main>
      </div>

      <NewProjectModal
        open={newProjectOpen}
        githubRepos={githubRepos}
        onClose={() => setNewProjectOpen(false)}
        onCreate={handleCreateProject}
      />

      <DcvStreamModal
        worker={dcvState?.worker ?? null}
        ticket={dcvState?.ticket ?? null}
        onClose={() => setDcvState(null)}
      />

      <CommandPalette
        open={commandPaletteOpen}
        onOpenChange={setCommandPaletteOpen}
        onNavigateTab={(tab) => setActiveTab(tab)}
        onOpenDocs={() => navigate('/docs')}
        onSpawnMachine={() => {
          setActiveTab('studio');
          setRequestSpawnOpen(true);
        }}
        onNewProject={() => setNewProjectOpen(true)}
        onCopyCliInstall={() => {
          void navigator.clipboard?.writeText('curl -fsSL https://exorig.dev/install.sh | sh');
          notify(tx('Copied CLI install command to clipboard.', '已将 CLI 安装命令复制到剪贴板。'));
        }}
        workers={projectWorkers}
        onInspectWorker={(wid) => {
          setActiveTab('studio');
          notify(isZh ? `已在工作室中定位机器 ${wid}。` : `Focused machine ${wid} in Studio.`);
        }}
      />
    </div>
  );
};

export const App: React.FC = () => (
  <ErrorBoundary>
    <AuthProvider>
      <ConsoleShell />
    </AuthProvider>
  </ErrorBoundary>
);

export default App;
