import React from 'react';
import { AlertTriangle, Cpu, DollarSign, ShieldAlert, TrendingUp, Zap } from 'lucide-react';
import type { TenantBudgetUsage } from '../types/exorig';

interface BudgetMeterPanelProps {
  budget: TenantBudgetUsage;
  onSimulateBudgetLevel?: (pct: number) => void;
  demoMode: boolean;
}

export const BudgetMeterPanel: React.FC<BudgetMeterPanelProps> = ({
  budget,
  onSimulateBudgetLevel,
  demoMode,
}) => {
  const pct = Math.min(100, (budget.spent_usd / Math.max(budget.budget_usd_monthly, 1)) * 100);
  const rawPct = (budget.spent_usd / Math.max(budget.budget_usd_monthly, 1)) * 100;
  const isHardStop = budget.hard_stop_triggered || rawPct >= budget.hard_stop_threshold_pct;
  const isWarning = !isHardStop && rawPct >= budget.warning_threshold_pct;

  const barColor = isHardStop
    ? 'bg-rose-500 shadow-[0_0_16px_rgba(244,63,94,0.45)]'
    : isWarning
      ? 'bg-amber-400 shadow-[0_0_14px_rgba(251,191,36,0.35)]'
      : 'bg-cyan-400 shadow-[0_0_14px_rgba(34,211,238,0.28)]';

  const statusBadge = isHardStop
    ? {
        text: '100% HARD-STOP ACTIVE',
        cls: 'bg-rose-500/15 text-rose-300 border-rose-500/40',
        icon: <ShieldAlert className="w-3.5 h-3.5" />,
      }
    : isWarning
      ? {
          text: '80% BUDGET WARNING',
          cls: 'bg-amber-500/15 text-amber-300 border-amber-500/40',
          icon: <AlertTriangle className="w-3.5 h-3.5" />,
        }
      : {
          text: 'METERING NOMINAL',
          cls: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
          icon: <Zap className="w-3.5 h-3.5" />,
        };

  return (
    <section className="rounded-xl border border-slate-800/90 bg-[#0e121b] p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <div className="h-8 w-8 rounded-lg bg-cyan-500/10 border border-cyan-500/25 flex items-center justify-center text-cyan-400">
            <DollarSign className="w-4 h-4" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-semibold text-white tracking-tight">L0 Realtime Budget Meter</h2>
              <span className="text-[11px] font-mono text-slate-400">({budget.billing_period})</span>
            </div>
            <p className="text-xs text-slate-400">
              1-min DynamoDB metering · S3 Gateway Endpoint ($0 NAT) · Last sample {budget.last_metered_at}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <span
            className={`inline-flex items-center gap-1.5 text-[11px] font-mono font-semibold px-2.5 py-1 rounded-full border ${statusBadge.cls}`}
          >
            {statusBadge.icon}
            {statusBadge.text}
          </span>
          {demoMode && onSimulateBudgetLevel && (
            <div className="hidden xl:flex items-center gap-1 bg-[#090b10] border border-slate-800 rounded-lg p-0.5 text-[11px] font-mono">
              <span className="px-1.5 text-slate-500">Test:</span>
              <button
                type="button"
                onClick={() => onSimulateBudgetLevel(57)}
                className="px-2 py-0.5 rounded hover:bg-slate-800 text-slate-300 cursor-pointer"
              >
                57%
              </button>
              <button
                type="button"
                onClick={() => onSimulateBudgetLevel(84)}
                className="px-2 py-0.5 rounded hover:bg-amber-500/20 text-amber-300 cursor-pointer"
              >
                84%
              </button>
              <button
                type="button"
                onClick={() => onSimulateBudgetLevel(100)}
                className="px-2 py-0.5 rounded hover:bg-rose-500/20 text-rose-300 cursor-pointer"
              >
                100%
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Spend headline & progress bar */}
      <div className="space-y-2.5">
        <div className="flex items-baseline justify-between gap-4">
          <div className="flex items-baseline gap-2">
            <span className="text-2xl font-mono font-bold text-white">
              ${budget.spent_usd.toFixed(2)}
            </span>
            <span className="text-xs font-mono text-slate-400">
              / ${budget.budget_usd_monthly.toFixed(2)} monthly cap ({rawPct.toFixed(1)}%)
            </span>
          </div>
          <div className="flex items-center gap-4 text-xs font-mono text-slate-400">
            <span className="inline-flex items-center gap-1">
              <TrendingUp className="w-3.5 h-3.5 text-slate-500" />
              EOM Proj: <strong className="text-slate-200">${budget.projected_usd.toFixed(2)}</strong>
            </span>
            <span className="inline-flex items-center gap-1">
              <Cpu className="w-3.5 h-3.5 text-slate-500" />
              Machines:{' '}
              <strong className="text-slate-200">
                {budget.running_machines}/{budget.max_concurrent_machines}
              </strong>
            </span>
          </div>
        </div>

        {/* Progress track with 80% warning & 100% hard-stop markers */}
        <div className="relative pt-1 pb-5">
          <div className="h-3 w-full rounded-full bg-slate-900 border border-slate-800 overflow-hidden">
            <div
              className={`h-full rounded-full transition-all duration-500 ${barColor}`}
              style={{ width: `${pct}%` }}
            />
          </div>

          {/* 80% Warning Marker */}
          <div
            className="absolute top-0 bottom-0 flex flex-col items-center pointer-events-none"
            style={{ left: `${budget.warning_threshold_pct}%` }}
          >
            <div className="w-0.5 h-5 bg-amber-400/80" />
            <span className="mt-0.5 -translate-x-1/2 text-[10px] font-mono text-amber-300/90 whitespace-nowrap">
              80% Warn (${(budget.budget_usd_monthly * 0.8).toFixed(0)})
            </span>
          </div>

          {/* 100% Hard-Stop Marker */}
          <div className="absolute top-0 right-0 bottom-0 flex flex-col items-end pointer-events-none">
            <div className="w-0.5 h-5 bg-rose-500/90" />
            <span className="mt-0.5 text-[10px] font-mono text-rose-400 whitespace-nowrap">
              100% Hard-Stop
            </span>
          </div>
        </div>
      </div>

      {isHardStop && (
        <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200 flex items-start gap-2.5">
          <ShieldAlert className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
          <div>
            <strong className="font-semibold text-rose-100">L0 Budget Hard-Stop Emitted:</strong> All active worker
            WIP state has been snapshotted to S3 and running EC2 instances were forcibly stopped. New{' '}
            <code className="font-mono text-rose-100">machine.spawn</code> calls are blocked until cap is raised.
          </div>
        </div>
      )}

      {isWarning && !isHardStop && (
        <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-200 flex items-start gap-2.5">
          <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
          <div>
            <strong className="font-semibold text-amber-100">80% Warning Threshold Reached:</strong> Prefer Spot GPU
            tiers and allow idle timeout (20m) reclamation. Automatic hard-stop triggers at 100%.
          </div>
        </div>
      )}

      {/* Breakdown tiles */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 pt-1">
        <div className="rounded-lg border border-slate-800/80 bg-[#0a0d14] px-3 py-2">
          <div className="text-[11px] text-slate-400">Hub + S3 Storage</div>
          <div className="text-sm font-mono font-semibold text-slate-100 mt-0.5">
            ${budget.breakdown.hub_and_storage_usd.toFixed(2)}
          </div>
        </div>
        <div className="rounded-lg border border-slate-800/80 bg-[#0a0d14] px-3 py-2">
          <div className="text-[11px] text-slate-400">CPU Workers (Headless)</div>
          <div className="text-sm font-mono font-semibold text-slate-100 mt-0.5">
            ${budget.breakdown.cpu_workers_usd.toFixed(2)}
          </div>
        </div>
        <div className="rounded-lg border border-slate-800/80 bg-[#0a0d14] px-3 py-2">
          <div className="text-[11px] text-slate-400">GPU Spot (L4/A10G)</div>
          <div className="text-sm font-mono font-semibold text-cyan-300 mt-0.5">
            ${budget.breakdown.gpu_spot_usd.toFixed(2)}
          </div>
        </div>
        <div className="rounded-lg border border-slate-800/80 bg-[#0a0d14] px-3 py-2">
          <div className="text-[11px] text-slate-400">GPU On-Demand (DCV)</div>
          <div className="text-sm font-mono font-semibold text-amber-300 mt-0.5">
            ${budget.breakdown.gpu_ondemand_usd.toFixed(2)}
          </div>
        </div>
      </div>
    </section>
  );
};
