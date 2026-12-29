import React, { useState } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  LogOut,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Ticket,
} from 'lucide-react';
import { useAuth } from '../auth/AuthContext';
import { getApiBearerToken } from '../auth/oidc';
import { ExoRigApiClient } from '../api/client';
import { ExoRigMark } from './ExoRigLogo';
import {
  normalizeIntegerDraftOnBlur,
  sanitizeIntegerDraft,
  validateIntegerDraft,
} from '../utils/numericInput';

interface InviteRedeemViewProps {
  onOpenDocs?: () => void;
}

export const InviteRedeemView: React.FC<InviteRedeemViewProps> = ({ onOpenDocs }) => {
  const {
    session,
    config,
    refreshMe,
    refreshSessionToken,
    completeDemoOnboarding,
    logout,
  } = useAuth();

  // Bootstrap admin form state
  const [workspaceName, setWorkspaceName] = useState('My ExoRig Workspace');
  const [monthlyBudgetDraft, setMonthlyBudgetDraft] = useState('150');
  const [maxMachinesDraft, setMaxMachinesDraft] = useState('4');

  // Invite redemption form state
  const [inviteCode, setInviteCode] = useState('');
  const [joinWorkspaceName, setJoinWorkspaceName] = useState('');

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [doneMessage, setDoneMessage] = useState<string | null>(null);

  if (!session) return null;

  const isBootstrapAdmin = Boolean(
    session.user.is_admin || session.user.roles.includes('admin'),
  );

  const handleBootstrapWorkspace = async (e: React.FormEvent) => {
    e.preventDefault();
    const budgetCheck = validateIntegerDraft(monthlyBudgetDraft, 'Monthly Spend Cap (USD)', 25, 5000);
    if (!budgetCheck.ok) {
      setError(budgetCheck.error);
      return;
    }
    const machinesCheck = validateIntegerDraft(maxMachinesDraft, 'Max Concurrent Machines', 1, 100);
    if (!machinesCheck.ok) {
      setError(machinesCheck.error);
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      if (session.mode === 'oidc' && config.apiBaseUrl) {
        const client = new ExoRigApiClient({
          baseUrl: config.apiBaseUrl,
          accessToken: getApiBearerToken(session),
          tenantId: '',
        });
        await client.bootstrapWorkspace({
          workspace_name: workspaceName.trim() || 'My Workspace',
          budget_usd_monthly: budgetCheck.value,
          max_concurrent_machines: machinesCheck.value,
        });
        const refreshed = await refreshMe();
        if (refreshed && !refreshed.needs_onboarding) {
          return;
        }
        setDoneMessage('Workspace created. Click below to finish entering your console.');
      } else {
        completeDemoOnboarding('tenant-owner', 'admin');
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to create workspace');
    } finally {
      setSubmitting(false);
    }
  };

  const handleRedeemInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = inviteCode.trim();
    if (!trimmed) return;

    setSubmitting(true);
    setError(null);
    try {
      if (session.mode === 'oidc' && config.apiBaseUrl) {
        const client = new ExoRigApiClient({
          baseUrl: config.apiBaseUrl,
          accessToken: getApiBearerToken(session),
          tenantId: '',
        });
        await client.redeemInvite(trimmed, joinWorkspaceName);
        const refreshed = await refreshMe();
        if (refreshed && !refreshed.needs_onboarding) {
          return;
        }
        setDoneMessage('Invite accepted! Refreshing your workspace session...');
      } else {
        if (trimmed.length < 6) {
          throw new Error('Invite code must be at least 6 characters.');
        }
        const suffix = trimmed.replace(/[^a-zA-Z0-9]/g, '').toLowerCase().slice(-4) || 'team';
        completeDemoOnboarding(`tenant-${suffix}`, 'admin');
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to redeem invite code');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen exorig-hero-glow text-slate-100 flex items-center justify-center p-6">
      <div className="w-full max-w-lg exorig-panel rounded-lg overflow-hidden shadow-[0_24px_64px_rgba(0,0,0,0.65)]">
        <div className="px-6 py-4 border-b border-white/[0.07] bg-white/[0.015] flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="shrink-0">
              {isBootstrapAdmin ? (
                <div className="h-8 w-8 rounded-md bg-cyan-400/12 border border-cyan-400/30 flex items-center justify-center text-cyan-400">
                  <Sparkles className="w-4 h-4" />
                </div>
              ) : (
                <ExoRigMark size={30} />
              )}
            </div>
            <div>
              <h1 className="text-sm font-semibold text-white tracking-tight">
                {isBootstrapAdmin ? 'Create Your Workspace' : 'Join a Workspace'}
              </h1>
              <p className="text-xs text-slate-400">
                {isBootstrapAdmin
                  ? 'Set your monthly spend cap and launch your private cloud workspace'
                  : 'Enter your invite code to join or provision a cloud workspace'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={logout}
            className="inline-flex items-center gap-1.5 text-xs text-slate-400 hover:text-rose-300 transition cursor-pointer"
          >
            <LogOut className="w-3.5 h-3.5" />
            Sign out
          </button>
        </div>

        <div className="p-6 space-y-5">
          <div className="exorig-well rounded-md px-3.5 py-2.5 flex items-center justify-between text-xs">
            <span className="text-slate-400">Signed in as</span>
            <span className="font-mono text-cyan-300">{session.user.email}</span>
          </div>

          {error && (
            <div className="rounded-md border border-rose-500/30 bg-rose-500/[0.08] p-3 text-xs text-rose-200 flex items-start gap-2">
              <ShieldAlert className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          {doneMessage ? (
            <div className="space-y-4">
              <div className="rounded-md border border-emerald-500/30 bg-emerald-500/[0.08] p-4 flex items-start gap-2.5 text-xs text-emerald-200">
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                <span>{doneMessage}</span>
              </div>
              <button
                type="button"
                onClick={() => void refreshSessionToken()}
                className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-md bg-cyan-400 hover:bg-cyan-300 text-slate-950 font-medium text-sm transition cursor-pointer"
              >
                <RefreshCw className="w-4 h-4" />
                Enter Workspace
              </button>
            </div>
          ) : isBootstrapAdmin ? (
            <form onSubmit={(e) => void handleBootstrapWorkspace(e)} className="space-y-4">
              <div className="space-y-1.5">
                <label htmlFor="ws-name" className="block text-xs font-medium text-slate-300">
                  Workspace Name
                </label>
                <input
                  id="ws-name"
                  type="text"
                  required
                  value={workspaceName}
                  onChange={(e) => setWorkspaceName(e.target.value)}
                  placeholder="Core Studio"
                  className="w-full px-3 py-2 rounded-md bg-[#080A0F] border border-white/[0.1] text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/70 focus:ring-1 focus:ring-cyan-400/30"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <label className="space-y-1.5 text-xs">
                  <span className="text-slate-300 font-medium">Monthly Spend Cap (USD)</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    pattern="[0-9]*"
                    required
                    value={monthlyBudgetDraft}
                    onChange={(e) => setMonthlyBudgetDraft(sanitizeIntegerDraft(e.target.value))}
                    onBlur={() => setMonthlyBudgetDraft((prev) => normalizeIntegerDraftOnBlur(prev, 25, 5000))}
                    placeholder="150"
                    className="w-full px-3 py-2 rounded-md bg-[#080A0F] border border-white/[0.1] font-mono tabular-nums text-sm text-white focus:outline-none focus:border-cyan-400/70 focus:ring-1 focus:ring-cyan-400/30"
                  />
                </label>

                <label className="space-y-1.5 text-xs">
                  <span className="text-slate-300 font-medium">Max Concurrent Machines</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    pattern="[0-9]*"
                    required
                    value={maxMachinesDraft}
                    onChange={(e) => setMaxMachinesDraft(sanitizeIntegerDraft(e.target.value))}
                    onBlur={() => setMaxMachinesDraft((prev) => normalizeIntegerDraftOnBlur(prev, 1, 100))}
                    placeholder="4"
                    className="w-full px-3 py-2 rounded-md bg-[#080A0F] border border-white/[0.1] font-mono tabular-nums text-sm text-white focus:outline-none focus:border-cyan-400/70 focus:ring-1 focus:ring-cyan-400/30"
                  />
                </label>
              </div>

              <p className="text-[11px] text-slate-400 leading-relaxed">
                Spending alerts fire at 80%. At 100%, ExoRig snapshots active work and automatically stops running
                cloud machines to prevent surprise bills.
              </p>

              <button
                type="submit"
                disabled={submitting}
                className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-md bg-cyan-400 hover:bg-cyan-300 disabled:opacity-40 text-slate-950 font-medium text-sm transition cursor-pointer"
              >
                {submitting ? 'Creating Workspace...' : 'Create Workspace & Continue'}
                <ArrowRight className="w-4 h-4" />
              </button>
            </form>
          ) : (
            <form onSubmit={(e) => void handleRedeemInvite(e)} className="space-y-4">
              <div className="space-y-1.5">
                <label htmlFor="invite-code" className="block text-xs font-medium text-slate-300">
                  Invite Code
                </label>
                <div className="relative">
                  <Ticket className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    id="invite-code"
                    type="text"
                    required
                    value={inviteCode}
                    onChange={(e) => setInviteCode(e.target.value.toUpperCase())}
                    placeholder="EXOR-XXXX-XXXX"
                    autoComplete="off"
                    className="w-full pl-9 pr-3 py-2 rounded-md bg-[#080A0F] border border-white/[0.1] font-mono text-sm tracking-wider text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/70 focus:ring-1 focus:ring-cyan-400/30"
                  />
                </div>
                <p className="text-[11px] text-slate-400">
                  Ask your workspace owner for a single-use invite code.
                </p>
              </div>

              <div className="space-y-1.5">
                <label htmlFor="join-ws-name" className="block text-xs font-medium text-slate-300">
                  Workspace Display Name <span className="text-slate-500">(optional)</span>
                </label>
                <input
                  id="join-ws-name"
                  type="text"
                  value={joinWorkspaceName}
                  onChange={(e) => setJoinWorkspaceName(e.target.value)}
                  placeholder="My Lab"
                  className="w-full px-3 py-2 rounded-md bg-[#080A0F] border border-white/[0.1] text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/70 focus:ring-1 focus:ring-cyan-400/30"
                />
              </div>

              <button
                type="submit"
                disabled={submitting || !inviteCode.trim()}
                className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-md bg-cyan-400 hover:bg-cyan-300 disabled:opacity-40 text-slate-950 font-medium text-sm transition cursor-pointer"
              >
                {submitting ? 'Joining Workspace...' : 'Join Workspace'}
                <ArrowRight className="w-4 h-4" />
              </button>
            </form>
          )}

          <div className="pt-3 border-t border-white/[0.07] text-center text-[11px] text-slate-400">
            Prefer terminal or AI-guided setup?{' '}
            <button
              type="button"
              onClick={() => {
                if (onOpenDocs) {
                  onOpenDocs();
                } else {
                  window.history.pushState({}, '', '/docs');
                  window.dispatchEvent(new PopStateEvent('popstate'));
                }
              }}
              className="text-cyan-400 hover:text-cyan-300 font-medium transition cursor-pointer"
            >
              Install CLI &amp; Docs →
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
