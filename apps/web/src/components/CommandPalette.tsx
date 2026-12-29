import React, { useEffect, useMemo, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  ArrowRight,
  BookOpen,
  ClipboardList,
  Copy,
  FolderGit2,
  Globe,
  Languages,
  Layers,
  Plus,
  Search,
  Server,
  Sliders,
  Sparkles,
  Wrench,
  X,
} from 'lucide-react';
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
  onNavigateTab: (
    tab: 'studio' | 'board' | 'showcase' | 'repos' | 'connectors' | 'checkpoints' | 'settings',
  ) => void;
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
    const viewsGroup = tx('Views', '视图');
    const quickActionsGroup = tx('Quick Actions', '快捷操作');
    const activeMachinesGroup = tx('Active Machines', '运行中机器');

    const viewItems: CommandPaletteItem[] = [
      {
        id: 'view-studio',
        group: viewsGroup,
        label: tx('Studio', '工作室'),
        subtitle: tx(
          'Live fleet, prompts, approvals & artifacts',
          '实时机器集群、指令、审批与产物',
        ),
        keywords: 'studio workers fleet artifacts agents 工作室 集群 产物 智能体',
        icon: <Sparkles className="w-4 h-4 text-cyan-400" />,
        onSelect: () => onNavigateTab('studio'),
      },
      {
        id: 'view-board',
        group: viewsGroup,
        label: tx('Board', '任务看板'),
        subtitle: tx('Task queue, foreman rounds & reviews', '任务队列、总控轮次与审核'),
        keywords: 'board tasks foreman review round 看板 任务 总控 审核 轮次',
        icon: <ClipboardList className="w-4 h-4 text-cyan-400" />,
        onSelect: () => onNavigateTab('board'),
      },
      {
        id: 'view-showcase',
        group: viewsGroup,
        label: tx('Showcase', '公开展示'),
        subtitle: tx(
          'Public subdomain CMS, media, builds & updates',
          '公开子域名内容管理、媒体、版本与动态',
        ),
        keywords: 'showcase public cms media releases devlog 公开展示 媒体 版本 动态',
        icon: <Globe className="w-4 h-4 text-emerald-400" />,
        onSelect: () => onNavigateTab('showcase'),
      },
      {
        id: 'view-repos',
        group: viewsGroup,
        label: tx('Repos', '代码仓库'),
        subtitle: tx(
          'GitHub installations & project repositories',
          'GitHub 应用安装与项目代码仓库',
        ),
        keywords: 'repos git github branch 代码仓库 仓库 分支',
        icon: <FolderGit2 className="w-4 h-4 text-slate-300" />,
        onSelect: () => onNavigateTab('repos'),
      },
      {
        id: 'view-connectors',
        group: viewsGroup,
        label: tx('Connectors', '工具代理'),
        subtitle: tx(
          'Zero-leak external tool proxies & API vaults',
          '零泄露外部工具代理与 API 密钥库',
        ),
        keywords: 'connectors tools proxy secrets api 工具代理 连接器 密钥',
        icon: <Wrench className="w-4 h-4 text-slate-300" />,
        onSelect: () => onNavigateTab('connectors'),
      },
      {
        id: 'view-checkpoints',
        group: viewsGroup,
        label: tx('Checkpoints', '检查点'),
        subtitle: tx('Snapshots & git PR exports', '状态快照与 Git PR 导出'),
        keywords: 'checkpoints snapshots git pr export 检查点 快照 导出',
        icon: <Layers className="w-4 h-4 text-slate-300" />,
        onSelect: () => onNavigateTab('checkpoints'),
      },
      {
        id: 'view-settings',
        group: viewsGroup,
        label: tx('Settings', '设置'),
        subtitle: tx(
          'Budget cap, AI accounts & workspace invites',
          '预算上限、AI 账号与工作空间邀请',
        ),
        keywords: 'settings billing budget credentials invites 设置 预算 账单 账号 邀请',
        icon: <Sliders className="w-4 h-4 text-slate-300" />,
        onSelect: () => onNavigateTab('settings'),
      },
      {
        id: 'view-docs',
        group: viewsGroup,
        label: tx('Docs', '文档'),
        subtitle: tx(
          'CLI installation, MCP guide & command reference',
          'CLI 安装、MCP 指南与命令参考',
        ),
        keywords: 'docs cli install mcp help 文档 帮助 指南',
        icon: <BookOpen className="w-4 h-4 text-cyan-400" />,
        onSelect: onOpenDocs,
      },
    ];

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

    return [...viewItems, ...quickActions, ...workerItems];
  }, [
    isZh,
    tx,
    toggleLocale,
    workers,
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

  const safeIdx = Math.min(selectedIndex, Math.max(0, filtered.length - 1));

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
                className="flex-1 bg-transparent text-sm text-white placeholder:text-slate-500 focus:outline-none"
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

            <div className="max-h-80 overflow-y-auto p-2 space-y-1">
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
