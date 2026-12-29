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
import { CheckpointsPanel } from './components/CheckpointsPanel';
import { CommandPalette } from './components/CommandPalette';
import { ConnectorsPanel } from './components/ConnectorsPanel';
import { DcvStreamModal } from './components/DcvStreamModal';
import { DocsPage } from './components/DocsPage';
import { ErrorBoundary } from './components/ErrorBoundary';
import { ExoRigWordmark } from './components/ExoRigLogo';
import { EXORIG_EASE, EXORIG_PILL_SPRING, ScaleBar } from './components/MotionPrimitives';
import { FleetSummaryBar } from './components/FleetSummaryBar';
import { GitHubCallbackPage } from './components/GitHubCallbackPage';
import { GitHubRepoLink } from './components/GitHubRepoLink';
import { InviteRedeemView } from './components/InviteRedeemView';
import { LoginScreen } from './components/LoginScreen';
import { NewProjectModal } from './components/NewProjectModal';
import { ReposPanel } from './components/ReposPanel';
import { ShowcaseManagerPanel } from './components/ShowcaseManagerPanel';
import { TenantSettingsPanel } from './components/TenantSettingsPanel';
import { WorkersGridPanel } from './components/WorkersGridPanel';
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
  ConnectorAuditEntry,
  ConnectorRecord,
  ConnectorTemplate,
  CreateConnectorInput,
  CreateCredentialInput,
  CreateProjectInput,
  CredentialProfileMetadata,
  CredentialProvider,
  DisplayStreamTicket,
  FileLock,
  GitHubAccessibleRepo,
  GitHubConnectionStatus,
  LargeFilePolicy,
  ListWorkerArtifactsResponse,
  Project,
  ProjectRepoMount,
  PullWorkerArtifactResponse,
  PullWorkerArtifactsDirResponse,
  InterruptWorkerResponse,
  PushWorkerResult,
  SteerWorkerResponse,
  SyncWorkerMode,
  SyncWorkerResult,
  SemanticCheckpoint,
  SpawnWorkerInput,
  TenantInvite,
  TenantProfile,
  UpdateConnectorInput,
  UpdateProjectInput,
  WorkerLogsResponse,
  WorkerRecord,
  WorkspaceBudgetUsage,
} from './types/exorig';

type ConsoleTab = 'studio' | 'board' | 'showcase' | 'connectors' | 'checkpoints' | 'repos' | 'settings';

function nowTimeLabel(): string {
  return new Date().toISOString().slice(11, 19);
}

