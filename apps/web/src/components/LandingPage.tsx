import React, { useEffect, useRef, useState } from 'react';
import { AnimatePresence, LayoutGroup, motion } from 'motion/react';
import {
  ArrowRight,
  Check,
  Copy,
  Crown,
  Download,
  Play,
  ShieldCheck,
  Terminal,
} from 'lucide-react';
import { AgentLogo, OsLogo } from './AgentLogo';
import { ExoRigWordmark } from './ExoRigLogo';
import { EXORIG_GITHUB_REPO_URL, GitHubRepoLink } from './GitHubRepoLink';
import { LanguageToggle } from './LanguageToggle';
import { useI18n } from '../i18n/I18nContext';
import {
  DURATION_FAST,
  DURATION_PANEL,
  EXORIG_EASE,
  EXORIG_PILL_SPRING,
  EXORIG_SPRING,
  STAGGER_ITEM,
  ScaleBar,
  ScrollReveal,
  SpotlightCard,
} from './MotionPrimitives';

const CLI_INSTALL_CMD = 'curl -fsSL https://exorig.dev/install.sh | sh';

type HeroScenario = 'fleet' | 'spot' | 'showcase';
type PricingMode = 'spot' | 'ondemand';
type AssetViewMode = 'pbr' | 'wireframe';

interface HeroPinSpec {
  id: string;
  role: string;
  agent: 'claude-code' | 'codex' | 'antigravity';
  os: 'linux' | 'windows';
  badge: string;
  status: string;
  callout: string;
  /** Quiet perimeter anchor coordinates in % (avoids blocking citadel subject) */
  x: number;
  y: number;
}

interface HeroScenarioSpec {
  id: HeroScenario;
  label: string;
  foremanTitle: string;
  viewportScale: number;
  pins: HeroPinSpec[];
  ticker: Array<{ id: string; time: string; tag: string; msg: string }>;
}

function buildHeroScenarios(
  tx: (en: string, zh: string) => string,
): Record<HeroScenario, HeroScenarioSpec> {
  return {
    fleet: {
      id: 'fleet',
      label: tx('Game Studio', '游戏工作室'),
      foremanTitle: tx('Cloud Foreman · Round #4', '云端工头 · 第 4 轮'),
      viewportScale: 1.0,
      pins: [
        {
          id: 'node-claude',
          role: tx('3D Worlds & Shaders', '3D 场景与着色器'),
          agent: 'claude-code',
          os: 'linux',
          badge: 'L4 · $0.32/h',
          status: tx('Baking lighting', '烘焙光照中'),
          callout: tx('GPU 0.06ms · Vulkan active', 'GPU 0.06ms · Vulkan 已启用'),
          x: 19,
          y: 26,
        },
        {
          id: 'node-codex',
          role: tx('Combat & Boss AI', '战斗与 Boss AI'),
          agent: 'codex',
          os: 'linux',
          badge: '8c · $0.14/h',
          status: tx('400 sims PASS', '400 次模拟通过'),
          callout: tx('Spot 43s heal · 77% saved', 'Spot 43 秒自愈 · 省 77%'),
          x: 50,
          y: 84,
        },
        {
          id: 'node-ag',
          role: tx('Playtest & Ship', '实机测试与发布'),
          agent: 'antigravity',
          os: 'linux',
          badge: '4c · $0.07/h',
          status: tx('60fps capture', '60fps 实机录制'),
          callout: tx('Zero-leak token · 11s fetch', '零泄露令牌 · 11 秒拉取'),
          x: 81,
          y: 26,
        },
      ],
      ticker: [
        {
          id: 'f1',
          time: '09:41',
          tag: 'GPU',
          msg: tx(
            '1080p offscreen render · 0.06ms avg frame time',
            '1080p 离屏渲染 · 平均帧时 0.06ms',
          ),
        },
        {
          id: 'f2',
          time: '09:42',
          tag: 'GIT',
          msg: tx(
            'git fetch origin -> 11s · ephemeral zero-leak token',
            'git fetch origin -> 11 秒 · 短时零泄露令牌',
          ),
        },
        {
          id: 'f3',
          time: '09:43',
          tag: 'QA',
          msg: tx(
            'Boss phase-2 balance approved · rev c4f2a91',
            'Boss 二阶段数值平衡已过审 · rev c4f2a91',
          ),
        },
      ],
    },
    spot: {
      id: 'spot',
      label: tx('Self-Healing Spot', '自愈 Spot 集群'),
      foremanTitle: tx('Fleet Supervisor · Zero-Downtime', '集群调度器 · 零停机'),
      viewportScale: 1.03,
      pins: [
        {
          id: 'node-claude',
          role: tx('GPU Node · Healed', 'GPU 节点 · 已自愈'),
          agent: 'claude-code',
          os: 'linux',
          badge: tx('43s Recovery', '43 秒恢复'),
          status: tx('EBS re-attached', 'EBS 卷已重挂'),
          callout: tx('Spot 43s heal · state intact', 'Spot 43 秒自愈 · 状态完整'),
          x: 19,
          y: 26,
        },
        {
          id: 'node-codex',
          role: tx('Gameplay · Safe', '玩法分支 · 安全'),
          agent: 'codex',
          os: 'linux',
          badge: tx('77% Cheaper', '直降 77% 成本'),
          status: tx('Snapshot #12', '快照 #12'),
          callout: tx('Committed push · branch safe', '已提交推送 · 分支无损'),
          x: 50,
          y: 84,
        },
        {
          id: 'node-ag',
          role: tx('Win Desktop · Live', 'Win 桌面 · 在线'),
          agent: 'antigravity',
          os: 'windows',
          badge: tx('60fps Stream', '60fps 串流'),
          status: tx('Playable preview', '可玩预览就绪'),
          callout: tx('GPU 0.06ms · 60fps stream', 'GPU 0.06ms · 60fps 串流'),
          x: 81,
          y: 26,
        },
      ],
      ticker: [
        {
          id: 's1',
          time: '09:44',
          tag: 'SPOT',
          msg: tx(
            'Self-healed Spot EC2 in 43s · resumed mid-sprint',
            'Spot EC2 在 43 秒内完成自愈 · 无缝续跑当前迭代',
          ),
        },
        {
          id: 's2',
          time: '09:45',
          tag: 'SNAP',
          msg: tx(
            'Workspace volume & branch pushed cleanly before stop',
            '停机前已完成工作区卷快照与分支安全推送',
          ),
        },
        {
          id: 's3',
          time: '09:46',
          tag: 'CAP',
          msg: tx(
            'Hard spend cap active · $18.40 / $50.00 round budget',
            '预算硬顶生效中 · 本轮已用 $18.40 / $50.00',
          ),
        },
      ],
    },
    showcase: {
      id: 'showcase',
      label: tx('Public Showcase', '公开作品主页'),
      foremanTitle: tx('<you>.exorig.dev · Live Storefront', '<you>.exorig.dev · 在线作品展台'),
      viewportScale: 1.015,
      pins: [
        {
          id: 'node-claude',
          role: tx('Trailers & Renders', '预告片与渲染图'),
          agent: 'claude-code',
          os: 'linux',
          badge: tx('DRAFT', '草稿'),
          status: '4K MP4 + GLB',
          callout: tx('draft_only · owner approves', '仅草稿态 · 需你审核'),
          x: 19,
          y: 26,
        },
        {
          id: 'node-codex',
          role: tx('Multi-OS Builds', '多平台客户端构建'),
          agent: 'codex',
          os: 'linux',
          badge: 'v1.4.0',
          status: 'Mac · Win · Linux',
          callout: tx('Presigned S3 · 1-click DL', 'S3 预签名 · 一键直下'),
          x: 50,
          y: 84,
        },
        {
          id: 'node-ag',
          role: tx('Devlog Publisher', '开发日志发布'),
          agent: 'antigravity',
          os: 'linux',
          badge: tx('LIVE', '已上线'),
          status: tx('Published', '已发布'),
          callout: tx('Zero-leak token · CMS live', '零泄露令牌 · CMS 已上线'),
          x: 81,
          y: 26,
        },
      ],
      ticker: [
        {
          id: 'p1',
          time: '09:47',
          tag: 'CMS',
          msg: tx(
            'Agent staged media & build in draft_only mode',
            'Agent 已在草稿模式暂存媒体与客户端构建',
          ),
        },
        {
          id: 'p2',
          time: '09:48',
          tag: 'SHIP',
          msg: tx(
            'Approved in 1 click -> live on your .exorig.dev page',
            '一键审核通过 -> 已上线至你的 .exorig.dev 主页',
          ),
        },
        {
          id: 'p3',
          time: '09:49',
          tag: 'CDN',
          msg: tx(
            'macOS, Windows & Linux client builds ready',
            'macOS、Windows 与 Linux 客户端构建已就绪',
          ),
        },
      ],
    },
  };
}

