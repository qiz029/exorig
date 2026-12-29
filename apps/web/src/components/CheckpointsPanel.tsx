import React, { useState } from 'react';
import {
  CheckCircle2,
  Clock,
  ExternalLink,
  Film,
  GitPullRequest,
  Image as ImageIcon,
  Layers,
  Lock,
  X,
} from 'lucide-react';
import type { FileLock, LargeFilePolicy, ProjectRepoMount, SemanticCheckpoint } from '../types/exorig';
import { useI18n } from '../i18n/I18nContext';

interface CheckpointsPanelProps {
  checkpoints: SemanticCheckpoint[];
  locks: FileLock[];
  projectRepos: ProjectRepoMount[];
  onExportCheckpoint: (
    checkpointId: string,
    repos: ProjectRepoMount[],
    overridePolicy?: LargeFilePolicy,
  ) => void;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${Math.round(bytes / 1024)} KB`;
}

export const CheckpointsPanel: React.FC<CheckpointsPanelProps> = ({
  checkpoints,
  locks,
  projectRepos,
  onExportCheckpoint,
}) => {
  const { tx, isZh } = useI18n();
  const [exportModalCp, setExportModalCp] = useState<SemanticCheckpoint | null>(null);
  const [usePerRepoPolicies, setUsePerRepoPolicies] = useState(true);
  const [overridePolicy, setOverridePolicy] = useState<LargeFilePolicy>('manifest-pointer');

  const handleConfirmExport = (e: React.FormEvent) => {
    e.preventDefault();
    if (!exportModalCp) return;
    onExportCheckpoint(
      exportModalCp.checkpoint_id,
      projectRepos,
      usePerRepoPolicies ? undefined : overridePolicy,
    );
    setExportModalCp(null);
  };

  const accentGradient = (accent: 'cyan' | 'emerald' | 'amber' | 'violet'): string => {
    switch (accent) {
      case 'cyan':
        return 'from-cyan-500/20 via-sky-500/10 to-slate-950 border-cyan-500/30';
      case 'emerald':
        return 'from-emerald-500/20 via-teal-500/10 to-slate-950 border-emerald-500/30';
      case 'amber':
        return 'from-amber-500/20 via-orange-500/10 to-slate-950 border-amber-500/30';
      case 'violet':
        return 'from-violet-500/20 via-indigo-500/10 to-slate-950 border-violet-500/30';
    }
  };

  return (
    <section className="exorig-panel rounded-lg overflow-hidden">
      <div className="px-5 py-3.5 border-b border-white/[0.07] flex flex-wrap items-center justify-between gap-3 bg-white/[0.015]">
        <div className="flex items-center gap-2.5">
          <div className="h-7 w-7 rounded-md bg-white/[0.04] border border-white/[0.08] flex items-center justify-center text-cyan-400">
            <Layers className="w-3.5 h-3.5" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-semibold text-white tracking-tight">
                {tx('Checkpoints & Deliverables', '检查点与交付物')}
              </h2>
              <span className="text-[11px] font-mono tabular-nums px-1.5 py-0.5 rounded bg-white/[0.04] text-slate-300 border border-white/[0.08]">
                {tx(`${checkpoints.length} saved`, `已保存 ${checkpoints.length} 个`)}
              </span>
            </div>
            <p className="text-xs text-slate-500">
              {tx(
                'Verified workspace snapshots with visual previews, active file locks & split GitHub PR export',
                '经验证的工作区快照，支持可视化预览、活跃文件锁与多仓库拆分 GitHub PR 导出',
              )}
            </p>
          </div>
        </div>
      </div>

      <div className="p-4 space-y-4">
        {/* Active File Locks strip */}
        {locks.length > 0 && (
          <div className="exorig-well rounded-md p-3.5 space-y-2.5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-xs font-semibold text-slate-200 tabular-nums">
                <Lock className="w-3.5 h-3.5 text-amber-400" />
                {tx(`Active Exclusive File Locks (${locks.length})`, `活跃独占文件锁（${locks.length}）`)}
              </div>
              <span className="text-[11px] font-mono text-slate-500">
                {tx('Auto-released if a machine stops or disconnects', '机器停止或断开连接时自动释放')}
              </span>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
              {locks.map((lock) => (
                <div
                  key={lock.lock_id}
                  className="rounded-md border border-white/[0.08] bg-[#0E1218] px-3 py-2 text-[11px] font-mono space-y-1"
                >
                  <div className="text-slate-100 truncate" title={lock.path}>
                    {lock.path}
                  </div>
                  <div className="flex items-center justify-between text-slate-400 tabular-nums">
                    <span>{lock.worker_name}</span>
                    <span className="inline-flex items-center gap-1 text-amber-300">
                      <Clock className="w-3 h-3" />
                      {lock.expires_at}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Checkpoints list */}
        {checkpoints.length === 0 ? (
          <div className="rounded-lg border border-dashed border-white/[0.1] bg-[#080A0F]/60 p-10 text-center space-y-2">
            <Layers className="w-6 h-6 text-slate-500 mx-auto" />
            <div className="text-xs font-medium text-slate-300">{tx('No checkpoints yet', '暂无检查点')}</div>
            <p className="text-xs text-slate-500 max-w-md mx-auto">
              {tx(
                'When agents finish a milestone, verified checkpoints appear here with visual captures and one-click multi-repo GitHub PR export.',
                '当 Agent 完成阶段性里程碑时，经验证的检查点会展示在这里，附带视觉截图并支持一键导出多仓库 GitHub PR。',
              )}
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            {checkpoints.map((cp) => (
              <article
                key={cp.checkpoint_id}
                className="rounded-lg border border-white/[0.08] bg-[#0B0E14] p-4 space-y-3.5 hover:border-white/[0.14] transition"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold tracking-tight text-white">{cp.intent}</span>
                      <span className="inline-flex items-center gap-1 text-[10px] font-mono px-1.5 py-0.5 rounded bg-emerald-500/12 text-emerald-300 border border-emerald-500/25">
                        <CheckCircle2 className="w-3 h-3" />
                        {tx(`checks:${cp.test_status}`, `检查：${cp.test_status}`)}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono tabular-nums text-slate-400">
                      <span className="text-cyan-400">{cp.checkpoint_id}</span>
                      <span className="text-slate-600">·</span>
                      <span>{tx(`rev ${cp.revision}`, `版本 ${cp.revision}`)}</span>
                      <span className="text-slate-600">·</span>
                      <span>
                        {tx(
                          `${cp.changed_files} files (${formatBytes(cp.binary_bytes)})`,
                          `${cp.changed_files} 个文件（${formatBytes(cp.binary_bytes)}）`,
                        )}
                      </span>
                      <span className="text-slate-600">·</span>
                      <span>{cp.created_at}</span>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    {cp.exported_prs && cp.exported_prs.length > 0 ? (
                      cp.exported_prs
                        .filter((e) => !e.skipped && e.pr_url)
                        .map((entry) => (
                          <a
                            key={entry.repo_id}
                            href={entry.pr_url}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-emerald-500/10 border border-emerald-500/30 text-emerald-200 text-xs font-mono hover:bg-emerald-500/20 transition"
                          >
                            <GitPullRequest className="w-3.5 h-3.5" />
                            {tx(
                              `Open PR on GitHub (${entry.alias}${entry.pr_number ? ` #${entry.pr_number}` : ''})`,
                              `在 GitHub 查看 PR（${entry.alias}${entry.pr_number ? ` #${entry.pr_number}` : ''}）`,
                            )}
                            <ExternalLink className="w-3 h-3" />
                          </a>
                        ))
                    ) : (
                      <button
                        type="button"
                        onClick={() => setExportModalCp(cp)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-cyan-400 hover:bg-cyan-300 text-slate-950 font-medium text-xs transition cursor-pointer"
                      >
                        <GitPullRequest className="w-3.5 h-3.5" />
                        {tx('Export to GitHub PRs', '导出为 GitHub PR')}
                      </button>
                    )}
                  </div>
                </div>

                <p className="text-xs text-slate-300 leading-relaxed">{cp.summary}</p>

                {cp.previews.length > 0 && (
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                    {cp.previews.map((prv) => (
                      <div
                        key={prv.id}
                        className={`rounded-lg border bg-gradient-to-br p-3 space-y-2 ${accentGradient(prv.accent)}`}
                      >
                        <div className="aspect-video rounded-md bg-[#090b10]/85 border border-slate-800/80 p-2.5 flex flex-col justify-between relative overflow-hidden">
                          <svg
                            viewBox="0 0 240 120"
                            className="absolute inset-0 w-full h-full opacity-30 pointer-events-none"
                            aria-hidden="true"
                          >
                            <defs>
                              <pattern id={`grid-${prv.id}`} width="16" height="16" patternUnits="userSpaceOnUse">
                                <path d="M 16 0 L 0 0 0 16" fill="none" stroke="currentColor" strokeWidth="0.6" />
                              </pattern>
                            </defs>
                            <rect width="240" height="120" fill={`url(#grid-${prv.id})`} className="text-slate-600" />
                            <polyline
                              fill="none"
                              stroke="#22d3ee"
                              strokeWidth="1.5"
                              points="10,92 48,74 86,78 124,42 162,48 200,26 230,30"
                            />
                            <circle cx="124" cy="42" r="3" fill="#34d399" />
                            <circle cx="200" cy="26" r="3" fill="#22d3ee" />
                          </svg>

                          <div className="relative flex items-center justify-between text-[10px] font-mono">
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-slate-900/90 text-slate-200 border border-slate-700/80">
                              {prv.kind === 'recording' ? <Film className="w-3 h-3" /> : <ImageIcon className="w-3 h-3" />}
                              {prv.kind === 'recording'
                                ? tx('recording', '录屏')
                                : prv.kind === 'screenshot'
                                  ? tx('screenshot', '截图')
                                  : prv.kind}
                            </span>
                            <span className="text-slate-400">{prv.resolution}</span>
                          </div>

                          <div className="relative text-[10px] font-mono text-cyan-200 bg-slate-950/75 px-2 py-1 rounded border border-slate-800/80 truncate">
                            {prv.metrics}
                          </div>
                        </div>

                        <div className="space-y-0.5">
                          <div className="text-xs font-medium text-slate-100 truncate">{prv.label}</div>
                          <div className="text-[10px] font-mono text-slate-400 truncate" title={prv.artifact_uri}>
                            {prv.artifact_uri}
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </article>
            ))}
          </div>
        )}
      </div>

      {/* Export to GitHub PRs Modal (Multi-Repo Split Preview) */}
      {exportModalCp && (
        <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-md flex items-center justify-center p-4">
          <div className="w-full max-w-lg exorig-modal rounded-lg overflow-hidden">
            <div className="px-5 py-3.5 border-b border-white/[0.08] flex items-center justify-between bg-white/[0.02]">
              <div className="flex items-center gap-2">
                <GitPullRequest className="w-4 h-4 text-cyan-400" />
                <h3 className="text-sm font-semibold tracking-tight text-white">
                  {tx('Export Checkpoint to GitHub PRs', '将检查点导出为 GitHub PR')}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setExportModalCp(null)}
                className="text-slate-400 hover:text-white cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleConfirmExport} className="p-5 space-y-4 text-xs">
              <p className="text-slate-300 leading-relaxed">
                {isZh ? (
                  <>
                    修改过的子目录将被清晰拆分为对应的 Pull Request，推送到专用的{' '}
                    <code className="font-mono text-emerald-300">exorig/cp-{exportModalCp.checkpoint_id}</code>{' '}
                    分支，绝不会强推你的 <code className="font-mono">main</code> 分支。
                  </>
                ) : (
                  <>
                    Modified subtrees are split cleanly into companion pull requests on dedicated{' '}
                    <code className="font-mono text-emerald-300">exorig/cp-{exportModalCp.checkpoint_id}</code> branches.
                    Your <code className="font-mono">main</code> branch is never force-pushed.
                  </>
                )}
              </p>

              {/* Per-Repo Split Preview */}
              <div className="space-y-2">
                <div className="text-[10px] font-mono uppercase tracking-[0.12em] text-slate-500">
                  {tx(`Target Repositories (${projectRepos.length})`, `目标仓库（${projectRepos.length}）`)}
                </div>
                {projectRepos.length === 0 ? (
                  <div className="rounded-md border border-amber-500/30 bg-amber-500/[0.08] p-3 text-amber-200">
                    {tx(
                      'Attach at least one Git repository in the Repos tab to export pull requests.',
                      '请先在“代码仓库”标签页中挂载至少一个 Git 仓库，再导出 Pull Request。',
                    )}
                  </div>
                ) : (
                  <div className="space-y-2">
                    {projectRepos.map((repo) => (
                      <div
                        key={repo.repo_id}
                        className="exorig-well rounded-md p-3 font-mono space-y-1"
                      >
                        <div className="flex items-center justify-between">
                          <span className="text-white font-semibold">
                            {repo.alias}{' '}
                            <span className="text-slate-500 font-normal">(/workspace/{repo.mount_path})</span>
                          </span>
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-white/[0.05] text-cyan-300">
                            {usePerRepoPolicies ? repo.large_file_policy : overridePolicy}
                          </span>
                        </div>
                        <div className="text-[11px] text-emerald-300">
                          {tx(
                            `branch: exorig/cp-${exportModalCp.checkpoint_id} -> ${repo.default_branch}`,
                            `分支：exorig/cp-${exportModalCp.checkpoint_id} -> ${repo.default_branch}`,
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <label className="flex items-center gap-2 text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={usePerRepoPolicies}
                  onChange={(e) => setUsePerRepoPolicies(e.target.checked)}
                />
                {tx(
                  "Use each repository's configured large-file policy",
                  '使用各仓库已配置的大文件策略',
                )}
              </label>

              {!usePerRepoPolicies && (
                <div className="grid grid-cols-3 gap-2">
                  {(['inline', 'git-lfs', 'manifest-pointer'] as LargeFilePolicy[]).map((p) => (
                    <button
                      key={p}
                      type="button"
                      onClick={() => setOverridePolicy(p)}
                      className={`p-2 rounded-md border font-mono transition cursor-pointer ${
                        overridePolicy === p
                          ? 'bg-cyan-400/[0.08] border-cyan-400/70 text-cyan-200'
                          : 'bg-[#080A0F] border-white/[0.08] text-slate-400'
                      }`}
                    >
                      {p}
                    </button>
                  ))}
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setExportModalCp(null)}
                  className="px-3.5 py-1.5 rounded-md border border-white/[0.09] bg-white/[0.03] hover:bg-white/[0.06] text-slate-300 cursor-pointer"
                >
                  {tx('Cancel', '取消')}
                </button>
                <button
                  type="submit"
                  disabled={projectRepos.length === 0}
                  className="px-4 py-1.5 rounded-md bg-cyan-400 hover:bg-cyan-300 disabled:opacity-40 text-slate-950 font-medium cursor-pointer"
                >
                  {tx(
                    `Export ${projectRepos.length} Repo${projectRepos.length === 1 ? '' : 's'} to PR`,
                    `导出 ${projectRepos.length} 个仓库为 PR`,
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </section>
  );
};
