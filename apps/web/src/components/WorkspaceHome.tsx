import { useEffect, useState } from 'react';
import { motion } from 'motion/react';
import {
  ArrowRight,
  ArrowUpRight,
  Boxes,
  ChevronRight,
  Folder,
  FolderGit2,
  Folders,
  Plus,
  Search,
  Server,
  Wallet,
} from 'lucide-react';
import { assetBytes, type Client, type Usage } from '../api/assets';
import { useI18n } from '../i18n/I18nContext';
import type { Project, WorkerRecord, WorkspaceBudgetUsage } from '../types/exorig';
import { formatUsd } from '../utils/numericInput';
import {
  EXORIG_EASE,
  EXORIG_SPRING,
  ScaleBar,
  SpotlightCard,
  STAGGER_ITEM,
} from './MotionPrimitives';
import type { ConsoleTab } from './consoleNavigation';

interface Props {
  view: 'overview' | 'projects';
  workspace: string;
  status: 'loading' | 'ready' | 'error';
  client: Client | null;
  projects: Project[];
  currentId?: string;
  running: WorkerRecord[];
  budget: WorkspaceBudgetUsage;
  onNavigate: (tab: ConsoleTab) => void;
  onOpen: (project: Project) => void;
  onNew: () => void;
}

function LibrarySummary({ client, onOpen }: { client: Client | null; onOpen: () => void }) {
  const { tx } = useI18n();
  const [data, setData] = useState<Usage | null>();
  useEffect(() => {
    if (!client) return;
    let current = true;
    client
      .asset<Usage>('usage')
      .then((res) => {
        if (current) setData(res);
      })
      .catch(() => {
        if (current) setData(null);
      });
    return () => {
      current = false;
    };
  }, [client]);
  return (
    <SpotlightCard className="exorig-command-hero overflow-hidden rounded-xl">
      <button
        type="button"
        onClick={onOpen}
        className="group relative block w-full space-y-4 p-5 text-left"
      >
        <svg
          aria-hidden="true"
          viewBox="0 0 96 78"
          className="pointer-events-none absolute right-1 top-3 w-[72px] text-cyan-300/40 transition-transform duration-300 group-hover:-translate-y-1"
        >
          {[30, 18, 6].map((y, i) => (
            <motion.path
              key={y}
              d={`M6 ${y + 20} 46 ${y} 86 ${y + 20} 46 ${y + 40}Z`}
              fill="currentColor"
              fillOpacity={0.1 + i * 0.13}
              stroke="currentColor"
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.38, delay: i * 0.07, ease: EXORIG_EASE }}
            />
          ))}
        </svg>
        <div className="relative pr-16">
          <div className="flex items-center gap-2 text-sm font-semibold text-white">
            <Boxes size={17} className="text-cyan-300" />
            {tx('Shared assets', '共享素材库')}
            <ArrowUpRight
              size={14}
              className="text-cyan-300 transition-transform group-hover:translate-x-0.5"
            />
          </div>
          <p className="mt-2 text-xs leading-5 text-slate-300">
            {tx('One library for all projects in this workspace.', '工作空间内所有项目均可访问。')}
          </p>
        </div>
        {data ? (
          <div className="space-y-2">
            <div className="flex flex-wrap items-baseline justify-between gap-1 font-mono text-xs tabular-nums text-slate-400">
              <span className="font-semibold text-cyan-200">{assetBytes(data.usage.bytes)}</span>
              <span>/ {assetBytes(data.policy.quota_bytes)}</span>
            </div>
            <ScaleBar ratio={data.usage.bytes / Math.max(1, data.policy.quota_bytes)} />
          </div>
        ) : (
          <div className="text-xs text-slate-400">
            {!client
              ? tx('Sign in to view storage', '登录后可查看存储用量')
              : data === null
                ? tx('Storage usage unavailable', '暂时无法获取存储用量')
                : tx('Loading storage usage…', '正在加载存储用量…')}
          </div>
        )}
      </button>
    </SpotlightCard>
  );
}