const SCENARIO_ORDER: HeroScenario[] = ['fleet', 'spot', 'showcase'];

type DepartmentVisualKind = 'bars' | 'cube' | 'spark' | 'eq' | 'pulse' | 'live';
type ComputeTierKind = 'cpu' | 'cpu-pro' | 'gpu' | 'win-gpu';

function buildStudioDepartments(tx: (en: string, zh: string) => string) {
  return [
    {
      id: 'gameplay',
      title: tx('Gameplay & AI', '玩法与 AI 系统'),
      tag: tx('Combat · AI · Netcode', '战斗 · AI · 网络同步'),
      agent: 'codex' as const,
      visual: 'bars' as DepartmentVisualKind,
    },
    {
      id: 'art',
      title: tx('3D Worlds & Rigs', '3D 场景与绑定'),
      tag: tx('Meshes · PBR · Levels', '网格 · PBR · 关卡'),
      agent: 'claude-code' as const,
      visual: 'cube' as DepartmentVisualKind,
    },
    {
      id: 'vfx',
      title: tx('Shaders & GPU', '着色器与 GPU'),
      tag: 'NVIDIA L4 · 0.06ms',
      agent: 'claude-code' as const,
      visual: 'spark' as DepartmentVisualKind,
    },
    {
      id: 'audio',
      title: tx('Sound & Music', '音效与配乐'),
      tag: tx('SFX · BGM · Mix', '音效 · BGM · 混音'),
      agent: 'antigravity' as const,
      visual: 'eq' as DepartmentVisualKind,
    },
    {
      id: 'qa',
      title: tx('Playtest QA Bot', '自动试玩 QA'),
      tag: tx('400+ Auto-Runs', '400+ 轮自动压测'),
      agent: 'antigravity' as const,
      visual: 'pulse' as DepartmentVisualKind,
    },
    {
      id: 'release',
      title: tx('Game Storefront', '游戏作品主页'),
      tag: '<you>.exorig.dev',
      agent: 'codex' as const,
      visual: 'live' as DepartmentVisualKind,
    },
  ];
}

function buildProofMetrics(tx: (en: string, zh: string) => string) {
  return [
    { id: 'multiplier', value: '1 → 6+', label: tx('Studio Multiplier', '单人产能倍增') },
    { id: 'recovery', value: '43s', label: tx('Spot Auto-Recovery', 'Spot 自动恢复') },
    { id: 'spend', value: '77%', label: tx('Lower Cloud Spend', '云端成本直降') },
    { id: 'secrets', value: '0', label: tx('Secrets on Disk', '磁盘零密钥落盘') },
  ];
}

function buildComputeTiers(tx: (en: string, zh: string) => string) {
  return [
    {
      preset: '4c8g',
      role: tx('Foreman & QA', '工头与 QA 质检'),
      spec: '4 vCPU · 8 GB RAM',
      spot: '$0.07/h',
      onDemand: '$0.18/h',
      kind: 'cpu' as ComputeTierKind,
      bars: 0.32,
      featured: false,
    },
    {
      preset: '8c16g',
      role: tx('Build & Playtest', '构建与实机测试'),
      spec: '8 vCPU · 16 GB RAM',
      spot: '$0.14/h',
      onDemand: '$0.36/h',
      kind: 'cpu-pro' as ComputeTierKind,
      bars: 0.58,
      featured: false,
    },
    {
      preset: 'gpu-4c16g',
      role: tx('3D Worlds & Shaders', '3D 场景与着色器'),
      spec: 'NVIDIA L4 · 24 GB VRAM',
      spot: '$0.32/h',
      onDemand: '$0.81/h',
      kind: 'gpu' as ComputeTierKind,
      bars: 0.84,
      featured: true,
    },
    {
      preset: 'win-gpu-8c32g',
      role: tx('Windows GPU Studio', 'Windows GPU 工作站'),
      spec: tx('Win Desktop · L4 24 GB', 'Win 桌面 · L4 24 GB'),
      spot: '—',
      onDemand: '$1.35/h',
      kind: 'win-gpu' as ComputeTierKind,
      bars: 1.0,
      featured: false,
    },
  ];
}

function resolveConsoleHref(): string {
  if (typeof window === 'undefined') return 'https://app.exorig.dev';
  const host = window.location.hostname.toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1' || host === 'app.exorig.dev') {
    return '/';
  }
  return 'https://app.exorig.dev';
}

function resolveDocsHref(): string {
  if (typeof window === 'undefined') return 'https://app.exorig.dev/docs';
  const host = window.location.hostname.toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1' || host === 'app.exorig.dev') {
    return '/docs';
  }
  return 'https://app.exorig.dev/docs';
}

const DepartmentMiniVisual: React.FC<{ kind: DepartmentVisualKind }> = ({
  kind,
}) => {
  const { tx } = useI18n();

  if (kind === 'eq') {
    return (
      <div className="flex items-end gap-1 h-6 px-1" aria-hidden="true">
        {[0, 0.2, 0.4, 0.15, 0.35].map((delay, i) => (
          <span
            key={i}
            className="w-1 h-full rounded-full bg-cyan-400/80 exorig-eq-bar"
            style={{ animationDelay: `${delay}s` }}
          />
        ))}
      </div>
    );
  }
  if (kind === 'cube') {
    return (
      <svg viewBox="0 0 32 32" className="w-7 h-7 text-cyan-300" aria-hidden="true">
        <polygon
          points="16,3 28,10 28,22 16,29 4,22 4,10"
          fill="rgba(34,211,238,0.1)"
          stroke="currentColor"
          strokeWidth="1.4"
        />
        <polyline points="4,10 16,17 28,10" fill="none" stroke="currentColor" strokeWidth="1.2" />
        <line x1="16" y1="17" x2="16" y2="29" stroke="currentColor" strokeWidth="1.2" />
      </svg>
    );
  }
  if (kind === 'spark') {
    return (
      <svg viewBox="0 0 48 24" className="w-11 h-6" aria-hidden="true">
        <polyline
          points="2,18 10,16 18,12 25,15 33,6 40,9 46,4"
          fill="none"
          stroke="#22D3EE"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <circle cx="46" cy="4" r="2.5" fill="#22D3EE" />
      </svg>
    );
  }
  if (kind === 'bars') {
    return (
      <div className="flex items-end gap-1 h-6" aria-hidden="true">
        <span className="w-1.5 h-3 rounded-sm bg-slate-500/70" />
        <span className="w-1.5 h-5 rounded-sm bg-slate-400/80" />
        <span className="w-1.5 h-4 rounded-sm bg-cyan-400/75" />
        <span className="w-1.5 h-6 rounded-sm bg-cyan-300" />
      </div>
    );
  }
  if (kind === 'pulse') {
    return (
      <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-white/[0.04] border border-white/[0.1]">
        <span className="h-1.5 w-1.5 rounded-full bg-cyan-400 exorig-pulse-ring" />
        <span className="font-mono text-xs text-slate-200">{tx('PASS', '通过')}</span>
      </div>
    );
  }
  return (
    <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-cyan-400/10 border border-cyan-400/30">
      <Play className="w-3 h-3 text-cyan-300 fill-cyan-300" />
      <span className="font-mono text-xs text-cyan-200">{tx('LIVE', '在线')}</span>
    </div>
  );
};

