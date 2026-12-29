import React, { useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  ExternalLink,
  GitBranch,
  KeyRound,
  Lock,
  Save,
  Trash2,
} from 'lucide-react';
import type { GitHubConnectionStatus } from '../types/exorig';
import { useI18n } from '../i18n/I18nContext';

interface GitHubConnectionCardProps {
  status: GitHubConnectionStatus;
  onDisconnectInstallation: (installationId: number) => Promise<void>;
  onSavePat: (token: string) => Promise<void>;
  onDeletePat: () => Promise<void>;
}

export const GitHubConnectionCard: React.FC<GitHubConnectionCardProps> = ({
  status,
  onDisconnectInstallation,
  onSavePat,
  onDeletePat,
}) => {
  const { tx } = useI18n();
  const [showPatFallback, setShowPatFallback] = useState(false);
  const [patDraft, setPatDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleSavePat = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = patDraft.trim();
    if (!trimmed) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    // Immediately clear plaintext draft before awaiting network response
    setPatDraft('');
    try {
      await onSavePat(trimmed);
      setMessage(
        tx(
          'Saved GitHub Fine-Grained PAT in encrypted workspace vault.',
          '已将 GitHub 细粒度 PAT 加密保存至工作区保险库。',
        ),
      );
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : tx('Failed to save GitHub PAT', '保存 GitHub PAT 失败'));
    } finally {
      setBusy(false);
    }
  };

  const handleDeletePat = async () => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      await onDeletePat();
      setMessage(tx('Removed GitHub PAT from workspace vault.', '已从工作区保险库移除 GitHub PAT。'));
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : tx('Failed to remove GitHub PAT', '移除 GitHub PAT 失败'));
    } finally {
      setBusy(false);
    }
  };

  const handleDisconnect = async (installationId: number, login: string) => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      await onDisconnectInstallation(installationId);
      setMessage(tx(`Disconnected GitHub account @${login}.`, `已断开 GitHub 账号 @${login} 的连接。`));
    } catch (err: unknown) {
      setError(
        err instanceof Error
          ? err.message
          : tx('Failed to disconnect GitHub installation', '断开 GitHub 安装连接失败'),
      );
    } finally {
      setBusy(false);
    }
  };

  const hasConnections = status.installations.length > 0 || status.pat_configured;

  return (
    <section className="exorig-panel rounded-lg overflow-hidden">
      <div className="px-5 py-3.5 border-b border-white/[0.07] flex flex-wrap items-center justify-between gap-3 bg-white/[0.015]">
        <div className="flex items-center gap-2.5">
          <div className="h-7 w-7 rounded-md bg-white/[0.04] border border-white/[0.08] flex items-center justify-center text-white">
            <GitBranch className="w-3.5 h-3.5" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-semibold text-white tracking-tight">
                {tx('GitHub Connection', 'GitHub 连接')}
              </h2>
              <span
                className={`text-[10px] font-mono px-1.5 py-0.5 rounded border ${
                  hasConnections
                    ? 'bg-emerald-500/12 text-emerald-300 border-emerald-500/25'
                    : 'bg-white/[0.04] text-slate-400 border-white/[0.08]'
                }`}
              >
                {hasConnections ? tx('Connected', '已连接') : tx('Not connected', '未连接')}
              </span>
            </div>
            <p className="text-xs text-slate-500">
              {tx(
                'Clone private repositories & open pull requests automatically using 1-hour short-lived tokens',
                '使用 1 小时短期令牌自动克隆私有仓库并创建 Pull Request',
              )}
            </p>
          </div>
        </div>

        {status.app_configured && status.install_url ? (
          <a
            href={status.install_url}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-white hover:bg-slate-100 text-slate-950 font-medium text-xs transition"
          >
            <GitBranch className="w-3.5 h-3.5" />
            {status.installations.length > 0
              ? tx('Add / Configure GitHub Repos', '添加 / 配置 GitHub 仓库')
              : tx('Connect GitHub', '连接 GitHub')}
            <ExternalLink className="w-3 h-3" />
          </a>
        ) : (
          <span className="text-[11px] font-mono px-2.5 py-1 rounded bg-white/[0.03] border border-white/[0.08] text-slate-400">
            {tx('GitHub App pending server config', 'GitHub App 待服务端配置')}
          </span>
        )}
      </div>

      <div className="p-4 space-y-3 text-xs">
        {message && (
          <div className="rounded-md border border-emerald-500/30 bg-emerald-500/[0.08] px-3 py-2 font-mono text-emerald-200">
            {message}
          </div>
        )}
        {error && (
          <div className="rounded-md border border-rose-500/30 bg-rose-500/[0.08] px-3 py-2 text-rose-200">{error}</div>
        )}

        {/* Connected GitHub App Installations */}
        {status.installations.length > 0 ? (
          <div className="space-y-2">
            {status.installations.map((inst) => (
              <div
                key={inst.installation_id}
                className="exorig-well rounded-md px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono font-semibold text-white">@{inst.account_login}</span>
                  <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-white/[0.04] text-slate-300 border border-white/[0.08]">
                    {inst.account_type}
                  </span>
                  <span className="text-[11px] text-slate-400">
                    {inst.repository_selection === 'all'
                      ? tx('All repositories', '全部仓库')
                      : tx('Selected repositories', '指定仓库')}
                  </span>
                </div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleDisconnect(inst.installation_id, inst.account_login)}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-white/[0.08] bg-white/[0.02] hover:bg-rose-500/[0.1] hover:border-rose-500/35 text-slate-400 hover:text-rose-300 text-[11px] transition cursor-pointer"
                >
                  <Trash2 className="w-3 h-3" />
                  {tx('Disconnect', '断开连接')}
                </button>
              </div>
            ))}
          </div>
        ) : (
          <div className="rounded-md border border-dashed border-white/[0.1] bg-[#080A0F]/60 px-3.5 py-3 text-slate-400">
            {tx(
              'Connect the ExoRig GitHub App for one-click private repo selection and automatic PR creation, or expand the Fine-Grained PAT fallback below.',
              '连接 ExoRig GitHub App 即可一键选择私有仓库并自动创建 PR，也可展开下方使用细粒度 PAT 备用方案。',
            )}
          </div>
        )}

        {/* Collapsible Fine-Grained PAT Fallback */}
        <div className="exorig-well rounded-md overflow-hidden">
          <button
            type="button"
            onClick={() => setShowPatFallback((v) => !v)}
            className="w-full px-3.5 py-2.5 flex items-center justify-between text-slate-300 hover:text-white cursor-pointer"
          >
            <span className="inline-flex items-center gap-2 font-medium">
              <KeyRound className="w-3.5 h-3.5 text-cyan-400" />
              {tx('Fine-Grained PAT Fallback', '细粒度 PAT 备用方案')}
              {status.pat_configured && (
                <span className="inline-flex items-center gap-1 text-[10px] font-mono px-1.5 py-0.5 rounded bg-emerald-500/12 text-emerald-300 border border-emerald-500/25">
                  <Lock className="w-2.5 h-2.5" />
                  ••••{status.pat_last4 ?? '****'}
                </span>
              )}
            </span>
            {showPatFallback ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
          </button>

          {showPatFallback && (
            <form onSubmit={(e) => void handleSavePat(e)} className="px-3.5 pb-3.5 pt-2 border-t border-white/[0.06] space-y-2.5">
              <p className="text-[11px] text-slate-400">
                {tx(
                  'Optional fallback if you prefer a repository-scoped GitHub Fine-Grained PAT (Contents + Pull Requests read/write). Stored encrypted and never echoed back.',
                  '可选备用方案：使用仓库级 GitHub 细粒度 PAT（需 Contents 与 Pull Requests 读写权限）。令牌将加密存储，不会再次明文回显。',
                )}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  value={patDraft}
                  onChange={(e) => setPatDraft(e.target.value)}
                  placeholder="github_pat_..."
                  className="flex-1 min-w-[200px] px-3 py-1.5 rounded-md bg-[#0E1218] border border-white/[0.1] font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/70 focus:ring-1 focus:ring-cyan-400/30"
                />
                <button
                  type="submit"
                  disabled={busy || !patDraft.trim()}
                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-md bg-cyan-400 hover:bg-cyan-300 disabled:opacity-40 text-slate-950 font-medium cursor-pointer"
                >
                  <Save className="w-3.5 h-3.5" />
                  {status.pat_configured ? tx('Rotate PAT', '轮换 PAT') : tx('Save PAT', '保存 PAT')}
                </button>
                {status.pat_configured && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleDeletePat()}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md border border-rose-500/30 bg-rose-500/[0.08] hover:bg-rose-500/[0.16] text-rose-200 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    {tx('Remove', '移除')}
                  </button>
                )}
              </div>
            </form>
          )}
        </div>
      </div>
    </section>
  );
};
