import React, { useMemo, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { DURATION_FAST, DURATION_MENU, EXORIG_EASE } from './MotionPrimitives';
import {
  Check,
  ChevronDown,
  ChevronUp,
  FolderPlus,
  GitBranch,
  Lock,
  Plus,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { useI18n } from '../i18n/I18nContext';
import type {
  AddRepoInput,
  CreateProjectInput,
  GitHubAccessibleRepo,
  LargeFilePolicy,
} from '../types/exorig';

interface NewProjectModalProps {
  open: boolean;
  githubRepos: GitHubAccessibleRepo[];
  onClose: () => void;
  onCreate: (input: CreateProjectInput) => Promise<void>;
}

interface DraftRepoRow extends AddRepoInput {
  id: string;
  custom: boolean;
  showAdvanced: boolean;
}

let nextDraftRepoSeq = 1;
function makeDraftId(): string {
  nextDraftRepoSeq += 1;
  return `draft-repo-${nextDraftRepoSeq}`;
}

function inferAliasFromUrl(gitUrl: string): string {
  const cleaned = gitUrl.trim().replace(/\/+$/, '').replace(/\.git$/i, '');
  const seg = cleaned.split(/[/:]/).pop() ?? '';
  return seg.replace(/[^a-zA-Z0-9._-]/g, '') || 'repo';
}

export const NewProjectModal: React.FC<NewProjectModalProps> = ({
  open,
  githubRepos,
  onClose,
  onCreate,
}) => {
  const { isZh, tx } = useI18n();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [repoSearch, setRepoSearch] = useState('');
  const [repos, setRepos] = useState<DraftRepoRow[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const filteredGitHubRepos = useMemo(() => {
    const q = repoSearch.trim().toLowerCase();
    if (!q) return githubRepos;
    return githubRepos.filter((r) => r.full_name.toLowerCase().includes(q));
  }, [githubRepos, repoSearch]);

  const selectedGitUrls = useMemo(
    () => new Set(repos.map((r) => r.git_url.trim().toLowerCase()).filter(Boolean)),
    [repos],
  );

  const handleToggleGitHubRepo = (ghRepo: GitHubAccessibleRepo) => {
    const targetUrl = ghRepo.clone_url.trim().toLowerCase();
    setRepos((prev) => {
      if (prev.some((r) => r.git_url.trim().toLowerCase() === targetUrl)) {
        return prev.filter((r) => r.git_url.trim().toLowerCase() !== targetUrl);
      }
      return [
        ...prev,
        {
          id: makeDraftId(),
          alias: ghRepo.name,
          git_url: ghRepo.clone_url,
          default_branch: ghRepo.default_branch || 'main',
          mount_path: ghRepo.name,
          large_file_policy: 'inline',
          custom: false,
          showAdvanced: false,
        },
      ];
    });
  };

  const updateRepo = (id: string, patch: Partial<DraftRepoRow>) => {
    setRepos((prev) => prev.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  };

  const addCustomRepoRow = () => {
    setRepos((prev) => [
      ...prev,
      {
        id: makeDraftId(),
        alias: '',
        git_url: '',
        default_branch: 'main',
        mount_path: '',
        large_file_policy: 'inline',
        custom: true,
        showAdvanced: false,
      },
    ]);
  };

  const removeRepoRow = (id: string) => {
    setRepos((prev) => prev.filter((r) => r.id !== id));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setSubmitting(true);
    setError(null);
    try {
      const cleanedRepos: AddRepoInput[] = repos
        .filter((r) => r.git_url.trim() !== '')
        .map((r) => {
          const fallbackAlias = inferAliasFromUrl(r.git_url);
          const alias = r.alias.trim() || fallbackAlias;
          const mountPath = r.mount_path.trim().replace(/^\/+/, '') || alias;
          return {
            alias,
            git_url: r.git_url.trim(),
            default_branch: r.default_branch.trim() || 'main',
            mount_path: mountPath,
            large_file_policy: r.large_file_policy,
          };
        });
      // Pass safe defaults silently for API backward compatibility; machine & agent
      // choices happen when launching an Agent (+ New Agent), not at Project creation.
      await onCreate({
        name: name.trim(),
        description: description.trim() || undefined,
        default_machine_preset: 'code-cpu',
        default_agent: 'claude-code',
        repos: cleanedRepos,
      });
      setName('');
      setDescription('');
      setRepoSearch('');
      setRepos([]);
      onClose();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : tx('Failed to create project', '创建项目失败'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          key="new-project-modal-backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: DURATION_FAST, ease: EXORIG_EASE }}
          className="fixed inset-0 z-50 bg-black/75 backdrop-blur-md flex items-center justify-center p-4 overflow-y-auto"
        >
          <motion.div
            key="new-project-modal-card"
            initial={{ opacity: 0, scale: 0.96, y: -8 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.97, y: -6 }}
            transition={{ duration: DURATION_MENU, ease: EXORIG_EASE }}
            style={{ transformOrigin: 'top left' }}
            className="w-full max-w-2xl exorig-modal rounded-lg overflow-hidden my-8"
          >
        <div className="px-5 py-3.5 border-b border-white/[0.08] flex items-center justify-between bg-white/[0.02]">
          <div className="flex items-center gap-2.5">
            <div className="h-7 w-7 rounded-md bg-cyan-400/12 border border-cyan-400/30 flex items-center justify-center text-cyan-400">
              <FolderPlus className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-semibold tracking-tight text-white">
                {tx('New Project', '新建项目')}
              </h3>
              <p className="text-xs text-slate-400">
                {tx(
                  'Group mounted repositories, coordinator activity, and checkpoints — no machines are provisioned until you launch an agent',
                  '统一管理挂载的代码仓库、协作动态与检查点——在启动智能体前不会创建任何云主机',
                )}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={tx('Close modal', '关闭弹窗')}
            className="text-slate-400 hover:text-white cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="p-5 space-y-4 text-xs">
          {error && (
            <div className="rounded-md border border-rose-500/30 bg-rose-500/[0.08] p-3 text-rose-200">{error}</div>
          )}

          <label className="block space-y-1.5">
            <span className="text-slate-300 font-medium">{tx('Project Name', '项目名称')}</span>
            <input
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={tx('Core Platform', '核心平台')}
              className="w-full px-3 py-2 rounded-md bg-[#080A0F] border border-white/[0.1] text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/70 focus:ring-1 focus:ring-cyan-400/30"
            />
          </label>

          <label className="block space-y-1.5">
            <span className="text-slate-300 font-medium">{tx('Description (optional)', '项目描述（可选）')}</span>
            <input
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder={tx(
                'Short summary of what agents work on in this project',
                '简述智能体在此项目中处理的工作内容',
              )}
              className="w-full px-3 py-2 rounded-md bg-[#080A0F] border border-white/[0.1] text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-cyan-400/70 focus:ring-1 focus:ring-cyan-400/30"
            />
          </label>

          {/* Mounted Git Repositories */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-slate-300 font-medium">
                <GitBranch className="w-3.5 h-3.5 text-cyan-400" />
                <span>{tx('Mounted Git Repositories', '挂载的 Git 仓库')}</span>
                {repos.length > 0 && (
                  <span className="text-[11px] font-mono tabular-nums px-1.5 py-0.5 rounded bg-white/[0.05] text-cyan-300 border border-white/[0.08]">
                    {isZh ? `已选 ${repos.length} 个` : `${repos.length} selected`}
                  </span>
                )}
              </div>
              <button
                type="button"
                onClick={addCustomRepoRow}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-white/[0.09] bg-white/[0.03] hover:bg-white/[0.06] text-slate-200 font-medium transition cursor-pointer"
              >
                <Plus className="w-3 h-3 text-cyan-400" />
                {tx('Add Custom URL', '添加自定义地址')}
              </button>
            </div>

            {githubRepos.length > 0 && (
              <div className="exorig-well rounded-md p-3 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-medium text-slate-300">
                    {tx('Click repositories to mount or unmount', '点击仓库以挂载或取消挂载')}
                  </span>
                  <div className="relative w-48">
                    <Search className="w-3 h-3 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
                    <input
                      value={repoSearch}
                      onChange={(e) => setRepoSearch(e.target.value)}
                      placeholder={tx('Filter repos...', '筛选仓库...')}
                      className="w-full pl-7 pr-2 py-1 rounded-md bg-[#0E1218] border border-white/[0.1] text-[11px] text-slate-200 focus:outline-none focus:border-cyan-400/70"
                    />
                  </div>
                </div>
                <div className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto">
                  {filteredGitHubRepos.map((gh) => {
                    const isSelected = selectedGitUrls.has(gh.clone_url.trim().toLowerCase());
                    return (
                      <button
                        key={gh.id}
                        type="button"
                        aria-pressed={isSelected}
                        onClick={() => handleToggleGitHubRepo(gh)}
                        className={`inline-flex items-center gap-1.5 px-2 py-1 rounded border text-[11px] font-mono transition cursor-pointer ${
                          isSelected
                            ? 'border-cyan-400/70 bg-cyan-400/[0.1] text-cyan-100'
                            : 'border-white/[0.08] bg-[#0E1218] hover:border-white/[0.16] text-slate-300 hover:text-white'
                        }`}
                      >
                        {isSelected ? (
                          <Check className="w-2.5 h-2.5 text-cyan-400" />
                        ) : gh.private ? (
                          <Lock className="w-2.5 h-2.5 text-amber-300" />
                        ) : null}
                        <span>{gh.full_name}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {repos.length === 0 ? (
              <div className="rounded-md border border-dashed border-white/[0.1] bg-[#080A0F]/60 px-3.5 py-4 text-center text-[11px] text-slate-500">
                {githubRepos.length > 0
                  ? tx(
                      'No repositories mounted yet. Select one or more repositories above, or click "+ Add Custom URL".',
                      '尚未挂载仓库。请在上方选择一个或多个仓库，或点击“+ 添加自定义地址”。',
                    )
                  : tx(
                      'No repositories mounted yet. Click "+ Add Custom URL" now or attach repositories later.',
                      '尚未挂载仓库。现在可点击“+ 添加自定义地址”，也可稍后再关联仓库。',
                    )}
              </div>
            ) : (
              <div className="space-y-2 max-h-60 overflow-y-auto pr-1">
                {repos.map((r) => {
                  const effectiveAlias = r.alias.trim() || (r.git_url ? inferAliasFromUrl(r.git_url) : 'repo');
                  const effectiveMount = r.mount_path.trim().replace(/^\/+/, '') || effectiveAlias;
                  return (
                    <div
                      key={r.id}
                      data-testid="mounted-repo-row"
                      className="exorig-well rounded-md p-3 space-y-2"
                    >
                      <div className="flex items-center gap-2">
                        {r.custom ? (
                          <input
                            value={r.git_url}
                            onChange={(e) => {
                              const nextUrl = e.target.value;
                              const inferred = inferAliasFromUrl(nextUrl);
                              updateRepo(r.id, {
                                git_url: nextUrl,
                                ...(!r.alias || r.alias === inferAliasFromUrl(r.git_url)
                                  ? { alias: nextUrl ? inferred : '', mount_path: nextUrl ? inferred : '' }
                                  : {}),
                              });
                            }}
                            placeholder="https://github.com/org/repo.git"
                            className="flex-1 px-2.5 py-1.5 rounded-md bg-[#0E1218] border border-white/[0.1] font-mono text-slate-100 focus:outline-none focus:border-cyan-400/70"
                          />
                        ) : (
                          <div className="flex-1 min-w-0 flex items-center gap-2">
                            <span className="font-mono text-slate-100 font-medium truncate">
                              {r.alias}
                            </span>
                            <span className="text-[11px] font-mono text-slate-500 truncate">
                              {r.default_branch || 'main'} · /workspace/{effectiveMount}
                            </span>
                          </div>
                        )}

                        <button
                          type="button"
                          onClick={() => updateRepo(r.id, { showAdvanced: !r.showAdvanced })}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded border border-white/[0.08] bg-white/[0.03] hover:bg-white/[0.06] text-[11px] text-slate-400 hover:text-slate-200 transition cursor-pointer shrink-0"
                        >
                          {tx('Advanced', '高级选项')}
                          {r.showAdvanced ? (
                            <ChevronUp className="w-3 h-3" />
                          ) : (
                            <ChevronDown className="w-3 h-3" />
                          )}
                        </button>

                        <button
                          type="button"
                          onClick={() => removeRepoRow(r.id)}
                          className="p-1 text-slate-500 hover:text-rose-400 cursor-pointer shrink-0"
                          aria-label={isZh ? `移除 ${effectiveAlias}` : `Remove ${effectiveAlias}`}
                          title={tx('Remove repository', '移除仓库')}
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>

                      {r.showAdvanced && (
                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-2 border-t border-white/[0.06]">
                          <label className="space-y-1">
                            <span className="text-[10px] uppercase tracking-wider text-slate-500">
                              {tx('Branch', '分支')}
                            </span>
                            <input
                              value={r.default_branch}
                              onChange={(e) => updateRepo(r.id, { default_branch: e.target.value })}
                              placeholder="main"
                              className="w-full px-2.5 py-1.5 rounded-md bg-[#0E1218] border border-white/[0.1] font-mono text-slate-200 focus:outline-none focus:border-cyan-400/70"
                            />
                          </label>

                          <label className="space-y-1">
                            <span className="text-[10px] uppercase tracking-wider text-slate-500">
                              {tx('Mount Path', '挂载路径')}
                            </span>
                            <div className="flex items-center px-2.5 py-1.5 rounded-md bg-[#0E1218] border border-white/[0.1] font-mono text-slate-400">
                              <span className="text-slate-500 mr-0.5">/workspace/</span>
                              <input
                                value={r.mount_path}
                                onChange={(e) =>
                                  updateRepo(r.id, { mount_path: e.target.value, alias: e.target.value || r.alias })
                                }
                                placeholder={effectiveAlias}
                                className="bg-transparent text-slate-100 w-full focus:outline-none"
                              />
                            </div>
                          </label>

                          <label className="space-y-1">
                            <span className="text-[10px] uppercase tracking-wider text-slate-500">
                              {tx('Sync Strategy', '同步策略')}
                            </span>
                            <select
                              value={r.large_file_policy}
                              onChange={(e) =>
                                updateRepo(r.id, { large_file_policy: e.target.value as LargeFilePolicy })
                              }
                              className="w-full px-2.5 py-1.5 rounded-md bg-[#0E1218] border border-white/[0.1] font-mono text-slate-200 focus:outline-none focus:border-cyan-400/70"
                            >
                              <option value="inline">{tx('inline (standard)', 'inline（标准）')}</option>
                              <option value="git-lfs">git-lfs</option>
                              <option value="manifest-pointer">
                                {tx('external (large binaries)', 'external（大文件指针）')}
                              </option>
                            </select>
                          </label>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="flex items-center justify-end gap-2 pt-2 border-t border-white/[0.07]">
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 py-1.5 rounded-md border border-white/[0.09] bg-white/[0.03] hover:bg-white/[0.06] text-slate-300 cursor-pointer"
            >
              {tx('Cancel', '取消')}
            </button>
            <button
              type="submit"
              disabled={submitting || !name.trim()}
              className="px-4 py-1.5 rounded-md bg-cyan-400 hover:bg-cyan-300 disabled:opacity-40 text-slate-950 font-medium cursor-pointer"
            >
              {submitting ? tx('Creating...', '创建中...') : tx('Create Project', '创建项目')}
            </button>
          </div>
        </form>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
};
