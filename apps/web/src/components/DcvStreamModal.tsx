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
    <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="w-full max-w-xl rounded-xl border border-cyan-500/35 bg-[#0e121b] shadow-2xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between bg-[#111622]">
          <div className="flex items-center gap-2.5">
            <div className="h-8 w-8 rounded-lg bg-cyan-500/15 border border-cyan-500/30 flex items-center justify-center text-cyan-400">
              <Monitor className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-semibold text-white">AWS NICE DCV Interactive Stream</h3>
              <p className="text-xs text-slate-400 font-mono">
                {worker.name} · {worker.instance_type} · Session 1 ({worker.spec.display})
              </p>
            </div>
          </div>
          <button type="button" onClick={onClose} className="text-slate-400 hover:text-white cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          {/* Simulated high-craft virtual desktop viewport header */}
          <div className="rounded-lg border border-slate-800 bg-[#090b10] p-4 space-y-3">
            <div className="flex items-center justify-between text-[11px] font-mono">
              <span className="inline-flex items-center gap-1.5 text-emerald-300">
                <span className="h-2 w-2 rounded-full bg-emerald-400 animate-pulse" />
                On-Demand 60fps Video Stream Ready
              </span>
              <span className="text-slate-400">Bitrate Cap: {ticket.max_bitrate_kbps} kbps</span>
            </div>

            <div className="rounded-md bg-slate-950 border border-slate-800/90 p-3 font-mono text-[11px] text-cyan-200 break-all">
              {ticket.dcv_url}
            </div>

            <div className="grid grid-cols-2 gap-2 text-[11px] font-mono text-slate-400">
              <div>
                Machine ID: <span className="text-slate-200">{ticket.machine_id}</span>
              </div>
              <div>
                Ticket Expires: <span className="text-slate-200">{ticket.expires_at}</span>
              </div>
            </div>
          </div>

          <div className="flex items-start gap-2 text-xs text-slate-400">
            <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
            <span>
              Authenticated via unified Cognito OIDC token. Video streaming stops automatically ($0 egress) when you
              close the NICE DCV window.
            </span>
          </div>

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 py-2 rounded-lg border border-slate-700 text-xs text-slate-300 hover:bg-slate-800 cursor-pointer"
            >
              Close
            </button>
            <a
              href={ticket.dcv_url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-semibold text-xs transition"
            >
              Launch NICE DCV Viewer
              <ExternalLink className="w-3.5 h-3.5" />
            </a>
          </div>
        </div>
      </div>
    </div>
  );
};
