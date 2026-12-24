import React, { useMemo, useState } from 'react';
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

  if (!open) return null;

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
      setError(err instanceof Error ? err.message : 'Failed to create project');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto">
      <div className="w-full max-w-2xl rounded-2xl border border-slate-700 bg-[#0e121b] shadow-2xl overflow-hidden my-8">
        <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between bg-[#111622]">
          <div className="flex items-center gap-2.5">
            <div className="h-8 w-8 rounded-lg bg-cyan-500/15 border border-cyan-500/30 flex items-center justify-center text-cyan-400">
              <FolderPlus className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-semibold text-white">New Project</h3>
              <p className="text-xs text-slate-400">
                Group mounted repositories, coordinator activity, and checkpoints — no machines are provisioned until you launch an agent
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="text-slate-400 hover:text-white cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="p-5 space-y-4 text-xs">
          {error && (
            <div className="rounded-lg border border-rose-500/35 bg-rose-500/10 p-3 text-rose-200">{error}</div>
          )}

          <label className="block space-y-1.5">
            <span className="text-slate-300 font-medium">Project Name</span>
            <input
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Core Platform"
              className="w-full px-3 py-2 rounded-lg bg-[#090b10] border border-slate-700 text-slate-100 focus:outline-none focus:border-cyan-500"
            />
          </label>

          <label className="block space-y-1.5">
            <span className="text-slate-300 font-medium">Description (optional)</span>
            <input
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Short summary of what agents work on in this project"
              className="w-full px-3 py-2 rounded-lg bg-[#090b10] border border-slate-700 text-slate-100 focus:outline-none focus:border-cyan-500"
            />
          </label>

          {/* Mounted Git Repositories */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-slate-300 font-medium">
                <GitBranch className="w-3.5 h-3.5 text-cyan-400" />
                <span>Mounted Git Repositories</span>
                {repos.length > 0 && (
                  <span className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-slate-800 text-cyan-300 border border-slate-700">
                    {repos.length} selected
                  </span>
                )}
              </div>
              <button
                type="button"
                onClick={addCustomRepoRow}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-cyan-300 font-medium transition cursor-pointer"
              >
                <Plus className="w-3 h-3" />
                Add Custom URL
              </button>
            </div>

            {githubRepos.length > 0 && (
              <div className="rounded-lg border border-cyan-500/25 bg-[#0a0d14] p-3 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-medium text-cyan-200">
                    Click repositories to mount or unmount
                  </span>
                  <div className="relative w-48">
                    <Search className="w-3 h-3 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
                    <input
                      value={repoSearch}
                      onChange={(e) => setRepoSearch(e.target.value)}
                      placeholder="Filter repos..."
                      className="w-full pl-7 pr-2 py-1 rounded bg-[#090b10] border border-slate-700 text-[11px] text-slate-200 focus:outline-none focus:border-cyan-500"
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
                        className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border text-[11px] font-mono transition cursor-pointer ${
                          isSelected
                            ? 'border-cyan-400 bg-cyan-500/20 text-cyan-100'
                            : 'border-slate-700 bg-slate-900 hover:border-cyan-400 hover:text-cyan-200 text-slate-200'
                        }`}
                      >
                        {isSelected ? (
                          <Check className="w-2.5 h-2.5 text-cyan-300" />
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
              <div className="rounded-lg border border-dashed border-slate-800 bg-[#090b10]/70 px-3.5 py-4 text-center text-[11px] text-slate-500">
                {githubRepos.length > 0
                  ? 'No repositories mounted yet. Select one or more repositories above, or click "+ Add Custom URL".'
                  : 'No repositories mounted yet. Click "+ Add Custom URL" now or attach repositories later.'}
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
                      className="rounded-lg border border-slate-800 bg-[#090b10] p-3 space-y-2"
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
                            className="flex-1 px-2.5 py-1.5 rounded bg-[#0e121b] border border-slate-700 font-mono text-slate-100 focus:outline-none focus:border-cyan-500"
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
                          className="inline-flex items-center gap-1 px-2 py-1 rounded border border-slate-800 bg-[#0e121b] hover:border-slate-600 text-[11px] text-slate-400 hover:text-slate-200 transition cursor-pointer shrink-0"
                        >
                          Advanced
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
                          aria-label={`Remove ${effectiveAlias}`}
                          title="Remove repository"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>

                      {r.showAdvanced && (
                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-2 border-t border-slate-800/70">
                          <label className="space-y-1">
                            <span className="text-[10px] uppercase tracking-wider text-slate-500">Branch</span>
                            <input
                              value={r.default_branch}
                              onChange={(e) => updateRepo(r.id, { default_branch: e.target.value })}
                              placeholder="main"
                              className="w-full px-2.5 py-1.5 rounded bg-[#0e121b] border border-slate-700 font-mono text-slate-200"
                            />
                          </label>

                          <label className="space-y-1">
                            <span className="text-[10px] uppercase tracking-wider text-slate-500">Mount Path</span>
                            <div className="flex items-center px-2.5 py-1.5 rounded bg-[#0e121b] border border-slate-700 font-mono text-slate-400">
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
                            <span className="text-[10px] uppercase tracking-wider text-slate-500">Sync Strategy</span>
                            <select
                              value={r.large_file_policy}
                              onChange={(e) =>
                                updateRepo(r.id, { large_file_policy: e.target.value as LargeFilePolicy })
                              }
                              className="w-full px-2.5 py-1.5 rounded bg-[#0e121b] border border-slate-700 font-mono text-slate-200"
                            >
                              <option value="inline">inline (standard)</option>
                              <option value="git-lfs">git-lfs</option>
                              <option value="manifest-pointer">external (large binaries)</option>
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

          <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-800/80">
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 py-2 rounded-lg border border-slate-700 text-slate-300 hover:bg-slate-800 cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting || !name.trim()}
              className="px-4 py-2 rounded-lg bg-cyan-500 hover:bg-cyan-400 disabled:opacity-40 text-slate-950 font-semibold cursor-pointer"
            >
              {submitting ? 'Creating...' : 'Create Project'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