export function WorkspaceHome({
  view,
  workspace,
  status,
  client,
  projects,
  currentId,
  running,
  budget,
  onNavigate,
  onOpen,
  onNew,
}: Props) {
  const { tx, isZh } = useI18n();
  const overview = view === 'overview';
  const [query, setQuery] = useState('');
  const needle = query.trim().toLowerCase();
  const byId = new Map(projects.map((p) => [p.project_id, p]));
  const counts = new Map<string, number>();
  for (const w of running)
    if (w.project_id) counts.set(w.project_id, (counts.get(w.project_id) ?? 0) + 1);
  const filtered = projects.filter(
    (p) =>
      !needle ||
      [p.name, p.slug, p.description, ...p.repos.map((r) => r.alias)]
        .join(' ')
        .toLowerCase()
        .includes(needle),
  );
  const visible = overview
    ? filtered
        .sort(
          (a, b) =>
            Number(b.project_id === currentId) - Number(a.project_id === currentId) ||
            (counts.get(b.project_id) ?? 0) - (counts.get(a.project_id) ?? 0),
        )
        .slice(0, 5)
    : filtered;
  const loading = status === 'loading';
  return (
    <div className="mx-auto max-w-[1440px] space-y-5 pt-1 sm:px-2 sm:pt-2">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="mb-1 truncate text-[10px] font-semibold uppercase tracking-[.16em] text-cyan-300">
            {overview ? tx('Workspace overview', '工作空间总览') : workspace}
          </p>
          <h2
            className="truncate text-xl font-semibold tracking-tight text-white sm:text-2xl"
            title={overview ? workspace : undefined}
          >
            {overview ? workspace : tx('All projects', '全部项目')}
          </h2>
        </div>
        <motion.button
          type="button"
          whileTap={{ scale: 0.97 }}
          transition={EXORIG_SPRING}
          onClick={onNew}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-cyan-300 px-3 py-2 text-xs font-semibold text-slate-950 transition-colors hover:bg-cyan-200"
        >
          <Plus size={15} />
          {tx('New project', '新建项目')}
        </motion.button>
      </div>
      {overview && (
        <section
          aria-label={tx('Workspace usage', '工作空间用量')}
          className="exorig-panel grid grid-cols-2 divide-white/[.07] overflow-hidden rounded-xl sm:grid-cols-3 sm:divide-x"
        >
          <button
            type="button"
            onClick={() => onNavigate('projects')}
            className="group space-y-2 border-r border-white/[.07] p-4 text-left transition-colors hover:bg-white/[.03] sm:p-5"
          >
            <span className="flex items-center gap-2 text-xs text-slate-300">
              <Folders size={16} className="text-violet-300" />
              {tx('Projects', '项目')}
              <ArrowUpRight size={13} className="text-slate-500 group-hover:text-white" />
            </span>
            <span className="block text-2xl font-semibold tabular-nums text-white">
              {status === 'ready' ? projects.length : '—'}
            </span>
          </button>
          <div className="space-y-2 p-4 sm:p-5">
            <span className="flex items-center gap-2 text-xs text-slate-300">
              <Server size={16} className="text-emerald-300" />
              {tx('Active machines', '活跃云主机')}
            </span>
            <div className="text-2xl font-semibold tabular-nums text-white">
              {loading ? '—' : running.length}
              <span className="ml-2 text-sm font-normal text-slate-400">
                / {loading ? '—' : budget.max_concurrent_machines}
              </span>
            </div>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('billing')}
            className="group col-span-2 flex flex-wrap items-center justify-between gap-2 border-t border-white/[.07] p-4 text-left transition-colors hover:bg-white/[.03] sm:col-span-1 sm:block sm:space-y-2 sm:border-t-0 sm:p-5"
          >
            <span className="flex items-center gap-2 text-xs text-slate-300">
              <Wallet size={16} className="text-cyan-300" />
              {tx('Monthly spend', '本月费用')}
              <ArrowUpRight size={13} className="text-slate-500 group-hover:text-white" />
            </span>
            <span className="block text-2xl font-semibold tabular-nums text-white">
              {loading ? '—' : formatUsd(budget.spent_usd)}
              <span className="ml-2 text-sm font-normal text-slate-400">
                / {loading ? '—' : formatUsd(budget.budget_usd_monthly)}
              </span>
            </span>
          </button>
        </section>
      )}

      <div
        className={
          overview ? 'grid items-start gap-5 xl:grid-cols-[minmax(0,1.65fr)_minmax(310px,1fr)]' : ''
        }
      >
        <section className="min-w-0 space-y-3">
          {overview ? (
            <div className="flex items-center justify-between py-1">
              <h3 className="text-sm font-semibold text-white">{tx('Projects', '项目')}</h3>
              <button
                type="button"
                className="flex items-center gap-1.5 text-xs text-cyan-300 hover:text-cyan-100"
                onClick={() => onNavigate('projects')}
              >
                {tx('View all', '查看全部')}
                <ArrowRight size={14} />
              </button>
            </div>
          ) : (
            <label className="exorig-well flex items-center gap-2.5 rounded-lg px-3 py-2.5 text-sm text-slate-400 focus-within:ring-1 focus-within:ring-cyan-300">
              <Search size={16} />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={tx('Search projects and repositories', '搜索项目或仓库')}
                aria-label={tx('Search projects and repositories', '搜索项目或仓库')}
                className="min-w-0 flex-1 bg-transparent text-white outline-none placeholder:text-slate-500"
              />
              <span className="text-xs tabular-nums">
                {filtered.length} / {projects.length}
              </span>
            </label>
          )}
          {!visible.length && (
            <div
              role="status"
              className="exorig-panel rounded-xl px-4 py-10 text-center text-sm text-slate-400"
            >
              {loading
                ? tx('Loading projects…', '正在加载项目…')
                : status === 'error'
                  ? tx(
                      'Unable to load projects. Refresh to retry.',
                      '暂时无法加载项目，请刷新重试。',
                    )
                  : projects.length
                    ? tx('No projects match this search.', '没有匹配的项目。')
                    : tx(
                        'Create a project to open Studio and start your first agent.',
                        '新建项目后，即可进入工作室启动第一个智能体。',
                      )}
            </div>
          )}
          <div className={overview ? 'space-y-3' : 'grid gap-3 md:grid-cols-2 2xl:grid-cols-3'}>
            {visible.map((p, i) => {
              const current = p.project_id === currentId;
              const count = counts.get(p.project_id) ?? 0;
              return (
                <motion.div
                  key={p.project_id}
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{
                    duration: 0.25,
                    delay: Math.min(i, 5) * STAGGER_ITEM,
                    ease: EXORIG_EASE,
                  }}
                  layout="position"
                  className="min-w-0"
                >
                  <SpotlightCard className="exorig-panel exorig-panel-interactive h-full rounded-xl">
                    <button
                      type="button"
                      data-project={p.project_id}
                      onClick={() => onOpen(p)}
                      className="group relative flex h-full w-full items-start gap-3 rounded-xl p-4 text-left focus-visible:outline-violet-300 sm:p-5"
                    >
                      <span
                        className={
                          'shrink-0 rounded-lg border p-2 ' +
                          (current
                            ? 'border-violet-300/20 bg-violet-400/10 text-violet-300'
                            : 'border-white/[.08] bg-white/[.035] text-slate-400')
                        }
                      >
                        <Folder size={18} />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <h4 className="truncate text-sm font-semibold text-white" title={p.name}>
                            {p.name}
                          </h4>
                          {current && (
                            <span className="shrink-0 rounded bg-violet-400/10 px-1.5 py-0.5 text-[10px] font-medium text-violet-200">
                              {tx('Current', '当前')}
                            </span>
                          )}
                        </div>
                        <p className="mt-1 truncate text-xs leading-5 text-slate-400">
                          {p.description || p.default_agent + ' · ' + p.default_machine_preset}
                        </p>
                        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-slate-400">
                          <span className="flex items-center gap-1">
                            <FolderGit2 size={13} />
                            {isZh
                              ? p.repos.length + ' 个仓库'
                              : p.repos.length + (p.repos.length === 1 ? ' repo' : ' repos')}
                          </span>
                          {count > 0 && (
                            <span className="flex items-center gap-1.5 text-emerald-300">
                              <span className="size-1.5 rounded-full bg-emerald-400" />
                              {count} {tx('running', '台运行中')}
                            </span>
                          )}
                        </div>
                      </div>
                      <ChevronRight
                        size={16}
                        className="mt-1 shrink-0 text-slate-500 transition-transform group-hover:translate-x-0.5 group-hover:text-violet-200"
                      />
                    </button>
                  </SpotlightCard>
                </motion.div>
              );
            })}
          </div>
        </section>

        {overview && (
          <div className="grid min-w-0 items-start gap-5 md:grid-cols-2 xl:grid-cols-1">
            <LibrarySummary client={client} onOpen={() => onNavigate('assets')} />
            <section className="exorig-panel min-w-0 rounded-xl">
              <h3 className="flex items-center gap-2 px-5 pt-5 pb-2 text-sm font-semibold text-white">
                <span
                  className={
                    'size-1.5 rounded-full ' +
                    (running.length ? 'animate-pulse bg-emerald-400' : 'bg-slate-500')
                  }
                />
                {tx('Machine activity', '云主机动态')}
              </h3>
              {!running.length && (
                <p className="px-5 pt-1 pb-5 text-xs text-slate-400">
                  {loading
                    ? tx('Loading machines…', '正在加载云主机…')
                    : tx('No active machines.', '暂无运行中的云主机。')}
                </p>
              )}
              <div className="max-h-96 divide-y divide-white/[.06] overflow-y-auto">
                {running.map((w) => {
                  const project = w.project_id ? byId.get(w.project_id) : null;
                  return (
                    <button
                      type="button"
                      key={w.worker_id}
                      disabled={!project}
                      onClick={() => project && onOpen(project)}
                      className="flex w-full items-center gap-2 px-5 py-3 text-left transition-colors enabled:hover:bg-white/[.03]"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-xs font-medium text-slate-200">
                          {w.name || w.worker_id}
                        </div>
                        <div
                          className="mt-1 truncate text-[11px] text-slate-400"
                          title={w.current_task}
                        >
                          {project?.name || w.agent}
                          {w.current_task && ' · ' + w.current_task}
                        </div>
                      </div>
                      <span className="shrink-0 font-mono text-[11px] text-slate-400">
                        {formatUsd(w.gpu_paused ? 0 : w.hourly_rate_usd)}/h
                      </span>
                    </button>
                  );
                })}
              </div>
            </section>
          </div>
        )}
      </div>
    </div>
  );
}
