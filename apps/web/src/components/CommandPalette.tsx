import React, { useEffect, useMemo, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  ArrowRight,
  BookOpen,
  ClipboardList,
  Copy,
  FolderGit2,
  Globe,
  Layers,
  Plus,
  Search,
  Server,
  Sliders,
  Sparkles,
  Wrench,
  X,
} from 'lucide-react';
import type { WorkerRecord } from '../types/exorig';
import { DURATION_FAST, EXORIG_EASE } from './MotionPrimitives';

export interface CommandPaletteItem {
  id: string;
  group: 'Views' | 'Quick Actions' | 'Active Machines';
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
    const viewItems: CommandPaletteItem[] = [
      {
        id: 'view-studio',
        group: 'Views',
        label: 'Studio',
        subtitle: 'Live fleet, prompts, approvals & artifacts',
        keywords: 'studio workers fleet artifacts agents',
        icon: <Sparkles className="w-4 h-4 text-cyan-400" />,
        onSelect: () => onNavigateTab('studio'),
      },
      {
        id: 'view-board',
        group: 'Views',
        label: 'Board',
        subtitle: 'Task queue, foreman rounds & reviews',
        keywords: 'board tasks foreman review round',
        icon: <ClipboardList className="w-4 h-4 text-cyan-400" />,
        onSelect: () => onNavigateTab('board'),
      },
      {
        id: 'view-showcase',
        group: 'Views',
        label: 'Showcase',
        subtitle: 'Public subdomain CMS, media, builds & updates',
        keywords: 'showcase public cms media releases devlog',
        icon: <Globe className="w-4 h-4 text-emerald-400" />,
        onSelect: () => onNavigateTab('showcase'),
      },
      {
        id: 'view-repos',
        group: 'Views',
        label: 'Repos',
        subtitle: 'GitHub installations & project repositories',
        keywords: 'repos git github branch',
        icon: <FolderGit2 className="w-4 h-4 text-slate-300" />,
        onSelect: () => onNavigateTab('repos'),
      },
      {
        id: 'view-connectors',
        group: 'Views',
        label: 'Connectors',
        subtitle: 'Zero-leak external tool proxies & API vaults',
        keywords: 'connectors tools proxy secrets api',
        icon: <Wrench className="w-4 h-4 text-slate-300" />,
        onSelect: () => onNavigateTab('connectors'),
      },
      {
        id: 'view-checkpoints',
        group: 'Views',
        label: 'Checkpoints',
        subtitle: 'Snapshots & git PR exports',
        keywords: 'checkpoints snapshots git pr export',
        icon: <Layers className="w-4 h-4 text-slate-300" />,
        onSelect: () => onNavigateTab('checkpoints'),
      },
      {
        id: 'view-settings',
        group: 'Views',
        label: 'Settings',
        subtitle: 'Budget cap, AI accounts & workspace invites',
        keywords: 'settings billing budget credentials invites',
        icon: <Sliders className="w-4 h-4 text-slate-300" />,
        onSelect: () => onNavigateTab('settings'),
      },
      {
        id: 'view-docs',
        group: 'Views',
        label: 'Docs',
        subtitle: 'CLI installation, MCP guide & command reference',
        keywords: 'docs cli install mcp help',
        icon: <BookOpen className="w-4 h-4 text-cyan-400" />,
        onSelect: onOpenDocs,
      },
    ];

    const quickActions: CommandPaletteItem[] = [
      {
        id: 'action-spawn',
        group: 'Quick Actions',
        label: 'Spawn Cloud Machine',
        subtitle: 'Launch a new Claude, Codex, or Antigravity machine',
        keywords: 'spawn launch worker machine gpu spot foreman',
        icon: <Plus className="w-4 h-4 text-emerald-400" />,
        onSelect: onSpawnMachine,
      },
      {
        id: 'action-new-project',
        group: 'Quick Actions',
        label: 'New Project',
        subtitle: 'Create a project and mount Git repositories',
        keywords: 'new project create repo',
        icon: <FolderGit2 className="w-4 h-4 text-cyan-400" />,
        onSelect: onNewProject,
      },
      {
        id: 'action-copy-cli',
        group: 'Quick Actions',
        label: 'Copy CLI Install Command',
        subtitle: 'curl -fsSL https://exorig.dev/install.sh | sh',
        keywords: 'copy cli install curl sh terminal',
        icon: <Copy className="w-4 h-4 text-slate-300" />,
        onSelect: onCopyCliInstall,
      },
    ];

    const workerItems: CommandPaletteItem[] = workers
      .filter((w) => w.state !== 'stopped')
      .map((w) => ({
        id: `worker-${w.worker_id}`,
        group: 'Active Machines' as const,
        label: `Inspect ${w.name || w.worker_id}`,
        subtitle: `${w.agent} · ${w.spec.compute} · ${w.state}`,
        keywords: `${w.worker_id} ${w.name ?? ''} ${w.agent} ${w.spec.compute}`,
        icon: <Server className="w-4 h-4 text-emerald-400" />,
        onSelect: () => onInspectWorker(w.worker_id),
      }));

    return [...viewItems, ...quickActions, ...workerItems];
  }, [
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
            aria-label="Command Palette"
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
                aria-label="Filter commands"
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
                placeholder="Jump to view, action, or machine..."
                className="flex-1 bg-transparent text-sm text-white placeholder:text-slate-500 focus:outline-none"
              />
              <button
                type="button"
                aria-label="Close command palette"
                onClick={() => onOpenChange(false)}
                className="p-1 rounded text-slate-400 hover:text-white hover:bg-white/[0.06] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="max-h-80 overflow-y-auto p-2 space-y-1">
              {filtered.length === 0 ? (
                <div className="py-8 text-center text-xs font-mono text-slate-500">
                  No matching commands for &ldquo;{query}&rdquo;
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
              <span>↑↓ Navigate · ↵ Select</span>
              <span>ESC Close</span>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
};
