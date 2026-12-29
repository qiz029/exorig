import React, { useEffect, useState } from 'react';
import { motion } from 'motion/react';
import { DURATION_PANEL, EXORIG_EASE } from './MotionPrimitives';
import {
  CheckCircle2,
  ClipboardList,
  Clock,
  DollarSign,
  ExternalLink,
  GitCommit,
  Layers,
  Loader2,
  Lock,
  MessageSquarePlus,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Send,
  ShieldAlert,
  Unlock,
  X,
  XCircle,
} from 'lucide-react';
import type {
  AccountOverviewResponse,
  BoardEvent,
  BoardRoundAction,
  BoardStateResponse,
  BoardTask,
} from '../types/exorig';
import {
  formatUsd,
  normalizeIntegerDraftOnBlur,
  sanitizeIntegerDraft,
} from '../utils/numericInput';

interface BoardPanelProps {
  projectId: string;
  projectName?: string;
  onFetchBoardState: (projectId: string) => Promise<BoardStateResponse>;
  onFetchBoardEvents: (projectId: string, since?: number) => Promise<{ events: BoardEvent[]; head_seq: number }>;
  onSubscribeBoardStream?: (projectId: string, since: number, onEvent: (ev: BoardEvent) => void) => () => void;
  onPostBoardNote: (projectId: string, message: string) => Promise<BoardEvent>;
  onCreateTask: (
    projectId: string,
    input: {
      title: string;
      description?: string;
      base_revision?: string;
      lock_paths?: string[];
      artifact_urls?: string[];
    },
  ) => Promise<BoardTask>;
  onReviewTask: (
    projectId: string,
    taskId: string,
    decision: 'approved' | 'rejected' | 'cancelled',
    note?: string,
    opts?: { revision?: number; commit?: string },
  ) => Promise<BoardTask>;
  onManageRound: (
    projectId: string,
    input: { action: BoardRoundAction; budget_usd?: number; note?: string },
  ) => Promise<void>;
  onReleaseLock?: (projectId: string, path: string) => Promise<void>;
  onFetchAccountOverview?: () => Promise<AccountOverviewResponse>;
}

function roleBadgeClass(role: string): string {
  switch (role) {
    case 'owner':
      return 'bg-cyan-400/12 text-cyan-300 border-cyan-400/35';
    case 'foreman':
      return 'bg-violet-500/12 text-violet-300 border-violet-500/35';
    case 'worker':
      return 'bg-emerald-500/12 text-emerald-300 border-emerald-500/35';
    case 'system':
      return 'bg-amber-500/12 text-amber-300 border-amber-500/35';
    default:
      return 'bg-white/[0.05] text-slate-300 border-white/[0.1]';
  }
}

function formatUtcShort(ts?: string): string {
  if (!ts) return '-';
  if (ts.length >= 19) return ts.slice(11, 19) + ' UTC';
  return ts;
}

