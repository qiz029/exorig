import React, { useState } from 'react';
import {
  ArrowRight,
  Boxes,
  CheckCircle2,
  KeyRound,
  LogOut,
  RefreshCw,
  ShieldAlert,
  Ticket,
} from 'lucide-react';
import { useAuth } from '../auth/AuthContext';
import { getApiBearerToken } from '../auth/oidc';
import { ExoRigApiClient } from '../api/client';
import type { RedeemInviteResult } from '../types/exorig';

export const InviteRedeemView: React.FC = () => {
  const { session, config, refreshSessionToken, completeDemoOnboarding, logout } = useAuth();
  const [inviteCode, setInviteCode] = useState('');
  const [tenantName, setTenantName] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [redeemed, setRedeemed] = useState<RedeemInviteResult | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  if (!session) return null;

  const handleSubmit = async (e: React.FormEvent) => {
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
        const result = await client.redeemInvite(trimmed, tenantName);
        setRedeemed(result);
      } else {
        // Demo mode simulation of POST /api/v1/invites/redeem
        if (trimmed.length < 6) {
          throw new Error('Invite code must be at least 6 characters (e.g. EXOR-INV-8K4M-29PQ).');
        }
        const suffix = trimmed.replace(/[^a-zA-Z0-9]/g, '').toLowerCase().slice(-4) || 'demo';
        setRedeemed({
          tenant_id: `tenant-${suffix}`,
          role: 'admin',
          requires_token_refresh: true,
          message: 'Invite accepted in Local Demo Mode.',
        });
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to redeem invite code');
    } finally {
      setSubmitting(false);
    }
  };

  const handleRefreshToken = async () => {
    setRefreshing(true);
    setError(null);
    try {
      if (session.mode === 'demo' && redeemed) {
        completeDemoOnboarding(redeemed.tenant_id, redeemed.role);
        return;
      }
      await refreshSessionToken();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to refresh OIDC session token');
      setRefreshing(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#090b10] exorig-grid-bg text-slate-100 flex items-center justify-center p-6">
      <div className="w-full max-w-lg rounded-2xl border border-slate-800/90 bg-[#0e121b]/95 shadow-2xl overflow-hidden">
        <div className="px-6 py-5 border-b border-slate-800/80 bg-[#111622] flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="h-9 w-9 rounded-xl bg-cyan-500/15 border border-cyan-500/35 flex items-center justify-center text-cyan-400">
              <Boxes className="w-5 h-5" />
            </div>
            <div>
              <h1 className="text-base font-semibold text-white tracking-tight">Tenant Onboarding</h1>
              <p className="text-xs text-slate-400">Invite-only multi-tenant workspace provisioning</p>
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
          <div className="rounded-lg border border-slate-800 bg-[#0a0d14] p-3.5 space-y-1.5 text-xs">
            <div className="flex items-center justify-between">
              <span className="text-slate-400">Signed in as</span>
              <span className="font-mono text-cyan-300">{session.user.email}</span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-slate-400">Tenant Claim Status</span>
              <span className="font-mono px-2 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/30">
                needs_onboarding: true
              </span>
            </div>
          </div>

          {error && (
            <div className="rounded-lg border border-rose-500/35 bg-rose-500/10 p-3 text-xs text-rose-200 flex items-start gap-2">
              <ShieldAlert className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          {!redeemed ? (
            <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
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
                    placeholder="EXOR-INV-XXXX-XXXX"
                    autoComplete="off"
                    className="w-full pl-9 pr-3.5 py-2.5 rounded-lg bg-[#090b10] border border-slate-700 font-mono text-sm tracking-wider text-white placeholder:text-slate-600 focus:outline-none focus:border-cyan-500"
                  />
                </div>
                <p className="text-[11px] text-slate-400">
                  Ask your ExoRig administrator for a single-use invite code generated via Console or{' '}
                  <code className="font-mono text-slate-300">exorig tenant invite create</code>.
                </p>
              </div>

              <div className="space-y-1.5">
                <label htmlFor="tenant-name" className="block text-xs font-medium text-slate-300">
                  Workspace Display Name <span className="text-slate-500">(optional)</span>
                </label>
                <input
                  id="tenant-name"
                  type="text"
                  value={tenantName}
                  onChange={(e) => setTenantName(e.target.value)}
                  placeholder="Engineering Lab"
                  className="w-full px-3.5 py-2 rounded-lg bg-[#090b10] border border-slate-700 text-sm text-white placeholder:text-slate-600 focus:outline-none focus:border-cyan-500"
                />
              </div>

              <button
                type="submit"
                disabled={submitting || !inviteCode.trim()}
                className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg bg-cyan-500 hover:bg-cyan-400 disabled:opacity-40 text-slate-950 font-semibold text-sm transition cursor-pointer"
              >
                {submitting ? 'Redeeming Invite...' : 'Redeem Invite & Provision Tenant'}
                <ArrowRight className="w-4 h-4" />
              </button>
            </form>
          ) : (
            <div className="space-y-4">
              <div className="rounded-lg border border-emerald-500/35 bg-emerald-500/10 p-4 space-y-2">
                <div className="flex items-center gap-2 text-sm font-semibold text-emerald-200">
                  <CheckCircle2 className="w-4 h-4 text-emerald-400" />
                  Tenant Provisioned Successfully
                </div>
                <p className="text-xs text-emerald-100/80 leading-relaxed">
                  Your Cognito profile has been stamped with{' '}
                  <code className="font-mono text-emerald-200">custom:tenant_id={redeemed.tenant_id}</code> (role:{' '}
                  <code className="font-mono text-emerald-200">{redeemed.role}</code>).
                </p>
                <p className="text-xs text-slate-300 leading-relaxed">
                  Refresh your OIDC session token so your new <code className="font-mono">tenant_id</code> claim takes
                  effect across the Web Console, CLI, Lore VCS, and NICE DCV.
                </p>
              </div>

              <button
                type="button"
                disabled={refreshing}
                onClick={() => void handleRefreshToken()}
                className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 text-slate-950 font-semibold text-sm transition cursor-pointer"
              >
                {refreshing ? (
                  <>
                    <RefreshCw className="w-4 h-4 animate-spin" />
                    Refreshing OIDC Token...
                  </>
                ) : (
                  <>
                    <KeyRound className="w-4 h-4" />
                    Refresh Token &amp; Enter Console
                  </>
                )}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