export const ConsoleShell: React.FC = () => {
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
  const [checkpoints, setCheckpoints] = useState<SemanticCheckpoint[]>(initialData.checkpoints);
  const [locks, setLocks] = useState<FileLock[]>(initialData.locks);
  const [studioBoardState, setStudioBoardState] = useState<BoardStateResponse | null>(null);
  const [studioBoardEvents, setStudioBoardEvents] = useState<BoardEvent[]>([]);

  const [dcvState, setDcvState] = useState<{ worker: WorkerRecord; ticket: DisplayStreamTicket } | null>(null);

  // Dynamic browser tab title (<View> · <ProjectName> — ExoRig)
  useEffect(() => {
    if (typeof document === 'undefined') return;
    if (routePath === '/docs') return;
    if (!session) {
      document.title = 'Sign In — ExoRig';
      return;
    }
    const tabLabels: Record<ConsoleTab, string> = {
      studio: 'Studio',
      board: 'Board',
      showcase: 'Showcase',
      repos: 'Repos',
      connectors: 'Connectors',
      checkpoints: 'Checkpoints',
      settings: 'Settings',
    };
    const projName =
      projects.find((p) => p.project_id === activeProjectId)?.name ||
      projects[0]?.name ||
      'Workspace';
    document.title = `${tabLabels[activeTab]} · ${projName} — ExoRig`;
  }, [activeTab, activeProjectId, projects, routePath, session]);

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
    setCheckpoints(initialData.checkpoints);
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
      apiClient.listCheckpoints(),
      apiClient.listFileLocks(),
    ]).then(([tRes, bRes, byokRes, credRes, ghStRes, ghRepoRes, pRes, wRes, aRes, cRes, lRes]) => {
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
      if (cRes.status === 'fulfilled') setCheckpoints(cRes.value);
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
        const detail = ev.message || ev.summary || 'Cloud Foreman requires operator attention.';
        notify(`Foreman Alert${ev.worker_id ? ` (${ev.worker_id})` : ''}: ${detail}`);
      } else if (ev.type === 'turn_completed' && ev.worker_id) {
        notify(`Turn finished on ${ev.worker_id}${ev.summary ? `: ${ev.summary}` : '.'}`);
      } else if (ev.type === 'turn_interrupted' && ev.worker_id) {
        notify(`Interrupted active turn on ${ev.worker_id}.`);
      } else if (ev.type === 'worker_unreachable' && ev.worker_id) {
        notify(`Worker ${ev.worker_id} became unreachable (billing stopped).`);
      }
    });

    return () => {
      disposed = true;
      if (refreshTimer !== null) window.clearTimeout(refreshTimer);
      unsubscribe();
    };
  }, [apiClient, session?.needs_onboarding, notify]);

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
        Signing you in...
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
      notify(`Created project "${created.name}".`);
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
    notify(`Created project "${created.name}".`);
  };

  const handleAddRepo = async (projectId: string, input: AddRepoInput) => {
    if (apiClient) {
      const added = await apiClient.addProjectRepo(projectId, input);
      setProjects((prev) =>
        prev.map((p) => (p.project_id === projectId ? { ...p, repos: [...p.repos, added] } : p)),
      );
      notify(`Attached repository "${added.alias}" at /workspace/${added.mount_path}.`);
      return;
    }

    const added: ProjectRepoMount = {
      ...input,
      repo_id: `rep-${Math.random().toString(36).slice(2, 7)}`,
      last_synced_at: 'just now',
    };
    setProjects((prev) =>
      prev.map((p) => (p.project_id === projectId ? { ...p, repos: [...p.repos, added] } : p)),
    );
    notify(`Attached repository "${added.alias}" at /workspace/${added.mount_path}.`);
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
    notify('Detached repository from project.');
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
              repos: p.repos.map((r) => ({ ...r, last_synced_at: 'just now' })),
            }
          : p,
      ),
    );
    notify('Synchronized mounted repositories into workspace.');
  };

  const handleUpdateProject = async (projectId: string, patch: UpdateProjectInput) => {
    if (apiClient) {
      const updated = await apiClient.updateProject(projectId, patch);
      setProjects((prev) => prev.map((p) => (p.project_id === projectId ? updated : p)));
      notify(
        updated.default_image_id
          ? `Default environment image set to ${updated.default_image_id}.`
          : 'Default environment image reset to Platform Default.',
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
        ? `Default environment image set to ${patch.default_image_id.trim()}.`
        : 'Default environment image reset to Platform Default.',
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
      title: 'Instruction sent',
      body: prompt,
    };
    setEvents((prev) => [userEvent, ...prev]);

    if (apiClient && worker) {
      void apiClient.sendPrompt(workerId, agent, prompt).catch((err: unknown) => {
        notify(err instanceof Error ? err.message : 'Failed to send instruction');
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
            title: `${agent} updated task plan`,
            body: `Working on "${prompt.slice(0, 80)}" in ${workerName}.`,
            plan_steps: [
              { label: 'Sync mounted project repositories', status: 'done' },
              { label: `Execute task: "${prompt.slice(0, 60)}"`, status: 'active' },
              { label: 'Verify checks & save checkpoint', status: 'pending' },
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
        notify(err instanceof Error ? err.message : 'Failed to open remote desktop');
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
              current_task: `Saving snapshot & switching to ${nextAgent}...`,
            }
          : w,
      ),
    );

    if (apiClient) {
      void apiClient
        .snapshotAndSwitchAgent(workerId, nextAgent, options)
        .then((updated) => {
          setWorkers((prev) => prev.map((w) => (w.worker_id === workerId ? updated : w)));
          notify(`Switched ${existing.name} to ${nextAgent}.`);
        })
        .catch((err: unknown) => {
          notify(err instanceof Error ? err.message : 'Failed to switch agent');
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
                current_task: `Resumed on ${nextAgent} from snapshot #${w.snapshot_seq + 1}`,
              }
            : w,
        ),
      );
      notify(`Snapshotted ${existing.name} and switched to ${nextAgent}.`);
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
      notify(`Queued prompt on ${workerId} (${res.queue.length} pending).`);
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
    notify(`Queued prompt on ${workerId}.`);
  };

  const handleClearWorkerQueue = async (workerId: string) => {
    if (apiClient) {
      const res = await apiClient.clearWorkerQueue(workerId);
      setWorkers((prev) =>
        prev.map((w) => (w.worker_id === workerId ? { ...w, prompt_queue: res.queue } : w)),
      );
      notify(`Cleared prompt queue on ${workerId}.`);
      return;
    }
    setWorkers((prev) =>
      prev.map((w) => (w.worker_id === workerId ? { ...w, prompt_queue: [] } : w)),
    );
    notify(`Cleared prompt queue on ${workerId}.`);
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
        notify(`Worker ${workerId} has no committed changes to push.`);
      } else {
        notify(
          res.pr_url
            ? `Pushed ${res.branch ?? 'branch'} and opened PR #${res.pr_number ?? ''}.`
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
        ? `Pushed ${demoBranch} and opened PR #101.`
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
            notify(`Stopped ${workerId} (WARNING: snapshot failed — ${stopped.last_snapshot_error})`);
          } else {
            notify(`Stopped ${workerId} (snapshot #${stopped.snapshot_seq}).`);
          }
        })
        .catch((err: unknown) => {
          notify(err instanceof Error ? err.message : `Failed to stop ${workerId}`);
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
              current_task: 'Stopped cleanly after state snapshot',
            }
          : w,
      ),
    );
    setBudget((prev) => ({
      ...prev,
      running_machines: Math.max(0, prev.running_machines - 1),
    }));
    notify(`Stopped ${workerId}.`);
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
              ? `Resuming ${existing.name} from snapshot...`
              : `Resumed ${existing.name}.`,
          );
        })
        .catch((err: unknown) => notify(err instanceof Error ? err.message : 'Resume failed'));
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
              current_task: `Restored from snapshot #${w.snapshot_seq}`,
            }
          : w,
      ),
    );
    setBudget((prev) => ({
      ...prev,
      running_machines: Math.min(prev.max_concurrent_machines, prev.running_machines + 1),
    }));
    notify(`Resumed ${workerId}.`);
  };

  const handleDeleteWorker = async (workerId: string, opts?: { force?: boolean }) => {
    if (apiClient) {
      try {
        const res = await apiClient.deleteWorker(workerId, opts);
        setWorkers((prev) => prev.filter((w) => w.worker_id !== workerId));
        notify(
          res.cleanup_verified
            ? `Deleted worker ${workerId} (instance terminated, volumes verified removed).`
            : `Deleted worker ${workerId}.`,
        );
      } catch (err: unknown) {
        if (err instanceof ApiError && err.status === 409 && err.code === 'unpushed_commits_present') {
          throw err;
        }
        notify(err instanceof Error ? err.message : `Failed to delete ${workerId}`);
      }
      return;
    }
    setWorkers((prev) => prev.filter((w) => w.worker_id !== workerId));
    notify(`Deleted worker ${workerId}.`);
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
        title: `Follow-up prompt -> ${workerName}`,
        body: trimmed,
      },
    ]);
    notify(`Dispatched follow-up prompt to ${workerName}.`);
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
      notify(`Pulled artifact ${pulled.filename} from ${workerId}.`);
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
    notify(`Pulled artifact ${pulled.filename} from ${workerId}.`);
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
      notify(`Pulled ${pulled.uploaded.length} artifact(s) from ${pulled.dir} on ${workerId}.`);
      return pulled;
    }
    const pulled: PullWorkerArtifactsDirResponse = {
      worker_id: workerId,
      dir,
      uploaded: [],
      errors: [],
    };
    notify(`Pulled folder ${dir} from ${workerId}.`);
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
          ? `Sync conflict on ${workerId}: ${synced.message ?? 'working tree conflict'}`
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
    notify(`Synced (${mode}) on ${workerId}.`);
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
      notify(res.interrupted ? `Interrupted active turn on ${workerId}.` : `No active turn running on ${workerId}.`);
      return res;
    }
    setWorkers((prev) =>
      prev.map((w) =>
        w.worker_id === workerId ? { ...w, active_turn: false, active_prompt: null } : w,
      ),
    );
    notify(`Interrupted active turn on ${workerId}.`);
    return { worker_id: workerId, interrupted: true, active_turn: false, queue_depth: 0 };
  };

  const handleSteerWorker = async (workerId: string, prompt: string): Promise<SteerWorkerResponse> => {
    const trimmed = prompt.trim();
    if (apiClient) {
      const res = await apiClient.steerWorker(workerId, trimmed);
      notify(`Steered ${workerId} onto new direction.`);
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
    notify(`Steered ${workerId} onto new direction.`);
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
      notify(`Extended ${workerId} deadline (+${addMinutes}m).`);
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
    notify(`Extended ${workerId} deadline (+${addMinutes}m).`);
  };

  const handleEmergencyStopAll = () => {
    setWorkers((prev) =>
      prev.map((w) => ({
        ...w,
        state: 'stopped',
        gpu_paused: true,
        desktop_available: false,
        hourly_rate_usd: 0,
        current_task: 'Stopped via Stop All · State saved safely',
      })),
    );
    setBudget((prev) => ({ ...prev, running_machines: 0 }));
    if (apiClient) void apiClient.emergencyStopAll();
    notify('All running machines stopped ($0.00/h compute).');
  };

  const handleSpawnWorker = async (input: SpawnWorkerInput) => {
    if (apiClient) {
      try {
        const created = await apiClient.spawnWorker(input);
        setWorkers((prev) => [created, ...prev]);
        setBudget((prev) => ({ ...prev, running_machines: prev.running_machines + 1 }));
        notify(`Launched ${created.name}.`);
      } catch (err: unknown) {
        notify(err instanceof Error ? err.message : 'Failed to launch cloud agent');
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
      current_task: 'Workspace ready for instructions',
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
    notify(`Launched ${created.name} (${input.preset}).`);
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
                current_task: 'Approved · Resuming work',
              }
            : w,
        ),
      );
    }
    if (apiClient && target) {
      void apiClient.resolveApproval(target.worker_id, requestId, decision);
    }
    notify(`Request ${decision}.`);
  };

  const handleExportCheckpoint = (
    checkpointId: string,
    repos: ProjectRepoMount[],
    overridePolicy?: LargeFilePolicy,
  ) => {
    if (apiClient && activeProject) {
      void apiClient
        .exportCheckpoint(checkpointId, activeProject.project_id, repos, overridePolicy)
        .then((exports) => {
          setCheckpoints((prev) =>
            prev.map((cp) => (cp.checkpoint_id === checkpointId ? { ...cp, exported_prs: exports } : cp)),
          );
          notify(`Exported ${checkpointId} to GitHub PRs.`);
        })
        .catch((err: unknown) => notify(err instanceof Error ? err.message : 'Export failed'));
      return;
    }

    const simulated = repos.map((r, idx) => ({
      repo_id: r.repo_id,
      alias: r.alias,
      git_url: r.git_url,
      mount_path: r.mount_path,
      skipped: false,
      branch: `exorig/cp-${checkpointId}`,
      pr_url: `${r.git_url.replace(/\.git$/, '')}/pull/${185 + idx}`,
      policy: overridePolicy ?? r.large_file_policy,
    }));
    setCheckpoints((prev) =>
      prev.map((cp) => (cp.checkpoint_id === checkpointId ? { ...cp, exported_prs: simulated } : cp)),
    );
    notify(`Exported ${checkpointId} across ${simulated.length} repository PR(s).`);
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
          current_task: 'Auto-stopped at 100% monthly budget cap',
        })),
      );
    }
  };

  type SidebarNavItem = {
    id: ConsoleTab | 'docs';
    group: 'WORKSPACE' | 'INFRASTRUCTURE' | 'ACCOUNT';
    label: string;
    icon: React.ReactNode;
    badge?: number;
  };

  const navItems: SidebarNavItem[] = [
    {
      id: 'studio',
      group: 'WORKSPACE',
      label: 'Studio',
      icon: <Sparkles className="w-4 h-4" />,
      badge: projectApprovals.filter((a) => a.status === 'pending').length || undefined,
    },
    {
      id: 'board',
      group: 'WORKSPACE',
      label: 'Board',
      icon: <ClipboardList className="w-4 h-4" />,
    },
    {
      id: 'showcase',
      group: 'WORKSPACE',
      label: 'Showcase',
      icon: <Globe className="w-4 h-4" />,
    },
    {
      id: 'repos',
      group: 'INFRASTRUCTURE',
      label: 'Repos',
      icon: <FolderGit2 className="w-4 h-4" />,
      badge: activeProject?.repos.length || undefined,
    },
    {
      id: 'connectors',
      group: 'INFRASTRUCTURE',
      label: 'Tools / Connectors',
      icon: <Wrench className="w-4 h-4" />,
    },
    {
      id: 'checkpoints',
      group: 'INFRASTRUCTURE',
      label: 'Checkpoints',
      icon: <Layers className="w-4 h-4" />,
      badge: projectCheckpoints.length || undefined,
    },
    {
      id: 'settings',
      group: 'ACCOUNT',
      label: 'Billing & Settings',
      icon: <Sliders className="w-4 h-4" />,
    },
    {
      id: 'docs',
      group: 'ACCOUNT',
      label: 'Docs & CLI',
      icon: <BookOpen className="w-4 h-4" />,
    },
  ];

  const navGroups: Array<'WORKSPACE' | 'INFRASTRUCTURE' | 'ACCOUNT'> = [
    'WORKSPACE',
    'INFRASTRUCTURE',
    'ACCOUNT',
  ];

  const budgetPct = Math.min(100, (budget.spent_usd / Math.max(budget.budget_usd_monthly, 1)) * 100);
  const currentTabLabel = navItems.find((i) => i.id === activeTab)?.label ?? 'Studio';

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
              subtitle={tenantProfile.name || budget.tenant_name || 'Workspace'}
            />
          </div>

          {/* Projects Section */}
          <div className="space-y-2">
            <div className="flex items-center justify-between px-1">
              <span className="text-[10px] font-mono uppercase tracking-[0.12em] text-slate-500">
                Projects ({projects.length})
              </span>
              <button
                type="button"
                onClick={() => setNewProjectOpen(true)}
                className="inline-flex items-center gap-1 text-[11px] font-medium text-cyan-400 hover:text-cyan-300 transition cursor-pointer"
              >
                <Plus className="w-3 h-3" />
                New Project
              </button>
            </div>

            <div className="exorig-well rounded-md p-2 space-y-2">
              {projects.length > 0 ? (
                <select
                  aria-label="Switch active project"
                  value={activeProject?.project_id ?? ''}
                  onChange={(e) => setActiveProjectId(e.target.value)}
                  className="w-full bg-[#0E1218] border border-white/[0.09] rounded-md px-2.5 py-1.5 text-xs font-medium text-white focus:outline-none focus:border-cyan-400/70 focus:ring-1 focus:ring-cyan-400/30"
                >
                  {projects.map((p) => (
                    <option key={p.project_id} value={p.project_id}>
                      {p.name} ({p.repos.length} {p.repos.length === 1 ? 'repo' : 'repos'})
                    </option>
                  ))}
                </select>
              ) : (
                <button
                  type="button"
                  onClick={() => setNewProjectOpen(true)}
                  className="w-full py-1.5 px-2.5 rounded-md border border-dashed border-white/[0.12] hover:border-cyan-400/50 text-xs text-slate-400 hover:text-cyan-300 transition cursor-pointer"
                >
                  + Create your first project
                </button>
              )}

              {isDemo && (
                <div className="pt-1.5 border-t border-white/[0.06]">
                  <select
                    aria-label="Switch sandbox workspace"
                    value={session.user.tenant_id}
                    onChange={(e) => switchDemoTenant(e.target.value)}
                    className="w-full bg-[#0E1218] border border-white/[0.08] rounded px-2 py-1 text-[11px] font-mono text-amber-300 focus:outline-none focus:border-cyan-400/70"
                  >
                    <option value="tenant-alpha">Demo: Alpha (57% spend)</option>
                    <option value="tenant-beta">Demo: Beta (84% warning)</option>
                  </select>
                </div>
              )}
            </div>
          </div>

          {/* Grouped Navigation with Shared-Element Sliding Capsule (C1) */}
          <LayoutGroup id="console-sidebar-nav">
            <nav aria-label="Workspace sections" className="space-y-4">
              {navGroups.map((group) => (
                <div key={group} className="space-y-1">
                  <div className="px-1.5 text-[10px] font-mono uppercase tracking-[0.12em] text-slate-500">
                    {group}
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
                {runningWorkers.length} running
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
              title="Sign out"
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
              href="https://github.com/exorig/exorig"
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
              title="Live control stream"
            />
            <h1 className="text-xs sm:text-sm font-semibold text-white tracking-tight">
              {activeProject ? activeProject.name : 'Workspace'}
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
              <span className="hidden sm:inline">Search</span>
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
                Open Showcase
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
                {isDemo ? 'Local Demo' : 'Live Mode'}
              </button>
            )}

            <button
              type="button"
              onClick={() => navigate('/docs')}
              className="hidden lg:inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-white/[0.08] bg-white/[0.03] hover:bg-white/[0.06] hover:border-white/[0.14] text-slate-300 hover:text-white text-xs font-medium transition cursor-pointer"
            >
              <BookOpen className="w-3.5 h-3.5 text-cyan-400" />
              Docs &amp; CLI
            </button>

            <GitHubRepoLink compactLabelOnMobile />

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
              Spawn Machine
            </button>

            <button
              type="button"
              onClick={handleEmergencyStopAll}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-rose-500/[0.08] hover:bg-rose-500/[0.16] border border-rose-500/30 hover:border-rose-500/45 text-rose-300 text-xs font-medium transition cursor-pointer"
            >
              <OctagonAlert className="w-3.5 h-3.5" />
              Stop All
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
                <div className="text-xs font-semibold tracking-tight text-white">Getting Started with Your Workspace</div>
                <span className="text-[11px] font-mono tabular-nums text-cyan-400">
                  {[hasAnyCredential, hasProjectWithRepo, hasAnyWorker].filter(Boolean).length} / 3 complete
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
                      <div className="text-xs font-medium text-white">1. Connect an AI Account</div>
                      <div className="text-[11px] text-slate-500">Subscription or API Key</div>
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
                      <div className="text-xs font-medium text-white">2. Create Project &amp; Repos</div>
                      <div className="text-[11px] text-slate-500">Mount 1..N Git repositories</div>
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
                      <div className="text-xs font-medium text-white">3. Launch your first Agent</div>
                      <div className="text-[11px] text-slate-500">Code CPU, GPU Render, or Desktop</div>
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
                          notify(`Dispatched task ${res.task.task_id} to Foreman board.`);
                        } else {
                          const res = await apiClient.postBoardEvent(pid, {
                            type: 'note',
                            message,
                          });
                          setStudioBoardEvents((prev) =>
                            prev.some((e) => e.seq === res.event.seq) ? prev : [...prev, res.event],
                          );
                          notify('Sent directive to Foreman via project board.');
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
                      notify(asTask ? 'Dispatched task to Foreman board.' : 'Sent message to Foreman.');
                    }}
                    onPauseRound={async () => {
                      const pid = activeProject?.project_id;
                      if (!pid) return;
                      if (apiClient) {
                        await apiClient.manageBoardRound(pid, { action: 'pause' });
                        const st = await apiClient.getBoardState(pid);
                        setStudioBoardState(st);
                      }
                      notify('Paused current project board round.');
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
                  notify('Posted note to project board.');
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
                  notify(`Created task ${res.task.task_id}.`);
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
                      ? `Task ${taskId} approved (rev #${opts.revision}).`
                      : `Task ${taskId} ${decision}.`,
                  );
                  return res.task;
                }
                return { task_id: taskId, title: taskId, status: decision };
              }}
              onManageRound={async (pid, input: { action: BoardRoundAction; budget_usd?: number; note?: string }) => {
                if (apiClient) {
                  await apiClient.manageBoardRound(pid, input);
                  notify(`Round updated (${input.action}).`);
                }
              }}
              onReleaseLock={async (pid, path) => {
                if (apiClient) {
                  await apiClient.releaseBoardLocks(pid, { paths: [path] });
                  notify(`Released lock on ${path}.`);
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
                  notify(`Saved showcase profile (@${res.profile.handle}).`);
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
                  throw new Error('Profile image upload requires a live ExoRig workspace connection.');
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
                notify(`Updated showcase ${slot}.`);
                return updated;
              }}
              onDeleteProfileAsset={async (slot) => {
                if (!apiClient) {
                  throw new Error('Profile image removal requires a live ExoRig workspace connection.');
                }
                const updated = await apiClient.deleteShowcaseProfileAsset(slot);
                notify(`Removed showcase ${slot}.`);
                return updated;
              }}
              onSaveProjectShowcase={async (pid, patch) => {
                if (apiClient) {
                  const saved = await apiClient.upsertProjectShowcase(pid, patch);
                  notify(
                    saved.published
                      ? `Published ${saved.title} to your public showcase.`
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
                  throw new Error('Media upload requires a live ExoRig workspace connection.');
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
                notify(`Uploaded showcase media ${file.name}.`);
                return reg.showcase ?? (await apiClient.getProjectShowcase(pid));
              }}
              onReorderMedia={async (pid, mediaIds) => {
                if (!apiClient) {
                  throw new Error('Reordering media requires a live ExoRig workspace connection.');
                }
                const saved = await apiClient.reorderShowcaseMedia(pid, mediaIds);
                notify('Updated media gallery order.');
                return saved;
              }}
              onApproveMedia={async (pid, mediaId) => {
                if (!apiClient) {
                  throw new Error('Approving drafts requires a live ExoRig workspace connection.');
                }
                const res = await apiClient.updateShowcaseMedia(pid, mediaId, {
                  status: 'published',
                });
                notify('Approved and published showcase media.');
                return res.showcase ?? (await apiClient.getProjectShowcase(pid));
              }}
              onDeleteMedia={async (pid, mediaId) => {
                if (apiClient) {
                  await apiClient.deleteShowcaseMedia(pid, mediaId);
                  notify('Removed showcase media.');
                }
              }}
              onUploadRelease={async (pid, file, opts) => {
                if (!apiClient) {
                  throw new Error('Release upload requires a live ExoRig workspace connection.');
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
                notify(`Published release v${opts.version} (${opts.platform}).`);
                return reg.showcase ?? (await apiClient.getProjectShowcase(pid));
              }}
              onApproveRelease={async (pid, releaseId) => {
                if (!apiClient) {
                  throw new Error('Approving drafts requires a live ExoRig workspace connection.');
                }
                const res = await apiClient.updateShowcaseRelease(pid, releaseId, {
                  status: 'published',
                });
                notify('Approved and published showcase release.');
                return res.showcase ?? (await apiClient.getProjectShowcase(pid));
              }}
              onDeleteRelease={async (pid, releaseId) => {
                if (apiClient) {
                  await apiClient.deleteShowcaseRelease(pid, releaseId);
                  notify('Removed showcase release.');
                }
              }}
              onCreatePost={async (pid, input) => {
                if (!apiClient) {
                  throw new Error('Creating updates requires a live ExoRig workspace connection.');
                }
                const res = await apiClient.createShowcasePost(pid, input);
                notify(`Saved update "${res.post.title}".`);
                return res;
              }}
              onUpdatePost={async (pid, postId, patch) => {
                if (!apiClient) {
                  throw new Error('Updating posts requires a live ExoRig workspace connection.');
                }
                const res = await apiClient.updateShowcasePost(pid, postId, patch);
                notify(`Updated "${res.post.title}".`);
                return res;
              }}
              onDeletePost={async (pid, postId) => {
                if (apiClient) {
                  await apiClient.deleteShowcasePost(pid, postId);
                  notify('Removed update post.');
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
                  notify(`Saved connector ${created.name}.`);
                  return created;
                }
                const hint = `••••${input.secret.slice(-4)}`;
                notify(`Saved connector ${input.name} (demo).`);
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
                  notify(`Updated connector ${updated.name}.`);
                  return updated;
                }
                notify(`Updated connector ${name} (demo).`);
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
                notify(`Deleted connector ${name}.`);
              }}
              onFetchAudit={async (name: string, limit = 50): Promise<ConnectorAuditEntry[]> => {
                if (apiClient) return apiClient.getConnectorAudit(name, limit);
                return [];
              }}
            />
          )}

          {activeTab === 'checkpoints' && (
            <CheckpointsPanel
              checkpoints={projectCheckpoints}
              locks={projectLocks}
              projectRepos={activeProject?.repos ?? []}
              onExportCheckpoint={handleExportCheckpoint}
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
          notify('Copied CLI install command to clipboard.');
        }}
        workers={projectWorkers}
        onInspectWorker={(wid) => {
          setActiveTab('studio');
          notify(`Focused machine ${wid} in Studio.`);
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
