import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { motion } from 'motion/react';
import { Check, ChevronDown, Plus, Search, X } from 'lucide-react';
import { useI18n } from '../i18n/I18nContext';
import type { Project } from '../types/exorig';
import { EXORIG_EASE, EXORIG_PILL_SPRING } from './MotionPrimitives';
import { filterProjects } from './consoleNavigation';

interface Props {
  projects: Project[];
  current: Project;
  onSelect: (project: Project) => void;
  onNew: () => void;
  onBrowse: () => void;
}

const colors = [
  'text-emerald-300',
  'text-amber-300',
  'text-sky-300',
  'text-rose-300',
  'text-violet-300',
];
function ProjectMark({ id }: { id: string }) {
  const color = Array.from(id).reduce((sum, c) => sum + c.charCodeAt(0), 0) % colors.length;
  return (
    <span
      aria-hidden="true"
      className={
        'grid size-7 shrink-0 place-items-center rounded-lg bg-current/10 ' + colors[color]
      }
    >
      <svg width="19" height="19" viewBox="0 0 20 20" fill="currentColor">
        <path d="M10 1 18 5.4 10 9.8 2 5.4Z" />
        <path d="M1.5 6.5 9.4 10.9V19L1.5 14.5Z" opacity=".7" />
        <path d="M18.5 6.5 10.6 10.9V19L18.5 14.5Z" opacity=".42" />
      </svg>
    </span>
  );
}

// The native popover sits above the scrolling sidebar, including inside the mobile dialog.
function positionMenu(anchor: HTMLButtonElement, menu: HTMLDivElement) {
  const box = anchor.getBoundingClientRect();
  const view = window.visualViewport;
  const top = (view?.offsetTop ?? 0) + 10;
  const bottom = top + (view?.height ?? window.innerHeight) - 20;
  const below = bottom - box.bottom - 6;
  const above = box.top - top - 6;
  const up = below < 300 && above > below;
  const available = up ? above : below;
  const compact = available < 180;
  const group = anchor.closest('dialog')
    ? anchor.closest('section')?.getBoundingClientRect()
    : null;
  const width = Math.min(group?.width ?? 310, window.innerWidth - 20);
  const left = Math.max(10, Math.min(group?.left ?? box.left - 4, window.innerWidth - width - 10));
  Object.assign(menu.style, {
    left: left + 'px',
    width: width + 'px',
    top: compact ? top + 'px' : up ? 'auto' : box.bottom + 6 + 'px',
    bottom: !compact && up ? window.innerHeight - box.top + 6 + 'px' : 'auto',
    maxHeight: Math.min(390, compact ? bottom - top : available) + 'px',
    transformOrigin: up ? 'bottom left' : 'top left',
  });
}

