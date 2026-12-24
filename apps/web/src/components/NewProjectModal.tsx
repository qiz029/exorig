import React, { useMemo, useState } from 'react';
import { FolderPlus, GitBranch, Lock, Plus, Search, Trash2, X } from 'lucide-react';
import type {
  AddRepoInput,
  AgentType,
  CreateProjectInput,
  GitHubAccessibleRepo,
  LargeFilePolicy,
  MachinePreset,
} from '../types/exorig';

interface NewProjectModalProps {
  open: boolean;
  githubRepos: GitHubAccessibleRepo[];
  onClose: () => void;
  onCreate: (input: CreateProjectInput) => Promise<void>;
}

const PRESETS: Array<{ id: MachinePreset; title: string; subtitle: string; price: string }> = [
  { id: 'code-cpu', title: 'Code CPU', subtitle: 'Linux · 4 vCPU · Headless', price: '~$0.18/h' },
  { id: 'gpu-render', title: 'GPU Render', subtitle: 'Linux · L4 GPU · Headless', price: '~$0.98/h' },
  { id: 'desktop-gpu', title: 'Desktop GPU', subtitle: 'Windows · L4 GPU · Remote Desktop', price: '~$1.35/h' },
];

export const NewProjectModal: React.FC<NewProjectModalProps> = ({
  open,
  githubRepos,
  onClose,
  onCreate,
}) => {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [preset, setPreset] = useState<MachinePreset>('code-cpu');
  const [agent, setAgent] = useState<AgentType>('claude-code');
  const [repoSearch, setRepoSearch] = useState('');
  const [repos, setRepos] = useState<AddRepoInput[]>([
    { alias: 'app', git_url: '', default_branch: 'main', mount_path: 'app', large_file_policy: 'inline' },
  ]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const filteredGitHubRepos = useMemo(() => {
    const q = repoSearch.trim().toLowerCase();
    if (!q) return githubRepos;
    return githubRepos.filter((r) => r.full_name.toLowerCase().includes(q));
  }, [githubRepos, repoSearch]);

  const handlePickGitHubRepo = (ghRepo: GitHubAccessibleRepo) => {
    setRepos((prev) => {
      const nextEntry: AddRepoInput = {
        alias: ghRepo.name,
        git_url: ghRepo.clone_url,
        default_branch: ghRepo.default_branch || 'main',
        mount_path: ghRepo.name,
        large_file_policy: 'inline',
      };
      // Replace first empty row if present, else append if not already selected
      if (prev.some((r) => r.git_url === ghRepo.clone_url)) {
        return prev;
      }
      if (prev.length === 1 && !prev[0].git_url.trim()) {
        return [nextEntry];
      }
      return [...prev, nextEntry];
    });
  };

  if (!open) return null;

  const updateRepo = (index: number, patch: Partial<AddRepoInput>) => {
    setRepos((prev) => prev.map((r, i) => (i === index ? { ...r, ...patch } : r)));
  };

  const addRepoRow = () => {
    setRepos((prev) => [
      ...prev,
      {
        alias: `repo-${prev.length + 1}`,
        git_url: '',
        default_branch: 'main',
        mount_path: `repo-${prev.length + 1}`,
        large_file_policy: 'manifest-pointer',
      },
    ]);
  };

  const removeRepoRow = (index: number) => {
    setRepos((prev) => prev.filter((_, i) => i !== index));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setSubmitting(true);
    setError(null);
    try {
      const cleanedRepos = repos
        .filter((r) => r.git_url.trim() !== '')
        .map((r) => ({
          alias: r.alias.trim() || 'repo',
          git_url: r.git_url.trim(),
          default_branch: r.default_branch.trim() || 'main',
          mount_path: r.mount_path.trim().replace(/^\/+/, '') || r.alias.trim() || 'repo',
          large_file_policy: r.large_file_policy,
        }));
      await onCreate({
        name: name.trim(),
        description: description.trim() || undefined,
        default_machine_preset: preset,
        default_agent: agent,
        repos: cleanedRepos,
      });
      setName('');
      setDescription('');
      setRepos([
        { alias: 'app', git_url: '', default_branch: 'main', mount_path: 'app', large_file_policy: 'inline' },
      ]);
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
                Each project has its own coordinator stream, mounted Git repositories, agents &amp; checkpoints
              </p>
            </div>
          </div>
          <button type="button" onClick={onClose} className="text-slate-400 hover:text-white cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="p-5 space-y-5 text-xs">
          {error && (
            <div className="rounded-lg border border-rose-500/35 bg-rose-500/10 p-3 text-rose-200">{error}</div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
            <label className="space-y-1.5">
              <span className="text-slate-300 font-medium">Project Name</span>
              <input
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Studio Pipeline"
                className="w-full px-3 py-2 rounded-lg bg-[#090b10] border border-slate-700 text-slate-100 focus:outline-none focus:border-cyan-500"
              />
            </label>

            <label className="space-y-1.5">
              <span className="text-slate-300 font-medium">Default Agent</span>
              <select
                value={agent}
                onChange={(e) => setAgent(e.target.value as AgentType)}
                className="w-full px-3 py-2 rounded-lg bg-[#090b10] border border-slate-700 text-slate-100 font-mono focus:outline-none focus:border-cyan-500"
              >
                <option value="claude-code">Claude Code</option>
                <option value="codex">Codex</option>
                <option value="antigravity">Antigravity</option>
              </select>
            </label>
          </div>

          <label className="block space-y-1.5">
            <span className="text-slate-300 font-medium">Description (optional)</span>
            <input
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Short summary of what agents work on in this project"
              className="w-full px-3 py-2 rounded-lg bg-[#090b10] border border-slate-700 text-slate-100 focus:outline-none focus:border-cyan-500"
            />
          </label>

          {/* Default Machine Preset */}
          <div className="space-y-2">
            <span className="text-slate-300 font-medium block">Default Cloud Machine Preset</span>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              {PRESETS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => setPreset(p.id)}
                  className={`p-3 rounded-xl border text-left transition cursor-pointer ${
                    preset === p.id
                      ? 'bg-cyan-500/15 border-cyan-400 text-white'
                      : 'bg-[#090b10] border-slate-800 text-slate-300 hover:border-slate-600'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-xs">{p.title}</span>
                    <span className="font-mono text-[11px] text-cyan-300">{p.price}</span>
                  </div>
                  <div className="text-[11px] text-slate-400 mt-1">{p.subtitle}</div>
                </button>
              ))}
            </div>
          </div>

          {/* Mounted Git Repositories (1..N) */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-slate-300 font-medium">
                <GitBranch className="w-3.5 h-3.5 text-cyan-400" />
                Mounted Git Repositories (optional, add 1..N)
              </div>
              <button
                type="button"
                onClick={addRepoRow}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-cyan-300 font-medium transition cursor-pointer"
              >
                <Plus className="w-3 h-3" />
                Add Repo
              </button>
            </div>

            {githubRepos.length > 0 && (
              <div className="rounded-lg border border-cyan-500/25 bg-[#0a0d14] p-3 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-medium text-cyan-200">
                    Pick from your connected GitHub repositories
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
                <div className="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto">
                  {filteredGitHubRepos.map((gh) => (
                    <button
                      key={gh.id}
                      type="button"
                      onClick={() => handlePickGitHubRepo(gh)}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-slate-700 bg-slate-900 hover:border-cyan-400 hover:text-cyan-200 text-[11px] font-mono text-slate-200 transition cursor-pointer"
                    >
                      {gh.private && <Lock className="w-2.5 h-2.5 text-amber-300" />}
                      <span>{gh.full_name}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="space-y-2.5 max-h-56 overflow-y-auto pr-1">
              {repos.map((r, idx) => (
                <div
                  key={idx}
                  className="rounded-lg border border-slate-800 bg-[#090b10] p-3 space-y-2.5"
                >
                  <div className="grid grid-cols-12 gap-2">
                    <input
                      value={r.alias}
                      onChange={(e) => updateRepo(idx, { alias: e.target.value, mount_path: e.target.value })}
                      placeholder="alias"
                      className="col-span-3 px-2.5 py-1.5 rounded bg-[#0e121b] border border-slate-700 font-mono text-slate-100"
                    />
                    <input
                      value={r.git_url}
                      onChange={(e) => updateRepo(idx, { git_url: e.target.value })}
                      placeholder="https://github.com/org/repo.git"
                      className="col-span-8 px-2.5 py-1.5 rounded bg-[#0e121b] border border-slate-700 font-mono text-slate-100"
                    />
                    <button
                      type="button"
                      onClick={() => removeRepoRow(idx)}
                      disabled={repos.length <= 1}
                      className="col-span-1 flex items-center justify-center text-slate-500 hover:text-rose-400 disabled:opacity-30 cursor-pointer"
                      title="Remove repository"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>

                  <div className="grid grid-cols-3 gap-2">
                    <input
                      value={r.default_branch}
                      onChange={(e) => updateRepo(idx, { default_branch: e.target.value })}
                      placeholder="main"
                      className="px-2.5 py-1.5 rounded bg-[#0e121b] border border-slate-700 font-mono text-slate-300"
                    />
                    <div className="flex items-center px-2.5 py-1.5 rounded bg-[#0e121b] border border-slate-700 font-mono text-slate-400">
                      <span className="text-slate-500 mr-0.5">/workspace/</span>
                      <input
                        value={r.mount_path}
                        onChange={(e) => updateRepo(idx, { mount_path: e.target.value })}
                        className="bg-transparent text-slate-100 w-full focus:outline-none"
                      />
                    </div>
                    <select
                      value={r.large_file_policy}
                      onChange={(e) =>
                        updateRepo(idx, { large_file_policy: e.target.value as LargeFilePolicy })
                      }
                      className="px-2.5 py-1.5 rounded bg-[#0e121b] border border-slate-700 font-mono text-slate-200"
                    >
                      <option value="inline">inline (small files)</option>
                      <option value="git-lfs">git-lfs</option>
                      <option value="manifest-pointer">manifest-pointer (large binaries)</option>
                    </select>
                  </div>
                </div>
              ))}
            </div>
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
