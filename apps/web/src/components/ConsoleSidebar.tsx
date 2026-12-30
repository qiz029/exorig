import { useEffect, useRef, useState, type ReactNode } from 'react';
import { LayoutGroup, motion } from 'motion/react';
import { Plus, ChevronDown, X, LogOut, Folder, ChevronsUpDown } from 'lucide-react';
import { useI18n } from '../i18n/I18nContext';
import { navigation, scopes, type Scope, type ConsoleTab } from './consoleNavigation';
import { EXORIG_PILL_SPRING, ScaleBar } from './MotionPrimitives';
import { ExoRigWordmark } from './ExoRigLogo';
import { LanguageToggle } from './LanguageToggle';
import { formatUsd } from '../utils/numericInput';
import type { Project, WorkspaceBudgetUsage } from '../types/exorig';

interface Props {
  active: ConsoleTab;
  workspace: string;
  projects: Project[];
  projectStatus: 'loading' | 'ready' | 'error';
  project: Project | null;
  badges: Partial<Record<ConsoleTab, number>>;
  user: { name: string; email: string; tenant_id: string };
  budget: WorkspaceBudgetUsage;
  running: number;
  burn: number;
  demo: boolean;
  mobileOpen: boolean;
  switchTenant: (id: string) => void;
  selectProject: (p: Project) => void;
  onNew: () => void;
  onNavigate: (tab: ConsoleTab) => void;
  onDocs: () => void;
  onClose: () => void;
  logout: () => void;
}

