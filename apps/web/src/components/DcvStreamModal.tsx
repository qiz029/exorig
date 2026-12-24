import React from 'react';
import { ExternalLink, Monitor, ShieldCheck, X } from 'lucide-react';
import type { DisplayStreamTicket, WorkerRecord } from '../types/exorig';

interface DcvStreamModalProps {
  worker: WorkerRecord | null;
  ticket: DisplayStreamTicket | null;
  onClose: () => void;
}

export const DcvStreamModal: React.FC<DcvStreamModalProps> = ({ worker, ticket, onClose }) => {
  if (!worker || !ticket) return null;

  return (
    <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-md flex items-center justify-center p-4">
      <div className="w-full max-w-xl exorig-modal rounded-lg overflow-hidden">
        <div className="px-5 py-3.5 border-b border-white/[0.08] flex items-center justify-between bg-white/[0.02]">
          <div className="flex items-center gap-2.5">
            <div className="h-7 w-7 rounded-md bg-cyan-400/12 border border-cyan-400/30 flex items-center justify-center text-cyan-400">
              <Monitor className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-semibold tracking-tight text-white">Interactive Cloud Desktop</h3>
              <p className="text-xs text-slate-400 font-mono">
                {worker.name} · {worker.instance_type} · 60fps Remote Display
              </p>
            </div>
          </div>
          <button type="button" onClick={onClose} className="text-slate-400 hover:text-white cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          <div className="exorig-well rounded-md p-4 space-y-3">
            <div className="flex items-center justify-between text-[11px] font-mono tabular-nums">
              <span className="inline-flex items-center gap-1.5 text-emerald-300">
                <span className="h-2 w-2 rounded-full bg-emerald-400 animate-pulse" />
                On-Demand 60fps Stream Ready
              </span>
              <span className="text-slate-400">Bitrate Cap: {ticket.max_bitrate_kbps} kbps</span>
            </div>

            <div className="rounded bg-[#07090D] border border-white/[0.07] p-3 font-mono text-[11px] text-cyan-300 break-all">
              {ticket.stream_url}
            </div>

            <div className="grid grid-cols-2 gap-2 text-[11px] font-mono tabular-nums text-slate-400">
              <div>
                Machine: <span className="text-slate-200">{ticket.machine_id || worker.worker_id}</span>
              </div>
              <div>
                Session Expires: <span className="text-slate-200">{ticket.expires_at}</span>
              </div>
            </div>
          </div>

          <div className="flex items-start gap-2 text-xs text-slate-400">
            <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
            <span>
              Protected by your workspace SSO session. Video streaming stops automatically when you close the viewer
              window so you pay $0 egress when idle.
            </span>
          </div>

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 py-1.5 rounded-md border border-white/[0.09] bg-white/[0.03] hover:bg-white/[0.06] text-xs text-slate-300 cursor-pointer"
            >
              Close
            </button>
            <a
              href={ticket.stream_url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-md bg-cyan-400 hover:bg-cyan-300 text-slate-950 font-medium text-xs transition"
            >
              Open Remote Desktop
              <ExternalLink className="w-3.5 h-3.5" />
            </a>
          </div>
        </div>
      </div>
    </div>
  );
};
