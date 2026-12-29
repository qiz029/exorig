import React, { useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  ClipboardList,
  Code2,
  Cpu,
  FileDiff,
  Loader2,
  PauseCircle,
  Radio,
  Send,
  ShieldQuestion,
  Sparkles,
  TerminalSquare,
  User,
  Wrench,
  X,
} from 'lucide-react';
import type {
  ActivityEvent,
  AgentType,
  ApprovalRequest,
  BoardEvent,
  BoardStateResponse,
  WorkerRecord,
} from '../types/exorig';
import { useI18n } from '../i18n/I18nContext';

interface AcpStreamPanelProps {
  events: ActivityEvent[];
  approvals: ApprovalRequest[];
  workers: WorkerRecord[];
  selectedAgent: AgentType;
  projectId?: string;
  projectName?: string;
  boardState?: BoardStateResponse | null;
  boardEvents?: BoardEvent[];
  onSelectAgent: (agent: AgentType) => void;
  onSendPrompt: (workerId: string, agent: AgentType, prompt: string) => void;
  onMessageForeman?: (message: string, asTask?: boolean) => Promise<void>;
  onPauseRound?: () => Promise<void>;
  onOpenBoard?: () => void;
  onResolveApproval: (requestId: string, decision: 'approved' | 'rejected') => void;
  disabled?: boolean;
}

const AGENT_OPTIONS: Array<{ id: AgentType; label: string }> = [
  { id: 'claude-code', label: 'Claude Code' },
  { id: 'codex', label: 'Codex' },
  { id: 'antigravity', label: 'Antigravity' },
];

type FeedFilter = 'all' | 'board' | 'activity';

function isActiveWorker(w: WorkerRecord): boolean {
  return (
    w.state === 'running' ||
    w.state === 'booting' ||
    w.state === 'provisioning' ||
    w.state === 'restoring' ||
    w.state === 'awaiting_approval' ||
    w.state === 'snapshotting'
  );
}

function roleBadgeInfo(
  role: string,
  tx: (en: string, zh: string) => string,
): { label: string; cls: string } {
  switch (role) {
    case 'owner':
    case 'human':
      return { label: tx('You', '你'), cls: 'bg-cyan-400/15 text-cyan-200 border-cyan-400/35' };
    case 'foreman':
      return { label: tx('Foreman', '工头'), cls: 'bg-violet-500/15 text-violet-200 border-violet-500/35' };
    case 'worker':
      return { label: tx('Worker', '云机器'), cls: 'bg-emerald-500/15 text-emerald-200 border-emerald-500/35' };
    case 'system':
      return { label: tx('System', '系统'), cls: 'bg-amber-500/15 text-amber-200 border-amber-500/35' };
    default:
      return { label: role || tx('Event', '事件'), cls: 'bg-white/[0.06] text-slate-300 border-white/[0.12]' };
  }
}

function formatUtcShort(ts?: string): string {
  if (!ts) return '';
  if (ts.length >= 19) return ts.slice(11, 19) + ' UTC';
  return ts;
}

function formatBoardEventHeadline(ev: BoardEvent, tx: (en: string, zh: string) => string): string {
  switch (ev.type) {
    case 'note':
      return ev.actor_role === 'owner'
        ? tx('Operator directive to Foreman', '操作员下达给工头的指令')
        : tx('Board note', '看板备注');
    case 'task.created':
      return ev.task_id
        ? tx(`Task created · ${ev.task_id}`, `任务已创建 · ${ev.task_id}`)
        : tx('Task created', '任务已创建');
    case 'task.claimed':
      return ev.task_id
        ? tx(`Task claimed · ${ev.task_id}`, `任务已认领 · ${ev.task_id}`)
        : tx('Task claimed', '任务已认领');
    case 'task.submitted':
      return ev.task_id
        ? tx(`Submitted for review · ${ev.task_id}`, `已提交审查 · ${ev.task_id}`)
        : tx('Task submitted', '任务已提交');
    case 'task.approved':
      return ev.task_id
        ? tx(`Approved · ${ev.task_id}`, `已批准 · ${ev.task_id}`)
        : tx('Task approved', '任务已批准');
    case 'task.rejected':
      return ev.task_id
        ? tx(`Changes requested · ${ev.task_id}`, `请求修改 · ${ev.task_id}`)
        : tx('Task rejected', '任务已驳回');
    case 'task.lease_expired':
      return ev.task_id
        ? tx(`Lease expired · ${ev.task_id}`, `租约已过期 · ${ev.task_id}`)
        : tx('Task lease expired', '任务租约已过期');
    case 'system.worker_started':
      return tx('Cloud worker online', '云机器已上线');
    case 'system.worker_stopped':
      return tx('Cloud worker stopped', '云机器已停止');
    case 'system.worker_pushed':
      return ev.branch
        ? tx(`Branch pushed · ${ev.branch}`, `分支已推送 · ${ev.branch}`)
        : tx('Branch pushed', '分支已推送');
    case 'system.ttl_warning':
      return tx('15m TTL wind-down warning', '剩余时长不足 15 分钟预警');
    case 'system.ttl_extended':
      return tx('Worker TTL extended', '云机器时长已延长');
    default:
      return ev.type.replace(/[._]/g, ' ');
  }
}

