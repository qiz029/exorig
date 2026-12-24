import React from 'react';
import {
  Activity,
  DollarSign,
  ExternalLink,
  GitPullRequest,
  OctagonAlert,
  Plus,
} from 'lucide-react';
import type { WorkerRecord, WorkspaceBudgetUsage } from '../types/exorig';
import { formatUsd } from '../utils/numericInput';

interface FleetSummaryBarProps {
  projectName?: string;
  workers: WorkerRecord[];
  budget: WorkspaceBudgetUsage;
  hardStopActive: boolean;
  onNewAgent: () => void;
  onEmergencyStopAll: () => void;
}

export const FleetSummaryBar: React.FC<FleetSummaryBarProps> = ({
  projectName,
  workers,
  budget,
  hardStopActive,
  onNewAgent,
  onEmergencyStopAll,
}) => {
  const runningCount = workers.filter((w) => w.state === 'running' || w.state === 'awaiting_approval').length;
  const bootingCount = workers.filter(
    (w) => w.state === 'booting' || w.state === 'provisioning' || w.state === 'restoring' || w.state === 'snapshotting',
  ).length;
  const stoppedCount = workers.filter((w) => w.state === 'stopped' || w.state === 'idle').length;

  const latestPrWorker = workers.find((w) => Boolean(w.last_pr_url));
  const budgetPct = Math.min(100, (budget.spent_usd / Math.max(budget.budget_usd_monthly, 1)) * 100);
  const barTone =
    budgetPct >= 100 ? 'bg-rose-500' : budgetPct >= 80 ? 'bg-amber-400' : 'bg-cyan-400';

  return (
    <section
      data-testid="fleet-summary-bar"
      className="exorig-panel rounded-lg px-4 py-2.5 flex flex-wrap items-center justify-between gap-3"
    >
      {/* Fleet Identity & Status Dots */}
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex items-center gap-2 text-xs font-semibold tracking-tight text-white">
          <Activity className="w-3.5 h-3.5 text-cyan-400" />
          <span>{projectName ? `${projectName} Fleet` : 'Workspace Fleet'}</span>
        </div>

        <div className="hidden sm:block h-4 w-px bg-white/[0.08]" aria-hidden="true" />

        <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-mono tabular-nums">
          <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-white/[0.03] border border-white/[0.08] text-emerald-300">
            <span
              className={`h-1.5 w-1.5 rounded-full bg-emerald-400 ${runningCount > 0 ? 'animate-pulse' : 'opacity-40'}`}
            />
            {runningCount} Running
          </span>
          <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-white/[0.03] border border-white/[0.08] text-sky-300">
            <span
              className={`h-1.5 w-1.5 rounded-full bg-sky-400 ${bootingCount > 0 ? 'animate-pulse' : 'opacity-40'}`}
            />
            {bootingCount} Booting
          </span>
          <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-white/[0.03] border border-white/[0.08] text-slate-400">
            <span className="h-1.5 w-1.5 rounded-full bg-slate-500" />
            {stoppedCount} Stopped
          </span>
        </div>
      </div>

      {/* Spend Meter, Latest PR & Primary Controls */}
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
            <div className="hidden md:block h-4 w-px bg-white/[0.08]" aria-hidden="true" />
            <a
              href={latestPrWorker.last_pr_url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-white/[0.08] bg-white/[0.03] hover:bg-white/[0.06] hover:border-white/[0.14] text-[11px] font-mono text-emerald-300 transition"
            >
              <GitPullRequest className="w-3 h-3 text-emerald-400" />
              <span className="max-w-[140px] truncate">{latestPrWorker.last_pushed_branch || 'Latest PR'}</span>
              <ExternalLink className="w-3 h-3 text-slate-500" />
            </a>
          </>
        )}

        <div className="hidden sm:block h-4 w-px bg-white/[0.08]" aria-hidden="true" />

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={hardStopActive}
            onClick={onNewAgent}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-cyan-400 hover:bg-cyan-300 disabled:opacity-40 text-slate-950 font-medium text-xs transition cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            New Agent
          </button>

          <button
            type="button"
            onClick={onEmergencyStopAll}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md bg-rose-500/[0.08] hover:bg-rose-500/[0.16] border border-rose-500/30 hover:border-rose-500/45 text-rose-300 text-xs font-medium transition cursor-pointer"
          >
            <OctagonAlert className="w-3.5 h-3.5" />
            Emergency Stop
          </button>
        </div>
      </div>
    </section>
  );
};