const HardwareDieGraphic: React.FC<{ kind: ComputeTierKind }> = ({ kind }) => {
  const isGpu = kind === 'gpu' || kind === 'win-gpu';
  return (
    <div
      aria-hidden="true"
      className={`relative h-12 w-12 rounded-lg border flex items-center justify-center shrink-0 ${
        isGpu
          ? 'bg-cyan-400/[0.08] border-cyan-400/35'
          : 'bg-white/[0.02] border-white/[0.1]'
      }`}
    >
      <svg viewBox="0 0 48 48" className="w-9 h-9">
        {isGpu ? (
          <>
            <rect
              x="7"
              y="11"
              width="34"
              height="26"
              rx="4"
              fill="rgba(34,211,238,0.1)"
              stroke="#22D3EE"
              strokeWidth="1.5"
            />
            <circle cx="18" cy="24" r="5.5" fill="none" stroke="#94A3B8" strokeWidth="1.5" />
            <circle cx="31" cy="24" r="5.5" fill="none" stroke="#22D3EE" strokeWidth="1.5" />
            <circle cx="18" cy="24" r="2" fill="#94A3B8" />
            <circle cx="31" cy="24" r="2" fill="#22D3EE" />
          </>
        ) : (
          <>
            <rect
              x="11"
              y="11"
              width="26"
              height="26"
              rx="4"
              fill="rgba(255,255,255,0.03)"
              stroke="rgba(148,163,184,0.65)"
              strokeWidth="1.4"
            />
            <rect x="17" y="17" width="5" height="5" rx="1" fill="#22D3EE" opacity="0.9" />
            <rect x="26" y="17" width="5" height="5" rx="1" fill="#94A3B8" opacity="0.7" />
            <rect x="17" y="26" width="5" height="5" rx="1" fill="#94A3B8" opacity="0.7" />
            <rect x="26" y="26" width="5" height="5" rx="1" fill="#22D3EE" opacity="0.6" />
          </>
        )}
      </svg>
    </div>
  );
};

