import React from 'react';
import {
  Activity,
  ClipboardList,
  DollarSign,
  ExternalLink,
  Flame,
  GitPullRequest,
  OctagonAlert,
  Plus,
} from 'lucide-react';
import { useI18n } from '../i18n/I18nContext';
import type { BoardStateResponse, WorkerRecord, WorkspaceBudgetUsage } from '../types/exorig';
import { formatUsd } from '../utils/numericInput';

interface FleetSummaryBarProps {
  projectName?: string;
  workers: WorkerRecord[];
  budget: WorkspaceBudgetUsage;
  boardState?: BoardStateResponse | null;
  hardStopActive: boolean;
  onNewAgent: () => void;
  onEmergencyStopAll: () => void;
  onOpenBoard?: () => void;
}

export const FleetSummaryBar: React.FC<FleetSummaryBarProps> = ({
  projectName,
  workers,
  budget,
  boardState,
  hardStopActive,
  onNewAgent,
  onEmergencyStopAll,
  onOpenBoard,
}) => {
  const { isZh, tx } = useI18n();
  const runningWorkers = workers.filter(
    (w) => w.state === 'running' || w.state === 'awaiting_approval',
  );
  const runningCount = runningWorkers.length;
  const bootingCount = workers.filter(
    (w) =>
      w.state === 'booting' ||
      w.state === 'provisioning' ||
      w.state === 'restoring' ||
      w.state === 'snapshotting',
  ).length;
  const activeTotal = runningCount + bootingCount;
  const stoppedCount = workers.filter(
    (w) => w.state === 'stopped' || w.state === 'idle' || w.state === 'unreachable',
  ).length;

  const liveBurnUsdPerHour = runningWorkers.reduce(
    (sum, w) => sum + (w.gpu_paused ? 0 : w.hourly_rate_usd || 0),
    0,
  );

  const latestPrWorker = workers.find((w) => Boolean(w.last_pr_url));
  const budgetPct = Math.min(100, (budget.spent_usd / Math.max(budget.budget_usd_monthly, 1)) * 100);
  const barTone =
    budgetPct >= 100 ? 'bg-rose-500' : budgetPct >= 80 ? 'bg-amber-400' : 'bg-cyan-400';

  return (
    <section
      data-testid="fleet-summary-bar"
      className="exorig-command-hero rounded-lg px-4 py-3 flex flex-wrap items-center justify-between gap-3"
    >
      {/* Left: Mission Title, Live Orb, Status & Board Pulse */}
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex items-center gap-2.5">
          <div className="relative h-7 w-7 rounded-md bg-cyan-400/12 border border-cyan-400/30 flex items-center justify-center text-cyan-300">
            <Activity className="w-3.5 h-3.5" />
            {activeTotal > 0 && (
              <span
                aria-hidden="true"
                className="absolute -top-0.5 -right-0.5 h-2 w-2 rounded-full bg-emerald-400 exorig-pulse-ring"
              />
            )}
          </div>
          <div>
            <div className="flex items-center gap-2">
              <span className="text-xs font-semibold tracking-tight text-white">
                {projectName
                  ? isZh
                    ? `${projectName} 集群`
                    : `${projectName} Fleet`
                  : tx('Workspace Fleet', '工作空间集群')}
              </span>
              <span
                data-testid="fleet-active-orb"
                className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded font-mono tabular-nums text-[10px] border ${
                  activeTotal > 0
                    ? 'bg-emerald-500/12 border-emerald-400/35 text-emerald-300'
                    : 'bg-white/[0.04] border-white/[0.08] text-slate-400'
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    activeTotal > 0 ? 'bg-emerald-400 exorig-pulse-ring' : 'bg-slate-500'
                  }`}
                />
                {activeTotal} {tx('Active', '活跃')}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 mt-0.5 text-[10px] font-mono tabular-nums text-slate-400">
              <span className="text-emerald-300">
                {runningCount} {tx('Running', '运行中')}
              </span>
              <span className="text-slate-600">·</span>
              <span className="text-sky-300">
                {bootingCount} {tx('Booting', '启动中')}
              </span>
              <span className="text-slate-600">·</span>
              <span className="text-slate-400">
                {stoppedCount} {tx('Stopped', '已停止')}
              </span>
              <span className="text-slate-600">·</span>
              <span className="inline-flex items-center gap-0.5 text-cyan-300">
                <Flame className="w-2.5 h-2.5" />${liveBurnUsdPerHour.toFixed(2)}/h
              </span>
            </div>
          </div>
        </div>

        {boardState && (
          <>
            <div className="hidden md:block h-6 w-px bg-white/[0.08]" aria-hidden="true" />
            <button
              type="button"
              data-testid="fleet-board-pulse-btn"
              onClick={onOpenBoard}
              className="inline-flex flex-wrap items-center gap-2 px-2.5 py-1 rounded-md border border-white/[0.09] bg-[#080A0F]/80 hover:border-cyan-400/45 text-[11px] font-mono tabular-nums transition cursor-pointer"
            >
              <ClipboardList className="w-3 h-3 text-cyan-400" />
              <span className="text-slate-300">R#{boardState.current_round}</span>
              <span className="text-slate-400">
                {tx('Open', '待领取')} <strong className="text-white">{boardState.counts.open}</strong>
              </span>
              <span className="text-cyan-300">
                {tx('Active', '进行中')} <strong>{boardState.counts.in_progress}</strong>
              </span>
              <span className="text-amber-300">
                {tx('Review', '待审核')} <strong>{boardState.counts.pending_review}</strong>
              </span>
            </button>
          </>
        )}
      </div>

      {/* Right: Spend Meter, Latest PR & Primary Controls */}
      <div className="flex flex-wrap items-center gap-3">
        <div className="min-w-[164px] space-y-1">
          <div className="flex items-center justify-between text-[11px] font-mono tabular-nums">
            <span className="inline-flex items-center gap-1 text-slate-300">
              <DollarSign className="w-3 h-3 text-cyan-400" />
              {formatUsd(budget.spent_usd)} / ${budget.budget_usd_monthly}
            </span>
            <span className="text-slate-500">{budgetPct.toFixed(0)}%</span>
          </div>
          <div className="h-1.5 w-full rounded-full bg-[#080A0F] border border-white/[0.06] overflow-hidden">
            <div className={`h-full rounded-full transition-all ${barTone}`} style={{ width: `${budgetPct}%` }} />
          </div>
        </div>

        {latestPrWorker?.last_pr_url && (
          <>
            <div className="hidden md:block h-5 w-px bg-white/[0.08]" aria-hidden="true" />
            <a
              href={latestPrWorker.last_pr_url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-emerald-500/25 bg-emerald-500/[0.06] hover:bg-emerald-500/[0.12] hover:border-emerald-400/45 text-[11px] font-mono text-emerald-300 transition"
            >
              <GitPullRequest className="w-3 h-3 text-emerald-400" />
              <span className="max-w-[140px] truncate">
                {latestPrWorker.last_pushed_branch || tx('Latest PR', '最新 PR')}
              </span>
              <ExternalLink className="w-3 h-3 text-emerald-400/70" />
            </a>
          </>
        )}

        <div className="hidden sm:block h-5 w-px bg-white/[0.08]" aria-hidden="true" />

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={hardStopActive}
            onClick={onNewAgent}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-cyan-400 hover:bg-cyan-300 disabled:opacity-40 text-slate-950 font-semibold text-xs shadow-[0_0_20px_rgba(34,211,238,0.22)] transition cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            {tx('New Agent', '新建智能体')}
          </button>

          <button
            type="button"
            onClick={onEmergencyStopAll}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md bg-rose-500/[0.08] hover:bg-rose-500/[0.16] border border-rose-500/30 hover:border-rose-500/45 text-rose-300 text-xs font-medium transition cursor-pointer"
          >
            <OctagonAlert className="w-3.5 h-3.5" />
            {tx('Emergency Stop', '紧急停止')}
          </button>
        </div>
      </div>
    </section>
  );
};
