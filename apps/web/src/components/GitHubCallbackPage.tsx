import React, { useEffect, useState } from 'react';
import { ArrowLeft, CheckCircle2, GitBranch, Loader2, ShieldAlert } from 'lucide-react';
import { useAuth } from '../auth/AuthContext';
import { getApiBearerToken } from '../auth/oidc';
import { ExoRigApiClient } from '../api/client';
import type { GitHubCallbackResult } from '../types/exorig';

interface GitHubCallbackPageProps {
  onReturnToConsole: (openReposTab?: boolean) => void;
}

// Module-level deduplication map so a single-use GitHub OAuth `code` is NEVER
// POSTed twice when AuthContext updates the `session` object reference (e.g. via
// /api/v1/me hydration) or under React StrictMode double-invocation.
const inflightGitHubCallbacks = new Map<string, Promise<GitHubCallbackResult>>();

export function resetGitHubCallbackCacheForTests(): void {
  inflightGitHubCallbacks.clear();
}

export const GitHubCallbackPage: React.FC<GitHubCallbackPageProps> = ({ onReturnToConsole }) => {
  const { session, config, loading: authLoading } = useAuth();
  const [state, setState] = useState<'loading' | 'success' | 'error'>('loading');
  const [result, setResult] = useState<GitHubCallbackResult | null>(null);
  const [errorMsg, setErrorMsg] = useState<string>('');

  const sessionMode = session?.mode ?? null;
  const bearerToken = session ? getApiBearerToken(session) : '';
  const tenantId = session?.user.tenant_id ?? '';

  useEffect(() => {
    if (authLoading) return;

    const params = new URLSearchParams(window.location.search);
    const code = params.get('code')?.trim() ?? '';
    const installationIdRaw = params.get('installation_id')?.trim() ?? '';
    const setupAction = params.get('setup_action')?.trim() ?? undefined;
    const installationId = Number(installationIdRaw);

    if (!code || !installationIdRaw || !Number.isFinite(installationId) || installationId <= 0) {
      setState('error');
      setErrorMsg('Missing valid GitHub authorization code or installation_id in callback URL.');
      return;
    }

    if (!sessionMode) {
      setState('error');
      setErrorMsg('Please sign in to ExoRig first, then re-open the GitHub installation link.');
      return;
    }

    let cancelled = false;

    const run = async () => {
      try {
        if (sessionMode === 'oidc' && config.apiBaseUrl) {
          const dedupKey = `${code}:${installationId}`;
          let pending = inflightGitHubCallbacks.get(dedupKey);
          if (!pending) {
            const client = new ExoRigApiClient({
              baseUrl: config.apiBaseUrl,
              accessToken: bearerToken,
              tenantId,
            });
            pending = client.completeGitHubCallback({
              code,
              installation_id: installationId,
              setup_action: setupAction,
            });
            inflightGitHubCallbacks.set(dedupKey, pending);
          }
          const res = await pending;
          if (!cancelled) {
            setResult(res);
            setState('success');
          }
        } else {
          if (!cancelled) {
            setResult({
              installation: {
                installation_id: installationId,
                tenant_id: tenantId || 'tenant-alpha',
                account_login: 'demo-studio',
                account_type: 'Organization',
                repository_selection: 'selected',
                installed_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
              },
              repo_count: 3,
            });
            setState('success');
          }
        }
      } catch (err: unknown) {
        if (!cancelled) {
          setState('error');
          setErrorMsg(err instanceof Error ? err.message : 'GitHub installation verification failed');
        }
      }
    };

    void run();
    return () => {
      cancelled = true;
    };
  }, [authLoading, bearerToken, config.apiBaseUrl, sessionMode]);

  const repoCount = result?.repos?.length ?? result?.repo_count ?? 0;

  return (
    <div className="min-h-screen bg-[#090b10] exorig-grid-bg text-slate-100 flex items-center justify-center p-6">
      <div className="w-full max-w-md rounded-2xl border border-slate-800/90 bg-[#0e121b]/95 shadow-2xl overflow-hidden">
        <div className="px-6 py-5 border-b border-slate-800/80 bg-[#111622] flex items-center gap-3">
          <div className="h-9 w-9 rounded-xl bg-cyan-500/15 border border-cyan-500/35 flex items-center justify-center text-cyan-400">
            <GitBranch className="w-5 h-5" />
          </div>
          <div>
            <h1 className="text-base font-semibold text-white tracking-tight">GitHub Connection</h1>
            <p className="text-xs text-slate-400">Verifying repository access for your workspace</p>
          </div>
        </div>

        <div className="p-6 space-y-5">
          {state === 'loading' && (
            <div className="py-6 flex flex-col items-center gap-3 text-center">
              <Loader2 className="w-7 h-7 text-cyan-400 animate-spin" />
              <div className="text-sm font-medium text-slate-200">Verifying GitHub installation...</div>
              <p className="text-xs text-slate-400">
                Confirming installation ownership and fetching authorized repositories.
              </p>
            </div>
          )}

          {state === 'success' && result && (
            <div className="space-y-4">
              <div className="rounded-xl border border-emerald-500/35 bg-emerald-500/10 p-4 space-y-2">
                <div className="flex items-center gap-2 text-sm font-semibold text-emerald-200">
                  <CheckCircle2 className="w-4 h-4 text-emerald-400" />
                  Connected @{result.installation.account_login}
                </div>
                <p className="text-xs text-emerald-100/80 leading-relaxed">
                  Verified GitHub {result.installation.account_type.toLowerCase()} installation (
                  {result.installation.repository_selection === 'all' ? 'all repositories' : 'selected repositories'})
                  {repoCount > 0 ? ` · ${repoCount} accessible ${repoCount === 1 ? 'repository' : 'repositories'}` : ''}.
                </p>
              </div>

              <button
                type="button"
                onClick={() => onReturnToConsole(true)}
                className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-semibold text-sm transition cursor-pointer"
              >
                Continue to Repositories
              </button>
            </div>
          )}

          {state === 'error' && (
            <div className="space-y-4">
              <div className="rounded-xl border border-rose-500/35 bg-rose-500/10 p-4 flex items-start gap-2.5 text-xs text-rose-200">
                <ShieldAlert className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                <span>{errorMsg}</span>
              </div>

              <button
                type="button"
                onClick={() => onReturnToConsole(false)}
                className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl border border-slate-700 bg-slate-900 hover:bg-slate-800 text-slate-200 text-xs font-medium transition cursor-pointer"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                Back to ExoRig Console
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