export const LandingPage: React.FC = () => {
  const { tx } = useI18n();
  const [scenario, setScenario] = useState<HeroScenario>('fleet');
  const [focusedNodeId, setFocusedNodeId] = useState<string>('node-claude');
  const [autoCyclePaused, setAutoCyclePaused] = useState(false);
  const [cycleTick, setCycleTick] = useState(0);
  const [logCursor, setLogCursor] = useState(0);
  const [pricingMode, setPricingMode] = useState<PricingMode>('spot');
  const [assetViewMode, setAssetViewMode] = useState<AssetViewMode>('pbr');
  const [copiedCli, setCopiedCli] = useState(false);
  const stageRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.title = tx(
        'ExoRig — One-Man Army AI Game Studio',
        'ExoRig — 一人成军 AI 游戏工作室',
      );
    }
  }, [tx]);

  useEffect(() => {
    if (autoCyclePaused || typeof window === 'undefined') return;
    const id = window.setInterval(() => {
      setScenario((curr) => {
        const nextIdx = (SCENARIO_ORDER.indexOf(curr) + 1) % SCENARIO_ORDER.length;
        return SCENARIO_ORDER[nextIdx];
      });
      setCycleTick((t) => t + 1);
    }, 6500);
    return () => window.clearInterval(id);
  }, [autoCyclePaused]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const id = window.setInterval(() => {
      setLogCursor((c) => c + 1);
    }, 3600);
    return () => window.clearInterval(id);
  }, []);

  const heroScenarios = buildHeroScenarios(tx);
  const studioDepartments = buildStudioDepartments(tx);
  const proofMetrics = buildProofMetrics(tx);
  const computeTiers = buildComputeTiers(tx);

  const activeScenario = heroScenarios[scenario];
  const focusedPin =
    activeScenario.pins.find((p) => p.id === focusedNodeId) ?? activeScenario.pins[0];
  const activeLog = activeScenario.ticker[logCursor % activeScenario.ticker.length];

  const consoleHref = resolveConsoleHref();
  const docsHref = resolveDocsHref();

  const handleSelectScenario = (next: HeroScenario) => {
    setScenario(next);
    setAutoCyclePaused(true);
    setLogCursor(0);
  };

  const handleStageMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    const el = stageRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const nx = (e.clientX - rect.left) / rect.width - 0.5;
    const ny = (e.clientY - rect.top) / rect.height - 0.5;
    el.style.setProperty('--ry', `${(nx * 3.8).toFixed(2)}deg`);
    el.style.setProperty('--rx', `${(-ny * 2.6).toFixed(2)}deg`);
  };

  const handleStageMouseLeave = () => {
    const el = stageRef.current;
    if (el) {
      el.style.setProperty('--rx', '0deg');
      el.style.setProperty('--ry', '0deg');
    }
    setAutoCyclePaused(false);
  };

  const handleCopyCli = async () => {
    try {
      await navigator.clipboard?.writeText(CLI_INSTALL_CMD);
    } catch {
      // clipboard blocked
    }
    setCopiedCli(true);
    if (typeof window !== 'undefined') {
      window.setTimeout(() => setCopiedCli(false), 2000);
    }
  };

  return (
    <div
      data-testid="exorig-landing-page"
      className="min-h-screen bg-[#090B10] text-[#F4F6FA] flex flex-col overflow-x-clip"
    >
      {/* Minimal Sticky Top Navigation (Unified 8px Radius, 44px Hit Targets) */}
      <header className="sticky top-0 z-40 h-16 border-b border-white/[0.07] bg-[#090B10]/88 backdrop-blur-md">
        <div className="max-w-6xl h-full mx-auto px-5 sm:px-6 flex items-center justify-between gap-4">
          <a href="#top" className="focus:outline-none">
            <ExoRigWordmark size="sm" />
          </a>

          <nav
            aria-label={tx('Primary landing navigation', '主页导航')}
            className="hidden md:flex items-center gap-8 text-[14px] font-medium text-[#9AA6B8]"
          >
            <a href="#army" className="hover:text-[#F4F6FA] transition">
              {tx('One-Man Army', '一人军团')}
            </a>
            <a href="#features" className="hover:text-[#F4F6FA] transition">
              {tx('Pipeline', '全栈管线')}
            </a>
            <a href="#pricing" className="hover:text-[#F4F6FA] transition">
              {tx('Cloud Rigs', '云端算力')}
            </a>
            <a href={docsHref} className="hover:text-[#F4F6FA] transition">
              {tx('Docs', '文档')}
            </a>
          </nav>

          <div className="flex items-center gap-2 sm:gap-3 shrink-0">
            <LanguageToggle compact />
            <GitHubRepoLink compactLabelOnMobile />
            <a
              href={consoleHref}
              data-testid="landing-nav-console-cta"
              className="inline-flex items-center justify-center gap-1.5 min-h-[40px] px-3 sm:px-4 rounded-lg bg-[#22D3EE] hover:bg-[#38E2FB] text-[#070B12] font-semibold text-[13px] sm:text-[14px] whitespace-nowrap transition"
            >
              {tx('Open Console', '进入控制台')}
              <ArrowRight className="w-4 h-4" />
            </a>
          </div>
        </div>
      </header>

      <main id="top" className="flex-1">
        {/* SECTION 1: EDITORIAL ONE-MAN ARMY HERO + CLEAN 3D CITADEL STAGE */}
        <section className="relative overflow-hidden">
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 exorig-perspective-grid opacity-25"
          />

          <div className="relative max-w-6xl mx-auto px-5 sm:px-6 pt-16 pb-20 sm:pt-24 sm:pb-28 space-y-12 sm:space-y-14">
            {/* Asymmetrical Left-Aligned Editorial Header (Strict 2-Line H1, Zero Widows, min-w-0 Mobile Safe) */}
            <div className="grid grid-cols-1 lg:grid-cols-12 items-end gap-8 lg:gap-10">
              <div className="lg:col-span-8 min-w-0 space-y-5">
                <motion.p
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: DURATION_PANEL, delay: 0, ease: EXORIG_EASE }}
                  className="font-mono text-[13px] uppercase tracking-[0.16em] text-[#22D3EE]"
                >
                  {tx('AI Agent Game Studio', 'AI Agent 游戏工作室')}
                </motion.p>

                <motion.h1
                  initial={{ opacity: 0, y: 12 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: DURATION_PANEL, delay: STAGGER_ITEM, ease: EXORIG_EASE }}
                  className="font-display text-[36px] sm:text-[52px] lg:text-[60px] xl:text-[64px] font-bold tracking-[-0.04em] leading-[1.03] text-[#F4F6FA]"
                >
                  {tx('One Founder.', '一个人。')}
                  <br />
                  <span className="text-[#8DA0B8]">
                    {tx('An Army of AI Game Devs.', '一支 AI 游戏开发军团。')}
                  </span>
                </motion.h1>

                <motion.p
                  initial={{ opacity: 0, y: 10 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: DURATION_PANEL, delay: STAGGER_ITEM * 2, ease: EXORIG_EASE }}
                  className="text-[16px] sm:text-[18px] leading-[1.55] text-[#B8C1D1] max-w-2xl text-pretty"
                >
                  {tx(
                    'Command a 24/7 cloud studio shipping 3D worlds, art, and playable builds.',
                    '指挥一支 7×24 小时云端工作室，持续交付 3D 场景、美术资产与可玩版本。',
                  )}
                </motion.p>
              </div>

              {/* Right-Aligned Action Rail (Unified 8px Radius, >= 44px Hit Targets, min-w-0 safe) */}
              <motion.div
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: DURATION_PANEL, delay: STAGGER_ITEM * 3, ease: EXORIG_EASE }}
                className="lg:col-span-4 min-w-0 flex flex-col sm:flex-row lg:flex-col items-stretch gap-3"
              >
                <a
                  href={consoleHref}
                  data-testid="landing-hero-console-cta"
                  className="inline-flex items-center justify-center gap-2 min-h-[48px] px-6 rounded-lg bg-[#22D3EE] hover:bg-[#38E2FB] text-[#070B12] font-semibold text-[15px] transition"
                >
                  {tx('Open Console', '进入控制台')}
                  <ArrowRight className="w-4 h-4" />
                </a>

                <div
                  data-testid="landing-cli-install-bar"
                  className="min-h-[44px] rounded-lg border border-white/[0.1] bg-[#0F1219] px-3.5 py-2 flex items-center justify-between gap-2 font-mono text-[13px] text-[#CBD5E1]"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <Terminal className="w-4 h-4 text-[#22D3EE] shrink-0" />
                    <code className="truncate">{CLI_INSTALL_CMD}</code>
                  </div>
                  <button
                    type="button"
                    data-testid="landing-cli-copy-btn"
                    onClick={() => void handleCopyCli()}
                    className="inline-flex items-center justify-center gap-1 min-h-[32px] px-2.5 rounded-md bg-white/[0.06] hover:bg-white/[0.12] text-[12px] text-[#F4F6FA] shrink-0 transition cursor-pointer"
                  >
                    <AnimatePresence mode="wait" initial={false}>
                      {copiedCli ? (
                        <motion.span
                          key="copied"
                          initial={{ opacity: 0, scale: 0.85 }}
                          animate={{ opacity: 1, scale: 1 }}
                          exit={{ opacity: 0, scale: 0.85 }}
                          transition={EXORIG_PILL_SPRING}
                          className="inline-flex items-center gap-1 text-[#22D3EE]"
                        >
                          <Check className="w-3.5 h-3.5" />
                          {tx('Copied', '已复制')}
                        </motion.span>
                      ) : (
                        <motion.span
                          key="copy"
                          initial={{ opacity: 0, scale: 0.85 }}
                          animate={{ opacity: 1, scale: 1 }}
                          exit={{ opacity: 0, scale: 0.85 }}
                          transition={EXORIG_PILL_SPRING}
                          className="inline-flex items-center gap-1"
                        >
                          <Copy className="w-3.5 h-3.5 text-[#9AA6B8]" />
                          {tx('Copy', '复制')}
                        </motion.span>
                      )}
                    </AnimatePresence>
                  </button>
                </div>
              </motion.div>
            </div>

            {/* CLEAN 3D GAME STUDIO VIEWPORT (SUBJECT-AVOIDANCE PERIMETER PINS) */}
            <motion.div
              id="fleet"
              data-testid="hero-fleet-theater"
              initial={{ opacity: 0, y: 18 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: DURATION_PANEL, delay: STAGGER_ITEM * 4, ease: EXORIG_EASE }}
              onMouseEnter={() => setAutoCyclePaused(true)}
              onMouseMove={handleStageMouseMove}
              onMouseLeave={handleStageMouseLeave}
            >
              <div ref={stageRef} className="exorig-tilt-stage">
                <SpotlightCard
                  data-testid="hero-fleet-canvas"
                  className="relative rounded-xl overflow-hidden border border-white/[0.1] bg-[#0B0E15]"
                >
                  {/* Restrained Viewport Header Bar */}
                  <div className="relative z-20 px-4 sm:px-5 py-3 border-b border-white/[0.08] bg-[#0D1018] flex flex-wrap items-center justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-2 sm:gap-3 min-w-0">
                      <span className="inline-flex items-center gap-2 font-mono text-[12px] sm:text-[13px] text-[#F4F6FA]">
                        <span className="h-2 w-2 rounded-full bg-[#22D3EE] exorig-pulse-ring shrink-0" />
                        {activeScenario.foremanTitle}
                      </span>
                      <span
                        data-testid="hero-telemetry-callout"
                        className="hidden sm:inline font-mono text-[12px] text-[#9AA6B8] border-l border-white/[0.12] pl-3"
                      >
                        {focusedPin.callout}
                      </span>
                    </div>

                    <LayoutGroup id="hero-scenario-tabs">
                      <div className="flex flex-wrap sm:flex-nowrap items-center gap-1 bg-[#090B10] p-1 rounded-lg border border-white/[0.08] max-w-full">
                        {SCENARIO_ORDER.map((key) => {
                          const item = heroScenarios[key];
                          const active = scenario === key;
                          return (
                            <button
                              key={key}
                              type="button"
                              data-testid={`hero-scenario-tab-${key}`}
                              aria-pressed={active}
                              onClick={() => handleSelectScenario(key)}
                              className={`relative min-h-[36px] px-2.5 sm:px-3 rounded-md text-[12px] sm:text-[13px] font-medium transition cursor-pointer ${
                                active ? 'text-[#F4F6FA]' : 'text-[#8490A4] hover:text-[#CBD5E1]'
                              }`}
                            >
                              {active && (
                                <motion.span
                                  layoutId="hero-scenario-pill"
                                  transition={EXORIG_PILL_SPRING}
                                  aria-hidden="true"
                                  className="absolute inset-0 rounded-md bg-white/[0.08] border border-cyan-400/35"
                                />
                              )}
                              <span className="relative z-10 flex flex-col items-center gap-1">
                                <span>{item.label}</span>
                                {active && (
                                  <ScaleBar
                                    ratio={autoCyclePaused ? 1 : ((cycleTick % 3) + 1) / 3}
                                    trackClassName="h-[2px] w-full rounded-full bg-white/[0.1] overflow-hidden"
                                    barClassName="bg-[#22D3EE]"
                                  />
                                )}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </LayoutGroup>
                  </div>

                  {/* UNOBSTRUCTED 16:9 3D CITADEL VIEWPORT */}
                  <div className="relative aspect-[16/10] sm:aspect-[16/9] w-full overflow-hidden bg-[#06080D]">
                    <motion.img
                      src="/landing/hero-studio-world.webp"
                      alt={tx(
                        'ExoRig 3D Game World Viewport built live by autonomous cloud agents',
                        '由云端自主 Agent 实时构建的 ExoRig 3D 游戏世界视口',
                      )}
                      loading="eager"
                      animate={{ scale: activeScenario.viewportScale }}
                      transition={{ duration: 0.65, ease: EXORIG_EASE }}
                      className="absolute inset-0 w-full h-full object-cover select-none"
                    />

                    <div
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-0 bg-gradient-to-t from-[#090B10]/85 via-transparent to-[#090B10]/30"
                    />

                    {/* Subtle Single-Accent Scanline */}
                    <div
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-y-0 w-16 bg-gradient-to-r from-transparent via-cyan-300/10 to-transparent border-r border-cyan-300/20 exorig-scan-beam"
                    />

                    {/* Clean Single-Accent SVG Telemetry Tethers from Perimeter Beacons -> Citadel Center */}
                    <svg
                      viewBox="0 0 1000 562"
                      preserveAspectRatio="none"
                      aria-hidden="true"
                      className="hidden md:block pointer-events-none absolute inset-0 w-full h-full z-10"
                    >
                      <defs>
                        <path id="citadel-beam-0" d="M190 146 C265 180 315 225 365 268" />
                        <path id="citadel-beam-1" d="M500 468 C500 432 500 400 500 354" />
                        <path id="citadel-beam-2" d="M810 146 C735 180 680 225 635 268" />
                      </defs>
                      {activeScenario.pins.map((pin, idx) => (
                        <g key={pin.id}>
                          <use
                            href={`#citadel-beam-${idx}`}
                            fill="none"
                            stroke="#22D3EE"
                            strokeOpacity="0.22"
                            strokeWidth="1.6"
                          />
                          <use
                            href={`#citadel-beam-${idx}`}
                            fill="none"
                            stroke="#22D3EE"
                            strokeWidth="1.6"
                            className="exorig-beam-flow"
                          />
                          <circle r="3.5" fill="#22D3EE">
                            <animateMotion dur={`${2.0 + idx * 0.35}s`} repeatCount="indefinite">
                              <mpath href={`#citadel-beam-${idx}`} />
                            </animateMotion>
                          </circle>
                        </g>
                      ))}
                    </svg>

                    {/* Desktop: 3 Minimal Perimeter Agent Beacons (Citadel Subject Stays 100% Clear) */}
                    <LayoutGroup id="hero-focus-nodes">
                      {activeScenario.pins.map((pin) => {
                        const isFocused = focusedPin.id === pin.id;
                        return (
                          <button
                            key={pin.id}
                            type="button"
                            data-testid={`hero-focus-node-${pin.id}`}
                            aria-pressed={isFocused}
                            onClick={() => {
                              setFocusedNodeId(pin.id);
                              setAutoCyclePaused(true);
                            }}
                            style={{ left: `${pin.x}%`, top: `${pin.y}%` }}
                            className="hidden md:flex absolute -translate-x-1/2 -translate-y-1/2 z-20 items-center gap-3 px-3.5 py-2.5 rounded-xl bg-[#0D1018]/92 backdrop-blur-md border border-white/[0.12] hover:border-cyan-400/50 cursor-pointer transition text-left"
                          >
                            {isFocused && (
                              <motion.span
                                layoutId="hero-focused-node"
                                transition={EXORIG_SPRING}
                                aria-hidden="true"
                                className="pointer-events-none absolute -inset-px rounded-xl ring-1 ring-[#22D3EE]"
                              />
                            )}
                            <AgentLogo agent={pin.agent} size={28} />
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5">
                                <span className="font-display text-[14px] font-semibold text-[#F4F6FA] whitespace-nowrap">
                                  {pin.role}
                                </span>
                                <OsLogo os={pin.os} size={12} />
                              </div>
                              <div className="font-mono text-[12px] text-[#9AA6B8] whitespace-nowrap mt-0.5">
                                <span className="text-[#22D3EE]">{pin.badge}</span> · {pin.status}
                              </div>
                            </div>
                          </button>
                        );
                      })}
                    </LayoutGroup>
                  </div>

                  {/* Mobile Specialist Selector (>= 44px Touch Targets) */}
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 p-3 md:hidden border-t border-white/[0.08] bg-[#0D1018]">
                    {activeScenario.pins.map((pin) => {
                      const isFocused = focusedPin.id === pin.id;
                      return (
                        <button
                          key={pin.id}
                          type="button"
                          onClick={() => {
                            setFocusedNodeId(pin.id);
                            setAutoCyclePaused(true);
                          }}
                          className={`min-h-[48px] rounded-lg px-3 py-2 border flex items-center gap-2.5 text-left transition ${
                            isFocused
                              ? 'border-[#22D3EE] bg-cyan-400/10'
                              : 'border-white/[0.08] bg-white/[0.02]'
                          }`}
                        >
                          <AgentLogo agent={pin.agent} size={24} />
                          <div className="min-w-0">
                            <div className="font-display text-[13px] font-semibold text-[#F4F6FA] truncate">
                              {pin.role}
                            </div>
                            <div className="font-mono text-[12px] text-[#22D3EE] truncate">
                              {pin.badge}
                            </div>
                          </div>
                        </button>
                      );
                    })}
                  </div>

                  {/* Clean Single-Line Live Studio Ticker */}
                  <div
                    data-testid="hero-terminal-strip"
                    className="px-4 sm:px-5 py-3 border-t border-white/[0.08] bg-[#0D1018] flex items-center justify-between gap-4 font-mono text-[13px]"
                  >
                    <AnimatePresence mode="wait" initial={false}>
                      <motion.div
                        key={`${scenario}-${activeLog.id}`}
                        initial={{ opacity: 0, y: 4 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: -4 }}
                        transition={{ duration: DURATION_FAST, ease: EXORIG_EASE }}
                        className="flex items-center gap-3 min-w-0"
                      >
                        <span className="text-[#8490A4] tabular-nums shrink-0">{activeLog.time}</span>
                        <span className="px-2 py-0.5 rounded-md bg-white/[0.06] text-[12px] font-semibold text-[#22D3EE] shrink-0">
                          {activeLog.tag}
                        </span>
                        <span className="text-[#CBD5E1] truncate">{activeLog.msg}</span>
                      </motion.div>
                    </AnimatePresence>
                    <span className="hidden sm:inline text-[12px] text-[#8490A4] shrink-0">
                      {tx('$18.40 / $50 cap', '$18.40 / $50 上限')}
                    </span>
                  </div>
                </SpotlightCard>
              </div>
            </motion.div>
          </div>
        </section>

        {/* SECTION 2: ONE-MAN ARMY STUDIO ARCHITECTURE (LEFT-ALIGNED, GENEROUS BREATHING ROOM) */}
        <section
          id="army"
          data-testid="one-man-army-diagram"
          className="border-t border-white/[0.06] bg-[#0B0E14]"
        >
          <div className="max-w-6xl mx-auto px-5 sm:px-6 py-24 sm:py-28 space-y-16">
            <ScrollReveal className="max-w-2xl space-y-3">
              <p className="font-mono text-[13px] uppercase tracking-[0.16em] text-[#22D3EE]">
                {tx('One-Man Army Architecture', '一人成军架构')}
              </p>
              <h2 className="font-display text-[32px] sm:text-[44px] font-semibold tracking-[-0.03em] leading-[1.08] text-[#F4F6FA] text-balance">
                {tx('You direct. Your AI studio ships.', '你做导演，AI 工作室替你交付。')}
              </h2>
            </ScrollReveal>

            {/* Graphic 1 -> 6 Multiplier Stage */}
            <div className="grid grid-cols-1 lg:grid-cols-12 items-center gap-8">
              <ScrollReveal className="lg:col-span-3 flex flex-col items-center lg:items-start">
                <div className="relative h-44 w-44 flex items-center justify-center">
                  <span
                    aria-hidden="true"
                    className="absolute inset-0 rounded-full border border-white/[0.08]"
                  />
                  <span
                    aria-hidden="true"
                    className="absolute inset-4 rounded-full border border-cyan-400/30 exorig-radar-spin border-dashed"
                  />
                  <div className="relative z-10 h-28 w-28 rounded-full bg-[#121722] border border-cyan-400/45 flex flex-col items-center justify-center text-center">
                    <Crown className="w-5 h-5 text-[#22D3EE] mb-1.5" />
                    <span className="font-display text-[18px] font-bold text-[#F4F6FA] leading-none">
                      {tx('YOU', '你')}
                    </span>
                    <span className="font-mono text-[12px] text-[#9AA6B8] mt-1">
                      {tx('Director', '总导演')}
                    </span>
                  </div>
                </div>
              </ScrollReveal>

              {/* Aligned Single-Accent Fiber-Optic Fan */}
              <div className="hidden lg:block lg:col-span-2 -mx-6">
                <svg viewBox="0 0 180 264" className="w-full h-64 overflow-visible" aria-hidden="true">
                  <defs>
                    <path id="fan-1" d="M0 132 C72 132 96 40 180 40" />
                    <path id="fan-2" d="M0 132 C80 132 100 132 180 132" />
                    <path id="fan-3" d="M0 132 C72 132 96 224 180 224" />
                  </defs>
                  {[1, 2, 3].map((idx) => (
                    <g key={idx}>
                      <use
                        href={`#fan-${idx}`}
                        fill="none"
                        stroke="#22D3EE"
                        strokeOpacity="0.2"
                        strokeWidth="1.6"
                      />
                      <use
                        href={`#fan-${idx}`}
                        fill="none"
                        stroke="#22D3EE"
                        strokeWidth="1.6"
                        className="exorig-beam-flow"
                      />
                      <circle r="3.2" fill="#22D3EE">
                        <animateMotion dur={`${1.8 + idx * 0.3}s`} repeatCount="indefinite">
                          <mpath href={`#fan-${idx}`} />
                        </animateMotion>
                      </circle>
                    </g>
                  ))}
                </svg>
              </div>

              {/* 6 Crisp Department Pods (Readable 16px Display Titles + 13px Tags) */}
              <div className="lg:col-span-7 grid grid-cols-1 sm:grid-cols-2 gap-4">
                {studioDepartments.map((dept, idx) => (
                  <ScrollReveal key={dept.id} delay={idx * STAGGER_ITEM}>
                    <SpotlightCard className="rounded-xl border border-white/[0.08] bg-[#0F1219] px-5 py-4 flex items-center justify-between gap-3 hover:border-white/[0.16] transition">
                      <div className="flex items-center gap-3.5 min-w-0">
                        <AgentLogo agent={dept.agent} size={32} />
                        <div className="min-w-0">
                          <div className="font-display text-[16px] font-semibold text-[#F4F6FA] truncate">
                            {dept.title}
                          </div>
                          <div className="font-mono text-[12px] text-[#9AA6B8] truncate mt-0.5">
                            {dept.tag}
                          </div>
                        </div>
                      </div>
                      <DepartmentMiniVisual kind={dept.visual} />
                    </SpotlightCard>
                  </ScrollReveal>
                ))}
              </div>
            </div>

            {/* Clean Typographic Proof Strip (No Redundant Card Borders) */}
            <div
              data-testid="landing-proof-metrics"
              className="grid grid-cols-2 md:grid-cols-4 gap-8 pt-12 border-t border-white/[0.08]"
            >
              {proofMetrics.map((metric, idx) => (
                <ScrollReveal key={metric.id} delay={idx * STAGGER_ITEM}>
                  <div className="space-y-1.5">
                    <div className="font-display text-[36px] sm:text-[44px] font-bold tracking-[-0.03em] leading-none text-[#F4F6FA] tabular-nums">
                      {metric.value}
                    </div>
                    <div className="font-mono text-[13px] text-[#9AA6B8]">{metric.label}</div>
                  </div>
                </ScrollReveal>
              ))}
            </div>
          </div>
        </section>

        {/* SECTION 3: VISUAL-FIRST STUDIO PIPELINE (UNIFIED 12px RADIUS, CLEAN 24px / 15px TYPE) */}
        <section id="features" className="max-w-6xl mx-auto px-5 sm:px-6 py-24 sm:py-28 space-y-12">
          <ScrollReveal className="max-w-2xl space-y-3">
            <p className="font-mono text-[13px] uppercase tracking-[0.16em] text-[#22D3EE]">
              {tx('Studio Pipeline', '工作室管线')}
            </p>
            <h2 className="font-display text-[32px] sm:text-[44px] font-semibold tracking-[-0.03em] leading-[1.08] text-[#F4F6FA] text-balance">
              {tx('Every discipline. One cloud rig.', '全栈工种，一套云端工作室。')}
            </h2>
          </ScrollReveal>

          <div
            data-testid="landing-bento-grid"
            className="grid grid-cols-1 lg:grid-cols-12 gap-6"
          >
            {/* CARD 1 (7 cols): Interactive 3D Boss Knight Turntable (PBR <-> Wireframe) */}
            <ScrollReveal className="lg:col-span-7">
              <SpotlightCard className="group relative h-[380px] sm:h-[420px] rounded-xl overflow-hidden border border-white/[0.1] bg-[#0B0E15]">
                <img
                  src="/landing/asset-turntable.webp"
                  alt={tx(
                    '3D Boss Knight character asset on dark studio turntable',
                    '暗色工作室转盘上的 3D Boss 骑士角色资产',
                  )}
                  loading="lazy"
                  className={`absolute inset-0 w-full h-full object-cover transition duration-500 ${
                    assetViewMode === 'wireframe'
                      ? 'scale-105 brightness-75 saturate-50 contrast-125'
                      : 'group-hover:scale-[1.03]'
                  }`}
                />

                <div
                  aria-hidden="true"
                  className={`pointer-events-none absolute inset-0 exorig-wireframe-mesh transition-opacity duration-300 ${
                    assetViewMode === 'wireframe' ? 'opacity-90' : 'opacity-0'
                  }`}
                />
                {assetViewMode === 'wireframe' && (
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-y-0 w-16 bg-gradient-to-r from-transparent via-cyan-300/25 to-transparent border-r border-cyan-300/60 exorig-scan-beam"
                  />
                )}

                <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-[#090B10] via-[#090B10]/30 to-transparent" />

                {/* Top Controls (Unified 8px Radius, Clean Single Accent) */}
                <div className="absolute top-4 left-4 right-4 z-20 flex flex-wrap items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#0D1018]/90 backdrop-blur-md border border-white/[0.1] font-mono text-[12px] text-[#CBD5E1]">
                    <ShieldCheck className="w-3.5 h-3.5 text-[#22D3EE]" />
                    {tx('Zero-Leak Git & Tool Proxy', '零泄露 Git 与工具代理')}
                  </span>

                  <div className="flex items-center gap-1 bg-[#0D1018]/90 backdrop-blur-md p-1 rounded-lg border border-white/[0.12]">
                    {(['pbr', 'wireframe'] as const).map((mode) => (
                      <button
                        key={mode}
                        type="button"
                        data-testid={`asset-view-${mode}`}
                        onClick={() => setAssetViewMode(mode)}
                        className={`min-h-[32px] px-3 rounded-md font-mono text-[12px] transition cursor-pointer ${
                          assetViewMode === mode
                            ? 'bg-[#22D3EE] text-[#070B12] font-semibold'
                            : 'text-[#9AA6B8] hover:text-[#F4F6FA]'
                        }`}
                      >
                        {mode === 'pbr' ? tx('PBR Render', 'PBR 渲染') : tx('Wireframe', '线框拓扑')}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="absolute bottom-6 left-6 right-6 z-20 space-y-1.5">
                  <h3 className="font-display text-[22px] sm:text-[24px] font-semibold text-[#F4F6FA] tracking-[-0.02em]">
                    {tx('AI Asset & World Pipeline', 'AI 资产与场景管线')}
                  </h3>
                  <p className="text-[14px] sm:text-[15px] leading-[1.55] text-[#CBD5E1] text-pretty">
                    {tx(
                      '3D meshes, rigs, textures, and audio — zero API keys on worker disks.',
                      '3D 网格、绑定、贴图与音效全覆盖 — 计算节点磁盘零 API 密钥落盘。',
                    )}
                  </p>
                </div>
              </SpotlightCard>
            </ScrollReveal>

            {/* CARD 2 (5 cols): Cloud GPU Rendering */}
            <ScrollReveal delay={STAGGER_ITEM} className="lg:col-span-5">
              <SpotlightCard className="group relative h-[380px] sm:h-[420px] rounded-xl overflow-hidden border border-white/[0.1] bg-[#0B0E15]">
                <img
                  src="/landing/gpu-shader-vfx.webp"
                  alt={tx(
                    'Real-time GPU volumetric shader and particle combat scene',
                    '实时 GPU 体积着色器与粒子战斗场景',
                  )}
                  loading="lazy"
                  className="absolute inset-0 w-full h-full object-cover transition duration-500 group-hover:scale-[1.04]"
                />
                <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-[#090B10] via-[#090B10]/30 to-transparent" />

                <div className="absolute top-4 left-4 right-4 z-20 flex items-center justify-between gap-2 px-3.5 py-2 rounded-lg bg-[#0D1018]/90 backdrop-blur-md border border-white/[0.1]">
                  <span className="font-mono text-[12px] text-[#F4F6FA]">
                    NVIDIA L4 · <span className="text-[#22D3EE]">0.06ms</span>
                  </span>
                  <svg viewBox="0 0 80 20" className="w-20 h-5" aria-hidden="true">
                    <polyline
                      points="0,15 12,13 24,14 36,9 48,11 60,6 72,7 80,4"
                      fill="none"
                      stroke="#22D3EE"
                      strokeWidth="2"
                      strokeLinecap="round"
                    />
                  </svg>
                </div>

                <div className="absolute bottom-6 left-6 right-6 z-20 space-y-1.5">
                  <h3 className="font-display text-[22px] sm:text-[24px] font-semibold text-[#F4F6FA] tracking-[-0.02em]">
                    {tx('Real Cloud GPU Viewports', '真实云端 GPU 视口')}
                  </h3>
                  <p className="text-[14px] sm:text-[15px] leading-[1.55] text-[#CBD5E1] text-pretty">
                    {tx(
                      'Hardware Vulkan and CUDA rendering so agents verify every frame.',
                      '硬件级 Vulkan 与 CUDA 渲染，让 Agent 逐帧实机校验画面效果。',
                    )}
                  </p>
                </div>
              </SpotlightCard>
            </ScrollReveal>

            {/* CARD 3 (5 cols): Self-Healing Spot Fleet */}
            <ScrollReveal delay={STAGGER_ITEM * 2} className="lg:col-span-5">
              <SpotlightCard className="relative h-[360px] sm:h-[380px] rounded-xl overflow-hidden border border-white/[0.1] bg-[#0F1219] p-6 sm:p-7 flex flex-col justify-between">
                <div className="flex items-center justify-between gap-5">
                  <div className="relative h-28 w-28 flex items-center justify-center shrink-0">
                    <svg
                      viewBox="0 0 120 120"
                      className="absolute inset-0 w-full h-full exorig-radar-spin"
                      aria-hidden="true"
                    >
                      <circle
                        cx="60"
                        cy="60"
                        r="52"
                        fill="none"
                        stroke="rgba(34,211,238,0.2)"
                        strokeWidth="2"
                        strokeDasharray="10 8"
                      />
                      <path
                        d="M60 8 A52 52 0 0 1 112 60"
                        fill="none"
                        stroke="#22D3EE"
                        strokeWidth="3"
                        strokeLinecap="round"
                      />
                    </svg>
                    <div className="text-center">
                      <div className="font-display text-[28px] font-bold text-[#F4F6FA] leading-none tabular-nums">
                        43s
                      </div>
                      <div className="font-mono text-[12px] text-[#9AA6B8] mt-1">
                        {tx('Heal', '自愈')}
                      </div>
                    </div>
                  </div>

                  <div className="flex-1 space-y-4 font-mono text-[12px]">
                    <div className="space-y-1.5">
                      <div className="flex justify-between text-[#9AA6B8]">
                        <span>{tx('Sandboxes', '常规云沙箱')}</span>
                        <span>$0.62/h</span>
                      </div>
                      <ScaleBar
                        ratio={1}
                        trackClassName="h-2 w-full rounded-full bg-white/[0.07] overflow-hidden"
                        barClassName="bg-slate-600"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <div className="flex justify-between text-[#22D3EE] font-semibold">
                        <span>ExoRig Spot</span>
                        <span>$0.14/h · -77%</span>
                      </div>
                      <ScaleBar
                        ratio={0.23}
                        trackClassName="h-2 w-full rounded-full bg-white/[0.07] overflow-hidden"
                        barClassName="bg-[#22D3EE]"
                      />
                    </div>
                  </div>
                </div>

                <div className="space-y-1.5">
                  <div className="font-mono text-[12px] uppercase tracking-[0.12em] text-[#22D3EE]">
                    {tx('Cloud Foreman · 24/7 Unattended', '云端工头 · 7×24 无人值守')}
                  </div>
                  <h3 className="font-display text-[22px] sm:text-[24px] font-semibold text-[#F4F6FA] tracking-[-0.02em]">
                    {tx('Self-Healing AWS Spot Fleet', '自愈式 AWS Spot 集群')}
                  </h3>
                  <p className="text-[14px] sm:text-[15px] leading-[1.55] text-[#B8C1D1] text-pretty">
                    {tx(
                      'Auto-recovers from Spot reclamations and crashes with hard spend caps.',
                      '自动应对 Spot 回收与进程崩溃并快速恢复，全程硬顶预算护航。',
                    )}
                  </p>
                </div>
              </SpotlightCard>
            </ScrollReveal>

            {/* CARD 4 (7 cols): Instant Game Storefront */}
            <ScrollReveal delay={STAGGER_ITEM * 3} className="lg:col-span-7">
              <SpotlightCard className="group relative h-[360px] sm:h-[380px] rounded-xl overflow-hidden border border-white/[0.1] bg-[#0B0E15]">
                <img
                  src="/landing/showcase-storefront.webp"
                  alt={tx(
                    'Floating indie game album gallery on personal exorig.dev storefront',
                    '个人 exorig.dev 作品展台上的独立游戏合集展示',
                  )}
                  loading="lazy"
                  className="absolute inset-0 w-full h-full object-cover transition duration-500 group-hover:scale-[1.03]"
                />
                <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-[#090B10] via-[#090B10]/30 to-[#090B10]/55" />

                <div className="absolute top-4 left-4 right-4 z-20 flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 rounded-lg bg-[#0D1018]/90 backdrop-blur-md border border-white/[0.1]">
                  <span className="font-mono text-[12px] text-[#F4F6FA]">
                    https://&lt;you&gt;.exorig.dev
                  </span>
                  <span className="inline-flex items-center gap-1.5 font-mono text-[12px] text-[#22D3EE]">
                    <Download className="w-3.5 h-3.5" />
                    Mac · Win · Linux
                  </span>
                </div>

                <div className="absolute bottom-6 left-6 right-6 z-20 space-y-1.5">
                  <h3 className="font-display text-[22px] sm:text-[24px] font-semibold text-[#F4F6FA] tracking-[-0.02em]">
                    {tx('Instant Game Storefront', '开箱即用的游戏主页')}
                  </h3>
                  <p className="text-[14px] sm:text-[15px] leading-[1.55] text-[#CBD5E1] text-pretty">
                    {tx(
                      'Agents stage trailers, devlogs, and client builds — you approve in one click.',
                      'Agent 自动暂存预告片、开发日志与客户端构建 — 你只需一键审核上线。',
                    )}
                  </p>
                </div>
              </SpotlightCard>
            </ScrollReveal>
          </div>
        </section>

        {/* SECTION 4: VISUAL CLOUD STUDIO RIGS (CRISP 32px TABULAR RATES) */}
        <section
          id="pricing"
          className="border-t border-white/[0.06] bg-[#0B0E14]"
        >
          <div className="max-w-6xl mx-auto px-5 sm:px-6 py-24 sm:py-28 space-y-12">
            <div className="flex flex-wrap items-end justify-between gap-6">
              <div className="space-y-3">
                <p className="font-mono text-[13px] uppercase tracking-[0.16em] text-[#22D3EE]">
                  {tx('Cloud Studio Rigs', '云端工作室算力')}
                </p>
                <h2 className="font-display text-[32px] sm:text-[44px] font-semibold tracking-[-0.03em] leading-[1.08] text-[#F4F6FA] text-balance">
                  {tx('Pay per second. Cap every round.', '按秒计费，每轮硬顶预算。')}
                </h2>
              </div>

              <LayoutGroup id="landing-pricing-toggle">
                <div className="inline-flex items-center gap-1 bg-[#090B10] p-1 rounded-lg border border-white/[0.1]">
                  <button
                    type="button"
                    data-testid="pricing-mode-spot"
                    aria-pressed={pricingMode === 'spot'}
                    onClick={() => setPricingMode('spot')}
                    className={`relative min-h-[40px] px-4 rounded-md text-[13px] font-medium transition cursor-pointer ${
                      pricingMode === 'spot' ? 'text-[#070B12] font-semibold' : 'text-[#9AA6B8] hover:text-[#F4F6FA]'
                    }`}
                  >
                    {pricingMode === 'spot' && (
                      <motion.span
                        layoutId="landing-pricing-pill"
                        transition={EXORIG_PILL_SPRING}
                        aria-hidden="true"
                        className="absolute inset-0 rounded-md bg-[#22D3EE]"
                      />
                    )}
                    <span className="relative z-10">{tx('Spot (~60% off)', 'Spot 抢占式（省约 60%）')}</span>
                  </button>

                  <button
                    type="button"
                    data-testid="pricing-mode-ondemand"
                    aria-pressed={pricingMode === 'ondemand'}
                    onClick={() => setPricingMode('ondemand')}
                    className={`relative min-h-[40px] px-4 rounded-md text-[13px] font-medium transition cursor-pointer ${
                      pricingMode === 'ondemand' ? 'text-[#070B12] font-semibold' : 'text-[#9AA6B8] hover:text-[#F4F6FA]'
                    }`}
                  >
                    {pricingMode === 'ondemand' && (
                      <motion.span
                        layoutId="landing-pricing-pill"
                        transition={EXORIG_PILL_SPRING}
                        aria-hidden="true"
                        className="absolute inset-0 rounded-md bg-[#22D3EE]"
                      />
                    )}
                    <span className="relative z-10">{tx('On-Demand', '按需实例')}</span>
                  </button>
                </div>
              </LayoutGroup>
            </div>

            <div
              data-testid="landing-pricing-table"
              className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5"
            >
              {computeTiers.map((tier, idx) => {
                const activeRate =
                  pricingMode === 'spot' && tier.spot !== '—' ? tier.spot : tier.onDemand;
                const isSpotActive = pricingMode === 'spot' && tier.spot !== '—';
                return (
                  <ScrollReveal key={tier.preset} delay={idx * STAGGER_ITEM}>
                    <SpotlightCard
                      className={`h-full rounded-xl p-6 flex flex-col justify-between gap-6 border transition ${
                        tier.featured
                          ? 'bg-[#111622] border-cyan-400/45'
                          : 'bg-[#0F1219] border-white/[0.08] hover:border-white/[0.16]'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-3">
                        <HardwareDieGraphic kind={tier.kind} />
                        <span className="font-mono text-[12px] px-2.5 py-1 rounded-md bg-white/[0.05] text-[#CBD5E1]">
                          {tier.preset}
                        </span>
                      </div>

                      <div className="space-y-1">
                        <div className="font-display text-[18px] font-semibold text-[#F4F6FA]">
                          {tier.role}
                        </div>
                        <div className="font-mono text-[13px] text-[#9AA6B8]">{tier.spec}</div>
                      </div>

                      <div className="space-y-3 pt-4 border-t border-white/[0.08]">
                        <div className="flex items-baseline justify-between gap-2">
                          <span
                            data-testid={`pricing-active-rate-${tier.preset}`}
                            className={`font-display text-[32px] font-bold leading-none tabular-nums ${
                              tier.featured ? 'text-[#22D3EE]' : 'text-[#F4F6FA]'
                            }`}
                          >
                            {activeRate}
                          </span>
                          <span className="font-mono text-[12px] text-[#8490A4]">
                            {isSpotActive ? tx('Spot', 'Spot') : tx('On-Demand', '按需')}
                          </span>
                        </div>
                        <ScaleBar
                          ratio={tier.bars}
                          trackClassName="h-1.5 w-full rounded-full bg-white/[0.07] overflow-hidden"
                          barClassName={tier.featured ? 'bg-[#22D3EE]' : 'bg-slate-500'}
                        />
                      </div>
                    </SpotlightCard>
                  </ScrollReveal>
                );
              })}
            </div>
          </div>
        </section>

        {/* SECTION 5: CLEAN EDITORIAL CLOSING CTA */}
        <section className="border-t border-white/[0.06] bg-[#090B10]">
          <div className="max-w-6xl mx-auto px-5 sm:px-6 py-24 sm:py-28 flex flex-col lg:flex-row lg:items-end justify-between gap-8">
            <div className="space-y-3 max-w-2xl">
              <p className="font-mono text-[13px] uppercase tracking-[0.16em] text-[#22D3EE]">
                {tx('Start Building', '立即启程')}
              </p>
              <h2 className="font-display text-[36px] sm:text-[52px] font-bold tracking-[-0.035em] leading-[1.04] text-[#F4F6FA] text-balance">
                {tx('Build a studio-scale game — solo.', '一个人，做出工作室级游戏。')}
              </h2>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <a
                href={consoleHref}
                className="inline-flex items-center justify-center gap-2 min-h-[48px] px-6 rounded-lg bg-[#22D3EE] hover:bg-[#38E2FB] text-[#070B12] font-semibold text-[15px] transition"
              >
                {tx('Launch Your Studio', '启动你的工作室')}
                <ArrowRight className="w-4 h-4" />
              </a>
              <a
                href={EXORIG_GITHUB_REPO_URL}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center justify-center gap-2 min-h-[48px] px-6 rounded-lg border border-white/[0.14] bg-white/[0.03] hover:bg-white/[0.08] text-[#F4F6FA] font-medium text-[15px] transition"
              >
                {tx('View on GitHub', '查看 GitHub')}
              </a>
            </div>
          </div>
        </section>
      </main>

      {/* Minimal Footer */}
      <footer className="border-t border-white/[0.07] bg-[#090B10]">
        <div className="max-w-6xl mx-auto px-5 sm:px-6 py-8 flex flex-wrap items-center justify-between gap-4 text-[13px] text-[#8490A4]">
          <ExoRigWordmark size="sm" />
          <div className="flex flex-wrap items-center gap-6 font-mono text-[13px]">
            <a href={docsHref} className="hover:text-[#F4F6FA] transition">
              {tx('Docs', '文档')}
            </a>
            <a
              href={EXORIG_GITHUB_REPO_URL}
              target="_blank"
              rel="noreferrer"
              className="hover:text-[#F4F6FA] transition"
            >
              GitHub
            </a>
            <a href={consoleHref} className="hover:text-[#22D3EE] transition">
              app.exorig.dev
            </a>
          </div>
          <div className="font-mono text-[13px]">© {new Date().getFullYear()} ExoRig</div>
        </div>
      </footer>
    </div>
  );
};