export const AcpStreamPanel: React.FC<AcpStreamPanelProps> = ({
  events,
  approvals,
  workers,
  selectedAgent,
  projectId,
  projectName,
  boardState,
  boardEvents = [],
  onSelectAgent,
  onSendPrompt,
  onMessageForeman,
  onPauseRound,
  onOpenBoard,
  onResolveApproval,
  disabled,
}) => {
  const { tx } = useI18n();
  const foremanAvailable = Boolean(onMessageForeman && projectId);
  const [prompt, setPrompt] = useState('');
  const [targetId, setTargetId] = useState<string>(foremanAvailable ? 'foreman' : workers[0]?.worker_id ?? 'foreman');
  const [dispatchAsTask, setDispatchAsTask] = useState(false);
  const [sending, setSending] = useState(false);
  const [feedFilter, setFeedFilter] = useState<FeedFilter>('all');
  const [expandedItems, setExpandedItems] = useState<Record<string, boolean>>({});
  const inputRef = useRef<HTMLInputElement | null>(null);

  const activeWorkers = useMemo(() => workers.filter(isActiveWorker), [workers]);
  const runningWorkers = useMemo(
    () => workers.filter((w) => w.state === 'running'),
    [workers],
  );
  const pendingApprovals = useMemo(
    () => approvals.filter((a) => a.status === 'pending'),
    [approvals],
  );

  // Resolve active target: prefer 'foreman' if selected & available, else chosen running worker, else fallback
  const effectiveTarget =
    targetId === 'foreman' && foremanAvailable
      ? 'foreman'
      : runningWorkers.some((w) => w.worker_id === targetId)
        ? targetId
        : foremanAvailable
          ? 'foreman'
          : runningWorkers[0]?.worker_id ?? workers[0]?.worker_id ?? 'coordinator';

  const effectiveWorker = runningWorkers.find((w) => w.worker_id === effectiveTarget);
  const selectedAgentLabel = AGENT_OPTIONS.find((a) => a.id === selectedAgent)?.label ?? 'Claude Code';

  const orderedBoardEvents = useMemo(() => [...boardEvents].reverse(), [boardEvents]);

  const toggleExpand = (key: string) => {
    setExpandedItems((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const sendMessage = async (text: string, asTaskOverride?: boolean) => {
    const cleaned = text.trim();
    if (!cleaned || disabled || sending) return;
    const shouldDispatchTask = asTaskOverride ?? dispatchAsTask;
    if (effectiveTarget === 'foreman' && onMessageForeman) {
      setSending(true);
      try {
        await onMessageForeman(cleaned, shouldDispatchTask);
        setPrompt('');
        if (asTaskOverride === undefined && dispatchAsTask) {
          setDispatchAsTask(false);
        }
      } finally {
        setSending(false);
      }
      return;
    }
    onSendPrompt(effectiveTarget, selectedAgent, cleaned);
    setPrompt('');
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    void sendMessage(prompt);
  };

  const agentColor = (agent: AgentType): string => {
    switch (agent) {
      case 'claude-code':
        return 'text-amber-300 bg-amber-500/10 border-amber-500/30';
      case 'codex':
        return 'text-emerald-300 bg-emerald-500/10 border-emerald-500/30';
      case 'antigravity':
        return 'text-cyan-300 bg-cyan-500/10 border-cyan-500/30';
    }
  };

  const showBoardFeed = feedFilter === 'all' || feedFilter === 'board';
  const showActivityFeed = feedFilter === 'all' || feedFilter === 'activity';
  const totalFeedItems =
    (showBoardFeed ? orderedBoardEvents.length : 0) + (showActivityFeed ? events.length : 0);

  return (
    <section
      data-testid="foreman-command-center"
      className="exorig-panel rounded-lg flex flex-col overflow-hidden"
    >
      {/* Header */}
      <div className="px-4 py-3 border-b border-white/[0.07] flex flex-wrap items-center justify-between gap-3 bg-white/[0.015]">
        <div className="flex items-center gap-2.5">
          <div className="h-7 w-7 rounded-md bg-cyan-400/12 border border-cyan-400/30 flex items-center justify-center text-cyan-300">
            <Radio className="w-3.5 h-3.5" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-semibold text-white tracking-tight">
                {tx('Foreman Command Center', '工头指挥中心')}
              </h2>
              {pendingApprovals.length > 0 && (
                <span className="inline-flex items-center gap-1 text-[10px] font-mono tabular-nums px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/30">
                  {tx(`${pendingApprovals.length} awaiting approval`, `${pendingApprovals.length} 项待审批`)}
                </span>
              )}
            </div>
            <p className="text-xs text-slate-500">
              {tx(
                'Direct Foreman messaging, live task board stream & in-context approvals',
                '工头直连指令、实时任务看板流与上下文内审批',
              )}
            </p>
          </div>
        </div>

        {/* Agent Selector */}
        <div className="inline-flex exorig-well rounded-md p-0.5">
          {AGENT_OPTIONS.map((opt) => {
            const active = selectedAgent === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                onClick={() => onSelectAgent(opt.id)}
                className={`px-2.5 py-1 rounded text-xs font-medium transition cursor-pointer ${
                  active ? 'bg-white/[0.09] text-white' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* 1. Visual 3-Node Live Topology Strip */}
      <div
        data-testid="studio-topology-strip"
        className="px-4 py-3 border-b border-white/[0.07] bg-[#080A0F]/90"
      >
        <div className="flex flex-wrap items-center gap-2 text-xs">
          {/* Node 1: Operator */}
          <div className="inline-flex items-center gap-2 px-2.5 py-1.5 rounded-md border border-cyan-400/30 bg-cyan-400/[0.06] text-cyan-100">
            <User className="w-3.5 h-3.5 text-cyan-300" />
            <span className="font-medium">{tx('You', '你')}</span>
            <span className="text-[10px] font-mono text-cyan-300/80">{tx('Operator', '操作员')}</span>
          </div>

          <div className="hidden sm:flex items-center gap-1" aria-hidden="true">
            <span
              className={`h-0.5 w-6 rounded-full ${
                activeWorkers.length > 0 ? 'exorig-flow-line' : 'bg-white/[0.12]'
              }`}
            />
            <ArrowRight className="w-3 h-3 text-cyan-400/70" />
          </div>

          {/* Node 2: Foreman Agent */}
          <button
            type="button"
            onClick={() => {
              if (foremanAvailable) setTargetId('foreman');
              inputRef.current?.focus();
            }}
            className={`inline-flex items-center gap-2 px-2.5 py-1.5 rounded-md border transition cursor-pointer ${
              effectiveTarget === 'foreman'
                ? 'border-violet-400/50 bg-violet-500/12 text-white shadow-[0_0_16px_rgba(139,92,246,0.16)]'
                : 'border-white/[0.1] bg-white/[0.03] text-slate-200 hover:border-violet-400/35'
            }`}
          >
            <Bot className="w-3.5 h-3.5 text-violet-300" />
            <span className="font-medium">{tx('Foreman', '工头')}</span>
            <span className="text-[10px] font-mono text-violet-300">{selectedAgentLabel}</span>
            {boardState && (
              <span className="px-1.5 py-0.5 rounded bg-white/[0.06] text-[10px] font-mono text-slate-300">
                R#{boardState.current_round}
              </span>
            )}
          </button>

          <div className="hidden sm:flex items-center gap-1" aria-hidden="true">
            <span
              className={`h-0.5 w-6 rounded-full ${
                activeWorkers.length > 0 ? 'exorig-flow-line' : 'bg-white/[0.12]'
              }`}
            />
            <ArrowRight className="w-3 h-3 text-emerald-400/70" />
          </div>

          {/* Node 3: Active Workers + Board Pulse */}
          <div className="inline-flex flex-wrap items-center gap-1.5">
            <span
              data-testid="topology-active-workers"
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border font-mono tabular-nums text-[11px] ${
                activeWorkers.length > 0
                  ? 'border-emerald-400/35 bg-emerald-500/10 text-emerald-200'
                  : 'border-white/[0.08] bg-white/[0.03] text-slate-400'
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  activeWorkers.length > 0 ? 'bg-emerald-400 exorig-pulse-ring' : 'bg-slate-500'
                }`}
              />
              <Cpu className="w-3 h-3" />
              {tx(
                `${activeWorkers.length} Active ${activeWorkers.length === 1 ? 'Worker' : 'Workers'}`,
                `${activeWorkers.length} 台运行中机器`,
              )}
            </span>

            {boardState && (
              <button
                type="button"
                data-testid="topology-board-pill"
                onClick={onOpenBoard}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-white/[0.1] bg-white/[0.03] hover:border-cyan-400/45 text-[11px] font-mono tabular-nums text-slate-200 transition cursor-pointer"
              >
                <ClipboardList className="w-3 h-3 text-cyan-400" />
                <span>
                  {tx(
                    `Open ${boardState.counts.open} · Active ${boardState.counts.in_progress} · Review ${boardState.counts.pending_review}`,
                    `待认领 ${boardState.counts.open} · 进行中 ${boardState.counts.in_progress} · 待审查 ${boardState.counts.pending_review}`,
                  )}
                </span>
              </button>
            )}
          </div>
        </div>
      </div>

      {/* 2. Hero Foreman Command Composer */}
      <form
        data-testid="foreman-composer-form"
        onSubmit={handleSubmit}
        className="p-4 border-b border-white/[0.07] bg-gradient-to-b from-cyan-400/[0.03] to-transparent space-y-2.5"
      >
        {/* Target Switcher Pills */}
        <div
          data-testid="foreman-target-switcher"
          className="flex flex-wrap items-center justify-between gap-2"
        >
          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            <span className="font-mono text-slate-500 mr-0.5">{tx('To:', '发送至：')}</span>
            {foremanAvailable && (
              <button
                type="button"
                data-testid="target-pill-foreman"
                aria-pressed={effectiveTarget === 'foreman'}
                onClick={() => setTargetId('foreman')}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border font-medium transition cursor-pointer ${
                  effectiveTarget === 'foreman'
                    ? 'bg-cyan-400/15 border-cyan-400/60 text-cyan-100'
                    : 'bg-[#080A0F] border-white/[0.08] text-slate-400 hover:text-slate-200'
                }`}
              >
                <Sparkles className="w-3 h-3 text-cyan-400" />
                {tx('Foreman (Project Board)', '工头（项目看板）')}
              </button>
            )}
            {runningWorkers.map((w) => {
              const selected = effectiveTarget === w.worker_id;
              return (
                <button
                  key={w.worker_id}
                  type="button"
                  data-testid={`target-pill-${w.worker_id}`}
                  aria-pressed={selected}
                  onClick={() => setTargetId(w.worker_id)}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border font-mono text-[11px] transition cursor-pointer ${
                    selected
                      ? 'bg-emerald-500/15 border-emerald-400/60 text-emerald-100'
                      : 'bg-[#080A0F] border-white/[0.08] text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                  {w.name}
                </button>
              );
            })}
          </div>

          {effectiveTarget === 'foreman' && foremanAvailable && (
            <button
              type="button"
              data-testid="dispatch-as-task-toggle"
              aria-pressed={dispatchAsTask}
              onClick={() => setDispatchAsTask((v) => !v)}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border text-[11px] font-mono transition cursor-pointer ${
                dispatchAsTask
                  ? 'bg-violet-500/15 border-violet-400/60 text-violet-200'
                  : 'bg-[#080A0F] border-white/[0.08] text-slate-400 hover:text-slate-200'
              }`}
            >
              <ClipboardList className="w-3 h-3" />
              {dispatchAsTask
                ? tx('Dispatch as Task ON', '作为任务派发：开启')
                : tx('Dispatch as Task', '作为任务派发')}
            </button>
          )}
        </div>

        {/* Command Input Row */}
        <div className="flex items-center gap-2">
          <input
            ref={inputRef}
            type="text"
            aria-label={tx('Message Foreman or active worker', '向工头或运行中机器发送消息')}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            disabled={disabled || sending}
            placeholder={
              disabled
                ? tx(
                    'Monthly spend cap reached — messaging paused until limit is raised',
                    '已达月度消费上限 — 提高限额前已暂停发送指令',
                  )
                : effectiveTarget === 'foreman'
                  ? dispatchAsTask
                    ? tx(
                        `Create an open Board task for ${projectName || 'this project'}...`,
                        `为 ${projectName || '当前项目'} 创建一个待认领看板任务…`,
                      )
                    : tx(
                        `Message Foreman on ${projectName || 'this project'} (received live via board stream)...`,
                        `向 ${projectName || '当前项目'} 的工头发送指令（通过看板流实时送达）…`,
                      )
                  : tx(
                      `Send direct instruction to ${effectiveWorker?.name || 'selected agent'}...`,
                      `向 ${effectiveWorker?.name || '所选 Agent'} 发送直接指令…`,
                    )
            }
            className="flex-1 px-3.5 py-2.5 rounded-md bg-[#080A0F] border border-cyan-400/25 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/80 focus:ring-1 focus:ring-cyan-400/35 disabled:opacity-50"
          />
          <button
            type="submit"
            disabled={disabled || sending || !prompt.trim()}
            className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-md bg-cyan-400 hover:bg-cyan-300 disabled:opacity-40 text-slate-950 font-semibold text-xs shadow-[0_0_18px_rgba(34,211,238,0.2)] transition cursor-pointer shrink-0"
          >
            {sending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
            {effectiveTarget === 'foreman' && dispatchAsTask
              ? tx('Create Task', '创建任务')
              : tx('Send', '发送')}
          </button>
        </div>

        {/* 1-Click Quick Command Chips */}
        {foremanAvailable && (
          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            <span className="font-mono text-[10px] text-slate-500 mr-0.5">{tx('Quick:', '快捷指令：')}</span>
            <button
              type="button"
              disabled={disabled || sending}
              onClick={() => {
                setTargetId('foreman');
                void sendMessage('Status update please: summarize active workers, completed tasks, and blockers.', false);
              }}
              className="px-2.5 py-1 rounded-md border border-white/[0.08] bg-white/[0.03] hover:bg-white/[0.07] hover:border-cyan-400/40 text-slate-300 hover:text-white transition cursor-pointer disabled:opacity-40"
            >
              {tx('Ask Foreman for status', '询问工头当前进度')}
            </button>
            <button
              type="button"
              disabled={disabled || sending}
              onClick={() => {
                setTargetId('foreman');
                void sendMessage('Wrap up current work, commit cleanly, and push all active branches.', false);
              }}
              className="px-2.5 py-1 rounded-md border border-white/[0.08] bg-white/[0.03] hover:bg-white/[0.07] hover:border-cyan-400/40 text-slate-300 hover:text-white transition cursor-pointer disabled:opacity-40"
            >
              {tx('Wrap up & push all branches', '收尾并推送所有分支')}
            </button>
            <button
              type="button"
              disabled={disabled || sending}
              onClick={() => {
                if (onPauseRound) {
                  void onPauseRound();
                } else {
                  setTargetId('foreman');
                  void sendMessage('Pause current round after active turns finish.', false);
                }
              }}
              className="px-2.5 py-1 rounded-md border border-white/[0.08] bg-white/[0.03] hover:bg-amber-500/10 hover:border-amber-400/40 text-slate-300 hover:text-amber-200 transition cursor-pointer disabled:opacity-40"
            >
              {tx('Pause round', '暂停当前轮次')}
            </button>
            <button
              type="button"
              disabled={disabled}
              onClick={() => {
                setTargetId('foreman');
                setDispatchAsTask(true);
                inputRef.current?.focus();
              }}
              className="px-2.5 py-1 rounded-md border border-white/[0.08] bg-white/[0.03] hover:bg-violet-500/12 hover:border-violet-400/40 text-slate-300 hover:text-violet-200 transition cursor-pointer disabled:opacity-40"
            >
              {tx('New Board Task', '新建看板任务')}
            </button>
          </div>
        )}
      </form>

      {/* 3. Live Mission Feed Header + Filter */}
      <div className="px-4 py-2 border-b border-white/[0.06] bg-[#0B0E14] flex items-center justify-between gap-2 text-[11px]">
        <div className="flex items-center gap-2">
          <span className="font-semibold text-slate-200">{tx('Live Mission Feed', '实时任务动态')}</span>
          <span className="font-mono tabular-nums text-[10px] text-slate-500">
            {tx(
              `${totalFeedItems} ${totalFeedItems === 1 ? 'event' : 'events'}`,
              `${totalFeedItems} 条动态`,
            )}
          </span>
        </div>

        <div className="inline-flex exorig-well rounded-md p-0.5 font-mono text-[10px]">
          {(
            [
              { id: 'all', label: tx('All', '全部') },
              { id: 'board', label: tx(`Board (${boardEvents.length})`, `看板 (${boardEvents.length})`) },
              { id: 'activity', label: tx(`Activity (${events.length})`, `活动 (${events.length})`) },
            ] as Array<{ id: FeedFilter; label: string }>
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setFeedFilter(tab.id)}
              className={`px-2 py-0.5 rounded transition cursor-pointer ${
                feedFilter === tab.id ? 'bg-white/[0.09] text-white' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {/* Inline Approvals + Merged Mission Timeline */}
      <div
        data-testid="studio-mission-feed"
        className="p-4 space-y-2.5 max-h-[540px] overflow-y-auto bg-[#080A0F]/60"
      >
        {/* Inline Approval Cards directly at top */}
        {pendingApprovals.map((req) => (
          <div
            key={req.request_id}
            className="rounded-lg border border-amber-400/40 bg-amber-400/[0.05] p-3.5 space-y-2.5 shadow-[0_0_24px_rgba(251,191,36,0.06)]"
          >
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="flex items-start gap-2.5">
                <div className="h-7 w-7 rounded-md bg-amber-500/15 border border-amber-500/30 flex items-center justify-center text-amber-300 shrink-0 mt-0.5">
                  <ShieldQuestion className="w-4 h-4" />
                </div>
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-semibold text-white">{req.title}</span>
                    <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-200 border border-amber-500/30">
                      {tx('Approval Required', '需要审批')}
                    </span>
                  </div>
                  <div className="text-[11px] font-mono tabular-nums text-slate-400 mt-0.5">
                    {req.worker_name} ({req.agent}) · {req.requested_at}
                  </div>
                </div>
              </div>

              <span className="inline-flex items-center gap-1 text-[11px] font-mono tabular-nums px-2 py-0.5 rounded bg-emerald-500/10 border border-emerald-500/25 text-emerald-300">
                <PauseCircle className="w-3.5 h-3.5" />
                {tx(
                  `GPU Paused · Saving $${req.saved_hourly_usd.toFixed(2)}/h`,
                  `GPU 已暂停 · 节省 $${req.saved_hourly_usd.toFixed(2)}/小时`,
                )}
              </span>
            </div>

            <p className="text-xs text-slate-300 leading-relaxed">{req.description}</p>

            <div className="exorig-well rounded-md px-3 py-2 font-mono text-[11px] text-cyan-200 overflow-x-auto">
              $ {req.command_preview}
            </div>

            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => onResolveApproval(req.request_id, 'rejected')}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-md border border-rose-500/30 bg-rose-500/[0.08] hover:bg-rose-500/[0.16] text-rose-200 text-xs font-medium transition cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
                {tx('Reject', '拒绝')}
              </button>
              <button
                type="button"
                onClick={() => onResolveApproval(req.request_id, 'approved')}
                className="inline-flex items-center gap-1 px-3.5 py-1.5 rounded-md bg-cyan-400 hover:bg-cyan-300 text-slate-950 text-xs font-medium transition cursor-pointer"
              >
                <Check className="w-3.5 h-3.5" />
                {tx('Approve & Resume', '批准并继续')}
              </button>
            </div>
          </div>
        ))}

        {/* Real Project Board Events */}
        {showBoardFeed &&
          orderedBoardEvents.map((ev) => {
            const key = `board-${ev.seq}`;
            const role = roleBadgeInfo(ev.actor_role, tx);
            const body = ev.message || ev.summary || '';
            const isLong = body.length > 160 || body.includes('\n');
            const expanded = Boolean(expandedItems[key]);

            return (
              <article
                key={key}
                data-testid={`studio-board-event-${ev.seq}`}
                className="rounded-lg border border-white/[0.08] bg-[#0B0E14] px-3.5 py-2.5 space-y-1.5 hover:border-white/[0.15] transition"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                    <span className={`px-1.5 py-0.5 rounded border font-mono text-[10px] ${role.cls}`}>
                      {role.label}
                    </span>
                    <span className="text-xs font-semibold text-slate-100 truncate">
                      {formatBoardEventHeadline(ev, tx)}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5 font-mono tabular-nums text-[10px] text-slate-500 shrink-0">
                    <span className="text-cyan-400/90">#{ev.seq}</span>
                    <span>{ev.actor_id}</span>
                    {ev.timestamp && <span>· {formatUtcShort(ev.timestamp)}</span>}
                  </div>
                </div>

                {body && (
                  <div className="space-y-1">
                    <p
                      className={`text-xs text-slate-300 leading-relaxed whitespace-pre-wrap break-words ${
                        isLong && !expanded ? 'line-clamp-2' : ''
                      }`}
                    >
                      {body}
                    </p>
                    {isLong && (
                      <button
                        type="button"
                        onClick={() => toggleExpand(key)}
                        className="inline-flex items-center gap-1 text-[10px] font-mono text-cyan-400 hover:text-cyan-300 cursor-pointer"
                      >
                        {expanded ? (
                          <>
                            <ChevronUp className="w-3 h-3" /> {tx('Show less', '收起')}
                          </>
                        ) : (
                          <>
                            <ChevronDown className="w-3 h-3" /> {tx('Expand message', '展开消息')}
                          </>
                        )}
                      </button>
                    )}
                  </div>
                )}
              </article>
            );
          })}

        {/* Agent Activity Stream Events */}
        {showActivityFeed &&
          events.map((evt) => {
            const key = `act-${evt.id}`;
            const isLong = Boolean(evt.body && (evt.body.length > 160 || evt.body.includes('\n')));
            const expanded = Boolean(expandedItems[key]);

            return (
              <article
                key={evt.id}
                className="rounded-lg border border-white/[0.08] bg-[#0B0E14] p-3 space-y-2 hover:border-white/[0.14] transition"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    {evt.kind === 'plan' && <Sparkles className="w-3.5 h-3.5 text-cyan-400" />}
                    {evt.kind === 'tool_call' && <Wrench className="w-3.5 h-3.5 text-violet-400" />}
                    {evt.kind === 'diff' && <FileDiff className="w-3.5 h-3.5 text-emerald-400" />}
                    {evt.kind === 'message' && <Bot className="w-3.5 h-3.5 text-cyan-400" />}
                    {evt.kind === 'thought' && <Code2 className="w-3.5 h-3.5 text-slate-400" />}
                    {evt.kind === 'system' && <TerminalSquare className="w-3.5 h-3.5 text-amber-400" />}
                    <span className="text-xs font-semibold tracking-tight text-slate-100">{evt.title}</span>
                  </div>

                  <div className="flex items-center gap-1.5 text-[10px] font-mono tabular-nums">
                    <span className={`px-1.5 py-0.5 rounded border ${agentColor(evt.agent)}`}>{evt.agent}</span>
                    <span className="px-1.5 py-0.5 rounded bg-white/[0.04] border border-white/[0.07] text-slate-300">
                      {evt.worker_name}
                    </span>
                    <span className="text-slate-500">{evt.timestamp}</span>
                  </div>
                </div>

                {evt.body && (
                  <div className="space-y-1">
                    <p
                      className={`text-xs text-slate-300 leading-relaxed ${
                        isLong && !expanded ? 'line-clamp-2' : ''
                      }`}
                    >
                      {evt.body}
                    </p>
                    {isLong && (
                      <button
                        type="button"
                        onClick={() => toggleExpand(key)}
                        className="inline-flex items-center gap-1 text-[10px] font-mono text-cyan-400 hover:text-cyan-300 cursor-pointer"
                      >
                        {expanded ? tx('Show less', '收起') : tx('Expand', '展开')}
                      </button>
                    )}
                  </div>
                )}

                {evt.plan_steps && (
                  <ul className="space-y-1.5 pt-1">
                    {evt.plan_steps.map((step, idx) => (
                      <li key={idx} className="flex items-center gap-2 text-xs">
                        {step.status === 'done' && <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />}
                        {step.status === 'active' && (
                          <Loader2 className="w-3.5 h-3.5 text-cyan-400 animate-spin shrink-0" />
                        )}
                        {step.status === 'pending' && <Circle className="w-3.5 h-3.5 text-slate-600 shrink-0" />}
                        <span
                          className={
                            step.status === 'done'
                              ? 'text-slate-500 line-through'
                              : step.status === 'active'
                                ? 'text-cyan-100 font-medium'
                                : 'text-slate-400'
                          }
                        >
                          {step.label}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}

                {evt.tool_name && (
                  <div className="exorig-well rounded-md p-2.5 font-mono text-[11px] space-y-1">
                    <div className="flex items-center justify-between">
                      <span className="text-violet-300">{evt.tool_name}</span>
                      <span className="px-1.5 py-0.5 rounded text-[10px] bg-emerald-500/12 text-emerald-300">
                        {evt.tool_status ?? tx('completed', '已完成')}
                      </span>
                    </div>
                    {evt.tool_args && (
                      <pre className="text-slate-400 overflow-x-auto">{JSON.stringify(evt.tool_args, null, 2)}</pre>
                    )}
                  </div>
                )}

                {evt.diff_file && evt.diff_lines && (
                  <div className="exorig-well rounded-md overflow-hidden font-mono text-[11px]">
                    <div className="px-2.5 py-1.5 bg-[#0E1218] border-b border-white/[0.06] text-slate-300 flex items-center justify-between">
                      <span>{evt.diff_file}</span>
                      <span className="text-[10px] text-slate-500">{tx('Patch preview', '补丁预览')}</span>
                    </div>
                    <div className="p-2 space-y-0.5 overflow-x-auto">
                      {evt.diff_lines.map((line, i) => (
                        <div
                          key={i}
                          className={`px-2 py-0.5 rounded whitespace-pre ${
                            line.type === 'add'
                              ? 'bg-emerald-500/12 text-emerald-300'
                              : line.type === 'remove'
                                ? 'bg-rose-500/12 text-rose-300'
                                : 'text-slate-400'
                          }`}
                        >
                          {line.type === 'add' ? '+ ' : line.type === 'remove' ? '- ' : '  '}
                          {line.content}
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </article>
            );
          })}

        {totalFeedItems === 0 && pendingApprovals.length === 0 && (
          <div className="rounded-lg border border-dashed border-white/[0.1] bg-[#080A0F]/60 p-8 text-center space-y-2">
            <Sparkles className="w-6 h-6 text-cyan-400/70 mx-auto" />
            <div className="text-xs font-medium text-slate-300">
              {tx('Ready for your directive', '已就绪，等待你的指令')}
            </div>
            <p className="text-xs text-slate-500 max-w-sm mx-auto">
              {tx(
                'Send a message to your Foreman above or launch a cloud agent on the right — live board events, commits, and approvals stream here automatically.',
                '在上方给工头发送消息，或在右侧启动云端 Agent —— 实时看板事件、代码提交与审批请求将自动汇总于此。',
              )}
            </p>
          </div>
        )}
      </div>
    </section>
  );
};
