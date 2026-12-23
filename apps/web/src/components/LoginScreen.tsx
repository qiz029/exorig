import React from 'react';
import { Boxes, KeyRound, PlayCircle, ShieldCheck, Terminal } from 'lucide-react';
import { useAuth } from '../auth/AuthContext';

export const LoginScreen: React.FC = () => {
  const { loginWithOidc, enterDemoMode, oidcConfigured, authError, clearError } = useAuth();

  return (
    <div className="min-h-screen bg-[#090b10] exorig-grid-bg text-slate-100 flex items-center justify-center p-6">
      <div className="w-full max-w-md rounded-2xl border border-slate-800/90 bg-[#0e121b]/95 shadow-2xl overflow-hidden">
        <div className="px-6 py-6 border-b border-slate-800/80 bg-[#111622] space-y-2">
          <div className="flex items-center gap-3">
            <div className="h-10 w-10 rounded-xl bg-cyan-500/15 border border-cyan-500/35 flex items-center justify-center text-cyan-400">
              <Boxes className="w-5 h-5" />
            </div>
            <div>
              <h1 className="text-lg font-bold tracking-tight text-white">ExoRig Console</h1>
              <p className="text-xs text-slate-400">Multi-Tenant Cloud Agent Workstation Control Plane</p>
            </div>
          </div>
        </div>

        <div className="p-6 space-y-5">
          {authError && (
            <div className="rounded-lg border border-rose-500/35 bg-rose-500/10 p-3 text-xs text-rose-200 flex items-start justify-between gap-2">
              <span>{authError}</span>
              <button type="button" onClick={clearError} className="text-rose-300 hover:text-white cursor-pointer">
                ✕
              </button>
            </div>
          )}

          <div className="space-y-3">
            <button
              type="button"
              onClick={() => void loginWithOidc('/')}
              disabled={!oidcConfigured}
              className="w-full inline-flex items-center justify-center gap-2 px-4 py-3 rounded-xl bg-cyan-500 hover:bg-cyan-400 disabled:opacity-40 text-slate-950 font-semibold text-sm transition cursor-pointer"
            >
              <KeyRound className="w-4 h-4" />
              Sign in with Amazon Cognito (OIDC PKCE)
            </button>

            <button
              type="button"
              onClick={() => enterDemoMode('tenant-alpha')}
              className="w-full inline-flex items-center justify-center gap-2 px-4 py-3 rounded-xl border border-slate-700 bg-slate-800/70 hover:bg-slate-800 text-slate-100 font-medium text-sm transition cursor-pointer"
            >
              <PlayCircle className="w-4 h-4 text-emerald-400" />
              Launch Local Demo / Dev Mode
            </button>
          </div>

          <div className="rounded-lg border border-slate-800 bg-[#0a0d14] p-3.5 space-y-2 text-xs text-slate-400">
            <div className="flex items-center gap-2 text-slate-300 font-medium">
              <ShieldCheck className="w-3.5 h-3.5 text-cyan-400" />
              Unified Identity Fabric
            </div>
            <p className="leading-relaxed">
              One OIDC token scopes <span className="text-slate-200">tenant_id</span> across Web Console,{' '}
              <code className="font-mono text-cyan-300">exorig</code> CLI, L2 Lore VCS, and NICE DCV interactive streams.
            </p>
            {!oidcConfigured && (
              <div className="pt-1 text-[11px] font-mono text-amber-300/90 flex items-center gap-1.5">
                <Terminal className="w-3.5 h-3.5 shrink-0" />
                Set VITE_OIDC_AUTHORITY &amp; VITE_OIDC_CLIENT_ID for live Cognito login.
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
