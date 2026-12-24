import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Camera,
  ChevronDown,
  ChevronUp,
  Cpu,
  ExternalLink,
  GitPullRequest,
  Loader2,
  Monitor,
  Play,
  Plus,
  RefreshCw,
  ScrollText,
  Server,
  Square,
  Terminal,
  X,
} from 'lucide-react';
import type {
  ActualMachineProvider,
  AgentType,
  ComputeTier,
  CredentialProfileMetadata,
  CredentialProvider,
  DisplayMode,
  MachineOS,
  MachinePreset,
  MachineProviderKind,
  PricingMode,
  PushWorkerResult,
  SpawnWorkerInput,
  WorkerLogEntry,
  WorkerLogsResponse,
  WorkerRecord,
  WorkerState,
} from '../types/exorig';
import {
  normalizeIntegerDraftOnBlur,
  sanitizeIntegerDraft,
} from '../utils/numericInput';

interface WorkersGridPanelProps {
  workers: WorkerRecord[];
  credentials: CredentialProfileMetadata[];
  activeProjectId?: string;
  defaultPreset?: MachinePreset;
  defaultAgent?: AgentType;
  hardStopActive: boolean;
  externalOpenSpawn?: boolean;
  onExternalSpawnHandled?: () => void;
  onOpenDesktop: (worker: WorkerRecord) => void;
  onSnapshotAndSwitch: (workerId: string, nextAgent: AgentType) => void;
  onPushWorker?: (workerId: string) => Promise<PushWorkerResult>;
  onFetchWorkerLogs?: (workerId: string, since: number, tail?: number) => Promise<WorkerLogsResponse>;
  onStopWorker: (workerId: string) => void;
  onResumeWorker: (workerId: string) => void;
  onSpawnWorker: (input: SpawnWorkerInput) => void;
}

const PRESET_CARDS: Array<{
  id: MachinePreset;
  title: string;
  specs: string;
  price: string;
  os: MachineOS;
  compute: ComputeTier;
  display: DisplayMode;
  scratch_nvme: boolean;
}> = [
  {
    id: 'code-cpu',
    title: 'Code CPU',
    specs: 'Linux · 4 vCPU · Headless',
    price: '~$0.18/h',
    os: 'linux',
    compute: 'cpu-small',
    display: 'headless',
    scratch_nvme: false,
  },
  {
    id: 'gpu-render',
    title: 'GPU Render',
    specs: 'Linux · L4 GPU · Headless',
    price: '~$0.98/h',
    os: 'linux',
    compute: 'gpu-l4',
    display: 'headless',
    scratch_nvme: true,
  },
  {
    id: 'desktop-gpu',
    title: 'Desktop GPU',
    specs: 'Windows · L4 GPU · Remote Desktop',
    price: '~$1.35/h',
    os: 'windows',
    compute: 'gpu-l4',
    display: 'virtual-gui',
    scratch_nvme: true,
  },
];

