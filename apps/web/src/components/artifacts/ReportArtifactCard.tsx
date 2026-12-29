import React, { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Code2, FileJson, Loader2, XCircle } from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';

export type ReportStatus = 'pass' | 'fail' | 'warn';

export interface StructuredReportMetric {
  name: string;
  value: string | number;
  unit?: string;
  budget?: string;
  delta?: string;
  status?: ReportStatus;
}

export interface StructuredReportEnvelope {
  schema_version?: string;
  status: ReportStatus;
  title?: string;
  summary?: string;
  generated_at?: string;
  metrics?: StructuredReportMetric[];
}

export function isStructuredReport(value: unknown): value is StructuredReportEnvelope {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  if (obj.status !== 'pass' && obj.status !== 'fail' && obj.status !== 'warn') return false;
  if (obj.metrics !== undefined && !Array.isArray(obj.metrics)) return false;
  return true;
}

interface ReportArtifactCardProps {
  url?: string;
  filename?: string;
  initialData?: unknown;
}

function statusPillClasses(status: ReportStatus): string {
  if (status === 'pass') {
    return 'bg-emerald-500/12 text-emerald-300 border-emerald-500/30';
  }
  if (status === 'warn') {
    return 'bg-amber-500/12 text-amber-300 border-amber-500/30';
  }
  return 'bg-rose-500/12 text-rose-300 border-rose-500/30';
}

function StatusIcon({ status }: { status: ReportStatus }) {
  if (status === 'pass') return <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />;
  if (status === 'warn') return <AlertTriangle className="w-3.5 h-3.5 text-amber-400" />;
  return <XCircle className="w-3.5 h-3.5 text-rose-400" />;
}

