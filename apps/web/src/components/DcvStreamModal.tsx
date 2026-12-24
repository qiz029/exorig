import React, { useEffect, useState } from 'react';
import {
  Check,
  Clock,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  HardDrive,
  Monitor,
  ShieldCheck,
  X,
} from 'lucide-react';
import type { DisplayStreamTicket, WorkerRecord } from '../types/exorig';

interface DcvStreamModalProps {
  worker: WorkerRecord | null;
  ticket: DisplayStreamTicket | null;
  onClose: () => void;
}

function formatExpiryCountdown(expiresAt: string, nowMs: number): string {
  const parsed = Date.parse(expiresAt);
  if (!Number.isFinite(parsed)) {
    return expiresAt || '30m';
  }
  const diffSec = Math.max(0, Math.floor((parsed - nowMs) / 1000));
  if (diffSec === 0) return 'Expired';
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  return `${mins}m ${String(secs).padStart(2, '0')}s remaining`;
}

export const DcvStreamModal: React.FC<DcvStreamModalProps> = ({ worker, ticket, onClose }) => {
  const [showPassword, setShowPassword] = useState(false);
  const [copiedField, setCopiedField] = useState<'username' | 'password' | 'url' | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    setShowPassword(false);
    setCopiedField(null);
    setNowMs(Date.now());
  }, [ticket?.stream_url, worker?.worker_id]);

  useEffect(() => {
    if (!worker || !ticket?.expires_at) return;
    if (!Number.isFinite(Date.parse(ticket.expires_at))) return;
    const timer = globalThis.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => {
      globalThis.clearInterval(timer);
    };
  }, [worker, ticket?.expires_at]);

  if (!worker || !ticket) return null;

  const sessionUrl = ticket.url || ticket.stream_url;
  const expiryLabel = formatExpiryCountdown(ticket.expires_at, nowMs);

  const handleCopy = async (value: string, field: 'username' | 'password' | 'url') => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(field);
      globalThis.setTimeout(() => {
        setCopiedField((curr) => (curr === field ? null : curr));
      }, 2000);
    } catch {
      // Clipboard blocked in restricted context
    }
  };

  return (
    <div
      data-testid="desktop-session-modal"
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-md flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-xl exorig-modal rounded-lg overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-5 py-3.5 border-b border-white/[0.08] flex items-center justify-between bg-white/[0.02]">
          <div className="flex items-center gap-2.5">
            <div className="h-7 w-7 rounded-md bg-cyan-400/12 border border-cyan-400/30 flex items-center justify-center text-cyan-400">
              <Monitor className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-semibold tracking-tight text-white">Interactive Cloud Desktop</h3>
              <p className="text-xs text-slate-400 font-mono tabular-nums">
                {worker.name} · {worker.instance_type} · 60fps Remote Display
              </p>
            </div>
          </div>
          <button
            type="button"
            aria-label="Close remote desktop modal"
            onClick={onClose}
            className="text-slate-400 hover:text-white cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          {/* Primary Launch Action + Session Status */}
          <div className="exorig-well rounded-md p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono tabular-nums">
              <span className="inline-flex items-center gap-1.5 text-emerald-300">
                <span className="h-2 w-2 rounded-full bg-emerald-400 animate-pulse" />
                Live Browser Session Ready
              </span>
              <span className="inline-flex items-center gap-1 text-slate-400">
                <Clock className="w-3 h-3 text-cyan-400" />
                {expiryLabel}
              </span>
            </div>

            <a
              href={sessionUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-md bg-cyan-400 hover:bg-cyan-300 text-slate-950 font-medium text-xs transition"
            >
              <Monitor className="w-3.5 h-3.5" />
              Launch Remote Desktop (New Tab)
              <ExternalLink className="w-3.5 h-3.5" />
            </a>

            <div className="flex items-center justify-between gap-2 rounded bg-[#07090D] border border-white/[0.07] px-3 py-2 font-mono text-[11px] text-cyan-300">
              <span className="truncate" title={sessionUrl}>
                {sessionUrl}
              </span>
              <button
                type="button"
                aria-label="Copy desktop URL"
                onClick={() => void handleCopy(sessionUrl, 'url')}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-white/[0.04] hover:bg-white/[0.08] border border-white/[0.08] text-slate-300 hover:text-white text-[10px] shrink-0 cursor-pointer"
              >
                {copiedField === 'url' ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                {copiedField === 'url' ? 'Copied' : 'Copy'}
              </button>
            </div>
          </div>

          {/* Copyable Sign-In Credentials */}
          {(ticket.username || ticket.password) && (
            <div className="exorig-well rounded-md p-3.5 space-y-2.5 text-xs">
              <div className="text-[10px] font-mono uppercase tracking-[0.12em] text-slate-500">
                Session Sign-In Credentials
              </div>

              {ticket.username && (
                <div className="flex items-center justify-between gap-2 rounded bg-[#07090D] border border-white/[0.07] px-3 py-2 font-mono">
                  <div className="min-w-0">
                    <span className="text-[10px] text-slate-500 mr-2">Username</span>
                    <span className="text-slate-100">{ticket.username}</span>
                  </div>
                  <button
                    type="button"
                    aria-label="Copy username"
                    onClick={() => void handleCopy(ticket.username!, 'username')}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-white/[0.04] hover:bg-white/[0.08] border border-white/[0.08] text-slate-300 hover:text-white text-[10px] shrink-0 cursor-pointer"
                  >
                    {copiedField === 'username' ? (
                      <Check className="w-3 h-3 text-emerald-400" />
                    ) : (
                      <Copy className="w-3 h-3" />
                    )}
                    {copiedField === 'username' ? 'Copied' : 'Copy'}
                  </button>
                </div>
              )}

              {ticket.password && (
                <div className="flex items-center justify-between gap-2 rounded bg-[#07090D] border border-white/[0.07] px-3 py-2 font-mono">
                  <div className="min-w-0 flex items-center gap-2">
                    <span className="text-[10px] text-slate-500 shrink-0">Password</span>
                    <span data-testid="desktop-session-password" className="text-slate-100 truncate">
                      {showPassword ? ticket.password : '••••••••••••••'}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      aria-label={showPassword ? 'Hide password' : 'Reveal password'}
                      onClick={() => setShowPassword((v) => !v)}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-white/[0.04] hover:bg-white/[0.08] border border-white/[0.08] text-slate-300 hover:text-white text-[10px] cursor-pointer"
                    >
                      {showPassword ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
                      {showPassword ? 'Hide' : 'Reveal'}
                    </button>
                    <button
                      type="button"
                      aria-label="Copy password"
                      onClick={() => void handleCopy(ticket.password!, 'password')}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-white/[0.04] hover:bg-white/[0.08] border border-white/[0.08] text-slate-300 hover:text-white text-[10px] cursor-pointer"
                    >
                      {copiedField === 'password' ? (
                        <Check className="w-3 h-3 text-emerald-400" />
                      ) : (
                        <Copy className="w-3 h-3" />
                      )}
                      {copiedField === 'password' ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Persistent Windows Disk Info Banner */}
          <div className="rounded-md border border-white/[0.08] bg-white/[0.025] px-3.5 py-2.5 flex items-start gap-2.5 text-xs text-slate-300">
            <HardDrive className="w-4 h-4 text-cyan-400 shrink-0 mt-0.5" />
            <span>
              Persistent Windows disk (150 GB): Stopping this machine pauses GPU billing ($0/h) while keeping all
              installed apps and files intact for your next Resume.
            </span>
          </div>

          <div className="flex items-start gap-2 text-[11px] text-slate-400">
            <ShieldCheck className="w-3.5 h-3.5 text-emerald-400 shrink-0 mt-0.5" />
            <span>
              Proxied privately through your workspace gateway with an expiring session token — no public desktop ports
              are exposed.
            </span>
          </div>

          <div className="flex items-center justify-between pt-1">
            <span className="text-[11px] font-mono tabular-nums text-slate-500">
              Machine: {ticket.machine_id || worker.worker_id}
            </span>
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 py-1.5 rounded-md border border-white/[0.09] bg-white/[0.03] hover:bg-white/[0.06] text-xs text-slate-300 cursor-pointer"
            >
              Close
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
