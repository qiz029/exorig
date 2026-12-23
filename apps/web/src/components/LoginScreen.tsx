import React from 'react';
import { Boxes, KeyRound, PlayCircle, ShieldCheck, Terminal, Ticket } from 'lucide-react';
import { useAuth } from '../auth/AuthContext';

export const LoginScreen: React.FC = () => {
  const { loginWithOidc, loginWithGoogleSso, enterDemoMode, oidcConfigured, config, authError, clearError } =
    useAuth();

  const isWorkOS = config.authProvider === 'workos';
  const providerHost = (config.authDomain || config.authority || 'auth.exorig.dev').replace(/^https?:\/\//, '');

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
            {isWorkOS ? (
              <>
                <button
                  type="button"
                  onClick={() => void loginWithGoogleSso('/')}
                  disabled={!oidcConfigured}
                  className="w-full inline-flex items-center justify-center gap-2.5 px-4 py-3 rounded-xl bg-white hover:bg-slate-100 disabled:opacity-40 text-slate-950 font-semibold text-sm shadow-sm transition cursor-pointer"
                >
                  <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
                    <path
                      fill="#4285F4"
                      d="M23.49 12.27c0-.79-.07-1.54-.2-2.27H12v4.3h6.45a5.52 5.52 0 0 1-2.39 3.62v3h3.87c2.26-2.08 3.56-5.15 3.56-8.65z"
                    />
                    <path
                      fill="#34A853"
                      d="M12 24c3.24 0 5.95-1.07 7.93-2.91l-3.87-3c-1.07.72-2.44 1.15-4.06 1.15-3.12 0-5.77-2.11-6.72-4.95H1.28v3.1A12 12 0 0 0 12 24z"
                    />
                    <path
                      fill="#FBBC05"
                      d="M5.28 14.29A7.2 7.2 0 0 1 4.9 12c0-.79.14-1.56.38-2.29v-3.1H1.28A12 12 0 0 0 0 12c0 1.94.46 3.77 1.28 5.39l4-3.1z"
                    />
                    <path
                      fill="#EA4335"
                      d="M12 4.76c1.76 0 3.34.61 4.58 1.8l3.44-3.44C17.95 1.19 15.24 0 12 0A12 12 0 0 0 1.28 6.61l4 3.1c.95-2.84 3.6-4.95 6.72-4.95z"
                    />
                  </svg>
                  Continue with Google (WorkOS SSO)
                </button>

                <button
                  type="button"
                  onClick={() => void loginWithOidc('/')}
                  disabled={!oidcConfigured}
                  className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-500/35 disabled:opacity-40 text-cyan-200 font-semibold text-xs transition cursor-pointer"
                >
                  <KeyRound className="w-3.5 h-3.5" />
                  Sign in with WorkOS AuthKit (OIDC PKCE)
                </button>
              </>
            ) : (
              <button
                type="button"
                onClick={() => void loginWithOidc('/')}
                disabled={!oidcConfigured}
                className="w-full inline-flex items-center justify-center gap-2 px-4 py-3 rounded-xl bg-cyan-500 hover:bg-cyan-400 disabled:opacity-40 text-slate-950 font-semibold text-sm transition cursor-pointer"
              >
                <KeyRound className="w-4 h-4" />
                Sign in with Amazon Cognito (OIDC PKCE)
              </button>
            )}

            <div className="relative py-1 flex items-center">
              <div className="flex-grow border-t border-slate-800" />
              <span className="shrink mx-3 text-[10px] font-mono uppercase tracking-wider text-slate-500">
                Dev Fallback Only
              </span>
              <div className="flex-grow border-t border-slate-800" />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <button
                type="button"
                onClick={() => enterDemoMode('tenant-alpha', false)}
                className="inline-flex items-center justify-center gap-1.5 px-3 py-2.5 rounded-xl border border-slate-700 bg-slate-800/70 hover:bg-slate-800 text-slate-100 font-medium text-xs transition cursor-pointer"
              >
                <PlayCircle className="w-4 h-4 text-emerald-400" />
                Local Demo Mode
              </button>

              <button
                type="button"
                onClick={() => enterDemoMode('', true)}
                className="inline-flex items-center justify-center gap-1.5 px-3 py-2.5 rounded-xl border border-slate-800 bg-[#0a0d14] hover:bg-slate-800/80 text-slate-300 font-medium text-xs transition cursor-pointer"
              >
                <Ticket className="w-3.5 h-3.5 text-cyan-400" />
                Demo Invite Flow
              </button>
            </div>
          </div>

          <div className="rounded-lg border border-slate-800 bg-[#0a0d14] p-3.5 space-y-2 text-xs text-slate-400">
            <div className="flex items-center gap-2 text-slate-300 font-medium">
              <ShieldCheck className="w-3.5 h-3.5 text-cyan-400" />
              Unified Identity Fabric ({providerHost})
            </div>
            <p className="leading-relaxed">
              One {isWorkOS ? 'WorkOS AuthKit' : 'Cognito'} OIDC token scopes your tenant across{' '}
              <code className="font-mono text-cyan-300">app.exorig.dev</code>,{' '}
              <code className="font-mono text-cyan-300">exorig</code> CLI, L2 Lore VCS, and NICE DCV streams.
            </p>
            {!oidcConfigured && (
              <div className="pt-1 text-[11px] font-mono text-amber-300/90 flex items-center gap-1.5">
                <Terminal className="w-3.5 h-3.5 shrink-0" />
                Copy .env.workos.example or .env.production.example for live OIDC login.
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
