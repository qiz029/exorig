import React, { useEffect, useState } from 'react';
import { ArrowLeft, CheckCircle2, GitBranch, Loader2, ShieldAlert } from 'lucide-react';
import { useAuth } from '../auth/AuthContext';
import { useI18n } from '../i18n/I18nContext';
import { getApiBearerToken } from '../auth/oidc';
import { ExoRigApiClient } from '../api/client';
import type { GitHubCallbackResult } from '../types/exorig';

interface GitHubCallbackPageProps {
  onReturnToConsole: (openReposTab?: boolean) => void;
}

type GitHubCallbackError =
  | { kind: 'missing_params' }
  | { kind: 'sign_in_first' }
  | { kind: 'verify_failed' }
  | { kind: 'raw'; message: string };

// Module-level deduplication map so a single-use GitHub OAuth `code` is NEVER
// POSTed twice when AuthContext updates the `session` object reference (e.g. via
// /api/v1/me hydration) or under React StrictMode double-invocation.
const inflightGitHubCallbacks = new Map<string, Promise<GitHubCallbackResult>>();

export function resetGitHubCallbackCacheForTests(): void {
  inflightGitHubCallbacks.clear();
}

export const GitHubCallbackPage: React.FC<GitHubCallbackPageProps> = ({ onReturnToConsole }) => {
  const { tx, isZh } = useI18n();
  const { session, config, loading: authLoading } = useAuth();
  const [state, setState] = useState<'loading' | 'success' | 'error'>('loading');
  const [result, setResult] = useState<GitHubCallbackResult | null>(null);
  const [errorInfo, setErrorInfo] = useState<GitHubCallbackError | null>(null);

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
      setErrorInfo({ kind: 'missing_params' });
      return;
    }

    if (!sessionMode) {
      setState('error');
      setErrorInfo({ kind: 'sign_in_first' });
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
          setErrorInfo(
            err instanceof Error
              ? { kind: 'raw', message: err.message }
              : { kind: 'verify_failed' },
          );
        }
      }
    };

    void run();
    return () => {
      cancelled = true;
    };
  }, [authLoading, bearerToken, config.apiBaseUrl, sessionMode]);

  const repoCount = result?.repos?.length ?? result?.repo_count ?? 0;
  const resolvedErrorMsg =
    errorInfo?.kind === 'missing_params'
      ? tx(
          'Missing valid GitHub authorization code or installation_id in callback URL.',
          '回调链接中缺少有效的 GitHub 授权码或 installation_id。',
        )
      : errorInfo?.kind === 'sign_in_first'
        ? tx(
            'Please sign in to ExoRig first, then re-open the GitHub installation link.',
            '请先登录 ExoRig，然后重新打开 GitHub 安装回调链接。',
          )
        : errorInfo?.kind === 'verify_failed'
          ? tx('GitHub installation verification failed', 'GitHub 应用安装验证失败')
          : (errorInfo?.message ?? '');

  return (
    <div className="min-h-screen exorig-hero-glow text-slate-100 flex items-center justify-center p-6">
      <div className="w-full max-w-md exorig-panel rounded-lg shadow-[0_24px_64px_rgba(0,0,0,0.65)] overflow-hidden">
        <div className="px-6 py-4 border-b border-white/[0.07] bg-white/[0.015] flex items-center gap-3">
          <div className="h-8 w-8 rounded-md bg-cyan-400/12 border border-cyan-400/30 flex items-center justify-center text-cyan-400">
            <GitBranch className="w-4 h-4" />
          </div>
          <div>
            <h1 className="text-sm font-semibold text-white tracking-tight">
              {tx('GitHub Connection', 'GitHub 连接')}
            </h1>
            <p className="text-xs text-slate-400">
              {tx('Verifying repository access for your workspace', '正在为你的工作空间验证仓库访问权限')}
            </p>
          </div>
        </div>

        <div className="p-6 space-y-5">
          {state === 'loading' && (
            <div className="py-6 flex flex-col items-center gap-3 text-center">
              <Loader2 className="w-7 h-7 text-cyan-400 animate-spin" />
              <div className="text-sm font-medium text-slate-200">
                {tx('Verifying GitHub installation...', '正在验证 GitHub 安装…')}
              </div>
              <p className="text-xs text-slate-400">
                {tx(
                  'Confirming installation ownership and fetching authorized repositories.',
                  '正在确认安装归属并获取已授权的仓库列表。',
                )}
              </p>
            </div>
          )}

          {state === 'success' && result && (
            <div className="space-y-4">
              <div className="rounded-xl border border-emerald-500/35 bg-emerald-500/10 p-4 space-y-2">
                <div className="flex items-center gap-2 text-sm font-semibold text-emerald-200">
                  <CheckCircle2 className="w-4 h-4 text-emerald-400" />
                  {isZh
                    ? `已连接 @${result.installation.account_login}`
                    : `Connected @${result.installation.account_login}`}
                </div>
                <p className="text-xs text-emerald-100/80 leading-relaxed">
                  {isZh
                    ? `已完成 GitHub ${
                        result.installation.account_type.toLowerCase() === 'organization'
                          ? '组织'
                          : '个人'
                      }安装验证（${
                        result.installation.repository_selection === 'all'
                          ? '全部仓库'
                          : '指定仓库'
                      }）${repoCount > 0 ? ` · 可访问 ${repoCount} 个仓库` : ''}。`
                    : `Verified GitHub ${result.installation.account_type.toLowerCase()} installation (${
                        result.installation.repository_selection === 'all'
                          ? 'all repositories'
                          : 'selected repositories'
                      })${
                        repoCount > 0
                          ? ` · ${repoCount} accessible ${repoCount === 1 ? 'repository' : 'repositories'}`
                          : ''
                      }.`}
                </p>
              </div>

              <button
                type="button"
                onClick={() => onReturnToConsole(true)}
                className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-semibold text-sm transition cursor-pointer"
              >
                {tx('Continue to Repositories', '前往仓库管理')}
              </button>
            </div>
          )}

          {state === 'error' && (
            <div className="space-y-4">
              <div className="rounded-xl border border-rose-500/35 bg-rose-500/10 p-4 flex items-start gap-2.5 text-xs text-rose-200">
                <ShieldAlert className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                <span>{resolvedErrorMsg}</span>
              </div>

              <button
                type="button"
                onClick={() => onReturnToConsole(false)}
                className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl border border-slate-700 bg-slate-900 hover:bg-slate-800 text-slate-200 text-xs font-medium transition cursor-pointer"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                {tx('Back to ExoRig Console', '返回 ExoRig 控制台')}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
