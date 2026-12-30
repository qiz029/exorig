import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  ArrowRight,
  Copy,
  FolderGit2,
  Languages,
  Plus,
  Search,
  Server,
  X,
} from 'lucide-react';
import { navigation, scopes, type ConsoleTab } from './consoleNavigation';
import { useI18n } from '../i18n/I18nContext';
import type { WorkerRecord } from '../types/exorig';
import { DURATION_FAST, EXORIG_EASE } from './MotionPrimitives';

export interface CommandPaletteItem {
  id: string;
  group: string;
  label: string;
  subtitle?: string;
  keywords?: string;
  icon: React.ReactNode;
  onSelect: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (next: boolean) => void;
  onNavigateTab: (tab: ConsoleTab) => void;
  projectName?: string | null;
  onOpenDocs: () => void;
  onSpawnMachine: () => void;
  onNewProject: () => void;
  onCopyCliInstall: () => void;
  workers: WorkerRecord[];
  onInspectWorker: (workerId: string) => void;
}

export const CommandPalette: React.FC<CommandPaletteProps> = ({
  open,
  onOpenChange,
  onNavigateTab,
  projectName,
  onOpenDocs,
  onSpawnMachine,
  onNewProject,
  onCopyCliInstall,
  workers,
  onInspectWorker,
}) => {
  const { isZh, toggleLocale, tx } = useI18n();
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        onOpenChange(!open);
      } else if (e.key === 'Escape' && open) {
        e.preventDefault();
        onOpenChange(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onOpenChange]);

  useEffect(() => {
    if (!open) {
      setQuery('');
      setSelectedIndex(0);
    }
  }, [open]);

  const items = useMemo<CommandPaletteItem[]>(() => {
    const quickActionsGroup = tx('Quick Actions', '快捷操作');
    const activeMachinesGroup = tx('Active Machines', '运行中机器');

    const viewItems: CommandPaletteItem[] = navigation
      .filter(({ scope }) => scope !== 'project' || projectName !== null)
      .map(({ id, scope, label, keywords, icon: Icon }) => ({
        id: 'view-' + id,
        group: tx(scopes[scope][0], scopes[scope][1]),
        label: tx(label[0], label[1]),
        subtitle: scope === 'project' && projectName ? projectName : undefined,
        keywords: [id, ...label, keywords].join(' '),
        icon: <Icon className={scope === 'project' ? 'size-4 text-violet-300' : 'size-4 text-cyan-300'} />,
        onSelect: () => id === 'docs' ? onOpenDocs() : onNavigateTab(id),
      }));

    const quickActions: CommandPaletteItem[] = [
      {
        id: 'action-spawn',
        group: quickActionsGroup,
        label: tx('Spawn Cloud Machine', '启动云主机'),
        subtitle: tx(
          'Launch a new Claude, Codex, or Antigravity machine',
          '启动一台新的 Claude、Codex 或 Antigravity 云主机',
        ),
        keywords: 'spawn launch worker machine gpu spot foreman 启动 云主机 机器 算力',
        icon: <Plus className="w-4 h-4 text-emerald-400" />,
        onSelect: onSpawnMachine,
      },
      {
        id: 'action-new-project',
        group: quickActionsGroup,
        label: tx('New Project', '新建项目'),
        subtitle: tx(
          'Create a project and mount Git repositories',
          '创建新项目并挂载 Git 仓库',
        ),
        keywords: 'new project create repo 新建 项目 创建 仓库',
        icon: <FolderGit2 className="w-4 h-4 text-cyan-400" />,
        onSelect: onNewProject,
      },
      {
        id: 'action-copy-cli',
        group: quickActionsGroup,
        label: tx('Copy CLI Install Command', '复制 CLI 安装命令'),
        subtitle: 'curl -fsSL https://exorig.dev/install.sh | sh',
        keywords: 'copy cli install curl sh terminal 复制 安装 命令',
        icon: <Copy className="w-4 h-4 text-slate-300" />,
        onSelect: onCopyCliInstall,
      },
      {
        id: 'action-toggle-language',
        group: quickActionsGroup,
        label: tx('Switch Language: 中文 (Chinese)', '切换语言：English (英文)'),
        subtitle: tx(
          'Toggle console UI between English and Simplified Chinese',
          '在英文与简体中文之间切换控制台界面',
        ),
        keywords: 'language locale chinese english en zh i18n 语言 切换 中文 英文',
        icon: <Languages className="w-4 h-4 text-cyan-400" />,
        onSelect: toggleLocale,
      },
    ];

    const workerItems: CommandPaletteItem[] = workers
      .filter((w) => w.state !== 'stopped')
      .map((w) => ({
        id: `worker-${w.worker_id}`,
        group: activeMachinesGroup,
        label: isZh ? `查看 ${w.name || w.worker_id}` : `Inspect ${w.name || w.worker_id}`,
        subtitle: `${w.agent} · ${w.spec.compute} · ${w.state}`,
        keywords: `${w.worker_id} ${w.name ?? ''} ${w.agent} ${w.spec.compute}`,
        icon: <Server className="w-4 h-4 text-emerald-400" />,
        onSelect: () => onInspectWorker(w.worker_id),
      }));

    const actions = projectName === null
      ? quickActions.filter((item) => item.id !== 'action-spawn')
      : quickActions;
    return [...viewItems, ...actions, ...workerItems];
  }, [
    isZh,
    tx,
    toggleLocale,
    workers,
    projectName,
    onNavigateTab,
    onOpenDocs,
    onSpawnMachine,
    onNewProject,
    onCopyCliInstall,
    onInspectWorker,
  ]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter((item) => {
      const hay = `${item.label} ${item.subtitle ?? ''} ${item.keywords ?? ''} ${item.group}`.toLowerCase();
      return q.split(/\s+/).every((part) => hay.includes(part));
    });
  }, [items, query]);

  const safeIdx = Math.max(0, Math.min(selectedIndex, filtered.length - 1));
  const selectedButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (open) selectedButton.current?.scrollIntoView({ block: 'nearest' });
  }, [open, safeIdx, query]);

  const runItem = (item: CommandPaletteItem) => {
    onOpenChange(false);
    item.onSelect();
  };

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          key="command-palette-backdrop"
          data-testid="command-palette-backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: DURATION_FAST, ease: EXORIG_EASE }}
          className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-start justify-center pt-[12vh] px-4"
          onClick={() => onOpenChange(false)}
        >
          <motion.div
            key="command-palette-surface"
            role="dialog"
            aria-modal="true"
            aria-label={tx('Command Palette', '命令面板')}
            data-testid="command-palette"
            initial={{ opacity: 0, scale: 0.96, y: -10 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.97, y: -8 }}
            transition={{ duration: 0.18, ease: EXORIG_EASE }}
            className="w-full max-w-xl exorig-modal rounded-lg overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-3.5 py-3 border-b border-white/[0.08] flex items-center gap-2.5">
              <Search className="w-4 h-4 text-cyan-400 shrink-0" />
              <input
                type="text"
                autoFocus
                data-testid="command-palette-input"
                aria-label={tx('Filter commands', '筛选命令')}
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setSelectedIndex(0);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setSelectedIndex((i) => Math.min(filtered.length - 1, i + 1));
                  } else if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setSelectedIndex((i) => Math.max(0, i - 1));
                  } else if (e.key === 'Enter' && filtered[safeIdx]) {
                    e.preventDefault();
                    runItem(filtered[safeIdx]);
                  }
                }}
                placeholder={tx(
                  'Jump to view, action, or machine...',
                  '跳转到视图、快捷操作或运行中机器...',
                )}
                className="min-w-0 flex-1 bg-transparent text-sm text-white placeholder:text-slate-500 focus:outline-none"
              />
              <button
                type="button"
                aria-label={tx('Close command palette', '关闭命令面板')}
                onClick={() => onOpenChange(false)}
                className="p-1 rounded text-slate-400 hover:text-white hover:bg-white/[0.06] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="max-h-[min(20rem,60dvh)] overflow-y-auto p-2 space-y-1">
              {filtered.length === 0 ? (
                <div className="py-8 text-center text-xs font-mono text-slate-500">
                  {isZh ? `未找到匹配 “${query}” 的命令` : <>No matching commands for &ldquo;{query}&rdquo;</>}
                </div>
              ) : (
                <AnimatePresence initial={false}>
                  {filtered.map((item, idx) => {
                    const active = idx === safeIdx;
                    return (
                      <motion.div
                        key={item.id}
                        layout
                        initial={{ opacity: 0, y: 4 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: -4 }}
                        transition={{ duration: DURATION_FAST, ease: EXORIG_EASE }}
                      >
                        <button
                          type="button"
                          ref={active ? selectedButton : undefined}
                          data-testid={`command-item-${item.id}`}
                          onMouseEnter={() => setSelectedIndex(idx)}
                          onClick={() => runItem(item)}
                          className={`w-full px-3 py-2 rounded-md flex items-center justify-between gap-3 text-left transition cursor-pointer ${
                            active
                              ? 'bg-cyan-400/12 border border-cyan-400/35 text-white'
                              : 'border border-transparent text-slate-300 hover:bg-white/[0.04]'
                          }`}
                        >
                          <div className="flex items-center gap-2.5 min-w-0">
                            <span className="shrink-0">{item.icon}</span>
                            <div className="min-w-0">
                              <div className="text-xs font-medium text-white truncate">
                                {item.label}
                              </div>
                              {item.subtitle && (
                                <div className="text-[11px] text-slate-400 truncate">
                                  {item.subtitle}
                                </div>
                              )}
                            </div>
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            <span className="font-mono text-[10px] uppercase text-slate-500">
                              {item.group}
                            </span>
                            <ArrowRight className="w-3 h-3 text-slate-500" />
                          </div>
                        </button>
                      </motion.div>
                    );
                  })}
                </AnimatePresence>
              )}
            </div>

            <div className="px-3.5 py-2 border-t border-white/[0.07] bg-[#0A0D13] flex items-center justify-between text-[10px] font-mono text-slate-500">
              <span>{tx('↑↓ Navigate · ↵ Select', '↑↓ 导航 · ↵ 选择')}</span>
              <span>{tx('ESC Close', 'ESC 关闭')}</span>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
};
