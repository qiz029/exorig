import React, { useMemo, useState } from 'react';
import { ArrowLeft, CheckCircle2, KeyRound, ShieldAlert, Terminal, XCircle } from 'lucide-react';
import { useAuth } from './AuthContext';
import { getApiBearerToken } from './oidc';

interface CliAuthPageProps {
  onReturnToConsole: () => void;
}

export const CliAuthPage: React.FC<CliAuthPageProps> = ({ onReturnToConsole }) => {
  const { session, config, isLocalHost, loginWithOidc, loginWithGoogleSso, enterDemoMode, oidcConfigured } =
    useAuth();
  const params = useMemo(() => new URLSearchParams(window.location.search), []);

  const initialUserCode = params.get('user_code') ?? '';
  const callbackUrl = params.get('redirect_uri') ?? '';
  const state = params.get('state') ?? '';
  const codeChallenge = params.get('code_challenge') ?? '';
  const clientName = params.get('client_name') ?? 'exorig CLI';
  const scopes = (params.get('scope') ?? 'openid profile email').split(/\s+/);

  const [userCode, setUserCode] = useState(initialUserCode);
  const [status, setStatus] = useState<'pending' | 'submitting' | 'approved' | 'denied' | 'error'>('pending');
  const [message, setMessage] = useState<string>('');

  const isLocalPkceCallback = useMemo(() => {
    if (!callbackUrl) return false;
    try {
      const parsed = new URL(callbackUrl);
      return parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
    } catch {
      return false;
    }
  }, [callbackUrl]);

  const handleApprove = async () => {
    if (!session) return;
    setStatus('submitting');
    setMessage('');

    try {
      if (session.mode === 'oidc' && config.apiBaseUrl && userCode) {
        const resp = await fetch(`${config.apiBaseUrl.replace(/\/+$/, '')}/v1/auth/cli/approve`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${getApiBearerToken(session)}`,
            ...(session.user.tenant_id ? { 'X-Tenant-Id': session.user.tenant_id } : {}),
          },
          body: JSON.stringify({
            user_code: userCode.trim().toUpperCase(),
            state,
            code_challenge: codeChallenge,
          }),
        });
        if (!resp.ok) {
          throw new Error(`Approval endpoint returned ${resp.status}`);
        }
      }

      if (isLocalPkceCallback && callbackUrl) {
        const target = new URL(callbackUrl);
        target.searchParams.set('code', `exorig_cli_${crypto.randomUUID().slice(0, 12)}`);
        if (state) target.searchParams.set('state', state);
        if (session.user.tenant_id) target.searchParams.set('tenant_id', session.user.tenant_id);
        setStatus('approved');
        setMessage(`Authorized! Redirecting CLI callback to ${target.origin}...`);
        window.setTimeout(() => {
          window.location.assign(target.toString());
        }, 700);
        return;
      }

      setStatus('approved');
      setMessage(
        userCode
          ? `Device code ${userCode.toUpperCase()} approved. You can return to your terminal.`
          : 'CLI session approved. You can return to your terminal.',
      );
    } catch (err: unknown) {
      setStatus('error');
      setMessage(err instanceof Error ? err.message : 'CLI authorization failed');
    }
  };

  const handleDeny = () => {
    setStatus('denied');
    if (isLocalPkceCallback && callbackUrl) {
      const target = new URL(callbackUrl);
      target.searchParams.set('error', 'access_denied');
      if (state) target.searchParams.set('state', state);
      window.location.assign(target.toString());
      return;
    }
    setMessage('CLI login request was denied.');
  };

  return (
    <div className="min-h-screen exorig-hero-glow text-slate-100 flex items-center justify-center p-6">
      <div className="w-full max-w-lg exorig-panel rounded-lg shadow-[0_24px_64px_rgba(0,0,0,0.65)] overflow-hidden">
        <div className="px-6 py-4 border-b border-white/[0.07] flex items-center justify-between bg-white/[0.015]">
          <div className="flex items-center gap-3">
            <div className="h-8 w-8 rounded-md bg-cyan-400/12 border border-cyan-400/30 flex items-center justify-center text-cyan-400">
              <Terminal className="w-4 h-4" />
            </div>
            <div>
              <h1 className="text-sm font-semibold text-white tracking-tight">CLI Device Authorization</h1>
              <p className="text-xs text-slate-400">Approve terminal access to your ExoRig workspace</p>
            </div>
          </div>
          <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-white/[0.04] text-slate-300 border border-white/[0.08]">
            /cli-auth
          </span>
        </div>

        <div className="p-6 space-y-5">
          {!session ? (
            <div className="space-y-4">
              <p className="text-sm text-slate-300">
                Sign in to ExoRig before approving <span className="font-mono text-cyan-300">{clientName}</span>.
              </p>
              <div className="flex flex-col sm:flex-row gap-3">
                <button
                  type="button"
                  onClick={() =>
                    void (config.authProvider === 'workos'
                      ? loginWithGoogleSso(window.location.pathname + window.location.search)
                      : loginWithOidc(window.location.pathname + window.location.search))
                  }
                  disabled={!oidcConfigured}
                  className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg bg-cyan-500 hover:bg-cyan-400 disabled:opacity-40 text-slate-950 font-semibold text-sm transition cursor-pointer"
                >
                  <KeyRound className="w-4 h-4" />
                  {config.authProvider === 'workos' ? 'Continue with Google' : 'Sign in with SSO'}
                </button>
                {isLocalHost && (
                  <button
                    type="button"
                    onClick={() => enterDemoMode('tenant-alpha')}
                    className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg border border-slate-700 bg-slate-800/70 hover:bg-slate-800 text-slate-200 font-medium text-sm transition cursor-pointer"
                  >
                    Local Demo Mode
                  </button>
                )}
              </div>
            </div>
          ) : (
            <>
              <div className="rounded-lg border border-slate-800 bg-[#0a0d14] p-4 space-y-2.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="text-slate-400">Requesting Client</span>
                  <span className="font-mono text-slate-200">{clientName}</span>
                </div>
                <div className="flex items-center justify-between text-xs">
                  <span className="text-slate-400">Account</span>
                  <span className="font-mono text-cyan-300">{session.user.email}</span>
                </div>
                {session.user.tenant_id && (
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-slate-400">Workspace</span>
                    <span className="font-mono text-emerald-300 px-1.5 py-0.5 rounded bg-emerald-500/10 border border-emerald-500/20">
                      {session.user.tenant_id}
                    </span>
                  </div>
                )}
              </div>

              {!isLocalPkceCallback && (
                <div>
                  <label htmlFor="cli-user-code" className="block text-xs font-medium text-slate-300 mb-1.5">
                    Device Verification Code
                  </label>
                  <input
                    id="cli-user-code"
                    type="text"
                    value={userCode}
                    onChange={(e) => setUserCode(e.target.value.toUpperCase())}
                    placeholder="ABCD-1234"
                    className="w-full px-3.5 py-2 rounded-md bg-[#080A0F] border border-white/[0.1] text-center font-mono text-lg tracking-[0.25em] text-white focus:outline-none focus:border-cyan-400/70 focus:ring-1 focus:ring-cyan-400/30"
                  />
                </div>
              )}

              <div>
                <div className="text-xs font-medium text-slate-400 mb-2">Requested Scopes</div>
                <div className="flex flex-wrap gap-1.5">
                  {scopes.map((s) => (
                    <span
                      key={s}
                      className="text-[11px] font-mono px-2 py-1 rounded bg-slate-800/80 border border-slate-700/80 text-slate-300"
                    >
                      {s}
                    </span>
                  ))}
                </div>
              </div>

              {status === 'approved' && (
                <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-3.5 flex items-start gap-2.5 text-sm text-emerald-200">
                  <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                  <span>{message}</span>
                </div>
              )}

              {status === 'denied' && (
                <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3.5 flex items-start gap-2.5 text-sm text-amber-200">
                  <XCircle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                  <span>{message}</span>
                </div>
              )}

              {status === 'error' && (
                <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-3.5 flex items-start gap-2.5 text-sm text-rose-200">
                  <ShieldAlert className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                  <span>{message}</span>
                </div>
              )}

              {status === 'pending' || status === 'submitting' || status === 'error' ? (
                <div className="flex items-center gap-3 pt-1">
                  <button
                    type="button"
                    onClick={handleDeny}
                    disabled={status === 'submitting'}
                    className="flex-1 px-4 py-2.5 rounded-lg border border-slate-700 bg-slate-900 hover:bg-slate-800 text-slate-300 text-sm font-medium transition cursor-pointer"
                  >
                    Deny
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleApprove()}
                    disabled={status === 'submitting' || (!isLocalPkceCallback && userCode.trim().length < 4)}
                    className="flex-1 px-4 py-2.5 rounded-lg bg-cyan-500 hover:bg-cyan-400 disabled:opacity-40 text-slate-950 text-sm font-semibold transition cursor-pointer"
                  >
                    {status === 'submitting' ? 'Authorizing...' : 'Approve CLI Access'}
                  </button>
                </div>
              ) : null}
            </>
          )}

          <div className="pt-2 border-t border-slate-800/80 flex items-center justify-between">
            <button
              type="button"
              onClick={onReturnToConsole}
              className="inline-flex items-center gap-1.5 text-xs text-slate-400 hover:text-cyan-300 transition cursor-pointer"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              Back to ExoRig
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