export const BoardPanel: React.FC<BoardPanelProps> = ({
  projectId,
  projectName,
  onFetchBoardState,
  onFetchBoardEvents,
  onSubscribeBoardStream,
  onPostBoardNote,
  onCreateTask,
  onReviewTask,
  onManageRound,
  onReleaseLock,
  onFetchAccountOverview,
}) => {
  const [boardState, setBoardState] = useState<BoardStateResponse | null>(null);
  const [events, setEvents] = useState<BoardEvent[]>([]);
  const [overview, setOverview] = useState<AccountOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  // Round budget & note state
  const [budgetDraft, setBudgetDraft] = useState<string>('');
  const [noteDraft, setNoteDraft] = useState<string>('');

  // New Task modal state
  const [newTaskOpen, setNewTaskOpen] = useState(false);
  const [taskTitle, setTaskTitle] = useState('');
  const [taskDesc, setTaskDesc] = useState('');
  const [taskBaseRev, setTaskBaseRev] = useState('');
  const [taskLockPaths, setTaskLockPaths] = useState('');
  const [taskArtifacts, setTaskArtifacts] = useState('');

  // Review note per task
  const [reviewNotes, setReviewNotes] = useState<Record<string, string>>({});

  const refreshAll = async (pid: string) => {
    try {
      const [st, evRes, ov] = await Promise.all([
        onFetchBoardState(pid),
        onFetchBoardEvents(pid, 0),
        onFetchAccountOverview ? onFetchAccountOverview().catch(() => null) : Promise.resolve(null),
      ]);
      setBoardState(st);
      setEvents(evRes.events);
      if (ov) setOverview(ov);
      if (st.round_state?.budget_usd !== undefined && st.round_state.budget_usd > 0) {
        setBudgetDraft(String(Math.round(st.round_state.budget_usd)));
      }
      setError(null);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to load project board');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!projectId) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);

    let unsubscribe: (() => void) | undefined;
    void (async () => {
      try {
        const [st, evRes, ov] = await Promise.all([
          onFetchBoardState(projectId),
          onFetchBoardEvents(projectId, 0),
          onFetchAccountOverview ? onFetchAccountOverview().catch(() => null) : Promise.resolve(null),
        ]);
        if (cancelled) return;
        setBoardState(st);
        setEvents(evRes.events);
        if (ov) setOverview(ov);
        if (st.round_state?.budget_usd !== undefined && st.round_state.budget_usd > 0) {
          setBudgetDraft(String(Math.round(st.round_state.budget_usd)));
        }
        setLoading(false);

        if (onSubscribeBoardStream) {
          unsubscribe = onSubscribeBoardStream(projectId, st.head_seq, (incoming) => {
            if (cancelled) return;
            setEvents((prev) =>
              prev.some((e) => e.seq === incoming.seq) ? prev : [...prev, incoming],
            );
            void onFetchBoardState(projectId)
              .then((nextState) => {
                if (!cancelled) setBoardState(nextState);
              })
              .catch(() => undefined);
          });
        }
      } catch (err: unknown) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Failed to load project board');
          setLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [projectId, onFetchBoardState, onFetchBoardEvents, onSubscribeBoardStream, onFetchAccountOverview]);

  const handleTogglePause = async () => {
    if (!projectId || !boardState) return;
    const action: BoardRoundAction = boardState.round_state?.paused ? 'resume' : 'pause';
    setBusyAction(action);
    setError(null);
    try {
      await onManageRound(projectId, { action });
      await refreshAll(projectId);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to update round state');
    } finally {
      setBusyAction(null);
    }
  };

  const handleStartNextRound = async () => {
    if (!projectId) return;
    setBusyAction('start');
    setError(null);
    try {
      await onManageRound(projectId, { action: 'start' });
      await refreshAll(projectId);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to start next round');
    } finally {
      setBusyAction(null);
    }
  };

  const handleSetRoundBudget = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!projectId) return;
    const parsed = Number.parseInt(budgetDraft, 10);
    if (!Number.isFinite(parsed) || parsed < 1) {
      setError('Enter a round budget of at least $1.');
      return;
    }
    setBusyAction('set_budget');
    setError(null);
    try {
      await onManageRound(projectId, { action: 'set_budget', budget_usd: parsed });
      await refreshAll(projectId);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to set round budget');
    } finally {
      setBusyAction(null);
    }
  };

  const handleCreateTaskSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const title = taskTitle.trim();
    if (!projectId || !title) return;
    const urls = taskArtifacts
      .split(/[\n,]/)
      .map((s) => s.trim())
      .filter(Boolean);
    const lockPaths = taskLockPaths
      .split(/[\n,]/)
      .map((s) => s.trim())
      .filter(Boolean);
    setBusyAction('create_task');
    setError(null);
    try {
      await onCreateTask(projectId, {
        title,
        ...(taskDesc.trim() ? { description: taskDesc.trim() } : {}),
        ...(taskBaseRev.trim() ? { base_revision: taskBaseRev.trim() } : {}),
        ...(lockPaths.length > 0 ? { lock_paths: lockPaths } : {}),
        ...(urls.length > 0 ? { artifact_urls: urls } : {}),
      });
      setTaskTitle('');
      setTaskDesc('');
      setTaskBaseRev('');
      setTaskLockPaths('');
      setTaskArtifacts('');
      setNewTaskOpen(false);
      await refreshAll(projectId);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to create task');
    } finally {
      setBusyAction(null);
    }
  };

  const handleReleaseLockClick = async (path: string) => {
    if (!projectId || !onReleaseLock) return;
    setBusyAction(`lock:${path}`);
    setError(null);
    try {
      await onReleaseLock(projectId, path);
      await refreshAll(projectId);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to release lock');
    } finally {
      setBusyAction(null);
    }
  };

  const handleReviewClick = async (
    task: BoardTask,
    decision: 'approved' | 'rejected' | 'cancelled',
  ) => {
    if (!projectId) return;
    const taskId = task.task_id;
    setBusyAction(`review:${taskId}`);
    setError(null);
    try {
      const note = (reviewNotes[taskId] ?? '').trim() || undefined;
      if (decision === 'approved') {
        const pinnedCommit = task.commit || task.submitted_revision || undefined;
        const hasPin =
          (typeof task.latest_revision === 'number' && task.latest_revision > 0) ||
          Boolean(pinnedCommit);
        if (hasPin) {
          await onReviewTask(projectId, taskId, decision, note, {
            ...(typeof task.latest_revision === 'number' && task.latest_revision > 0
              ? { revision: task.latest_revision }
              : {}),
            ...(pinnedCommit ? { commit: pinnedCommit } : {}),
          });
        } else {
          await onReviewTask(projectId, taskId, decision, note);
        }
      } else {
        await onReviewTask(projectId, taskId, decision, note);
      }
      setReviewNotes((prev) => {
        const next = { ...prev };
        delete next[taskId];
        return next;
      });
      await refreshAll(projectId);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to review task');
    } finally {
      setBusyAction(null);
    }
  };

  const handlePostNoteSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const msg = noteDraft.trim();
    if (!projectId || !msg) return;
    setBusyAction('post_note');
    setError(null);
    try {
      const created = await onPostBoardNote(projectId, msg);
      setNoteDraft('');
      setEvents((prev) => (prev.some((ev) => ev.seq === created.seq) ? prev : [...prev, created]));
      await refreshAll(projectId);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to post board event');
    } finally {
      setBusyAction(null);
    }
  };

  const roundState = boardState?.round_state;
  const currentRound = boardState?.current_round ?? roundState?.round ?? 1;
  const isPaused = Boolean(roundState?.paused);

  return (
    <div data-testid="project-board-panel" className="space-y-4">
      {/* Header & Round Controls */}
      <section className="exorig-panel rounded-lg overflow-hidden">
        <div className="px-5 py-3.5 border-b border-white/[0.07] bg-white/[0.015] flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="h-7 w-7 rounded-md bg-white/[0.04] border border-white/[0.08] flex items-center justify-center text-cyan-400">
              <ClipboardList className="w-3.5 h-3.5" />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-sm font-semibold tracking-tight text-white">
                  Project Coordination Board{projectName ? ` · ${projectName}` : ''}
                </h2>
                <span
                  data-testid="board-round-badge"
                  className={`px-2 py-0.5 rounded border text-[10px] font-mono tabular-nums ${
                    isPaused
                      ? 'bg-amber-500/12 border-amber-500/35 text-amber-300'
                      : 'bg-emerald-500/12 border-emerald-500/35 text-emerald-300'
                  }`}
                >
                  Round #{currentRound} · {isPaused ? 'Paused' : 'Active'}
                </span>
                {boardState && (
                  <span className="text-[10px] font-mono tabular-nums text-slate-500">
                    head #{boardState.head_seq}
                  </span>
                )}
              </div>
              <p className="text-xs text-slate-500">
                Append-only event log &amp; atomic leased tasks across parallel cloud agents
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={busyAction !== null || !boardState}
              onClick={() => void handleTogglePause()}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-white/[0.1] bg-white/[0.03] hover:bg-white/[0.07] text-xs text-slate-200 disabled:opacity-40 cursor-pointer"
            >
              {isPaused ? <Play className="w-3.5 h-3.5 text-emerald-400" /> : <Pause className="w-3.5 h-3.5 text-amber-400" />}
              {isPaused ? 'Resume Round' : 'Pause Round'}
            </button>

            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() => void handleStartNextRound()}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-white/[0.1] bg-white/[0.03] hover:bg-white/[0.07] text-xs text-slate-200 disabled:opacity-40 cursor-pointer"
            >
              <Layers className="w-3.5 h-3.5 text-cyan-400" />
              Next Round
            </button>

            <button
              type="button"
              onClick={() => setNewTaskOpen(true)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-cyan-400 hover:bg-cyan-300 text-slate-950 font-medium text-xs transition cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              New Task
            </button>
          </div>
        </div>

        {/* Round Spend & Budget Controls */}
        <div className="px-5 py-3 flex flex-wrap items-center justify-between gap-3 bg-[#0B0E14] text-xs">
          <div className="flex flex-wrap items-center gap-4 font-mono tabular-nums">
            {(() => {
              const totalSpent = roundState?.total_spent_usd ?? roundState?.spent_usd ?? 0;
              const toolSpent = roundState?.tool_spent_usd ?? 0;
              const machineSpent =
                roundState?.machine_spent_usd !== undefined
                  ? roundState.machine_spent_usd
                  : Math.max(0, totalSpent - toolSpent);
              const budgetCap = roundState?.budget_usd ?? 0;
              const pct = budgetCap > 0 ? (totalSpent / budgetCap) * 100 : 0;
              const spendTone =
                budgetCap > 0 && pct >= 100
                  ? 'text-rose-300'
                  : budgetCap > 0 && pct >= 80
                    ? 'text-amber-300'
                    : 'text-slate-300';
              return (
                <span
                  data-testid="board-round-spend-breakdown"
                  className={`inline-flex flex-wrap items-center gap-1.5 ${spendTone}`}
                >
                  <DollarSign className="w-3.5 h-3.5 text-cyan-400" />
                  <span>
                    Machine <strong className="text-white">{formatUsd(machineSpent)}</strong> + Tools{' '}
                    <strong className="text-cyan-200">{formatUsd(toolSpent)}</strong> = Total{' '}
                    <strong className={budgetCap > 0 && pct >= 80 ? spendTone : 'text-white'}>
                      {formatUsd(totalSpent)}
                    </strong>
                  </span>
                  {budgetCap > 0 ? (
                    <span className={pct >= 80 ? spendTone : 'text-slate-400'}>
                      / {formatUsd(budgetCap)} cap ({Math.round(pct)}%)
                    </span>
                  ) : (
                    <span className="text-slate-500">(no round cap)</span>
                  )}
                </span>
              );
            })()}
            {boardState && (
              <span className="text-slate-400">
                Approved: <strong className="text-emerald-300">{boardState.counts.approved}</strong> · Rejected:{' '}
                <strong className="text-rose-300">{boardState.counts.rejected}</strong>
              </span>
            )}
          </div>

          <form onSubmit={(e) => void handleSetRoundBudget(e)} className="flex items-center gap-2">
            <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-400">
              <span>Round Budget ($)</span>
              <input
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                aria-label="Round Budget (USD)"
                value={budgetDraft}
                onChange={(e) => setBudgetDraft(sanitizeIntegerDraft(e.target.value))}
                onBlur={() =>
                  setBudgetDraft((prev) =>
                    prev.trim() === '' ? '' : normalizeIntegerDraftOnBlur(prev, 1, 5000),
                  )
                }
                placeholder="50"
                className="w-20 px-2 py-1 rounded-md bg-[#080A0F] border border-white/[0.1] font-mono tabular-nums text-xs text-white focus:outline-none focus:border-cyan-400/70"
              />
            </label>
            <button
              type="submit"
              disabled={busyAction === 'set_budget' || !budgetDraft.trim()}
              className="px-2.5 py-1 rounded-md border border-white/[0.1] bg-white/[0.04] hover:bg-white/[0.08] text-[11px] font-medium text-slate-200 disabled:opacity-40 cursor-pointer"
            >
              Set Budget
            </button>
            <button
              type="button"
              onClick={() => void refreshAll(projectId)}
              title="Refresh board"
              className="p-1.5 rounded-md border border-white/[0.08] bg-white/[0.03] hover:bg-white/[0.07] text-slate-400 hover:text-white cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" />
            </button>
          </form>
        </div>
      </section>

      {error && (
        <div className="rounded-md border border-rose-500/35 bg-rose-500/[0.08] px-4 py-2.5 text-xs text-rose-200 flex items-center gap-2">
          <ShieldAlert className="w-4 h-4 text-rose-400 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {loading && !boardState ? (
        <div className="exorig-panel rounded-lg p-8 flex items-center justify-center gap-2 text-xs font-mono text-slate-400">
          <Loader2 className="w-4 h-4 text-cyan-400 animate-spin" />
          <span>Loading projected board...</span>
        </div>
      ) : (
        /* 3-Column Projected Task Board */
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          {/* Open Column */}
          <section data-testid="board-col-open" className="exorig-panel rounded-lg overflow-hidden flex flex-col">
            <div className="px-4 py-2.5 border-b border-white/[0.07] bg-white/[0.015] flex items-center justify-between">
              <span className="text-xs font-semibold text-white">Open</span>
              <span className="px-1.5 py-0.5 rounded bg-white/[0.05] border border-white/[0.08] font-mono tabular-nums text-[10px] text-slate-300">
                {boardState?.counts.open ?? boardState?.open_tasks.length ?? 0}
              </span>
            </div>
            <div className="p-3 space-y-2.5 flex-1">
              {(boardState?.open_tasks ?? []).length === 0 ? (
                <div className="text-xs text-slate-500 text-center py-6">No open tasks</div>
              ) : (
                boardState!.open_tasks.map((task) => (
                  <motion.div
                    key={task.task_id}
                    layout
                    transition={{ duration: DURATION_PANEL, ease: EXORIG_EASE }}
                    data-testid={`board-task-${task.task_id}`}
                    className="exorig-well rounded-md p-3 space-y-1.5"
                  >
                    <div className="flex items-center justify-between gap-2 text-[10px] font-mono text-slate-500">
                      <span className="inline-flex items-center gap-1.5">
                        <span>{task.task_id}</span>
                        {task.latest_revision && task.latest_revision > 0 ? (
                          <span
                            data-testid={`board-task-rev-${task.task_id}`}
                            className="px-1.5 py-0.5 rounded bg-violet-500/15 border border-violet-400/35 text-violet-200"
                          >
                            rev #{task.latest_revision}
                          </span>
                        ) : null}
                      </span>
                      {task.round ? <span>R#{task.round}</span> : null}
                    </div>
                    <div className="text-xs font-semibold text-white">{task.title}</div>
                    {task.description && (
                      <p className="text-[11px] text-slate-400 leading-relaxed">{task.description}</p>
                    )}
                    {(task.base_revision || (task.lock_paths && task.lock_paths.length > 0)) && (
                      <div className="flex flex-wrap gap-1.5 pt-1">
                        {task.base_revision && (
                          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-white/[0.04] border border-white/[0.08] font-mono text-[10px] text-slate-300">
                            <GitCommit className="w-2.5 h-2.5 text-cyan-400" />
                            base {task.base_revision}
                          </span>
                        )}
                        {task.lock_paths?.map((lp) => (
                          <span
                            key={`${task.task_id}-lock-${lp}`}
                            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-500/10 border border-amber-500/30 font-mono text-[10px] text-amber-200"
                          >
                            <Lock className="w-2.5 h-2.5" />
                            {lp}
                          </span>
                        ))}
                      </div>
                    )}
                  </motion.div>
                ))
              )}
            </div>
          </section>

          {/* In Progress Column */}
          <section data-testid="board-col-in-progress" className="exorig-panel rounded-lg overflow-hidden flex flex-col">
            <div className="px-4 py-2.5 border-b border-white/[0.07] bg-white/[0.015] flex items-center justify-between">
              <span className="text-xs font-semibold text-white">In Progress</span>
              <span className="px-1.5 py-0.5 rounded bg-cyan-400/10 border border-cyan-400/30 font-mono tabular-nums text-[10px] text-cyan-300">
                {boardState?.counts.in_progress ?? boardState?.in_progress_tasks.length ?? 0}
              </span>
            </div>
            <div className="p-3 space-y-2.5 flex-1">
              {(boardState?.in_progress_tasks ?? []).length === 0 ? (
                <div className="text-xs text-slate-500 text-center py-6">No claimed tasks</div>
              ) : (
                boardState!.in_progress_tasks.map((task) => (
                  <motion.div
                    key={task.task_id}
                    layout
                    transition={{ duration: DURATION_PANEL, ease: EXORIG_EASE }}
                    data-testid={`board-task-${task.task_id}`}
                    className="exorig-well rounded-md p-3 space-y-2 border-cyan-400/20"
                  >
                    <div className="flex items-center justify-between gap-2 text-[10px] font-mono">
                      <span className="text-slate-400">{task.task_id}</span>
                      <span className="px-1.5 py-0.5 rounded bg-emerald-500/12 border border-emerald-500/30 text-emerald-300">
                        {task.owner_worker_id || task.owner_actor_id || 'claimed'}
                      </span>
                    </div>
                    <div className="text-xs font-semibold text-white">{task.title}</div>
                    {task.lease_expires_at && (
                      <div className="inline-flex items-center gap-1 text-[10px] font-mono tabular-nums text-slate-400">
                        <Clock className="w-3 h-3 text-cyan-400" />
                        Lease expires {formatUtcShort(task.lease_expires_at)}
                      </div>
                    )}
                    {(task.base_revision ||
                      (task.tool_spent_usd ?? 0) > 0 ||
                      (task.lock_paths && task.lock_paths.length > 0)) && (
                      <div className="flex flex-wrap gap-1.5">
                        {(task.tool_spent_usd ?? 0) > 0 && (
                          <span
                            data-testid={`board-task-tool-cost-${task.task_id}`}
                            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-cyan-400/10 border border-cyan-400/35 font-mono text-[10px] text-cyan-200"
                          >
                            <DollarSign className="w-2.5 h-2.5" />
                            tools {formatUsd(task.tool_spent_usd!)}
                          </span>
                        )}
                        {task.base_revision && (
                          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-white/[0.04] border border-white/[0.08] font-mono text-[10px] text-slate-300">
                            <GitCommit className="w-2.5 h-2.5 text-cyan-400" />
                            base {task.base_revision}
                          </span>
                        )}
                        {task.lock_paths?.map((lp) => (
                          <span
                            key={`${task.task_id}-lock-${lp}`}
                            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-500/10 border border-amber-500/30 font-mono text-[10px] text-amber-200"
                          >
                            <Lock className="w-2.5 h-2.5" />
                            {lp}
                          </span>
                        ))}
                      </div>
                    )}
                  </motion.div>
                ))
              )}
            </div>
          </section>

          {/* Pending Review Column */}
          <section data-testid="board-col-pending-review" className="exorig-panel rounded-lg overflow-hidden flex flex-col">
            <div className="px-4 py-2.5 border-b border-white/[0.07] bg-white/[0.015] flex items-center justify-between">
              <span className="text-xs font-semibold text-white">Pending Review</span>
              <span className="px-1.5 py-0.5 rounded bg-amber-500/12 border border-amber-500/30 font-mono tabular-nums text-[10px] text-amber-300">
                {boardState?.counts.pending_review ?? boardState?.pending_review_tasks.length ?? 0}
              </span>
            </div>
            <div className="p-3 space-y-2.5 flex-1">
              {(boardState?.pending_review_tasks ?? []).length === 0 ? (
                <div className="text-xs text-slate-500 text-center py-6">Nothing awaiting review</div>
              ) : (
                boardState!.pending_review_tasks.map((task) => {
                  const busy = busyAction === `review:${task.task_id}`;
                  return (
                    <motion.div
                      key={task.task_id}
                      layout
                      transition={{ duration: DURATION_PANEL, ease: EXORIG_EASE }}
                      data-testid={`board-task-${task.task_id}`}
                      className="exorig-well rounded-md p-3 space-y-2 border-amber-500/25"
                    >
                      <div className="flex items-center justify-between gap-2 text-[10px] font-mono text-slate-400">
                        <span className="inline-flex items-center gap-1.5">
                          <span>{task.task_id}</span>
                          {task.latest_revision && task.latest_revision > 0 ? (
                            <span
                              data-testid={`board-task-rev-${task.task_id}`}
                              className="px-1.5 py-0.5 rounded bg-violet-500/15 border border-violet-400/40 text-violet-200"
                            >
                              rev #{task.latest_revision}
                            </span>
                          ) : null}
                        </span>
                        {task.branch && <span className="text-cyan-300 truncate">{task.branch}</span>}
                      </div>
                      <div className="text-xs font-semibold text-white">{task.title}</div>
                      {task.summary && (
                        <p className="text-[11px] text-slate-300 leading-relaxed">{task.summary}</p>
                      )}
                      {task.submission_history && task.submission_history.length > 0 && (
                        <div
                          data-testid={`board-task-history-${task.task_id}`}
                          className="rounded border border-white/[0.07] bg-[#080A0F]/80 px-2.5 py-1.5 space-y-1 text-[10px] font-mono"
                        >
                          <div className="text-slate-400">
                            Submission history ({task.submission_history.length}{' '}
                            {task.submission_history.length === 1 ? 'revision' : 'revisions'})
                          </div>
                          {task.submission_history.slice(-3).map((sub) => (
                            <div
                              key={`${task.task_id}-sub-${sub.revision}`}
                              className="flex items-baseline justify-between gap-2 text-slate-300"
                            >
                              <span className="truncate">
                                <span className="text-violet-300">rev #{sub.revision}</span>
                                {sub.commit ? ` (${sub.commit.slice(0, 7)})` : ''}: {sub.summary}
                              </span>
                              <span className="text-slate-500 shrink-0">{sub.submitted_by}</span>
                            </div>
                          ))}
                        </div>
                      )}
                      {(task.base_revision ||
                        task.submitted_revision ||
                        (task.tool_spent_usd ?? 0) > 0) && (
                        <div className="flex flex-wrap gap-1.5">
                          {(task.tool_spent_usd ?? 0) > 0 && (
                            <span
                              data-testid={`board-task-tool-cost-${task.task_id}`}
                              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-cyan-400/10 border border-cyan-400/35 font-mono text-[10px] text-cyan-200"
                            >
                              <DollarSign className="w-2.5 h-2.5" />
                              tools {formatUsd(task.tool_spent_usd!)}
                            </span>
                          )}
                          {task.base_revision && (
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-white/[0.04] border border-white/[0.08] font-mono text-[10px] text-slate-300">
                              <GitCommit className="w-2.5 h-2.5 text-slate-400" />
                              base {task.base_revision}
                            </span>
                          )}
                          {task.submitted_revision && (
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-500/10 border border-emerald-500/30 font-mono text-[10px] text-emerald-200">
                              <GitCommit className="w-2.5 h-2.5 text-emerald-400" />
                              rev {task.submitted_revision}
                            </span>
                          )}
                        </div>
                      )}
                      {task.artifact_urls && task.artifact_urls.length > 0 && (
                        <div className="flex flex-wrap gap-1.5">
                          {task.artifact_urls.map((u, idx) => (
                            <a
                              key={`${task.task_id}-art-${idx}`}
                              href={u}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-white/[0.04] border border-white/[0.09] text-[10px] font-mono text-cyan-300 hover:border-cyan-400/50"
                            >
                              Artifact #{idx + 1}
                              <ExternalLink className="w-2.5 h-2.5" />
                            </a>
                          ))}
                        </div>
                      )}
                      <input
                        type="text"
                        aria-label={`Review note for ${task.task_id}`}
                        value={reviewNotes[task.task_id] ?? ''}
                        onChange={(e) =>
                          setReviewNotes((prev) => ({ ...prev, [task.task_id]: e.target.value }))
                        }
                        placeholder="Optional review note..."
                        className="w-full px-2 py-1 rounded bg-[#080A0F] border border-white/[0.09] text-[11px] text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/70"
                      />
                      <div className="flex items-center gap-2 pt-1">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleReviewClick(task, 'approved')}
                          className="flex-1 inline-flex items-center justify-center gap-1 px-2.5 py-1 rounded-md bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/40 text-emerald-200 text-xs font-medium disabled:opacity-40 cursor-pointer"
                        >
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          {task.latest_revision && task.latest_revision > 0
                            ? `Approve rev #${task.latest_revision}`
                            : 'Approve'}
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleReviewClick(task, 'rejected')}
                          className="flex-1 inline-flex items-center justify-center gap-1 px-2.5 py-1 rounded-md bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/40 text-rose-200 text-xs font-medium disabled:opacity-40 cursor-pointer"
                        >
                          <XCircle className="w-3.5 h-3.5" />
                          Reject
                        </button>
                      </div>
                    </motion.div>
                  );
                })
              )}
            </div>
          </section>
        </div>
      )}

      {/* Active Exclusive File Locks */}
      {boardState && (boardState.active_locks?.length ?? 0) > 0 && (
        <section data-testid="board-active-locks" className="exorig-panel rounded-lg overflow-hidden">
          <div className="px-5 py-3 border-b border-white/[0.07] bg-white/[0.015] flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Lock className="w-4 h-4 text-amber-400" />
              <h3 className="text-xs font-semibold text-white">Active Exclusive Path Locks</h3>
            </div>
            <span className="px-1.5 py-0.5 rounded bg-amber-500/12 border border-amber-500/30 font-mono tabular-nums text-[10px] text-amber-300">
              {boardState.active_locks!.length}
            </span>
          </div>
          <div className="p-4 overflow-x-auto">
            <table className="w-full text-left text-xs font-mono tabular-nums">
              <thead>
                <tr className="text-[10px] uppercase tracking-wider text-slate-500 border-b border-white/[0.07]">
                  <th className="pb-2 pr-3">Locked Path</th>
                  <th className="pb-2 pr-3">Owner</th>
                  <th className="pb-2 pr-3">Task</th>
                  <th className="pb-2 pr-3">Lease Expires</th>
                  {onReleaseLock && <th className="pb-2 text-right">Action</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.05] text-slate-200">
                {boardState.active_locks!.map((lk) => (
                  <tr key={lk.path}>
                    <td className="py-2 pr-3 text-amber-200">{lk.path}</td>
                    <td className="py-2 pr-3">{lk.owner_worker_id || lk.owner_actor_id || '-'}</td>
                    <td className="py-2 pr-3 text-slate-400">{lk.task_id || '-'}</td>
                    <td className="py-2 pr-3 text-slate-400">{formatUtcShort(lk.lease_expires_at)}</td>
                    {onReleaseLock && (
                      <td className="py-2 text-right">
                        <button
                          type="button"
                          disabled={busyAction === `lock:${lk.path}`}
                          onClick={() => void handleReleaseLockClick(lk.path)}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-white/[0.1] bg-white/[0.03] hover:bg-rose-500/15 hover:border-rose-500/35 text-[11px] text-slate-300 hover:text-rose-200 disabled:opacity-40 cursor-pointer"
                        >
                          <Unlock className="w-3 h-3" />
                          Release
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* Append-Only Event Feed */}
      <section data-testid="board-event-feed" className="exorig-panel rounded-lg overflow-hidden">
        <div className="px-5 py-3 border-b border-white/[0.07] bg-white/[0.015] flex items-center justify-between">
          <div className="flex items-center gap-2">
            <MessageSquarePlus className="w-4 h-4 text-cyan-400" />
            <h3 className="text-xs font-semibold text-white">Append-Only Event Feed</h3>
          </div>
          <span className="text-[11px] font-mono tabular-nums text-slate-500">
            {events.length} events
          </span>
        </div>

        <div className="p-4 space-y-3">
          <form onSubmit={(e) => void handlePostNoteSubmit(e)} className="flex items-center gap-2">
            <input
              type="text"
              aria-label="Post board note"
              value={noteDraft}
              onChange={(e) => setNoteDraft(e.target.value)}
              placeholder="Append coordination note to project board (no secrets or raw binaries)..."
              className="flex-1 px-3 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/70"
            />
            <button
              type="submit"
              disabled={busyAction === 'post_note' || !noteDraft.trim()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-cyan-400 hover:bg-cyan-300 disabled:opacity-40 text-slate-950 font-medium text-xs cursor-pointer shrink-0"
            >
              <Send className="w-3.5 h-3.5" />
              Post
            </button>
          </form>

          <div className="max-h-72 overflow-y-auto space-y-1.5 font-mono text-[11px]">
            {events.length === 0 ? (
              <div className="text-center text-slate-500 py-4">No events recorded yet.</div>
            ) : (
              [...events].reverse().map((ev) => (
                <div
                  key={ev.seq}
                  className="exorig-well rounded-md px-3 py-2 flex flex-wrap items-start justify-between gap-2"
                >
                  <div className="space-y-0.5 min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-cyan-400 tabular-nums">#{ev.seq}</span>
                      <span className="text-slate-500 tabular-nums">{formatUtcShort(ev.timestamp)}</span>
                      <span className={`px-1.5 py-0.5 rounded border text-[9px] uppercase ${roleBadgeClass(ev.actor_role)}`}>
                        {ev.actor_role}
                      </span>
                      <span className="text-slate-300">{ev.actor_id}</span>
                      <span className="text-slate-500">· {ev.type}</span>
                      {ev.task_id && <span className="text-slate-400">[{ev.task_id}]</span>}
                      {ev.corrects_seq ? (
                        <span className="text-amber-300">(corrects #{ev.corrects_seq})</span>
                      ) : null}
                    </div>
                    {(ev.message || ev.summary) && (
                      <div className="text-slate-200 whitespace-pre-wrap break-words">
                        {ev.message || ev.summary}
                      </div>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </section>

      {/* Read-Only Account Overview */}
      {overview && (
        <section data-testid="account-overview-section" className="exorig-panel rounded-lg overflow-hidden">
          <div className="px-5 py-3 border-b border-white/[0.07] bg-white/[0.015] flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-xs font-semibold text-white">Account Overview (Read-Only)</h3>
              <p className="text-[11px] text-slate-500">Global machine concurrency &amp; cross-project board rollups</p>
            </div>
            <div className="flex flex-wrap items-center gap-3 text-[11px] font-mono tabular-nums">
              <span className="px-2 py-0.5 rounded bg-white/[0.04] border border-white/[0.09] text-slate-200">
                Machines: {overview.running_machines} / {overview.max_concurrent_machines}
              </span>
              <span className="px-2 py-0.5 rounded bg-white/[0.04] border border-white/[0.09] text-cyan-300">
                Monthly Spend: {formatUsd(overview.spent_usd_monthly)} / {formatUsd(overview.budget_usd_monthly)}
              </span>
            </div>
          </div>

          <div className="p-4 overflow-x-auto">
            {overview.projects.length === 0 ? (
              <div className="text-xs text-slate-500 text-center py-3">No projects in workspace yet.</div>
            ) : (
              <table className="w-full text-left text-xs font-mono tabular-nums">
                <thead>
                  <tr className="text-[10px] uppercase tracking-wider text-slate-500 border-b border-white/[0.07]">
                    <th className="pb-2 pr-3">Project</th>
                    <th className="pb-2 pr-3">Round</th>
                    <th className="pb-2 pr-3">Status</th>
                    <th className="pb-2 pr-3">Round Spend</th>
                    <th className="pb-2 pr-3">Workers</th>
                    <th className="pb-2 pr-3">Open / Prog / Review</th>
                    <th className="pb-2">Head</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/[0.05] text-slate-200">
                  {overview.projects.map((p) => (
                    <tr key={p.project_id}>
                      <td className="py-2 pr-3 font-sans font-medium text-white">{p.name}</td>
                      <td className="py-2 pr-3">#{p.current_round}</td>
                      <td className="py-2 pr-3">
                        <span className={p.paused ? 'text-amber-300' : 'text-emerald-300'}>
                          {p.paused ? 'Paused' : 'Active'}
                        </span>
                      </td>
                      <td className="py-2 pr-3">
                        {formatUsd(p.round_spent_usd ?? 0)}
                        {p.round_budget_usd ? ` / ${formatUsd(p.round_budget_usd)}` : ''}
                      </td>
                      <td className="py-2 pr-3">{p.running_workers}</td>
                      <td className="py-2 pr-3">
                        {p.open_tasks} / {p.in_progress_tasks} / {p.pending_review_tasks}
                      </td>
                      <td className="py-2 text-slate-400">#{p.head_seq}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </section>
      )}

      {/* New Task Modal */}
      {newTaskOpen && (
        <div
          data-testid="board-new-task-modal"
          className="fixed inset-0 z-50 bg-black/75 backdrop-blur-md flex items-center justify-center p-4"
          onClick={() => setNewTaskOpen(false)}
        >
          <div
            className="w-full max-w-md exorig-modal rounded-lg overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-5 py-3.5 border-b border-white/[0.08] flex items-center justify-between bg-white/[0.02]">
              <h3 className="text-sm font-semibold text-white">Create Board Task</h3>
              <button
                type="button"
                aria-label="Close new task modal"
                onClick={() => setNewTaskOpen(false)}
                className="text-slate-400 hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={(e) => void handleCreateTaskSubmit(e)} className="p-5 space-y-3.5 text-xs">
              <label className="block space-y-1">
                <span className="text-slate-300 font-medium">Task Title</span>
                <input
                  type="text"
                  required
                  aria-label="Task Title"
                  value={taskTitle}
                  onChange={(e) => setTaskTitle(e.target.value)}
                  placeholder="e.g. Implement parser unit tests"
                  className="w-full px-3 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/70"
                />
              </label>

              <label className="block space-y-1">
                <span className="text-slate-300 font-medium">Description (optional)</span>
                <textarea
                  rows={3}
                  aria-label="Task Description"
                  value={taskDesc}
                  onChange={(e) => setTaskDesc(e.target.value)}
                  placeholder="Acceptance criteria, target paths, or verification steps..."
                  className="w-full px-3 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/70"
                />
              </label>

              <label className="block space-y-1">
                <span className="text-slate-300 font-medium">Base Revision (optional)</span>
                <input
                  type="text"
                  aria-label="Base Revision"
                  value={taskBaseRev}
                  onChange={(e) => setTaskBaseRev(e.target.value)}
                  placeholder="e.g. rev-42 or Git SHA"
                  className="w-full px-3 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] font-mono text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/70"
                />
              </label>

              <label className="block space-y-1">
                <span className="text-slate-300 font-medium">Exclusive Lock Paths (optional)</span>
                <input
                  type="text"
                  aria-label="Exclusive Lock Paths"
                  value={taskLockPaths}
                  onChange={(e) => setTaskLockPaths(e.target.value)}
                  placeholder="Comma-separated non-mergeable file paths"
                  className="w-full px-3 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] font-mono text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/70"
                />
              </label>

              <label className="block space-y-1">
                <span className="text-slate-300 font-medium">Reference Artifact URLs (optional)</span>
                <input
                  type="text"
                  aria-label="Reference Artifact URLs"
                  value={taskArtifacts}
                  onChange={(e) => setTaskArtifacts(e.target.value)}
                  placeholder="Comma-separated HTTPS artifact links"
                  className="w-full px-3 py-1.5 rounded-md bg-[#080A0F] border border-white/[0.1] font-mono text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/70"
                />
              </label>

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setNewTaskOpen(false)}
                  className="px-3 py-1.5 rounded-md border border-white/[0.1] bg-white/[0.03] text-slate-300 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={busyAction === 'create_task' || !taskTitle.trim()}
                  className="px-4 py-1.5 rounded-md bg-cyan-400 hover:bg-cyan-300 disabled:opacity-40 text-slate-950 font-medium cursor-pointer"
                >
                  {busyAction === 'create_task' ? 'Creating...' : 'Create Task'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
