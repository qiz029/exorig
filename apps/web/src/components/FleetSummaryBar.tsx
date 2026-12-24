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
      className="rounded-xl border border-slate-800/90 bg-[#0e121b] px-4 py-3 flex flex-wrap items-center justify-between gap-4"
    >
      {/* Fleet Counts */}
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex items-center gap-2 text-xs font-semibold text-white">
          <Activity className="w-4 h-4 text-cyan-400" />
          <span>{projectName ? `${projectName} Fleet` : 'Workspace Fleet'}</span>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono">
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-emerald-500/15 border border-emerald-500/35 text-emerald-300">
            <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
            {runningCount} Running
          </span>
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-sky-500/15 border border-sky-500/35 text-sky-300">
            <span className="h-1.5 w-1.5 rounded-full bg-sky-400" />
            {bootingCount} Booting
          </span>
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-slate-800 border border-slate-700 text-slate-300">
            <span className="h-1.5 w-1.5 rounded-full bg-slate-500" />
            {stoppedCount} Stopped
          </span>
        </div>
      </div>

      {/* Live Spend Mini-Meter + Latest PR */}
      <div className="flex flex-wrap items-center gap-4">
        <div className="min-w-[170px] space-y-1">
          <div className="flex items-center justify-between text-[11px] font-mono">
            <span className="inline-flex items-center gap-1 text-slate-300">
              <DollarSign className="w-3 h-3 text-cyan-400" />
              {formatUsd(budget.spent_usd)} / ${budget.budget_usd_monthly}
            </span>
            <span className="text-slate-400">{budgetPct.toFixed(0)}%</span>
          </div>
          <div className="h-1.5 w-full rounded-full bg-slate-900 border border-slate-800 overflow-hidden">
            <div className={`h-full rounded-full transition-all ${barTone}`} style={{ width: `${budgetPct}%` }} />
          </div>
        </div>

        {latestPrWorker?.last_pr_url && (
          <a
            href={latestPrWorker.last_pr_url}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-emerald-500/35 bg-emerald-500/10 hover:bg-emerald-500/20 text-[11px] font-mono text-emerald-200 transition"
          >
            <GitPullRequest className="w-3.5 h-3.5 text-emerald-400" />
            <span>{latestPrWorker.last_pushed_branch || 'Latest PR'}</span>
            <ExternalLink className="w-3 h-3" />
          </a>
        )}

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={hardStopActive}
            onClick={onNewAgent}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-cyan-500 hover:bg-cyan-400 disabled:opacity-40 text-slate-950 font-semibold text-xs transition cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            New Agent
          </button>

          <button
            type="button"
            onClick={onEmergencyStopAll}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/40 text-rose-200 text-xs font-semibold transition cursor-pointer"
          >
            <OctagonAlert className="w-3.5 h-3.5" />
            Emergency Stop
          </button>
        </div>
      </div>
    </section>
  );
};