export function ProjectSwitcher({ current, projects, onSelect, onNew, onBrowse }: Props) {
  const { tx, isZh } = useI18n();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [highlight, setHighlight] = useState(0);
  const results = filterProjects(projects, query);
  const index = Math.min(highlight, results.length - 1);
  const active = results[index];
  const label = tx('Switch active project', '切换当前项目');
  const searchLabel = tx('Search projects', '搜索项目');
  function close() {
    panel.current?.hidePopover();
    trigger.current?.focus({ preventScroll: true });
  }
  function select(project: Project) {
    close();
    if (project.project_id !== current.project_id) onSelect(project);
  }

  useEffect(() => {
    if (!open) return;
    const anchor = trigger.current!;
    const menu = panel.current!;
    const scroll = anchor.closest('.console-scroll');
    const align = () => positionMenu(anchor, menu);
    const dismiss = () => menu.hidePopover();
    window.addEventListener('resize', align);
    window.visualViewport?.addEventListener('resize', align);
    window.visualViewport?.addEventListener('scroll', align);
    scroll?.addEventListener('scroll', dismiss);
    return () => {
      window.removeEventListener('resize', align);
      window.visualViewport?.removeEventListener('resize', align);
      window.visualViewport?.removeEventListener('scroll', align);
      scroll?.removeEventListener('scroll', dismiss);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const options = list.current;
    const row = options?.children[index] as HTMLElement | undefined;
    if (!options || !row) return;
    if (row.offsetTop < options.scrollTop) options.scrollTop = row.offsetTop;
    else if (row.offsetTop + row.offsetHeight > options.scrollTop + options.clientHeight)
      options.scrollTop = row.offsetTop + row.offsetHeight - options.clientHeight;
  }, [open, index, query]);

  function navigate(e: KeyboardEvent<HTMLDivElement>) {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
      return;
    }
    if (e.target !== input.current && e.target !== list.current) return;
    if (!active) return;
    switch (e.key) {
      case 'ArrowDown':
        setHighlight((index + 1) % results.length);
        break;
      case 'ArrowUp':
        setHighlight((index + results.length - 1) % results.length);
        break;
      case 'Home':
        if (query) return;
        setHighlight(0);
        break;
      case 'End':
        if (query) return;
        setHighlight(results.length - 1);
        break;
      case 'Enter':
        select(active);
        break;
      default:
        return;
    }
    e.preventDefault();
  }

  return (
    <div
      onBlur={(e) => {
        // Focus can leave the trigger before the browser delivers the popover's toggle event.
        if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget))
          panel.current?.hidePopover?.();
      }}
    >
      <button
        ref={trigger}
        type="button"
        popoverTarget={id}
        aria-haspopup="dialog"
        aria-label={label}
        aria-describedby={id + '-current'}
        aria-expanded={open}
        aria-controls={id}
        title={current.name}
        data-testid="project-switcher"
        onClick={() => {
          if (!panel.current?.showPopover) onBrowse();
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            if (panel.current?.showPopover) panel.current.showPopover();
            else onBrowse();
          }
        }}
        className="group mb-1.5 flex min-h-10 w-full items-center gap-2 rounded-lg px-1.5 py-1 text-left transition-colors hover:bg-white/[.055] focus-visible:outline-violet-300 aria-expanded:bg-violet-300/10"
      >
        <motion.span
          key={current.project_id}
          initial={{ opacity: 0, y: 2 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.18, ease: EXORIG_EASE }}
          className="flex min-w-0 flex-1 items-center gap-2"
        >
          <ProjectMark id={current.project_id} />
          <span
            id={id + '-current'}
            className="line-clamp-2 break-words text-[13px] font-semibold leading-4 tracking-[-.01em] text-slate-100 [overflow-wrap:anywhere]"
          >
            {current.name}
          </span>
        </motion.span>
        <motion.span
          aria-hidden
          animate={{ rotate: open ? 180 : 0 }}
          transition={EXORIG_PILL_SPRING}
          className="shrink-0 text-slate-400 group-hover:text-white"
        >
          <ChevronDown size={15} />
        </motion.span>
      </button>
      <div
        ref={panel}
        id={id}
        role="dialog"
        aria-label={label}
        popover="auto"
        className="project-popover fixed inset-auto m-0 overflow-hidden rounded-xl border border-white/[.13] bg-[#11151e] text-slate-100"
        onBeforeToggle={(e) => {
          if (e.newState === 'open') {
            positionMenu(trigger.current!, e.currentTarget);
            setQuery('');
            setHighlight(
              Math.max(
                0,
                projects.findIndex((p) => p.project_id === current.project_id),
              ),
            );
          }
        }}
        onToggle={(e) => {
          const visible = e.newState === 'open';
          setOpen(visible);
          if (visible) {
            const target = window.matchMedia('(pointer: coarse)').matches ? list : input;
            target.current?.focus({ preventScroll: true });
          }
        }}
        onKeyDown={navigate}
      >
        <div className="flex shrink-0 items-center gap-2.5 border-b border-white/[.08] px-3.5 py-3">
          <Search size={15} className="shrink-0 text-slate-400" />
          <input
            ref={input}
            role="combobox"
            aria-label={searchLabel}
            placeholder={searchLabel}
            aria-expanded={open}
            aria-autocomplete="list"
            aria-controls={id + '-list'}
            aria-activedescendant={active ? id + '-opt-' + index : undefined}
            autoComplete="off"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setHighlight(0);
            }}
            className="min-w-0 flex-1 bg-transparent text-base leading-5 text-white outline-none placeholder:text-slate-400 sm:text-[13px]"
          />
          {query ? (
            <button
              type="button"
              aria-label={tx('Clear search', '清空搜索')}
              onClick={() => {
                setQuery('');
                setHighlight(0);
                input.current?.focus();
              }}
              className="rounded p-0.5 text-slate-400 hover:bg-white/10 hover:text-white"
            >
              <X size={14} />
            </button>
          ) : (
            <kbd className="hidden rounded border border-white/10 px-1.5 py-0.5 font-mono text-[10px] leading-3 text-slate-400 sm:block">
              Esc
            </kbd>
          )}
        </div>
        <div
          ref={list}
          id={id + '-list'}
          role="listbox"
          aria-label={tx('Projects', '项目')}
          tabIndex={-1}
          aria-activedescendant={active ? id + '-opt-' + index : undefined}
          className="relative min-h-0 overflow-y-auto overscroll-contain p-1.5 outline-none [scrollbar-width:thin]"
        >
          {results.map((project, i) => {
            const selected = project.project_id === current.project_id;
            const n = project.repos.length;
            return (
              <div
                key={project.project_id}
                role="option"
                id={id + '-opt-' + i}
                aria-selected={selected}
                onMouseDown={(e) => e.preventDefault()}
                onPointerMove={(e) => {
                  if (e.pointerType === 'mouse') setHighlight(i);
                }}
                onClick={() => select(project)}
                className={
                  'relative flex cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2.5 text-left ' +
                  (selected ? 'text-violet-100' : 'text-slate-200')
                }
              >
                {index === i && (
                  <motion.span
                    aria-hidden
                    layoutId={id + '-focus'}
                    transition={EXORIG_PILL_SPRING}
                    className={
                      'absolute inset-0 rounded-lg ' +
                      (selected ? 'bg-violet-400/[.13]' : 'bg-white/[.065]')
                    }
                  />
                )}
                <ProjectMark id={project.project_id} />
                <div className="relative min-w-0 flex-1">
                  <div
                    title={project.slug}
                    className="text-[13px] font-medium leading-[18px] [overflow-wrap:anywhere]"
                  >
                    {project.name}
                  </div>
                  <div className="mt-0.5 truncate text-[11px] leading-4 text-slate-400">
                    {isZh ? n + ' 个仓库' : n + (n === 1 ? ' repo' : ' repos')}
                    {n > 0 && ' · ' + project.repos.map((repo) => repo.alias).join(', ')}
                  </div>
                </div>
                {selected && (
                  <Check
                    size={16}
                    strokeWidth={2.25}
                    className="relative shrink-0 text-violet-300"
                  />
                )}
              </div>
            );
          })}
          {!results.length && (
            <p role="status" className="py-6 text-center text-xs text-slate-400">
              {tx('No matching projects', '没有匹配的项目')}
            </p>
          )}
        </div>
        <div className="shrink-0 border-t border-white/[.08] p-1.5">
          <button
            type="button"
            onClick={() => {
              close();
              onNew();
            }}
            className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] font-medium text-slate-300 transition-colors hover:bg-white/[.06] hover:text-white focus-visible:outline-violet-300"
          >
            <span className="grid w-7 place-items-center text-violet-300">
              <Plus size={16} />
            </span>
            {tx('New project', '新建项目')}
          </button>
        </div>
      </div>
    </div>
  );
}