const STATE_STYLES: Record<WorkerState, { label: string; badge: string; dot: string }> = {
  idle: { label: 'Idle', badge: 'bg-slate-800 text-slate-300 border-slate-700', dot: 'bg-slate-400' },
  booting: { label: 'Booting', badge: 'bg-sky-500/15 text-sky-300 border-sky-500/35', dot: 'bg-sky-400 animate-pulse' },
  provisioning: { label: 'Starting', badge: 'bg-sky-500/15 text-sky-300 border-sky-500/35', dot: 'bg-sky-400 animate-pulse' },
  restoring: { label: 'Restoring', badge: 'bg-indigo-500/15 text-indigo-300 border-indigo-500/35', dot: 'bg-indigo-400 animate-pulse' },
  running: { label: 'Running', badge: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35', dot: 'bg-emerald-400 animate-pulse' },
  awaiting_approval: { label: 'Awaiting Approval', badge: 'bg-amber-500/15 text-amber-300 border-amber-500/40', dot: 'bg-amber-400' },
  snapshotting: { label: 'Saving State', badge: 'bg-violet-500/15 text-violet-300 border-violet-500/35', dot: 'bg-violet-400 animate-pulse' },
  stopped: { label: 'Stopped', badge: 'bg-slate-900 text-slate-400 border-slate-700', dot: 'bg-slate-500' },
};

function presetLabelForWorker(worker: WorkerRecord): string {
  if (worker.spec.display === 'virtual-gui') return 'Desktop GPU';
  if (worker.spec.compute.startsWith('gpu-')) return 'GPU Render';
  return 'Code CPU';
}

function providerForAgent(agent: AgentType): CredentialProvider {
  switch (agent) {
    case 'claude-code':
      return 'anthropic';
    case 'codex':
      return 'openai';
    case 'antigravity':
      return 'google';
  }
}

function providerBadgeInfo(provider?: ActualMachineProvider): { label: string; cls: string } | null {
  switch (provider) {
    case 'aws-ec2':
      return {
        label: 'AWS',
        cls: 'bg-amber-500/10 border-amber-500/30 text-amber-200',
      };
    case 'modal':
      return {
        label: 'Modal',
        cls: 'bg-emerald-500/10 border-emerald-500/30 text-emerald-200',
      };
    case 'mock':
      return {
        label: 'Simulated',
        cls: 'bg-slate-800 border-slate-700 text-slate-300',
      };
    default:
      return null;
  }
}

export const WorkersGridPanel: React.FC<WorkersGridPanelProps> = ({
  workers,
  credentials,
  activeProjectId,
  defaultPreset = 'code-cpu',
  defaultAgent = 'claude-code',
  hardStopActive,
  externalOpenSpawn,
  onExternalSpawnHandled,
  onOpenDesktop,
  onSnapshotAndSwitch,
  onPushWorker,
  onFetchWorkerLogs,
  onStopWorker,
  onResumeWorker,
  onSpawnWorker,
}) => {
  const [switchModalWorker, setSwitchModalWorker] = useState<WorkerRecord | null>(null);
  const [targetAgent, setTargetAgent] = useState<AgentType>('codex');
  const [spawnModalOpen, setSpawnModalOpen] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [pushingWorkerId, setPushingWorkerId] = useState<string | null>(null);
  const [pushResults, setPushResults] = useState<Record<string, PushWorkerResult>>({});
  const [pushErrors, setPushErrors] = useState<Record<string, string>>({});
  const [openLogsWorkerId, setOpenLogsWorkerId] = useState<string | null>(null);
  const [logsByWorker, setLogsByWorker] = useState<Record<string, WorkerLogEntry[]>>({});
  const [logsLoading, setLogsLoading] = useState(false);
  const [logsError, setLogsError] = useState<string | null>(null);
  const logCursorRef = useRef<Record<string, number>>({});
  const logContainerRef = useRef<HTMLDivElement | null>(null);

  const initialPreset = PRESET_CARDS.find((p) => p.id === defaultPreset) ?? PRESET_CARDS[0];
  const [spawnForm, setSpawnForm] = useState<SpawnWorkerInput>({
    project_id: activeProjectId,
    name: 'agent-01',
    agent: defaultAgent,
    credential_id: 'auto',
    preset: initialPreset.id,
    provider: 'auto',
    os: initialPreset.os,
    compute: initialPreset.compute,
    display: initialPreset.display,
    pricing: 'spot',
    image_id: '',
    vcpu: 4,
    memory_gb: 8,
    scratch_nvme: initialPreset.scratch_nvme,
    ttl_idle_minutes: 20,
    ttl_max_minutes: 240,
  });
  const [ttlIdleDraft, setTtlIdleDraft] = useState<string>('20');

  useEffect(() => {
    if (externalOpenSpawn) {
      setSpawnModalOpen(true);
      onExternalSpawnHandled?.();
    }
  }, [externalOpenSpawn, onExternalSpawnHandled]);

  useEffect(() => {
    if (!openLogsWorkerId || !onFetchWorkerLogs) return;
    let cancelled = false;
    const workerId = openLogsWorkerId;

    const pollLogs = async (isInitial: boolean) => {
      if (isInitial) {
        setLogsLoading(true);
        setLogsError(null);
      }
      try {
        const since = logCursorRef.current[workerId] ?? 0;
        const res = await onFetchWorkerLogs(workerId, since, since === 0 ? 200 : undefined);
        if (cancelled) return;
        if (res.entries.length > 0) {
          setLogsByWorker((prev) => {
            const existing = prev[workerId] ?? [];
            const seen = new Set(existing.map((e) => e.seq));
            const merged = [...existing];
            for (const entry of res.entries) {
              if (!seen.has(entry.seq)) {
                merged.push(entry);
                seen.add(entry.seq);
              }
            }
            return { ...prev, [workerId]: merged.slice(-1000) };
          });
        }
        if (res.next_since > since) {
          logCursorRef.current[workerId] = res.next_since;
        }
        setLogsError(null);
      } catch (err: unknown) {
        if (!cancelled) {
          setLogsError(err instanceof Error ? err.message : 'Failed to fetch worker logs');
        }
      } finally {
        if (!cancelled && isInitial) {
          setLogsLoading(false);
        }
      }
    };

    void pollLogs(true);
    const timer = window.setInterval(() => {
      void pollLogs(false);
    }, 2000);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [openLogsWorkerId, onFetchWorkerLogs]);

  useEffect(() => {
    const el = logContainerRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [openLogsWorkerId, logsByWorker]);

  const activeCount = workers.filter(
    (w) => w.state === 'running' || w.state === 'snapshotting' || w.state === 'booting' || w.state === 'provisioning',
  ).length;

  const selectPreset = (presetId: MachinePreset) => {
    const p = PRESET_CARDS.find((c) => c.id === presetId) ?? PRESET_CARDS[0];
    setSpawnForm((prev) => ({
      ...prev,
      preset: p.id,
      os: p.os,
      compute: p.compute,
      display: p.display,
      scratch_nvme: p.scratch_nvme,
    }));
  };

  const openSwitchModal = (worker: WorkerRecord) => {
    setSwitchModalWorker(worker);
    const alternatives: AgentType[] = ['claude-code', 'codex', 'antigravity'];
    setTargetAgent(alternatives.find((a) => a !== worker.agent) ?? 'codex');
  };

  const handleConfirmSwitch = () => {
    if (!switchModalWorker) return;
    onSnapshotAndSwitch(switchModalWorker.worker_id, targetAgent);
    setSwitchModalWorker(null);
  };

  const handlePushBranch = async (workerId: string) => {
    if (!onPushWorker) return;
    setPushingWorkerId(workerId);
    setPushErrors((prev) => {
      const next = { ...prev };
      delete next[workerId];
      return next;
    });
    try {
      const res = await onPushWorker(workerId);
      setPushResults((prev) => ({ ...prev, [workerId]: res }));
    } catch (err: unknown) {
      setPushErrors((prev) => ({
        ...prev,
        [workerId]: err instanceof Error ? err.message : 'Failed to push worker branch',
      }));
    } finally {
      setPushingWorkerId((curr) => (curr === workerId ? null : curr));
    }
  };

  const handleSpawnSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const parsedTtl = Number.parseInt(ttlIdleDraft, 10);
    const ttlIdleMinutes =
      Number.isFinite(parsedTtl) ? Math.min(120, Math.max(5, parsedTtl)) : spawnForm.ttl_idle_minutes;
    const customImage = spawnForm.image_id?.trim() || undefined;
    onSpawnWorker({
      ...spawnForm,
      image_id: customImage,
      ttl_idle_minutes: ttlIdleMinutes,
      project_id: activeProjectId,
    });
    setSpawnModalOpen(false);
    setTtlIdleDraft(String(ttlIdleMinutes));
    setSpawnForm((prev) => ({
      ...prev,
      image_id: '',
      ttl_idle_minutes: ttlIdleMinutes,
      name: `agent-${Math.floor(10 + Math.random() * 89)}`,
    }));
  };

  return (
    <section className="rounded-xl border border-slate-800/90 bg-[#0e121b] overflow-hidden">
      <div className="px-5 py-4 border-b border-slate-800/80 flex flex-wrap items-center justify-between gap-3 bg-[#111622]">
        <div className="flex items-center gap-2.5">
          <div className="h-8 w-8 rounded-lg bg-emerald-500/10 border border-emerald-500/25 flex items-center justify-center text-emerald-400">
            <Server className="w-4 h-4" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-semibold text-white tracking-tight">Project Agents &amp; Cloud Machines</h2>
              <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-slate-800 text-slate-300 border border-slate-700">
                {activeCount} running
              </span>
            </div>
            <p className="text-xs text-slate-400">
              Auto-snapshots state on idle · Pauses compute while waiting on you
            </p>
          </div>
        </div>

        <button
          type="button"
          disabled={hardStopActive}
          onClick={() => setSpawnModalOpen(true)}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-cyan-500 hover:bg-cyan-400 disabled:opacity-40 text-slate-950 text-xs font-semibold transition cursor-pointer"
        >
          <Plus className="w-3.5 h-3.5" />
          New Agent
        </button>
      </div>

      <div className="p-4 space-y-3">
        {workers.length === 0 ? (
          <div className="rounded-xl border border-dashed border-slate-800 p-8 text-center space-y-2.5">
            <Server className="w-6 h-6 text-slate-500 mx-auto" />
            <div className="text-xs font-medium text-slate-300">No cloud agents running</div>
            <p className="text-xs text-slate-500 max-w-xs mx-auto">
              Launch a Code CPU, GPU Render, or Desktop GPU machine with your chosen coding agent.
            </p>
            <button
              type="button"
              disabled={hardStopActive}
              onClick={() => setSpawnModalOpen(true)}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-500/40 text-cyan-200 text-xs font-semibold transition cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              Launch First Agent
            </button>
          </div>
        ) : (
          workers.map((worker) => {
            const st = STATE_STYLES[worker.state];
            return (
              <div
                key={worker.worker_id}
                className="rounded-xl border border-slate-800/90 bg-[#0a0d14] p-4 space-y-3 hover:border-slate-700 transition"
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold text-white">{worker.name}</span>
                      <span className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-slate-900 border border-slate-800 text-cyan-300">
                        {presetLabelForWorker(worker)}
                      </span>
                      {(() => {
                        const badge = providerBadgeInfo(worker.actual_provider);
                        if (!badge) return null;
                        return (
                          <span
                            title={
                              worker.routing_reason
                                ? `Routed via ${badge.label}: ${worker.routing_reason}`
                                : `Compute provider: ${badge.label}`
                            }
                            className={`text-[10px] font-mono px-1.5 py-0.5 rounded border ${badge.cls}`}
                          >
                            {badge.label}
                          </span>
                        );
                      })()}
                    </div>
                    <div className="flex flex-wrap items-center gap-2 mt-1 text-[11px] font-mono text-slate-400">
                      <span className="text-slate-200">{worker.agent}</span>
                      {worker.credential_label && (
                        <>
                          <span>·</span>
                          <span className="text-violet-300">{worker.credential_label}</span>
                        </>
                      )}
                      <span>·</span>
                      <span className="inline-flex items-center gap-1">
                        {worker.spec.os === 'windows' ? (
                          <Monitor className="w-3 h-3 text-sky-400" />
                        ) : (
                          <Terminal className="w-3 h-3 text-emerald-400" />
                        )}
                        {worker.spec.os}
                      </span>
                      <span>·</span>
                      <span className="inline-flex items-center gap-1">
                        <Cpu className="w-3 h-3" />
                        {worker.spec.compute}
                      </span>
                      <span>·</span>
                      <span className={worker.gpu_paused ? 'text-emerald-400' : 'text-slate-300'}>
                        {worker.gpu_paused ? '$0.00/h (paused)' : `$${worker.hourly_rate_usd.toFixed(2)}/h`}
                      </span>
                    </div>
                  </div>

                  <span
                    className={`inline-flex items-center gap-1.5 text-[11px] font-mono px-2.5 py-0.5 rounded-full border shrink-0 ${st.badge}`}
                  >
                    <span className={`h-1.5 w-1.5 rounded-full ${st.dot}`} />
                    {st.label}
                  </span>
                </div>

                <div className="rounded-lg bg-[#0e121b] border border-slate-800/80 px-3 py-2 text-xs text-slate-300">
                  {worker.current_task}
                </div>

                {worker.error_message && (
                  <div className="rounded-lg border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-200">
                    {worker.error_message}
                  </div>
                )}

                {worker.last_snapshot_error && (
                  <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200 flex items-start gap-2">
                    <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
                    <div>
                      <span className="font-semibold text-amber-100">Snapshot warning: </span>
                      <span>{worker.last_snapshot_error}</span>
                    </div>
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-slate-800/70">
                  {worker.spec.display === 'virtual-gui' && (
                    <button
                      type="button"
                      disabled={!worker.desktop_available || worker.state !== 'running'}
                      onClick={() => onOpenDesktop(worker)}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-cyan-500 hover:bg-cyan-400 disabled:bg-slate-800 disabled:text-slate-500 text-slate-950 font-semibold text-xs transition cursor-pointer"
                    >
                      <Monitor className="w-3.5 h-3.5" />
                      Open Desktop
                    </button>
                  )}

                  <button
                    type="button"
                    disabled={hardStopActive}
                    onClick={() => openSwitchModal(worker)}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-slate-800/90 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs font-medium disabled:opacity-40 transition cursor-pointer"
                  >
                    <RefreshCw className="w-3.5 h-3.5 text-violet-300" />
                    Switch Agent
                  </button>

                  {worker.state !== 'stopped' && onPushWorker && (
                    <button
                      type="button"
                      disabled={pushingWorkerId === worker.worker_id}
                      onClick={() => void handlePushBranch(worker.worker_id)}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/35 text-emerald-200 text-xs font-medium disabled:opacity-50 transition cursor-pointer"
                    >
                      {pushingWorkerId === worker.worker_id ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <GitPullRequest className="w-3.5 h-3.5 text-emerald-300" />
                      )}
                      {pushingWorkerId === worker.worker_id ? 'Pushing...' : 'Push Branch / PR'}
                    </button>
                  )}

                  {onFetchWorkerLogs && (
                    <button
                      type="button"
                      onClick={() =>
                        setOpenLogsWorkerId((curr) => (curr === worker.worker_id ? null : worker.worker_id))
                      }
                      className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-medium transition cursor-pointer ${
                        openLogsWorkerId === worker.worker_id
                          ? 'bg-cyan-500/15 border-cyan-500/40 text-cyan-200'
                          : 'bg-slate-800/90 hover:bg-slate-700 border-slate-700 text-slate-200'
                      }`}
                    >
                      <ScrollText className="w-3.5 h-3.5 text-cyan-300" />
                      Logs
                    </button>
                  )}

                  {worker.state === 'stopped' ? (
                    <button
                      type="button"
                      disabled={hardStopActive}
                      onClick={() => onResumeWorker(worker.worker_id)}
                      className="ml-auto inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/35 text-emerald-300 text-xs font-medium disabled:opacity-40 transition cursor-pointer"
                    >
                      <Play className="w-3.5 h-3.5" />
                      Resume
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => onStopWorker(worker.worker_id)}
                      className="ml-auto inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-900 hover:bg-rose-500/15 border border-slate-700 hover:border-rose-500/40 text-slate-300 hover:text-rose-200 text-xs font-medium transition cursor-pointer"
                    >
                      <Square className="w-3 h-3" />
                      Stop
                    </button>
                  )}
                </div>

                {pushErrors[worker.worker_id] && (
                  <div className="rounded-lg border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-200">
                    {pushErrors[worker.worker_id]}
                  </div>
                )}

                {pushResults[worker.worker_id] && (
                  <div className="rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-3 py-2 text-[11px] flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono text-emerald-200">
                      {pushResults[worker.worker_id].status === 'no_changes'
                        ? `No uncommitted changes on ${pushResults[worker.worker_id].branch ?? 'workspace'}`
                        : `Pushed ${pushResults[worker.worker_id].branch ?? 'branch'}${
                            pushResults[worker.worker_id].commit_sha
                              ? ` (${pushResults[worker.worker_id].commit_sha!.slice(0, 7)})`
                              : ''
                          }`}
                    </span>
                    {pushResults[worker.worker_id].pr_url && (
                      <a
                        href={pushResults[worker.worker_id].pr_url}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 font-medium text-cyan-300 hover:text-cyan-200 underline underline-offset-2"
                      >
                        Open PR on GitHub
                        {pushResults[worker.worker_id].pr_number
                          ? ` #${pushResults[worker.worker_id].pr_number}`
                          : ''}
                        <ExternalLink className="w-3 h-3" />
                      </a>
                    )}
                  </div>
                )}

                {openLogsWorkerId === worker.worker_id && (
                  <div
                    data-testid={`worker-logs-drawer-${worker.worker_id}`}
                    className="rounded-lg border border-slate-800 bg-[#07090e] overflow-hidden"
                  >
                    <div className="px-3 py-1.5 border-b border-slate-800/90 bg-[#0d111a] flex items-center justify-between text-[11px] font-mono text-slate-400">
                      <span className="flex items-center gap-1.5">
                        <Terminal className="w-3 h-3 text-cyan-400" />
                        Live Output · {worker.worker_id}
                      </span>
                      <span className="text-slate-500">
                        {logsLoading ? 'Loading...' : `${(logsByWorker[worker.worker_id] ?? []).length} lines`}
                      </span>
                    </div>
                    <div
                      ref={logContainerRef}
                      className="max-h-56 overflow-y-auto p-3 font-mono text-[11px] space-y-1 leading-relaxed"
                    >
                      {logsError && <div className="text-rose-300">{logsError}</div>}
                      {(logsByWorker[worker.worker_id] ?? []).length === 0 && !logsLoading && !logsError ? (
                        <div className="text-slate-500">Waiting for worker output...</div>
                      ) : (
                        (logsByWorker[worker.worker_id] ?? []).map((entry) => (
                          <div
                            key={entry.seq}
                            className={
                              entry.level === 'error'
                                ? 'text-rose-300'
                                : entry.level === 'warn'
                                  ? 'text-amber-300'
                                  : 'text-slate-200'
                            }
                          >
                            <span className="text-slate-500 mr-1.5">[{entry.timestamp}]</span>
                            <span className="text-cyan-400 mr-1.5">[{entry.source}]</span>
                            <span className="whitespace-pre-wrap break-words">{entry.message}</span>
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* Switch Agent Modal */}
      {switchModalWorker && (
        <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-xl border border-slate-700 bg-[#0e121b] shadow-2xl overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between bg-[#111622]">
              <div className="flex items-center gap-2">
                <Camera className="w-4 h-4 text-violet-400" />
                <h3 className="text-sm font-semibold text-white">Save Snapshot &amp; Switch Agent</h3>
              </div>
              <button
                type="button"
                onClick={() => setSwitchModalWorker(null)}
                className="text-slate-400 hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 space-y-4">
              <p className="text-xs text-slate-300 leading-relaxed">
                <span className="font-mono text-cyan-300">{switchModalWorker.name}</span> will snapshot its current
                session and workspace state to encrypted cloud storage, then hand off cleanly to the selected agent.
              </p>

              <div className="grid grid-cols-3 gap-2">
                {(['claude-code', 'codex', 'antigravity'] as AgentType[]).map((ag) => (
                  <button
                    key={ag}
                    type="button"
                    onClick={() => setTargetAgent(ag)}
                    className={`px-2.5 py-2 rounded-lg border text-xs font-mono transition cursor-pointer ${
                      targetAgent === ag
                        ? 'bg-cyan-500/20 border-cyan-400 text-cyan-200'
                        : 'bg-[#090b10] border-slate-800 text-slate-400 hover:border-slate-600'
                    }`}
                  >
                    {ag}
                  </button>
                ))}
              </div>

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setSwitchModalWorker(null)}
                  className="px-3.5 py-2 rounded-lg border border-slate-700 text-xs text-slate-300 hover:bg-slate-800 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleConfirmSwitch}
                  className="px-4 py-2 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-semibold text-xs cursor-pointer"
                >
                  Snapshot &amp; Switch
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* + New Agent Modal with 3 Preset Machine Cards + Collapsible Advanced */}
      {spawnModalOpen && (
        <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto">
          <div className="w-full max-w-xl rounded-2xl border border-slate-700 bg-[#0e121b] shadow-2xl overflow-hidden my-6">
            <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between bg-[#111622]">
              <div>
                <h3 className="text-sm font-semibold text-white">Launch Cloud Agent</h3>
                <p className="text-xs text-slate-400">Pick an agent and cloud machine preset</p>
              </div>
              <button
                type="button"
                onClick={() => setSpawnModalOpen(false)}
                className="text-slate-400 hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSpawnSubmit} className="p-5 space-y-4 text-xs">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="space-y-1.5">
                  <span className="text-slate-300 font-medium">Agent Name</span>
                  <input
                    required
                    value={spawnForm.name}
                    onChange={(e) => setSpawnForm({ ...spawnForm, name: e.target.value })}
                    className="w-full px-3 py-2 rounded-lg bg-[#090b10] border border-slate-700 text-slate-100 font-mono"
                  />
                </label>

                <div className="space-y-1.5">
                  <span className="text-slate-300 font-medium block">AI Coding Agent</span>
                  <div className="grid grid-cols-3 gap-1.5">
                    {(
                      [
                        { id: 'claude-code', label: 'Claude' },
                        { id: 'codex', label: 'Codex' },
                        { id: 'antigravity', label: 'Antigravity' },
                      ] as Array<{ id: AgentType; label: string }>
                    ).map((ag) => (
                      <button
                        key={ag.id}
                        type="button"
                        onClick={() => setSpawnForm({ ...spawnForm, agent: ag.id, credential_id: 'auto' })}
                        className={`px-2 py-2 rounded-lg border font-medium transition cursor-pointer ${
                          spawnForm.agent === ag.id
                            ? 'bg-cyan-500/20 border-cyan-400 text-cyan-200'
                            : 'bg-[#090b10] border-slate-800 text-slate-400 hover:border-slate-600'
                        }`}
                      >
                        {ag.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {/* Account Pool Selector */}
              <label className="block space-y-1.5">
                <span className="text-slate-300 font-medium">Account Pool</span>
                <select
                  aria-label="Select AI account for agent"
                  value={spawnForm.credential_id ?? 'auto'}
                  onChange={(e) => setSpawnForm({ ...spawnForm, credential_id: e.target.value })}
                  className="w-full px-3 py-2 rounded-lg bg-[#090b10] border border-slate-700 font-mono text-xs text-slate-100 focus:outline-none focus:border-cyan-500"
                >
                  <option value="auto">Auto (balance across accounts)</option>
                  {credentials
                    .filter((c) => c.provider === providerForAgent(spawnForm.agent))
                    .map((c) => (
                      <option key={c.credential_id} value={c.credential_id}>
                        {c.label} · {c.auth_mode === 'api_key' ? 'API Key' : 'Subscription'} (••••{c.last4 ?? '****'},{' '}
                        {c.active_workers ?? 0} active)
                      </option>
                    ))}
                </select>
              </label>

              {/* 3 Preset Machine Cards */}
              <div className="space-y-2">
                <span className="text-slate-300 font-medium block">Machine Preset</span>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  {PRESET_CARDS.map((card) => {
                    const selected = spawnForm.preset === card.id;
                    return (
                      <button
                        key={card.id}
                        type="button"
                        onClick={() => selectPreset(card.id)}
                        className={`p-3.5 rounded-xl border text-left transition cursor-pointer ${
                          selected
                            ? 'bg-cyan-500/15 border-cyan-400 text-white shadow-[0_0_16px_rgba(34,211,238,0.12)]'
                            : 'bg-[#090b10] border-slate-800 text-slate-300 hover:border-slate-600'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-1">
                          <span className="font-semibold text-xs">{card.title}</span>
                          <span className="font-mono text-[11px] text-cyan-300">{card.price}</span>
                        </div>
                        <div className="text-[11px] text-slate-400 mt-1.5 leading-snug">{card.specs}</div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Collapsible Advanced Options */}
              <div className="rounded-xl border border-slate-800 bg-[#0a0d14] overflow-hidden">
                <button
                  type="button"
                  onClick={() => setShowAdvanced((v) => !v)}
                  className="w-full px-3.5 py-2.5 flex items-center justify-between text-xs font-medium text-slate-300 hover:text-white cursor-pointer"
                >
                  <span>Advanced compute &amp; auto-stop options</span>
                  {showAdvanced ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
                </button>

                {showAdvanced && (
                  <div className="px-3.5 pb-3.5 pt-1 grid grid-cols-2 sm:grid-cols-5 gap-3 border-t border-slate-800/80">
                    <label className="space-y-1 col-span-2 sm:col-span-2">
                      <span className="text-slate-400">Compute Provider</span>
                      <select
                        aria-label="Compute Provider"
                        value={spawnForm.provider}
                        onChange={(e) =>
                          setSpawnForm({ ...spawnForm, provider: e.target.value as MachineProviderKind })
                        }
                        className="w-full px-2.5 py-1.5 rounded bg-[#090b10] border border-slate-700 font-mono text-slate-100"
                      >
                        <option value="auto">Auto (AWS + Modal)</option>
                        <option value="aws-ec2">AWS EC2</option>
                        <option value="modal">Modal GPU</option>
                      </select>
                    </label>

                    <label className="space-y-1">
                      <span className="text-slate-400">Pricing</span>
                      <select
                        value={spawnForm.pricing}
                        onChange={(e) => setSpawnForm({ ...spawnForm, pricing: e.target.value as PricingMode })}
                        className="w-full px-2.5 py-1.5 rounded bg-[#090b10] border border-slate-700 font-mono text-slate-100"
                      >
                        <option value="spot">Spot (cheaper)</option>
                        <option value="on-demand">On-Demand</option>
                      </select>
                    </label>

                    <label className="space-y-1">
                      <span className="text-slate-400">Compute Tier</span>
                      <select
                        value={spawnForm.compute}
                        onChange={(e) => setSpawnForm({ ...spawnForm, compute: e.target.value as ComputeTier })}
                        className="w-full px-2.5 py-1.5 rounded bg-[#090b10] border border-slate-700 font-mono text-slate-100"
                      >
                        <option value="cpu-small">cpu-small</option>
                        <option value="cpu-large">cpu-large</option>
                        <option value="gpu-l4">gpu-l4</option>
                        <option value="gpu-a10g">gpu-a10g</option>
                      </select>
                    </label>

                    <label className="space-y-1">
                      <span className="text-slate-400">Idle Auto-Stop (m)</span>
                      <input
                        type="text"
                        inputMode="numeric"
                        pattern="[0-9]*"
                        value={ttlIdleDraft}
                        onChange={(e) => setTtlIdleDraft(sanitizeIntegerDraft(e.target.value))}
                        onBlur={() => setTtlIdleDraft((prev) => normalizeIntegerDraftOnBlur(prev, 5, 120))}
                        placeholder="20"
                        className="w-full px-2.5 py-1.5 rounded bg-[#090b10] border border-slate-700 font-mono text-slate-100"
                      />
                    </label>

                    <label className="flex items-center gap-2 pt-5 text-slate-300 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={spawnForm.scratch_nvme}
                        onChange={(e) => setSpawnForm({ ...spawnForm, scratch_nvme: e.target.checked })}
                        className="rounded border-slate-700 bg-[#090b10]"
                      />
                      Fast NVMe Scratch
                    </label>

                    {spawnForm.preset === 'code-cpu' && (
                      <div className="space-y-1.5 col-span-2 sm:col-span-5">
                        <span className="text-slate-400 block">CPU Cores (Code CPU)</span>
                        <div className="flex flex-wrap items-center gap-2">
                          {([4, 8, 16] as const).map((cores) => {
                            const active = (spawnForm.vcpu ?? 4) === cores;
                            return (
                              <button
                                key={cores}
                                type="button"
                                aria-pressed={active}
                                onClick={() =>
                                  setSpawnForm({
                                    ...spawnForm,
                                    vcpu: cores,
                                    memory_gb: cores * 2,
                                  })
                                }
                                className={`px-3 py-1.5 rounded-lg border font-mono text-xs transition cursor-pointer ${
                                  active
                                    ? 'bg-cyan-500/20 border-cyan-400 text-cyan-200'
                                    : 'bg-[#090b10] border-slate-700 text-slate-300 hover:border-slate-500'
                                }`}
                              >
                                {cores} vCPU
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    <label className="space-y-1 col-span-2 sm:col-span-5">
                      <span className="text-slate-400">Environment Image (optional)</span>
                      <input
                        type="text"
                        value={spawnForm.image_id ?? ''}
                        onChange={(e) => setSpawnForm({ ...spawnForm, image_id: e.target.value })}
                        placeholder="Default cloud image (or custom ECR/registry tag)"
                        spellCheck={false}
                        className="w-full px-2.5 py-1.5 rounded bg-[#090b10] border border-slate-700 font-mono text-xs text-slate-100 placeholder:text-slate-600 focus:outline-none focus:border-cyan-500"
                      />
                    </label>
                  </div>
                )}
              </div>

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setSpawnModalOpen(false)}
                  className="px-3.5 py-2 rounded-lg border border-slate-700 text-slate-300 hover:bg-slate-800 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-semibold cursor-pointer"
                >
                  Launch Machine
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </section>
  );
};
