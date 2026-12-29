import React, { useEffect, useMemo, useState } from 'react';
import { Container, FolderGit2, GitBranch, Lock, Plus, RefreshCw, Search, Trash2 } from 'lucide-react';
import type {
  AddRepoInput,
  GitHubAccessibleRepo,
  GitHubConnectionStatus,
  LargeFilePolicy,
  Project,
  UpdateProjectInput,
} from '../types/exorig';
import { GitHubConnectionCard } from './GitHubConnectionCard';
import { useI18n } from '../i18n/I18nContext';

interface ReposPanelProps {
  project: Project | null;
  githubStatus: GitHubConnectionStatus;
  githubRepos: GitHubAccessibleRepo[];
  onDisconnectGitHub: (installationId: number) => Promise<void>;
  onSaveGitHubPat: (token: string) => Promise<void>;
  onDeleteGitHubPat: () => Promise<void>;
  onCreateProjectClick: () => void;
  onUpdateProject?: (projectId: string, patch: UpdateProjectInput) => Promise<void>;
  onAddRepo: (projectId: string, input: AddRepoInput) => Promise<void>;
  onDeleteRepo: (projectId: string, repoId: string) => Promise<void>;
  onSyncRepos: (projectId: string) => Promise<void>;
}

export const ReposPanel: React.FC<ReposPanelProps> = ({
  project,
  githubStatus,
  githubRepos,
  onDisconnectGitHub,
  onSaveGitHubPat,
  onDeleteGitHubPat,
  onCreateProjectClick,
  onUpdateProject,
  onAddRepo,
  onDeleteRepo,
  onSyncRepos,
}) => {
  const { tx, isZh } = useI18n();
  const [showAddForm, setShowAddForm] = useState(false);
  const [repoSearch, setRepoSearch] = useState('');
  const [alias, setAlias] = useState('');
  const [gitUrl, setGitUrl] = useState('');
  const [branch, setBranch] = useState('main');
  const [mountPath, setMountPath] = useState('');
  const [policy, setPolicy] = useState<LargeFilePolicy>('inline');
  const [busy, setBusy] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [defaultImageDraft, setDefaultImageDraft] = useState(project?.default_image_id ?? '');
  const [savingDefaultImage, setSavingDefaultImage] = useState(false);
  const [defaultImageSaved, setDefaultImageSaved] = useState(false);

  useEffect(() => {
    setDefaultImageDraft(project?.default_image_id ?? '');
    setDefaultImageSaved(false);
  }, [project?.project_id, project?.default_image_id]);

  const filteredGitHubRepos = useMemo(() => {
    const q = repoSearch.trim().toLowerCase();
    if (!q) return githubRepos;
    return githubRepos.filter((r) => r.full_name.toLowerCase().includes(q));
  }, [githubRepos, repoSearch]);

  const handleSelectFromPicker = (gh: GitHubAccessibleRepo) => {
    setAlias(gh.name);
    setGitUrl(gh.clone_url);
    setBranch(gh.default_branch || 'main');
    setMountPath(gh.name);
    setShowAddForm(true);
  };

  if (!project) {
    return (
      <div className="space-y-5">
        <GitHubConnectionCard
          status={githubStatus}
          onDisconnectInstallation={onDisconnectGitHub}
          onSavePat={onSaveGitHubPat}
          onDeletePat={onDeleteGitHubPat}
        />
        <section className="exorig-panel rounded-lg border-dashed p-10 text-center space-y-3">
          <FolderGit2 className="w-7 h-7 text-slate-500 mx-auto" />
          <h2 className="text-sm font-semibold tracking-tight text-white">
            {tx('No project selected', '尚未选择项目')}
          </h2>
          <p className="text-xs text-slate-400 max-w-md mx-auto">
            {tx(
              'Create a project first to attach one or more Git repositories into a unified cloud workspace tree.',
              '请先创建一个项目，然后将一个或多个 Git 仓库挂载到统一的云端工作区目录中。',
            )}
          </p>
          <button
            type="button"
            onClick={onCreateProjectClick}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-md bg-cyan-400 hover:bg-cyan-300 text-slate-950 font-medium text-xs transition cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            {tx('New Project', '新建项目')}
          </button>
        </section>
      </div>
    );
  }

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!alias.trim() || !gitUrl.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await onAddRepo(project.project_id, {
        alias: alias.trim(),
        git_url: gitUrl.trim(),
        default_branch: branch.trim() || 'main',
        mount_path: (mountPath.trim() || alias.trim()).replace(/^\/+/, ''),
        large_file_policy: policy,
      });
      setAlias('');
      setGitUrl('');
      setBranch('main');
      setMountPath('');
      setPolicy('inline');
      setShowAddForm(false);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : tx('Failed to attach repository', '挂载仓库失败'));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveDefaultImage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onUpdateProject) return;
    setSavingDefaultImage(true);
    setDefaultImageSaved(false);
    setError(null);
    try {
      await onUpdateProject(project.project_id, {
        default_image_id: defaultImageDraft.trim(),
      });
      setDefaultImageSaved(true);
    } catch (err: unknown) {
      setError(
        err instanceof Error
          ? err.message
          : tx('Failed to update default environment image', '更新默认环境镜像失败'),
      );
    } finally {
      setSavingDefaultImage(false);
    }
  };

  const handleSync = async () => {
    setSyncing(true);
    setError(null);
    try {
      await onSyncRepos(project.project_id);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : tx('Failed to sync repositories', '同步仓库失败'));
    } finally {
      setSyncing(false);
    }
  };

  const policyBadge = (p: LargeFilePolicy) => {
    switch (p) {
      case 'inline':
        return 'bg-slate-800 text-slate-300 border-slate-700';
      case 'git-lfs':
        return 'bg-cyan-500/15 text-cyan-300 border-cyan-500/30';
      case 'manifest-pointer':
        return 'bg-violet-500/15 text-violet-300 border-violet-500/30';
    }
  };

  return (
    <div className="space-y-5">
      <GitHubConnectionCard
        status={githubStatus}
        onDisconnectInstallation={onDisconnectGitHub}
        onSavePat={onSaveGitHubPat}
        onDeletePat={onDeleteGitHubPat}
      />

      <section className="exorig-panel rounded-lg overflow-hidden">
      <div className="px-5 py-3.5 border-b border-white/[0.07] flex flex-wrap items-center justify-between gap-3 bg-white/[0.015]">
        <div className="flex items-center gap-2.5">
          <div className="h-7 w-7 rounded-md bg-white/[0.04] border border-white/[0.08] flex items-center justify-center text-cyan-400">
            <FolderGit2 className="w-3.5 h-3.5" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-semibold text-white tracking-tight">
                {tx(`Mounted Repositories · ${project.name}`, `已挂载仓库 · ${project.name}`)}
              </h2>
              <span className="text-[11px] font-mono tabular-nums px-1.5 py-0.5 rounded bg-white/[0.04] text-slate-300 border border-white/[0.08]">
                {tx(`${project.repos.length} mounted`, `已挂载 ${project.repos.length} 个`)}
              </span>
            </div>
            <p className="text-xs text-slate-500">
              {isZh ? (
                <>
                  所有已挂载仓库都会统一映射到 <code className="font-mono text-slate-300">/workspace/</code>{' '}
                  目录，并按仓库清晰导出为独立的 GitHub PR
                </>
              ) : (
                <>
                  All attached repositories mount into one unified <code className="font-mono text-slate-300">/workspace/</code>{' '}
                  tree and export cleanly to per-repo GitHub PRs
                </>
              )}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={syncing || project.repos.length === 0}
            onClick={() => void handleSync()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-white/[0.09] bg-white/[0.03] hover:bg-white/[0.06] disabled:opacity-40 text-slate-200 text-xs font-medium transition cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${syncing ? 'animate-spin' : ''}`} />
            {syncing ? tx('Syncing...', '同步中…') : tx('Sync Repos', '同步仓库')}
          </button>
          <button
            type="button"
            onClick={() => setShowAddForm((v) => !v)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-cyan-400 hover:bg-cyan-300 text-slate-950 font-medium text-xs transition cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            {tx('Attach Repo', '挂载仓库')}
          </button>
        </div>
      </div>

      <div className="p-5 space-y-4">
        {error && (
          <div className="rounded-md border border-rose-500/30 bg-rose-500/[0.08] p-3 text-xs text-rose-200">
            {error}
          </div>
        )}

        {/* Project Default Environment Image */}
        <form
          onSubmit={(e) => void handleSaveDefaultImage(e)}
          className="exorig-well rounded-md p-3.5 flex flex-wrap items-center justify-between gap-3 text-xs"
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="h-7 w-7 rounded-md bg-white/[0.04] border border-white/[0.08] flex items-center justify-center text-cyan-400 shrink-0">
              <Container className="w-3.5 h-3.5" />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold text-white">
                  {tx('Default Environment Image', '默认环境镜像')}
                </span>
                <span className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-white/[0.04] border border-white/[0.08] text-cyan-300 truncate max-w-[260px]">
                  {project.default_image_id?.trim() ? project.default_image_id : tx('Platform Default', '平台默认')}
                </span>
              </div>
              <p className="text-[11px] text-slate-500">
                {tx(
                  'Inherited automatically by every new agent launched in this project unless overridden.',
                  '本项目中新启动的 Agent 将自动继承此镜像，除非单独覆写。',
                )}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 flex-1 sm:flex-initial min-w-[260px]">
            <input
              aria-label={tx('Default Environment Image', '默认环境镜像')}
              value={defaultImageDraft}
              onChange={(e) => {
                setDefaultImageDraft(e.target.value);
                setDefaultImageSaved(false);
              }}
              placeholder={tx(
                'ghcr.io/org/dev-env:latest (blank = Platform Default)',
                'ghcr.io/org/dev-env:latest（留空则使用平台默认）',
              )}
              className="flex-1 min-w-[200px] px-2.5 py-1.5 rounded-md bg-[#0E1218] border border-white/[0.1] font-mono text-xs text-slate-200 placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/70 focus:ring-1 focus:ring-cyan-400/30"
            />
            <button
              type="submit"
              disabled={!onUpdateProject || savingDefaultImage}
              className="px-3 py-1.5 rounded-md bg-cyan-400 hover:bg-cyan-300 disabled:opacity-40 text-slate-950 font-medium text-xs transition cursor-pointer shrink-0"
            >
              {savingDefaultImage
                ? tx('Saving...', '保存中…')
                : defaultImageSaved
                  ? tx('Saved', '已保存')
                  : tx('Save Default', '保存默认')}
            </button>
          </div>
        </form>

        {githubRepos.length > 0 && (
          <div className="exorig-well rounded-md p-3.5 space-y-2.5 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-slate-200">
                {tx(
                  `One-Click Attach from Connected GitHub (${githubRepos.length} available)`,
                  `从已连接的 GitHub 一键挂载（共 ${githubRepos.length} 个可用）`,
                )}
              </span>
              <div className="relative w-56">
                <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
                <input
                  value={repoSearch}
                  onChange={(e) => setRepoSearch(e.target.value)}
                  placeholder={tx('Search repositories...', '搜索仓库…')}
                  className="w-full pl-8 pr-2.5 py-1 rounded-md bg-[#0E1218] border border-white/[0.1] text-xs text-slate-200 focus:outline-none focus:border-cyan-400/70"
                />
              </div>
            </div>
            <div className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto">
              {filteredGitHubRepos.map((gh) => (
                <button
                  key={gh.id}
                  type="button"
                  onClick={() => handleSelectFromPicker(gh)}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded border border-white/[0.08] bg-[#0E1218] hover:border-white/[0.18] hover:text-white font-mono text-[11px] text-slate-300 transition cursor-pointer"
                >
                  {gh.private && <Lock className="w-3 h-3 text-amber-300" />}
                  <span>{gh.full_name}</span>
                  <span className="text-slate-500">({gh.default_branch})</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {showAddForm && (
          <form
            onSubmit={(e) => void handleAdd(e)}
            className="exorig-well rounded-md p-4 space-y-3 text-xs"
          >
            <div className="font-semibold text-white">
              {tx('Attach External Git Repository', '挂载外部 Git 仓库')}
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <label className="space-y-1">
                <span className="text-slate-300">{tx('Alias', '别名')}</span>
                <input
                  required
                  value={alias}
                  onChange={(e) => {
                    setAlias(e.target.value);
                    if (!mountPath) setMountPath(e.target.value);
                  }}
                  placeholder="app"
                  className="w-full px-3 py-1.5 rounded-md bg-[#0E1218] border border-white/[0.1] font-mono text-slate-100 focus:outline-none focus:border-cyan-400/70"
                />
              </label>
              <label className="space-y-1">
                <span className="text-slate-300">{tx('Git Repository URL', 'Git 仓库地址')}</span>
                <input
                  required
                  value={gitUrl}
                  onChange={(e) => setGitUrl(e.target.value)}
                  placeholder="https://github.com/org/repo.git"
                  className="w-full px-3 py-1.5 rounded-md bg-[#0E1218] border border-white/[0.1] font-mono text-slate-100 focus:outline-none focus:border-cyan-400/70"
                />
              </label>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <label className="space-y-1">
                <span className="text-slate-300">{tx('Default Branch', '默认分支')}</span>
                <input
                  value={branch}
                  onChange={(e) => setBranch(e.target.value)}
                  className="w-full px-3 py-1.5 rounded-md bg-[#0E1218] border border-white/[0.1] font-mono text-slate-100 focus:outline-none focus:border-cyan-400/70"
                />
              </label>
              <label className="space-y-1">
                <span className="text-slate-300">{tx('Mount Path', '挂载路径')}</span>
                <div className="flex items-center px-3 py-1.5 rounded-md bg-[#0E1218] border border-white/[0.1] font-mono">
                  <span className="text-slate-500">/workspace/</span>
                  <input
                    required
                    value={mountPath}
                    onChange={(e) => setMountPath(e.target.value)}
                    placeholder="app"
                    className="bg-transparent text-slate-100 w-full focus:outline-none"
                  />
                </div>
              </label>
              <label className="space-y-1">
                <span className="text-slate-300">{tx('Large-File Export Policy', '大文件导出策略')}</span>
                <select
                  value={policy}
                  onChange={(e) => setPolicy(e.target.value as LargeFilePolicy)}
                  className="w-full px-3 py-1.5 rounded-md bg-[#0E1218] border border-white/[0.1] font-mono text-slate-100 focus:outline-none focus:border-cyan-400/70"
                >
                  <option value="inline">inline</option>
                  <option value="git-lfs">git-lfs</option>
                  <option value="manifest-pointer">manifest-pointer</option>
                </select>
              </label>
            </div>

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setShowAddForm(false)}
                className="px-3 py-1.5 rounded-md border border-white/[0.09] bg-white/[0.03] hover:bg-white/[0.06] text-slate-300 cursor-pointer"
              >
                {tx('Cancel', '取消')}
              </button>
              <button
                type="submit"
                disabled={busy}
                className="px-4 py-1.5 rounded-md bg-cyan-400 hover:bg-cyan-300 text-slate-950 font-medium cursor-pointer"
              >
                {busy ? tx('Attaching...', '挂载中…') : tx('Attach Repository', '挂载仓库')}
              </button>
            </div>
          </form>
        )}

        {project.repos.length === 0 ? (
          <div className="rounded-lg border border-dashed border-white/[0.1] bg-[#080A0F]/60 p-8 text-center space-y-2">
            <GitBranch className="w-6 h-6 text-slate-500 mx-auto" />
            <div className="text-xs font-medium text-slate-300">
              {tx('No repositories attached yet', '尚未挂载仓库')}
            </div>
            <p className="text-xs text-slate-500">
              {tx(
                'Attach one or more Git repositories so your agents can edit across code and assets in one workspace.',
                '挂载一个或多个 Git 仓库，让你的 Agent 可以在同一工作区内协同编辑代码与资源。',
              )}
            </p>
          </div>
        ) : (
          <div className="space-y-2">
            {project.repos.map((repo) => (
              <div
                key={repo.repo_id}
                className="rounded-lg border border-white/[0.08] bg-[#0B0E14] p-3.5 flex flex-wrap items-center justify-between gap-3 hover:border-white/[0.14] transition"
              >
                <div className="space-y-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-semibold tracking-tight text-white">{repo.alias}</span>
                    <span className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-white/[0.04] border border-white/[0.08] text-cyan-300">
                      /workspace/{repo.mount_path.replace(/^\/+/, '')}
                    </span>
                    <span className={`text-[10px] font-mono px-1.5 py-0.5 rounded border ${policyBadge(repo.large_file_policy)}`}>
                      {repo.large_file_policy}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono text-slate-400">
                    <span className="truncate">{repo.git_url}</span>
                    <span className="text-slate-600">·</span>
                    <span>{tx(`branch:${repo.default_branch}`, `分支：${repo.default_branch}`)}</span>
                    {repo.last_synced_sha && (
                      <>
                        <span className="text-slate-600">·</span>
                        <span className="text-emerald-300">@{repo.last_synced_sha}</span>
                      </>
                    )}
                    {repo.last_synced_at && (
                      <>
                        <span className="text-slate-600">·</span>
                        <span>{tx(`synced ${repo.last_synced_at}`, `已同步 ${repo.last_synced_at}`)}</span>
                      </>
                    )}
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => void onDeleteRepo(project.project_id, repo.repo_id)}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-white/[0.08] bg-white/[0.02] hover:bg-rose-500/[0.1] hover:border-rose-500/35 text-slate-400 hover:text-rose-300 text-xs transition cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  {tx('Detach', '解绑')}
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
    </div>
  );
};