export const ReportArtifactCard: React.FC<ReportArtifactCardProps> = ({
  url,
  filename,
  initialData,
}) => {
  const { tx } = useI18n();
  const [data, setData] = useState<unknown>(initialData);
  const [loading, setLoading] = useState(initialData === undefined && Boolean(url));
  const [error, setError] = useState<{ en: string; zh: string } | null>(null);
  const [showRaw, setShowRaw] = useState(false);

  const statusLabel = (s: ReportStatus) =>
    s === 'pass' ? tx('pass', '通过') : s === 'warn' ? tx('warn', '警告') : tx('fail', '失败');

  useEffect(() => {
    if (initialData !== undefined) {
      setData(initialData);
      setLoading(false);
      setError(null);
      return;
    }
    if (!url) {
      setLoading(false);
      setError({
        en: 'No preview URL available for this report.',
        zh: '此报告暂无可用的预览链接。',
      });
      return;
    }

    let cancelled = false;
    setLoading(true);
    setError(null);

    void fetch(url)
      .then(async (res) => {
        if (!res.ok) {
          throw new Error(`HTTP ${res.status} fetching report`);
        }
        return res.json();
      })
      .then((parsed) => {
        if (cancelled) return;
        setData(parsed);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(
          err instanceof Error
            ? { en: err.message, zh: err.message }
            : { en: 'Failed to load JSON report', zh: '加载 JSON 报告失败' },
        );
        setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [url, initialData]);

  if (loading) {
    return (
      <div
        data-testid="report-artifact-loading"
        className="w-full py-12 flex flex-col items-center justify-center gap-2 text-xs font-mono text-slate-400"
      >
        <Loader2 className="w-5 h-5 text-cyan-400 animate-spin" />
        <span>{tx('Loading structured report...', '正在加载结构化报告…')}</span>
      </div>
    );
  }

  if (error) {
    return (
      <div
        data-testid="report-artifact-error"
        className="w-full rounded-md border border-rose-500/30 bg-rose-500/[0.08] p-4 text-xs text-rose-200 flex items-center gap-2"
      >
        <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
        <span>{tx(error.en, error.zh)}</span>
      </div>
    );
  }

  if (!isStructuredReport(data)) {
    return (
      <div data-testid="report-artifact-raw" className="w-full space-y-2">
        <div className="flex items-center gap-1.5 text-[11px] font-mono text-slate-400">
          <FileJson className="w-3.5 h-3.5 text-cyan-400" />
          <span>{filename || tx('JSON Artifact', 'JSON 产物')}</span>
        </div>
        <pre className="exorig-well rounded-md p-3.5 text-[11px] font-mono text-slate-200 overflow-auto max-h-[60vh] whitespace-pre-wrap break-words">
          {JSON.stringify(data, null, 2)}
        </pre>
      </div>
    );
  }

  const metrics = Array.isArray(data.metrics) ? data.metrics : [];

  return (
    <div data-testid="report-artifact-card" className="w-full space-y-4">
      {/* Header summary */}
      <div className="exorig-well rounded-md p-4 flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1 min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span
              data-testid="report-status-pill"
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[10px] font-mono uppercase tracking-wider ${statusPillClasses(data.status)}`}
            >
              <StatusIcon status={data.status} />
              {statusLabel(data.status)}
            </span>
            <h4 className="text-sm font-semibold text-white tracking-tight">
              {data.title || filename || tx('Quality Report', '质量报告')}
            </h4>
          </div>
          {data.summary && <p className="text-xs text-slate-300 leading-relaxed">{data.summary}</p>}
          {data.generated_at && (
            <div className="text-[10px] font-mono tabular-nums text-slate-500">
              {tx(`Generated ${data.generated_at}`, `生成于 ${data.generated_at}`)}
            </div>
          )}
        </div>

        <button
          type="button"
          onClick={() => setShowRaw((v) => !v)}
          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-white/[0.09] bg-white/[0.03] hover:bg-white/[0.07] text-[11px] font-mono text-slate-300 cursor-pointer"
        >
          <Code2 className="w-3 h-3" />
          {showRaw ? tx('KPI Cards', '指标卡片') : tx('Raw JSON', '原始 JSON')}
        </button>
      </div>

      {showRaw ? (
        <pre className="exorig-well rounded-md p-3.5 text-[11px] font-mono text-slate-200 overflow-auto max-h-[55vh] whitespace-pre-wrap break-words">
          {JSON.stringify(data, null, 2)}
        </pre>
      ) : metrics.length > 0 ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
          {metrics.map((metric, idx) => {
            const mStatus: ReportStatus =
              metric.status === 'pass' || metric.status === 'warn' || metric.status === 'fail'
                ? metric.status
                : data.status;
            return (
              <div
                key={`${metric.name}-${idx}`}
                data-testid={`report-kpi-${idx}`}
                className="rounded-md border border-white/[0.08] bg-[#0B0E14] p-3.5 space-y-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-medium text-slate-400 truncate">
                    {metric.name}
                  </span>
                  <span
                    className={`px-1.5 py-0.5 rounded border text-[9px] font-mono uppercase ${statusPillClasses(mStatus)}`}
                  >
                    {statusLabel(mStatus)}
                  </span>
                </div>

                <div className="flex items-baseline justify-between gap-2">
                  <div className="font-mono tabular-nums text-lg font-semibold text-white">
                    {metric.value}
                    {metric.unit && (
                      <span className="ml-1 text-xs font-normal text-slate-400">{metric.unit}</span>
                    )}
                  </div>
                  {metric.delta && (
                    <span className="px-1.5 py-0.5 rounded bg-white/[0.04] border border-white/[0.08] font-mono tabular-nums text-[10px] text-cyan-300">
                      {metric.delta}
                    </span>
                  )}
                </div>

                {metric.budget && (
                  <div className="text-[10px] font-mono tabular-nums text-slate-500 pt-1 border-t border-white/[0.05]">
                    {tx(`Budget: ${metric.budget}`, `预算：${metric.budget}`)}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <div className="exorig-well rounded-md p-4 text-xs text-slate-400 text-center">
          {tx('No numeric KPI entries recorded in this report.', '此报告未记录数值型 KPI 条目。')}
        </div>
      )}
    </div>
  );
};
