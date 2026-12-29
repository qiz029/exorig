import React from 'react';
import { AlertTriangle, Cpu, DollarSign, ShieldAlert, TrendingUp, Zap } from 'lucide-react';
import { useI18n } from '../i18n/I18nContext';
import type { WorkspaceBudgetUsage } from '../types/exorig';
import { formatUsd } from '../utils/numericInput';

interface BudgetMeterPanelProps {
  budget: WorkspaceBudgetUsage;
  liveBurnRateUsdPerHour: number;
  onSimulateBudgetLevel?: (pct: number) => void;
  demoMode: boolean;
}

export const BudgetMeterPanel: React.FC<BudgetMeterPanelProps> = ({
  budget,
  liveBurnRateUsdPerHour,
  onSimulateBudgetLevel,
  demoMode,
}) => {
  const { isZh, tx } = useI18n();
  const pct = Math.min(100, (budget.spent_usd / Math.max(budget.budget_usd_monthly, 1)) * 100);
  const rawPct = (budget.spent_usd / Math.max(budget.budget_usd_monthly, 1)) * 100;
  const isHardStop = budget.hard_stop_triggered || rawPct >= budget.hard_stop_threshold_pct;
  const isWarning = !isHardStop && rawPct >= budget.warning_threshold_pct;

  const barColor = isHardStop
    ? 'bg-rose-500'
    : isWarning
      ? 'bg-amber-400'
      : 'bg-cyan-400';

  const statusBadge = isHardStop
    ? {
        text: tx('100% AUTO-STOP ACTIVE', '100% 自动停机已触发'),
        cls: 'bg-rose-500/12 text-rose-300 border-rose-500/35',
        icon: <ShieldAlert className="w-3.5 h-3.5" />,
      }
    : isWarning
      ? {
          text: tx('80% SPEND WARNING', '80% 预算预警'),
          cls: 'bg-amber-500/12 text-amber-300 border-amber-500/35',
          icon: <AlertTriangle className="w-3.5 h-3.5" />,
        }
      : {
          text: tx('SPEND GUARD ACTIVE', '预算守护运行中'),
          cls: 'bg-emerald-500/12 text-emerald-300 border-emerald-500/25',
          icon: <Zap className="w-3.5 h-3.5" />,
        };

  return (
    <section className="exorig-panel rounded-lg p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <div className="h-7 w-7 rounded-md bg-white/[0.04] border border-white/[0.08] flex items-center justify-center text-cyan-400">
            <DollarSign className="w-3.5 h-3.5" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-semibold text-white tracking-tight">
                {tx('Workspace Spend & Auto-Stop', '工作空间支出与自动停机')}
              </h2>
              <span className="text-[11px] font-mono tabular-nums text-slate-400">({budget.billing_period})</span>
            </div>
            <p className="text-xs text-slate-500">
              {tx('Real-time compute metering · Live rate', '实时算力计量 · 当前速率')}{' '}
              <span className="font-mono tabular-nums text-cyan-400">${liveBurnRateUsdPerHour.toFixed(2)}/h</span> ·{' '}
              {tx('Updated', '更新于')} {budget.last_metered_at}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <span
            className={`inline-flex items-center gap-1.5 text-[10px] font-mono font-semibold px-2 py-0.5 rounded border ${statusBadge.cls}`}
          >
            {statusBadge.icon}
            {statusBadge.text}
          </span>
          {demoMode && onSimulateBudgetLevel && (
            <div className="hidden xl:flex items-center gap-0.5 exorig-well rounded-md p-0.5 text-[11px] font-mono tabular-nums">
              <span className="px-1.5 text-slate-500">{tx('Preview:', '模拟:')}</span>
              <button
                type="button"
                onClick={() => onSimulateBudgetLevel(57)}
                className="px-2 py-0.5 rounded hover:bg-white/[0.08] text-slate-300 cursor-pointer"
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
        <div className="flex flex-wrap items-baseline justify-between gap-4">
          <div className="flex items-baseline gap-2 tabular-nums">
            <span className="text-2xl font-mono font-semibold text-white">{formatUsd(budget.spent_usd)}</span>
            <span className="text-xs font-mono text-slate-400">
              / ${budget.budget_usd_monthly.toFixed(2)} {tx('monthly cap', '月度上限')} ({rawPct.toFixed(1)}%)
            </span>
          </div>
          <div className="flex items-center gap-4 text-xs font-mono tabular-nums text-slate-400">
            <span className="inline-flex items-center gap-1">
              <TrendingUp className="w-3.5 h-3.5 text-slate-500" />
              {tx('Projected:', '预计本月:')} <strong className="text-slate-200">{formatUsd(budget.projected_usd)}</strong>
            </span>
            <span className="inline-flex items-center gap-1">
              <Cpu className="w-3.5 h-3.5 text-slate-500" />
              {tx('Machines:', '运行主机:')}{' '}
              <strong className="text-slate-200">
                {budget.running_machines}/{budget.max_concurrent_machines}
              </strong>
            </span>
          </div>
        </div>

        <div className="relative pt-1 pb-5">
          <div className="h-2 w-full rounded-full bg-[#080A0F] border border-white/[0.06] overflow-hidden">
            <div
              className={`h-full rounded-full transition-all duration-500 ${barColor}`}
              style={{ width: `${pct}%` }}
            />
          </div>

          <div
            className="absolute top-0 bottom-0 flex flex-col items-center pointer-events-none"
            style={{ left: `${budget.warning_threshold_pct}%` }}
          >
            <div className="w-px h-4 bg-amber-400/80" />
            <span className="mt-1 -translate-x-1/2 text-[10px] font-mono tabular-nums text-amber-300/90 whitespace-nowrap">
              {isZh
                ? `80% 预警 ($${(budget.budget_usd_monthly * 0.8).toFixed(0)})`
                : `80% Warn ($${(budget.budget_usd_monthly * 0.8).toFixed(0)})`}
            </span>
          </div>

          <div className="absolute top-0 right-0 bottom-0 flex flex-col items-end pointer-events-none">
            <div className="w-px h-4 bg-rose-500/90" />
            <span className="mt-1 text-[10px] font-mono text-rose-400 whitespace-nowrap">
              {tx('100% Auto-Stop', '100% 自动停机')}
            </span>
          </div>
        </div>
      </div>

      {isHardStop && (
        <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200 flex items-start gap-2.5">
          <ShieldAlert className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
          <div>
            <strong className="font-semibold text-rose-100">
              {tx('Monthly Cap Reached:', '已达月度预算上限：')}
            </strong>{' '}
            {tx(
              'Active agent state was snapshotted safely and running cloud machines were stopped. Raise your monthly limit below to launch new machines.',
              '运行中的智能体状态已安全保存快照，所有云主机已停止计费。请在下方调高月度限额后再启动新主机。',
            )}
          </div>
        </div>
      )}

      {isWarning && !isHardStop && (
        <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-200 flex items-start gap-2.5">
          <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
          <div>
            <strong className="font-semibold text-amber-100">
              {tx('80% Warning Threshold Reached:', '已达到 80% 预算预警线：')}
            </strong>{' '}
            {tx(
              'Auto-stop protection will snapshot and pause all running machines at 100%.',
              '达到 100% 上限时，自动停机保护将为所有运行中主机保存快照并暂停。',
            )}
          </div>
        </div>
      )}

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 pt-1">
        <div className="rounded-lg border border-slate-800/80 bg-[#0a0d14] px-3 py-2">
          <div className="text-[11px] text-slate-400">{tx('Workspace & Storage', '工作空间与持久盘')}</div>
          <div className="text-sm font-mono font-semibold text-slate-100 mt-0.5">
            ${budget.breakdown.workspace_storage_usd.toFixed(2)}
          </div>
        </div>
        <div className="rounded-lg border border-slate-800/80 bg-[#0a0d14] px-3 py-2">
          <div className="text-[11px] text-slate-400">{tx('Code CPU Machines', '代码 CPU 主机')}</div>
          <div className="text-sm font-mono font-semibold text-slate-100 mt-0.5">
            ${budget.breakdown.cpu_machines_usd.toFixed(2)}
          </div>
        </div>
        <div className="rounded-lg border border-slate-800/80 bg-[#0a0d14] px-3 py-2">
          <div className="text-[11px] text-slate-400">{tx('GPU Spot Compute', 'GPU 竞价算力')}</div>
          <div className="text-sm font-mono font-semibold text-cyan-300 mt-0.5">
            ${budget.breakdown.gpu_spot_usd.toFixed(2)}
          </div>
        </div>
        <div className="rounded-lg border border-slate-800/80 bg-[#0a0d14] px-3 py-2">
          <div className="text-[11px] text-slate-400">{tx('Desktop GPU Compute', '远程桌面 GPU 算力')}</div>
          <div className="text-sm font-mono font-semibold text-amber-300 mt-0.5">
            ${budget.breakdown.gpu_ondemand_usd.toFixed(2)}
          </div>
        </div>
      </div>
    </section>
  );
};
