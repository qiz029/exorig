import React from 'react';
import { Check, PauseCircle, ShieldCheck, ShieldQuestion, X } from 'lucide-react';
import type { ApprovalRequest } from '../types/exorig';

interface ApprovalQueuePanelProps {
  approvals: ApprovalRequest[];
  onResolve: (requestId: string, decision: 'approved' | 'rejected') => void;
}

export const ApprovalQueuePanel: React.FC<ApprovalQueuePanelProps> = ({ approvals, onResolve }) => {
  const pendingCount = approvals.filter((a) => a.status === 'pending').length;

  return (
    <section className="rounded-xl border border-slate-800/90 bg-[#0e121b] overflow-hidden">
      <div className="px-5 py-4 border-b border-slate-800/80 flex items-center justify-between bg-[#111622]">
        <div className="flex items-center gap-2.5">
          <div className="h-8 w-8 rounded-lg bg-amber-500/10 border border-amber-500/30 flex items-center justify-center text-amber-400">
            <ShieldQuestion className="w-4 h-4" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-semibold text-white tracking-tight">Approvals</h2>
              <span className="text-[11px] font-mono text-amber-300 px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-500/30">
                {pendingCount} pending
              </span>
            </div>
            <p className="text-xs text-slate-400">GPU compute pauses automatically while awaiting your sign-off</p>
          </div>
        </div>
      </div>

      <div className="p-4 space-y-3">
        {approvals.length === 0 ? (
          <div className="rounded-lg border border-dashed border-slate-800 p-6 text-center text-xs text-slate-400">
            <ShieldCheck className="w-6 h-6 text-emerald-400 mx-auto mb-2" />
            No pending approvals.
          </div>
        ) : (
          approvals.map((req) => (
            <div
              key={req.request_id}
              className={`rounded-xl border p-4 space-y-3 transition ${
                req.status === 'pending'
                  ? 'border-amber-500/35 bg-[#0a0d14]'
                  : 'border-slate-800/80 bg-[#0a0d14]/60 opacity-75'
              }`}
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="space-y-1">
                  <span className="text-xs font-semibold text-white">{req.title}</span>
                  <div className="text-[11px] font-mono text-slate-400">
                    {req.worker_name} ({req.agent}) · {req.requested_at}
                  </div>
                </div>

                {req.status === 'pending' ? (
                  <span className="inline-flex items-center gap-1.5 text-[11px] font-mono px-2.5 py-1 rounded-lg bg-emerald-500/10 border border-emerald-500/30 text-emerald-300">
                    <PauseCircle className="w-3.5 h-3.5" />
                    GPU Paused · Saving ${req.saved_hourly_usd.toFixed(2)}/h
                  </span>
                ) : (
                  <span className="text-[11px] font-mono px-2.5 py-0.5 rounded-full border uppercase bg-slate-800 text-slate-300 border-slate-700">
                    {req.status}
                  </span>
                )}
              </div>

              <p className="text-xs text-slate-300 leading-relaxed">{req.description}</p>

              <div className="rounded-lg bg-[#090b10] border border-slate-800 px-3 py-2 font-mono text-[11px] text-cyan-200 overflow-x-auto">
                $ {req.command_preview}
              </div>

              {req.status === 'pending' && (
                <div className="flex items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => onResolve(req.request_id, 'rejected')}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-rose-500/40 bg-rose-500/10 hover:bg-rose-500/20 text-rose-200 text-xs font-medium transition cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                    Reject
                  </button>
                  <button
                    type="button"
                    onClick={() => onResolve(req.request_id, 'approved')}
                    className="inline-flex items-center gap-1 px-3.5 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-xs font-semibold transition cursor-pointer"
                  >
                    <Check className="w-3.5 h-3.5" />
                    Approve &amp; Resume
                  </button>
                </div>
              )}
            </div>
          ))
        )}
      </div>
    </section>
  );
};