function MobileDrawer({
  open,
  onClose,
  children,
}: {
  open: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const { tx } = useI18n();
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    if (!open) {
      dialog.close();
      return;
    }
    dialog.showModal();
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = previous;
    };
  }, [open]);
  return (
    <dialog
      id="console-drawer"
      aria-label={tx('Navigation', '导航菜单')}
      ref={ref}
      onClose={(event) => {
        if (!event.currentTarget.open) onClose();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="console-drawer fixed inset-0 m-0 h-dvh max-h-none w-screen max-w-none bg-transparent p-0 text-slate-100 backdrop:bg-black/60 backdrop:backdrop-blur-sm"
    >
      {children}
    </dialog>
  );
}

export function ConsoleSidebar(p: Props) {
  const { tx } = useI18n();
  // Use one navigation tree so focus, keyboard controls and the active indicator stay in sync.
  const [desktop, setDesktop] = useState(
    () => globalThis.matchMedia?.('(min-width: 64rem)').matches ?? true,
  );
  const scrollArea = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const media = window.matchMedia?.('(min-width: 64rem)');
    if (!media) return;
    const onChange = () => setDesktop(media.matches);
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);
  useEffect(() => {
    if (desktop && p.mobileOpen) p.onClose();
  }, [desktop, p.mobileOpen, p.onClose]);
  useEffect(() => {
    if (!desktop && !p.mobileOpen) return;
    const selected = scrollArea.current?.querySelector('[aria-current="page"]');
    selected?.scrollIntoView?.({ block: 'nearest' });
  }, [desktop, p.active, p.mobileOpen]);

  const pct = Math.min(100, (p.budget.spent_usd / Math.max(1, p.budget.budget_usd_monthly)) * 100);
  const go = (tab: ConsoleTab) => {
    p.onClose();
    p.onNavigate(tab);
  };
  const add = () => {
    p.onClose();
    p.onNew();
  };
  function section(scope: Scope) {
    const project = scope === 'project';
    return (
      <section
        key={scope}
        aria-label={tx(scopes[scope][0], scopes[scope][1])}
        data-scope={scope}
        className={
          project ? 'rounded-xl border border-violet-300/15 bg-violet-400/[0.035] p-2' : 'px-1'
        }
      >
        <div
          className={
            'console-section-title mb-1.5 flex h-5 items-center justify-between px-2 text-[10px] font-semibold uppercase tracking-[.15em] ' +
            (project ? 'text-violet-300' : 'text-slate-400')
          }
        >
          {tx(scopes[scope][0], scopes[scope][1])}
          {project && p.project && (
            <button
              type="button"
              aria-label={tx('New project', '新建项目')}
              title={tx('New project', '新建项目')}
              onClick={add}
              className="rounded p-1 hover:bg-violet-300/15"
            >
              <Plus size={15} />
            </button>
          )}
        </div>
        {project &&
          (p.project ? (
            <div className="relative mb-1.5">
              <Folder
                size={15}
                className="pointer-events-none absolute top-3 left-2.5 text-violet-300"
              />
              <select
                aria-label={tx('Switch active project', '切换当前项目')}
                value={p.project.project_id}
                title={p.project.name}
                onChange={(e) => {
                  const next = p.projects.find((x) => x.project_id === e.target.value);
                  if (next) p.selectProject(next);
                }}
                className="h-10 w-full cursor-pointer appearance-none truncate rounded-lg border border-violet-300/20 bg-[#171725] pr-7 pl-8 text-[13px] font-semibold text-white transition hover:border-violet-300/50 focus-visible:outline-violet-300"
              >
                {p.projects.map((x) => (
                  <option key={x.project_id} value={x.project_id}>
                    {x.name}
                  </option>
                ))}
              </select>
              <ChevronDown
                size={14}
                className="pointer-events-none absolute top-3.5 right-2 text-violet-200"
              />
            </div>
          ) : p.projectStatus === 'loading' ? (
            <div role="status" className="animate-pulse px-2 py-2 text-xs text-slate-400">
              {tx('Loading projects…', '正在加载项目…')}
            </div>
          ) : (
            <button
              onClick={add}
              className="w-full rounded-lg border border-dashed border-violet-300/30 py-2 text-xs text-violet-200"
            >
              {p.projectStatus === 'error'
                ? tx('New project', '新建项目')
                : tx('Create first project', '创建第一个项目')}
            </button>
          ))}
        {(!project || p.project) && (
          <div className={project ? 'ml-4 border-l border-violet-300/20 pl-2' : 'space-y-0.5'}>
            {navigation
              .filter((item) => item.scope === scope)
              .map(({ id, label, icon: Icon }) => {
                const active = p.active === id;
                const count = id === 'docs' ? undefined : p.badges[id];
                return (
                  <button
                    key={id}
                    type="button"
                    data-tab={id}
                    aria-current={active ? 'page' : undefined}
                    onClick={() => {
                      if (id === 'docs') {
                        p.onClose();
                        p.onDocs();
                      } else go(id);
                    }}
                    className={
                      'relative flex h-[34px] w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-[13px] font-medium transition-colors focus-visible:outline-cyan-300 ' +
                      (active
                        ? 'text-white'
                        : 'text-slate-400 hover:bg-white/[.045] hover:text-white')
                    }
                  >
                    {active && (
                      <motion.span
                        aria-hidden
                        layoutId="console-nav-active-pill"
                        transition={EXORIG_PILL_SPRING}
                        className={
                          'absolute inset-0 rounded-lg border ' +
                          (project
                            ? 'border-violet-300/20 bg-violet-400/15'
                            : 'border-cyan-300/15 bg-cyan-400/10')
                        }
                      />
                    )}
                    <Icon
                      size={16}
                      strokeWidth={1.8}
                      className={
                        'relative shrink-0 ' +
                        (active ? (project ? 'text-violet-300' : 'text-cyan-300') : '')
                      }
                    />
                    <span className="relative truncate">{tx(label[0], label[1])}</span>
                    {!!count && (
                      <span
                        className={
                          'relative ml-auto rounded px-1.5 py-0.5 font-mono text-[10px] ' +
                          (id === 'studio'
                            ? 'bg-amber-400/15 text-amber-300'
                            : 'bg-white/[.06] text-slate-300')
                        }
                      >
                        {count}
                      </span>
                    )}
                  </button>
                );
              })}
          </div>
        )}
      </section>
    );
  }
  const content = (
    <div className="flex h-full min-h-0 flex-col bg-[#0a0d13]">
      <div className="console-brand flex items-center justify-between gap-2 border-b border-white/[.065] px-4 py-3.5">
        <button
          onClick={() => go('overview')}
          className="flex min-w-0 text-left"
          title={p.workspace}
        >
          <ExoRigWordmark size="sm" subtitle={p.workspace} className="max-w-full" />
        </button>
        {!desktop && (
          <div className="shrink-0 whitespace-nowrap sm:hidden">
            <LanguageToggle compact />
          </div>
        )}
        {!desktop && (
          <button
            onClick={p.onClose}
            aria-label={tx('Close menu', '关闭菜单')}
            className="shrink-0 p-2"
          >
            <X size={17} />
          </button>
        )}
      </div>
      <div
        ref={scrollArea}
        className="console-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain px-2.5 py-3 [scrollbar-width:thin]"
      >
        {p.demo && (
          <div className="relative mb-3">
            <select
              aria-label={tx('Switch sandbox workspace', '切换沙箱工作空间')}
              value={p.user.tenant_id}
              onChange={(e) => p.switchTenant(e.target.value)}
              className="w-full appearance-none rounded-md border border-amber-300/20 bg-[#19160e] px-2 py-1.5 text-xs text-amber-200"
            >
              <option value="tenant-alpha">Demo · Alpha</option>
              <option value="tenant-beta">Demo · Beta</option>
            </select>
            <ChevronsUpDown
              size={12}
              className="pointer-events-none absolute top-2 right-2 text-amber-200"
            />
          </div>
        )}
        <LayoutGroup id="console-sidebar-nav">
          <nav aria-label={tx('Workspace sections', '工作区导航')} className="flex flex-col gap-4">
            {section('workspace')}
            {section('project')}
            {section('account')}
          </nav>
        </LayoutGroup>
      </div>
      <div className="console-account flex flex-col gap-2 border-t border-white/[.07] p-3">
        <button
          onClick={() => go('billing')}
          data-testid="sidebar-fleet-budget-pill"
          className="console-budget exorig-well w-full space-y-1.5 rounded-lg px-2.5 py-2 text-left font-mono text-[11px] tabular-nums hover:border-cyan-300/25"
        >
          <div className="flex justify-between">
            <span className="flex items-center gap-2">
              <span
                className={
                  'h-1.5 w-1.5 rounded-full ' +
                  (p.running ? 'animate-pulse bg-emerald-400' : 'bg-slate-500')
                }
              />
              {p.running} {tx('running', '台运行中')}
            </span>
            <span className="text-cyan-300">${p.burn.toFixed(2)}/h</span>
          </div>
          <ScaleBar
            ratio={pct / 100}
            trackClassName="h-1 rounded-full overflow-hidden bg-white/10"
            barClassName={
              pct >= 100
                ? 'bg-rose-400'
                : pct >= 80
                  ? 'bg-amber-400'
                  : 'bg-gradient-to-r from-cyan-400 to-emerald-400'
            }
          />
          <div className="flex justify-between text-slate-400">
            <span>
              {formatUsd(p.budget.spent_usd)} / ${p.budget.budget_usd_monthly}
            </span>
            <span>{pct.toFixed()}%</span>
          </div>
        </button>
        <div className="flex items-center gap-2 px-1">
          <button onClick={() => go('settings')} className="min-w-0 flex-1 text-left">
            <div className="truncate text-xs font-medium">{p.user.name}</div>
            <div className="truncate text-[11px] text-slate-400">{p.user.email}</div>
          </button>
          <button
            type="button"
            onClick={p.logout}
            title={tx('Sign out', '退出登录')}
            aria-label={tx('Sign out', '退出登录')}
            className="p-2 text-slate-400 hover:text-rose-300"
          >
            <LogOut size={15} />
          </button>
        </div>
      </div>
    </div>
  );
  return desktop ? (
    <aside
      data-testid="console-sidebar"
      className="console-sidebar sticky top-0 h-dvh w-[244px] shrink-0 border-r border-white/[.07]"
    >
      {content}
    </aside>
  ) : (
    <MobileDrawer open={p.mobileOpen} onClose={p.onClose}>
      <div className="h-full w-[min(320px,90vw)]">{content}</div>
    </MobileDrawer>
  );
}
