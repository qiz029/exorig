import React, { useEffect, useRef, useState } from 'react';
import { AnimatePresence, LayoutGroup, motion } from 'motion/react';
import {
  ArrowRight,
  Check,
  Copy,
  Cpu,
  Crown,
  Download,
  Gamepad2,
  Layers,
  Monitor,
  Play,
  ShieldCheck,
  Sparkles,
  Terminal,
  Zap,
} from 'lucide-react';
import { AgentLogo, OsLogo } from './AgentLogo';
import { ExoRigWordmark } from './ExoRigLogo';
import { GitHubRepoLink } from './GitHubRepoLink';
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
  /** Viewport anchor coordinates in % (desktop overlay onto 3D citadel) */
  x: number;
  y: number;
  beamColor: string;
}

interface HeroScenarioSpec {
  id: HeroScenario;
  label: string;
  foremanTitle: string;
  foremanMetric: string;
  viewportScale: number;
  tintClass: string;
  pins: HeroPinSpec[];
  ticker: Array<{ id: string; time: string; tag: string; msg: string; tone: 'cyan' | 'emerald' | 'amber' }>;
}

const HERO_SCENARIOS: Record<HeroScenario, HeroScenarioSpec> = {
  fleet: {
    id: 'fleet',
    label: 'Game Studio',
    foremanTitle: 'Cloud Foreman',
    foremanMetric: '4 Specialists · $18.40 / $50',
    viewportScale: 1.0,
    tintClass: 'from-cyan-500/12 via-transparent to-emerald-500/12',
    pins: [
      {
        id: 'node-claude',
        role: '3D Worlds & Shaders',
        agent: 'claude-code',
        os: 'linux',
        badge: 'L4 GPU · $0.32/h',
        status: 'Baking lighting',
        callout: 'GPU 0.06ms · Vulkan active',
        x: 22,
        y: 46,
        beamColor: '#22D3EE',
      },
      {
        id: 'node-codex',
        role: 'Combat & Boss AI',
        agent: 'codex',
        os: 'linux',
        badge: '8c Spot · $0.14/h',
        status: '400 sims PASS',
        callout: 'Spot 43s heal · 77% saved',
        x: 50,
        y: 76,
        beamColor: '#34D399',
      },
      {
        id: 'node-ag',
        role: 'Playtest & Ship',
        agent: 'antigravity',
        os: 'linux',
        badge: '4c Spot · $0.07/h',
        status: 'Capturing 60fps',
        callout: 'Zero-leak token · 11s fetch',
        x: 75,
        y: 48,
        beamColor: '#818CF8',
      },
    ],
    ticker: [
      { id: 'f1', time: '09:41', tag: 'GPU', msg: '1080p offscreen frame rendered · 0.06ms · zero regressions', tone: 'cyan' },
      { id: 'f2', time: '09:42', tag: 'GIT', msg: 'git fetch origin -> 11s (ephemeral zero-leak token)', tone: 'emerald' },
      { id: 'f3', time: '09:43', tag: 'QA', msg: 'Boss phase-2 balance approved · rev c4f2a91 merged', tone: 'emerald' },
    ],
  },
  spot: {
    id: 'spot',
    label: 'Self-Healing Spot',
    foremanTitle: 'Zero-Downtime Supervisor',
    foremanMetric: 'Auto-Healed 43s · 0 Work Lost',
    viewportScale: 1.04,
    tintClass: 'from-emerald-500/16 via-transparent to-cyan-500/10',
    pins: [
      {
        id: 'node-claude',
        role: 'GPU Node · Healed',
        agent: 'claude-code',
        os: 'linux',
        badge: '43s Recovery',
        status: 'EBS re-attached',
        callout: 'Spot 43s heal · state intact',
        x: 22,
        y: 46,
        beamColor: '#34D399',
      },
      {
        id: 'node-codex',
        role: 'Gameplay · Safe',
        agent: 'codex',
        os: 'linux',
        badge: '77% Cheaper',
        status: 'Snapshot #12',
        callout: 'Committed push · branch safe',
        x: 50,
        y: 76,
        beamColor: '#22D3EE',
      },
      {
        id: 'node-ag',
        role: 'Win Desktop · Live',
        agent: 'antigravity',
        os: 'windows',
        badge: '60fps Stream',
        status: 'Playable preview',
        callout: 'GPU 0.06ms · 60fps stream',
        x: 75,
        y: 48,
        beamColor: '#818CF8',
      },
    ],
    ticker: [
      { id: 's1', time: '09:44', tag: 'SPOT', msg: 'Self-healed Spot EC2 in 43s · session resumed mid-sprint', tone: 'emerald' },
      { id: 's2', time: '09:45', tag: 'SNAP', msg: 'Workspace volume + branch pushed cleanly before stop', tone: 'cyan' },
      { id: 's3', time: '09:46', tag: 'CAP', msg: 'Hard spend cap active · $18.40 / $50.00 round budget', tone: 'amber' },
    ],
  },
  showcase: {
    id: 'showcase',
    label: 'Public Showcase',
    foremanTitle: '<you>.exorig.dev',
    foremanMetric: 'Trailers · Builds · Devlogs',
    viewportScale: 1.02,
    tintClass: 'from-amber-400/12 via-transparent to-cyan-500/14',
    pins: [
      {
        id: 'node-claude',
        role: 'Trailer & Renders',
        agent: 'claude-code',
        os: 'linux',
        badge: 'DRAFT',
        status: '4K MP4 + GLB',
        callout: 'draft_only · owner approves',
        x: 22,
        y: 46,
        beamColor: '#F59E0B',
      },
      {
        id: 'node-codex',
        role: 'Multi-OS Builds',
        agent: 'codex',
        os: 'linux',
        badge: 'v1.4.0',
        status: 'Mac · Win · Linux',
        callout: 'Presigned S3 · 1-click DL',
        x: 50,
        y: 76,
        beamColor: '#34D399',
      },
      {
        id: 'node-ag',
        role: 'Devlog Publisher',
        agent: 'antigravity',
        os: 'linux',
        badge: 'LIVE',
        status: 'Published',
        callout: 'Zero-leak token · CMS live',
        x: 75,
        y: 48,
        beamColor: '#22D3EE',
      },
    ],
    ticker: [
      { id: 'p1', time: '09:47', tag: 'CMS', msg: 'Agent staged media & client build in draft_only mode', tone: 'amber' },
      { id: 'p2', time: '09:48', tag: 'SHIP', msg: 'Owner clicked Approve -> live on your .exorig.dev studio', tone: 'emerald' },
      { id: 'p3', time: '09:49', tag: 'CDN', msg: 'macOS, Windows & Linux client builds ready to download', tone: 'cyan' },
    ],
  },
};

const SCENARIO_ORDER: HeroScenario[] = ['fleet', 'spot', 'showcase'];

const STUDIO_DEPARTMENTS = [
  {
    id: 'gameplay',
    title: 'Gameplay & AI',
    tag: 'Combat · Netcode',
    agent: 'codex' as const,
    visual: 'bars' as const,
    accent: 'text-emerald-300 border-emerald-400/25',
  },
  {
    id: 'art',
    title: '3D Worlds & Rigs',
    tag: 'Mesh · PBR · Levels',
    agent: 'claude-code' as const,
    visual: 'cube' as const,
    accent: 'text-cyan-300 border-cyan-400/25',
  },
  {
    id: 'vfx',
    title: 'Shaders & GPU',
    tag: 'NVIDIA L4 · 0.06ms',
    agent: 'claude-code' as const,
    visual: 'spark' as const,
    accent: 'text-sky-300 border-sky-400/25',
  },
  {
    id: 'audio',
    title: 'Sound & Music',
    tag: 'SFX · BGM · Mix',
    agent: 'antigravity' as const,
    visual: 'eq' as const,
    accent: 'text-amber-300 border-amber-400/25',
  },
  {
    id: 'qa',
    title: 'Playtest QA Bot',
    tag: '400+ Auto-Runs',
    agent: 'antigravity' as const,
    visual: 'pulse' as const,
    accent: 'text-violet-300 border-violet-400/25',
  },
  {
    id: 'release',
    title: 'Game Storefront',
    tag: '<you>.exorig.dev',
    agent: 'codex' as const,
    visual: 'live' as const,
    accent: 'text-emerald-300 border-emerald-400/25',
  },
];

const PROOF_METRICS = [
  { value: '1 → 6+', label: 'One-Man Army Multiplier', tone: 'text-cyan-300' },
  { value: '43s', label: 'Spot Auto-Recovery', tone: 'text-emerald-300' },
  { value: '77%', label: 'Lower Cloud Cost', tone: 'text-emerald-300' },
  { value: '0', label: 'Secrets on Worker Disk', tone: 'text-cyan-300' },
];

const COMPUTE_TIERS = [
  {
    preset: '4c8g',
    role: 'Foreman & QA',
    spec: '4 vCPU · 8 GB',
    spot: '$0.07/h',
    onDemand: '$0.18/h',
    kind: 'cpu' as const,
    bars: 0.32,
  },
  {
    preset: '8c16g',
    role: 'Build & Playtest',
    spec: '8 vCPU · 16 GB',
    spot: '$0.14/h',
    onDemand: '$0.36/h',
    kind: 'cpu-pro' as const,
    bars: 0.58,
  },
  {
    preset: 'gpu-4c16g',
    role: '3D Worlds & Shaders',
    spec: 'NVIDIA L4 · 24 GB VRAM',
    spot: '$0.32/h',
    onDemand: '$0.81/h',
    kind: 'gpu' as const,
    bars: 0.84,
    featured: true,
  },
  {
    preset: 'win-gpu-8c32g',
    role: 'Windows GPU Studio',
    spec: 'Win Desktop · L4 24 GB',
    spot: '—',
    onDemand: '$1.35/h',
    kind: 'win-gpu' as const,
    bars: 1.0,
  },
];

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

const DepartmentMiniVisual: React.FC<{ kind: (typeof STUDIO_DEPARTMENTS)[number]['visual'] }> = ({
  kind,
}) => {
  if (kind === 'eq') {
    return (
      <div className="flex items-end gap-0.5 h-6 px-1" aria-hidden="true">
        {[0, 0.2, 0.4, 0.15, 0.35].map((delay, i) => (
          <span
            key={i}
            className="w-1 h-full rounded-full bg-gradient-to-t from-amber-400 to-cyan-300 exorig-eq-bar"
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
          fill="rgba(34,211,238,0.12)"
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
        <circle cx="46" cy="4" r="2.5" fill="#34D399" />
      </svg>
    );
  }
  if (kind === 'bars') {
    return (
      <div className="flex items-end gap-1 h-6" aria-hidden="true">
        <span className="w-1.5 h-3 rounded-sm bg-emerald-400/50" />
        <span className="w-1.5 h-5 rounded-sm bg-emerald-400/75" />
        <span className="w-1.5 h-4 rounded-sm bg-cyan-400/80" />
        <span className="w-1.5 h-6 rounded-sm bg-emerald-300" />
      </div>
    );
  }
  if (kind === 'pulse') {
    return (
      <div className="flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-violet-500/15 border border-violet-400/35">
        <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 exorig-pulse-ring" />
        <span className="font-mono text-[9px] text-violet-200">PASS</span>
      </div>
    );
  }
  return (
    <div className="flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-400/35">
      <Play className="w-2.5 h-2.5 text-emerald-300 fill-emerald-300" />
      <span className="font-mono text-[9px] text-emerald-200">LIVE</span>
    </div>
  );
};

const HardwareDieGraphic: React.FC<{ kind: (typeof COMPUTE_TIERS)[number]['kind'] }> = ({ kind }) => {
  const isGpu = kind === 'gpu' || kind === 'win-gpu';
  return (
    <div
      aria-hidden="true"
      className={`relative h-14 w-14 rounded-lg border flex items-center justify-center overflow-hidden shrink-0 ${
        isGpu
          ? 'bg-gradient-to-br from-cyan-500/15 via-[#0B121D] to-emerald-500/15 border-cyan-400/35'
          : 'bg-[#0B0F17] border-white/[0.1]'
      }`}
    >
      <svg viewBox="0 0 48 48" className="w-10 h-10">
        {isGpu ? (
          <>
            <rect
              x="7"
              y="11"
              width="34"
              height="26"
              rx="4"
              fill="rgba(34,211,238,0.12)"
              stroke="#22D3EE"
              strokeWidth="1.5"
            />
            <circle cx="18" cy="24" r="6" fill="none" stroke="#34D399" strokeWidth="1.5" />
            <circle cx="31" cy="24" r="6" fill="none" stroke="#22D3EE" strokeWidth="1.5" />
            <circle cx="18" cy="24" r="2" fill="#34D399" />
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
              fill="rgba(255,255,255,0.04)"
              stroke="rgba(148,163,184,0.65)"
              strokeWidth="1.4"
            />
            <rect x="17" y="17" width="5" height="5" rx="1" fill="#22D3EE" opacity="0.85" />
            <rect x="26" y="17" width="5" height="5" rx="1" fill="#34D399" opacity="0.85" />
            <rect x="17" y="26" width="5" height="5" rx="1" fill="#34D399" opacity="0.6" />
            <rect x="26" y="26" width="5" height="5" rx="1" fill="#22D3EE" opacity="0.6" />
          </>
        )}
      </svg>
      {kind === 'win-gpu' && (
        <span className="absolute bottom-1 right-1 px-1 rounded bg-sky-500/25 border border-sky-400/40 font-mono text-[8px] text-sky-200">
          WIN
        </span>
      )}
    </div>
  );
};

export const LandingPage: React.FC = () => {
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
      document.title = 'ExoRig — One-Man Army AI Game Studio';
    }
  }, []);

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

  const activeScenario = HERO_SCENARIOS[scenario];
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
    el.style.setProperty('--ry', `${(nx * 4.5).toFixed(2)}deg`);
    el.style.setProperty('--rx', `${(-ny * 3.2).toFixed(2)}deg`);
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
      className="min-h-screen bg-[#07090D] text-slate-100 flex flex-col overflow-x-clip"
    >
      {/* Sticky Minimal Frosted Navbar */}
      <header className="sticky top-0 z-40 h-14 border-b border-white/[0.07] bg-[#07090D]/80 backdrop-blur-md">
        <div className="max-w-6xl h-full mx-auto px-5 flex items-center justify-between gap-4">
          <a href="#top" className="focus:outline-none">
            <ExoRigWordmark size="sm" />
          </a>

          <nav
            aria-label="Primary landing navigation"
            className="hidden md:flex items-center gap-7 text-xs font-medium text-slate-400"
          >
            <a href="#army" className="hover:text-white transition">
              One-Man Army
            </a>
            <a href="#features" className="hover:text-white transition">
              Pipeline
            </a>
            <a href="#pricing" className="hover:text-white transition">
              Cloud Rigs
            </a>
            <a href={docsHref} className="hover:text-white transition">
              Docs
            </a>
          </nav>

          <div className="flex items-center gap-2.5">
            <GitHubRepoLink compactLabelOnMobile />
            <a
              href={consoleHref}
              data-testid="landing-nav-console-cta"
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-md bg-cyan-400 hover:bg-cyan-300 text-slate-950 font-semibold text-xs transition"
            >
              Open Console
              <ArrowRight className="w-3.5 h-3.5" />
            </a>
          </div>
        </div>
      </header>

      <main id="top" className="flex-1">
        {/* SECTION 1: CINEMATIC ONE-MAN ARMY AI GAME STUDIO HERO */}
        <section className="relative exorig-dot-canvas border-b border-white/[0.06] overflow-hidden">
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 exorig-perspective-grid opacity-60"
          />
          <div
            aria-hidden="true"
            className="pointer-events-none absolute -top-28 left-[12%] h-80 w-80 rounded-full bg-cyan-400/[0.11] blur-3xl exorig-orb-float"
          />
          <div
            aria-hidden="true"
            className="pointer-events-none absolute top-24 right-[8%] h-96 w-96 rounded-full bg-emerald-400/[0.09] blur-3xl exorig-orb-float-delayed"
          />

          <div className="relative max-w-6xl mx-auto px-5 pt-12 pb-16 sm:pt-16 sm:pb-20 space-y-10">
            {/* Ultra-Punchy Headline (70% less prose, 100% One-Man Army identity) */}
            <div className="max-w-4xl mx-auto text-center space-y-5">
              <motion.div
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: DURATION_PANEL, delay: 0, ease: EXORIG_EASE }}
                className="inline-flex items-center gap-2 px-3 py-1 rounded-full border border-cyan-400/30 bg-cyan-400/[0.08] text-[11px] font-mono uppercase tracking-[0.14em] text-cyan-200"
              >
                <Gamepad2 className="w-3.5 h-3.5 text-cyan-300" />
                AI Agent Game Studio
              </motion.div>

              <motion.h1
                initial={{ opacity: 0, y: 14 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: DURATION_PANEL, delay: STAGGER_ITEM, ease: EXORIG_EASE }}
                className="text-4xl sm:text-6xl lg:text-[66px] font-semibold tracking-[-0.035em] text-white leading-[1.03]"
              >
                One Founder.
                <br />
                <span className="exorig-shimmer-text">An Army of AI Game Devs.</span>
              </motion.h1>

              <motion.p
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: DURATION_PANEL, delay: STAGGER_ITEM * 2, ease: EXORIG_EASE }}
                className="text-sm sm:text-lg text-slate-400 max-w-xl mx-auto"
              >
                Command a 24/7 cloud studio building 3D worlds, art, shaders &amp; playable builds.
              </motion.p>

              {/* Compact Primary CTA + Inline CLI Pill */}
              <motion.div
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: DURATION_PANEL, delay: STAGGER_ITEM * 3, ease: EXORIG_EASE }}
                className="flex flex-wrap items-center justify-center gap-3 pt-1"
              >
                <a
                  href={consoleHref}
                  data-testid="landing-hero-console-cta"
                  className="inline-flex items-center gap-2 px-6 py-2.5 rounded-md bg-cyan-400 hover:bg-cyan-300 text-slate-950 font-semibold text-sm shadow-[0_0_32px_rgba(34,211,238,0.28)] transition"
                >
                  Open Console
                  <ArrowRight className="w-4 h-4" />
                </a>

                <div
                  data-testid="landing-cli-install-bar"
                  className="exorig-panel rounded-md px-3 py-2 flex items-center gap-2.5 font-mono text-xs text-slate-200 max-w-full"
                >
                  <Terminal className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
                  <code className="truncate max-w-[230px] sm:max-w-[300px]">{CLI_INSTALL_CMD}</code>
                  <button
                    type="button"
                    data-testid="landing-cli-copy-btn"
                    onClick={() => void handleCopyCli()}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-white/[0.06] hover:bg-white/[0.12] border border-white/[0.1] text-[11px] text-slate-200 shrink-0 transition cursor-pointer"
                  >
                    <AnimatePresence mode="wait" initial={false}>
                      {copiedCli ? (
                        <motion.span
                          key="copied"
                          initial={{ opacity: 0, scale: 0.85 }}
                          animate={{ opacity: 1, scale: 1 }}
                          exit={{ opacity: 0, scale: 0.85 }}
                          transition={EXORIG_PILL_SPRING}
                          className="inline-flex items-center gap-1 text-emerald-300"
                        >
                          <Check className="w-3 h-3" />
                          Copied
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
                          <Copy className="w-3 h-3 text-cyan-400" />
                          Copy
                        </motion.span>
                      )}
                    </AnimatePresence>
                  </button>
                </div>
              </motion.div>
            </div>

            {/* LIVE INTERACTIVE 3D GAME STUDIO VIEWPORT STAGE */}
            <motion.div
              id="fleet"
              data-testid="hero-fleet-theater"
              initial={{ opacity: 0, y: 20, scale: 0.985 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              transition={{ duration: DURATION_PANEL, delay: STAGGER_ITEM * 4, ease: EXORIG_EASE }}
              onMouseEnter={() => setAutoCyclePaused(true)}
              onMouseMove={handleStageMouseMove}
              onMouseLeave={handleStageMouseLeave}
            >
              <div ref={stageRef} className="exorig-tilt-stage">
                <SpotlightCard
                  data-testid="hero-fleet-canvas"
                  className="relative rounded-2xl overflow-hidden border border-cyan-400/25 bg-[#06080D] shadow-[0_30px_90px_rgba(0,0,0,0.75)]"
                >
                  {/* Floating Top Glass HUD Bar */}
                  <div className="relative z-20 px-4 py-2.5 border-b border-white/[0.08] bg-[#070A10]/85 backdrop-blur-md flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-2.5">
                      <span className="h-2 w-2 rounded-full bg-emerald-400 exorig-pulse-ring" />
                      <span className="font-mono text-[11px] uppercase tracking-[0.12em] text-slate-200">
                        {activeScenario.foremanTitle}
                      </span>
                      <span className="hidden sm:inline-flex px-2 py-0.5 rounded bg-white/[0.05] border border-white/[0.09] font-mono text-[10px] text-cyan-200">
                        {activeScenario.foremanMetric}
                      </span>
                    </div>

                    <LayoutGroup id="hero-scenario-tabs">
                      <div className="flex items-center gap-1 bg-[#05070B] p-1 rounded-md border border-white/[0.08]">
                        {SCENARIO_ORDER.map((key) => {
                          const item = HERO_SCENARIOS[key];
                          const active = scenario === key;
                          return (
                            <button
                              key={key}
                              type="button"
                              data-testid={`hero-scenario-tab-${key}`}
                              aria-pressed={active}
                              onClick={() => handleSelectScenario(key)}
                              className={`relative px-2.5 py-1 rounded text-[11px] font-medium transition cursor-pointer ${
                                active ? 'text-cyan-100' : 'text-slate-400 hover:text-slate-200'
                              }`}
                            >
                              {active && (
                                <motion.span
                                  layoutId="hero-scenario-pill"
                                  transition={EXORIG_PILL_SPRING}
                                  aria-hidden="true"
                                  className="absolute inset-0 rounded bg-cyan-400/18 border border-cyan-400/45"
                                />
                              )}
                              <span className="relative z-10 flex flex-col items-center gap-0.5">
                                <span>{item.label}</span>
                                {active && (
                                  <ScaleBar
                                    ratio={autoCyclePaused ? 1 : ((cycleTick % 3) + 1) / 3}
                                    trackClassName="h-[2px] w-full rounded-full bg-white/[0.08] overflow-hidden"
                                    barClassName="bg-gradient-to-r from-cyan-400 to-emerald-400"
                                  />
                                )}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </LayoutGroup>
                  </div>

                  {/* FULL-BLEED 3D GAME WORLD VIEWPORT + ANCHORED AGENT BEAMS */}
                  <div className="relative aspect-[16/10] sm:aspect-[16/9] w-full overflow-hidden bg-[#05070C]">
                    {/* Bespoke 3D Floating Citadel Art (GPU scale shift per scenario) */}
                    <motion.img
                      src="/landing/hero-studio-world.webp"
                      alt="ExoRig 3D Game World Viewport built live by autonomous cloud agents"
                      loading="eager"
                      animate={{ scale: activeScenario.viewportScale }}
                      transition={{ duration: 0.65, ease: EXORIG_EASE }}
                      className="absolute inset-0 w-full h-full object-cover select-none"
                    />

                    {/* Subtle Cinematic Vignette & Scenario Lighting Wash */}
                    <div
                      aria-hidden="true"
                      className={`pointer-events-none absolute inset-0 bg-gradient-to-tr ${activeScenario.tintClass}`}
                    />
                    <div
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-0 bg-gradient-to-t from-[#06080D] via-transparent to-[#06080D]/55"
                    />

                    {/* Live Sweeping Cyan Holographic Scanline Beam */}
                    <div
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-y-0 w-16 bg-gradient-to-r from-transparent via-cyan-300/12 to-transparent border-r border-cyan-300/25 exorig-scan-beam"
                    />

                    {/* Animated SVG Fiber-Optic Energy Beams from Foreman Crown -> 3 World Pins */}
                    <svg
                      viewBox="0 0 1000 562"
                      preserveAspectRatio="none"
                      aria-hidden="true"
                      className="hidden md:block pointer-events-none absolute inset-0 w-full h-full z-10"
                    >
                      <defs>
                        <path id="citadel-beam-0" d="M500 56 C380 115 270 165 220 258" />
                        <path id="citadel-beam-1" d="M500 56 C500 185 500 305 500 426" />
                        <path id="citadel-beam-2" d="M500 56 C610 115 705 165 750 270" />
                      </defs>
                      {activeScenario.pins.map((pin, idx) => (
                        <g key={pin.id}>
                          <use
                            href={`#citadel-beam-${idx}`}
                            fill="none"
                            stroke={pin.beamColor}
                            strokeOpacity="0.22"
                            strokeWidth="2"
                          />
                          <use
                            href={`#citadel-beam-${idx}`}
                            fill="none"
                            stroke={pin.beamColor}
                            strokeWidth="2"
                            className="exorig-beam-flow"
                          />
                          <circle r="4.5" fill={pin.beamColor}>
                            <animateMotion dur={`${1.8 + idx * 0.35}s`} repeatCount="indefinite">
                              <mpath href={`#citadel-beam-${idx}`} />
                            </animateMotion>
                          </circle>
                        </g>
                      ))}
                    </svg>

                    {/* Top-Center Foreman Director Floating Beacon */}
                    <div className="hidden md:flex absolute top-5 left-1/2 -translate-x-1/2 z-20 items-center gap-2.5 px-3.5 py-2 rounded-full bg-[#090D15]/88 backdrop-blur-md border border-cyan-400/45 shadow-[0_0_28px_rgba(34,211,238,0.22)]">
                      <Crown className="w-3.5 h-3.5 text-amber-300 shrink-0" />
                      <AgentLogo agent="claude-code" size={22} />
                      <span className="text-xs font-semibold text-white">Director Foreman</span>
                      <span
                        data-testid="hero-telemetry-callout"
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-cyan-400/15 border border-cyan-400/35 font-mono text-[10px] text-cyan-200"
                      >
                        <Sparkles className="w-2.5 h-2.5 text-cyan-300" />
                        {focusedPin.callout}
                      </span>
                    </div>

                    {/* Desktop: 3 Clickable Specialist Pins Anchored Directly onto 3D World Landmarks */}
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
                            className="hidden md:flex absolute -translate-x-1/2 -translate-y-1/2 z-20 items-center gap-2.5 px-3 py-2 rounded-xl bg-[#090D15]/88 backdrop-blur-md border border-white/[0.15] hover:border-cyan-300/60 shadow-[0_12px_32px_rgba(0,0,0,0.65)] cursor-pointer transition text-left"
                          >
                            {isFocused && (
                              <motion.span
                                layoutId="hero-focused-node"
                                transition={EXORIG_SPRING}
                                aria-hidden="true"
                                className="pointer-events-none absolute -inset-1 rounded-[14px] ring-2 ring-cyan-400/80 shadow-[0_0_24px_rgba(34,211,238,0.35)]"
                              />
                            )}
                            <div className="relative shrink-0">
                              <AgentLogo agent={pin.agent} size={28} />
                              <span className="absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full bg-emerald-400 ring-2 ring-[#090D15]" />
                            </div>
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5">
                                <span className="text-xs font-semibold text-white whitespace-nowrap">
                                  {pin.role}
                                </span>
                                <OsLogo os={pin.os} size={11} />
                              </div>
                              <div className="flex items-center gap-2 text-[10px] font-mono text-slate-300 whitespace-nowrap">
                                <span className="text-emerald-300">{pin.badge}</span>
                                <span className="text-slate-500">·</span>
                                <span>{pin.status}</span>
                              </div>
                            </div>
                          </button>
                        );
                      })}
                    </LayoutGroup>

                    {/* Corner Viewport Telemetry HUD Chip (Bottom-Left) */}
                    <div className="hidden sm:flex absolute bottom-4 left-4 z-20 items-center gap-2 px-3 py-1.5 rounded-lg bg-[#070A10]/85 backdrop-blur-md border border-white/[0.1] font-mono text-[10px] text-slate-300">
                      <span className="text-cyan-300 font-semibold">60 FPS</span>
                      <span className="text-slate-600">|</span>
                      <span>NVIDIA L4</span>
                      <span className="text-slate-600">|</span>
                      <span className="text-emerald-300">0.06ms GPU</span>
                    </div>

                    {/* Corner Live Budget Meter (Bottom-Right) */}
                    <div className="hidden sm:flex absolute bottom-4 right-4 z-20 items-center gap-2.5 px-3 py-1.5 rounded-lg bg-[#070A10]/85 backdrop-blur-md border border-white/[0.1] font-mono text-[10px] text-slate-300">
                      <span>ROUND CAP</span>
                      <div className="w-16">
                        <ScaleBar
                          ratio={0.37}
                          trackClassName="h-1.5 w-full rounded-full bg-white/[0.1] overflow-hidden"
                          barClassName="bg-gradient-to-r from-cyan-400 to-emerald-400"
                        />
                      </div>
                      <span className="text-emerald-300 tabular-nums">$18 / $50</span>
                    </div>
                  </div>

                  {/* Mobile-Only Compact Specialist Dock */}
                  <div className="grid grid-cols-3 gap-2 p-3 md:hidden border-t border-white/[0.08] bg-[#080B12]">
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
                          className={`rounded-lg p-2 border text-left transition ${
                            isFocused
                              ? 'border-cyan-400/60 bg-cyan-400/10'
                              : 'border-white/[0.08] bg-white/[0.02]'
                          }`}
                        >
                          <div className="flex items-center gap-1.5">
                            <AgentLogo agent={pin.agent} size={18} />
                            <span className="text-[10px] font-semibold text-white truncate">
                              {pin.role}
                            </span>
                          </div>
                          <div className="text-[9px] font-mono text-emerald-300 mt-1 truncate">
                            {pin.badge}
                          </div>
                        </button>
                      );
                    })}
                  </div>

                  {/* Single-Line Live Studio Ticker (Clean, Zero Log Wall) */}
                  <div
                    data-testid="hero-terminal-strip"
                    className="px-4 py-2.5 border-t border-white/[0.08] bg-[#070A10]/95 flex items-center justify-between gap-3 font-mono text-[11px]"
                  >
                    <AnimatePresence mode="wait" initial={false}>
                      <motion.div
                        key={`${scenario}-${activeLog.id}`}
                        initial={{ opacity: 0, y: 5 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: -5 }}
                        transition={{ duration: DURATION_FAST, ease: EXORIG_EASE }}
                        className="flex items-center gap-2.5 min-w-0"
                      >
                        <span className="text-slate-600 tabular-nums shrink-0">{activeLog.time}</span>
                        <span
                          className={`px-1.5 py-0.5 rounded text-[9px] font-semibold shrink-0 ${
                            activeLog.tone === 'emerald'
                              ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                              : activeLog.tone === 'amber'
                                ? 'bg-amber-500/15 text-amber-300 border border-amber-500/30'
                                : 'bg-cyan-500/15 text-cyan-300 border border-cyan-500/30'
                          }`}
                        >
                          {activeLog.tag}
                        </span>
                        <span className="text-slate-300 truncate">{activeLog.msg}</span>
                      </motion.div>
                    </AnimatePresence>
                    <span className="hidden sm:inline text-[10px] text-slate-500 shrink-0">
                      Click any agent pin
                    </span>
                  </div>
                </SpotlightCard>
              </div>
            </motion.div>
          </div>
        </section>

        {/* SECTION 2: VISUAL "1 -> 6" ONE-MAN ARMY STUDIO DIAGRAM */}
        <section id="army" data-testid="one-man-army-diagram" className="border-b border-white/[0.06] bg-[#080B11]">
          <div className="max-w-6xl mx-auto px-5 py-16 sm:py-20 space-y-12">
            <ScrollReveal className="text-center space-y-2">
              <div className="text-[11px] font-mono uppercase tracking-[0.16em] text-cyan-400">
                One-Man Army Architecture
              </div>
              <h2 className="text-2xl sm:text-4xl font-semibold tracking-[-0.03em] text-white">
                You direct. Your AI studio ships.
              </h2>
            </ScrollReveal>

            {/* Graphic 1 -> 6 Studio Multiplier Stage */}
            <div className="grid grid-cols-1 lg:grid-cols-12 items-center gap-6">
              {/* Left: 1 Founder Core */}
              <ScrollReveal className="lg:col-span-3 flex flex-col items-center">
                <div className="relative h-44 w-44 flex items-center justify-center">
                  <span
                    aria-hidden="true"
                    className="absolute inset-0 rounded-full border border-cyan-400/20"
                  />
                  <span
                    aria-hidden="true"
                    className="absolute inset-4 rounded-full border border-emerald-400/25 exorig-radar-spin border-dashed"
                  />
                  <div className="relative z-10 h-28 w-28 rounded-full bg-gradient-to-br from-cyan-400/20 via-[#0E1522] to-emerald-400/20 border border-cyan-300/50 shadow-[0_0_48px_rgba(34,211,238,0.22)] flex flex-col items-center justify-center text-center">
                    <Crown className="w-6 h-6 text-amber-300 mb-1" />
                    <span className="text-sm font-semibold text-white">YOU</span>
                    <span className="font-mono text-[9px] uppercase tracking-wider text-cyan-200">
                      Director
                    </span>
                  </div>
                </div>
                <span className="mt-2 font-mono text-[11px] text-slate-400">
                  1 Prompt · Full Studio
                </span>
              </ScrollReveal>

              {/* Middle: Animated 3-Row Fiber-Optic Fan Aligned to Specialist Pod Rows */}
              <div className="hidden lg:block lg:col-span-2 -mx-6">
                <svg viewBox="0 0 180 240" className="w-full h-60 overflow-visible" aria-hidden="true">
                  <defs>
                    <path id="fan-1" d="M0 120 C75 120 95 36 180 36" />
                    <path id="fan-2" d="M0 120 C80 120 100 120 180 120" />
                    <path id="fan-3" d="M0 120 C75 120 95 204 180 204" />
                  </defs>
                  {['#22D3EE', '#34D399', '#A78BFA'].map((color, idx) => (
                    <g key={idx}>
                      <use href={`#fan-${idx + 1}`} fill="none" stroke={color} strokeOpacity="0.22" strokeWidth="1.8" />
                      <use href={`#fan-${idx + 1}`} fill="none" stroke={color} strokeWidth="1.8" className="exorig-beam-flow" />
                      <circle r="3.4" fill={color}>
                        <animateMotion dur={`${1.7 + idx * 0.32}s`} repeatCount="indefinite">
                          <mpath href={`#fan-${idx + 1}`} />
                        </animateMotion>
                      </circle>
                    </g>
                  ))}
                </svg>
              </div>

              {/* Right: 6 Compact Graphic Studio Department Pods */}
              <div className="lg:col-span-7 grid grid-cols-1 sm:grid-cols-2 gap-3">
                {STUDIO_DEPARTMENTS.map((dept, idx) => (
                  <ScrollReveal key={dept.id} delay={idx * STAGGER_ITEM}>
                    <SpotlightCard
                      className={`exorig-panel exorig-panel-interactive rounded-xl px-4 py-3.5 flex items-center justify-between gap-3 ${dept.accent}`}
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <AgentLogo agent={dept.agent} size={30} />
                        <div className="min-w-0">
                          <div className="text-sm font-semibold text-white truncate">
                            {dept.title}
                          </div>
                          <div className="font-mono text-[10px] text-slate-400 truncate">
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

            {/* Compact 4-Metric Proof Strip */}
            <div
              data-testid="landing-proof-metrics"
              className="grid grid-cols-2 md:grid-cols-4 gap-3 pt-4 border-t border-white/[0.06]"
            >
              {PROOF_METRICS.map((metric, idx) => (
                <ScrollReveal key={metric.label} delay={idx * STAGGER_ITEM}>
                  <div className="exorig-panel rounded-xl px-4 py-4 text-center">
                    <div className={`text-2xl sm:text-3xl font-semibold font-mono tabular-nums ${metric.tone}`}>
                      {metric.value}
                    </div>
                    <div className="text-[11px] font-mono text-slate-400 mt-1">{metric.label}</div>
                  </div>
                </ScrollReveal>
              ))}
            </div>
          </div>
        </section>

        {/* SECTION 3: VISUAL-FIRST STUDIO CAPABILITIES SHOWCASE (75% ART, 25% CRISP LABELS) */}
        <section id="features" className="max-w-6xl mx-auto px-5 py-16 sm:py-20 space-y-10">
          <ScrollReveal className="flex flex-wrap items-end justify-between gap-4">
            <div className="space-y-1.5">
              <div className="text-[11px] font-mono uppercase tracking-[0.16em] text-cyan-400">
                Studio Pipeline
              </div>
              <h2 className="text-2xl sm:text-4xl font-semibold tracking-[-0.03em] text-white">
                Every discipline. One cloud rig.
              </h2>
            </div>
          </ScrollReveal>

          <div
            data-testid="landing-bento-grid"
            className="grid grid-cols-1 lg:grid-cols-12 gap-5"
          >
            {/* CARD 1 (7 cols): Interactive 3D Asset & Art Pipeline with Wireframe <-> PBR Toggle */}
            <ScrollReveal className="lg:col-span-7">
              <SpotlightCard className="group relative h-[360px] sm:h-[400px] rounded-2xl overflow-hidden border border-white/[0.1] bg-[#06080D]">
                <img
                  src="/landing/asset-turntable.webp"
                  alt="3D Boss Knight character asset on dark studio turntable"
                  loading="lazy"
                  className={`absolute inset-0 w-full h-full object-cover transition duration-500 ${
                    assetViewMode === 'wireframe'
                      ? 'scale-105 brightness-75 saturate-50 contrast-125'
                      : 'group-hover:scale-[1.03]'
                  }`}
                />

                {/* Interactive Wireframe Mesh Overlay */}
                <div
                  aria-hidden="true"
                  className={`pointer-events-none absolute inset-0 exorig-wireframe-mesh transition-opacity duration-300 ${
                    assetViewMode === 'wireframe' ? 'opacity-90' : 'opacity-0'
                  }`}
                />
                {assetViewMode === 'wireframe' && (
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-y-0 w-20 bg-gradient-to-r from-transparent via-cyan-300/30 to-transparent border-r border-cyan-300/70 exorig-scan-beam"
                  />
                )}

                <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-[#06080D] via-[#06080D]/25 to-transparent" />

                {/* Top-Right Interactive PBR / Wireframe Pill */}
                <div className="absolute top-4 right-4 z-20 flex items-center gap-1 bg-[#070A10]/85 backdrop-blur-md p-1 rounded-md border border-white/[0.12]">
                  {(['pbr', 'wireframe'] as const).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      data-testid={`asset-view-${mode}`}
                      onClick={() => setAssetViewMode(mode)}
                      className={`px-2.5 py-1 rounded font-mono text-[10px] uppercase transition cursor-pointer ${
                        assetViewMode === mode
                          ? 'bg-cyan-400/20 text-cyan-200 border border-cyan-400/45'
                          : 'text-slate-400 hover:text-white'
                      }`}
                    >
                      {mode === 'pbr' ? 'PBR Render' : 'Wireframe'}
                    </button>
                  ))}
                </div>

                {/* Top-Left Security Pill */}
                <div className="absolute top-4 left-4 z-20 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-[#070A10]/85 backdrop-blur-md border border-cyan-400/30 font-mono text-[10px] text-cyan-200">
                  <ShieldCheck className="w-3 h-3 text-emerald-400" />
                  Zero-Leak Git &amp; Tool Proxy
                </div>

                {/* Bottom Crisp Label */}
                <div className="absolute bottom-5 left-5 right-5 z-20 flex items-end justify-between gap-4">
                  <div>
                    <h3 className="text-xl font-semibold text-white tracking-tight">
                      AI Asset &amp; World Pipeline
                    </h3>
                    <p className="text-xs text-slate-300 mt-1">
                      3D meshes, rigs, textures &amp; audio — zero API keys on worker disks.
                    </p>
                  </div>
                  <Layers className="w-5 h-5 text-cyan-300 shrink-0 hidden sm:block" />
                </div>
              </SpotlightCard>
            </ScrollReveal>

            {/* CARD 2 (5 cols): Cloud GPU Shaders & Live Frame-Time HUD */}
            <ScrollReveal delay={STAGGER_ITEM} className="lg:col-span-5">
              <SpotlightCard className="group relative h-[360px] sm:h-[400px] rounded-2xl overflow-hidden border border-white/[0.1] bg-[#06080D]">
                <img
                  src="/landing/gpu-shader-vfx.webp"
                  alt="Real-time GPU volumetric shader and particle combat scene"
                  loading="lazy"
                  className="absolute inset-0 w-full h-full object-cover transition duration-500 group-hover:scale-[1.04]"
                />
                <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-[#06080D] via-[#06080D]/25 to-transparent" />

                {/* Floating GPU Telemetry HUD Card */}
                <div className="absolute top-4 left-4 right-4 z-20 flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-[#070A10]/82 backdrop-blur-md border border-white/[0.12]">
                  <div className="flex items-center gap-2 font-mono text-[10px]">
                    <Zap className="w-3.5 h-3.5 text-amber-300" />
                    <span className="text-white font-semibold">NVIDIA L4</span>
                    <span className="text-emerald-300">0.06ms</span>
                  </div>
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

                <div className="absolute bottom-5 left-5 right-5 z-20">
                  <h3 className="text-xl font-semibold text-white tracking-tight">
                    Real Cloud GPU Viewports
                  </h3>
                  <p className="text-xs text-slate-300 mt-1">
                    Hardware Vulkan &amp; CUDA rendering — agents see every frame they ship.
                  </p>
                </div>
              </SpotlightCard>
            </ScrollReveal>

            {/* CARD 3 (5 cols): Self-Healing 43s Radar + 77% Spot Cost Visual */}
            <ScrollReveal delay={STAGGER_ITEM * 2} className="lg:col-span-5">
              <SpotlightCard className="relative h-[340px] sm:h-[360px] rounded-2xl overflow-hidden border border-emerald-400/20 bg-gradient-to-b from-[#0A1118] to-[#06080D] p-6 flex flex-col justify-between">
                {/* Animated Orbital Self-Healing Radar Graphic */}
                <div className="flex items-center justify-between gap-4">
                  <div className="relative h-28 w-28 flex items-center justify-center shrink-0">
                    <svg viewBox="0 0 120 120" className="absolute inset-0 w-full h-full exorig-radar-spin" aria-hidden="true">
                      <circle
                        cx="60"
                        cy="60"
                        r="52"
                        fill="none"
                        stroke="rgba(52,211,153,0.22)"
                        strokeWidth="2"
                        strokeDasharray="10 8"
                      />
                      <path
                        d="M60 8 A52 52 0 0 1 112 60"
                        fill="none"
                        stroke="#34D399"
                        strokeWidth="3"
                        strokeLinecap="round"
                      />
                    </svg>
                    <div className="text-center">
                      <div className="text-2xl font-mono font-bold text-emerald-300 tabular-nums">
                        43s
                      </div>
                      <div className="text-[9px] font-mono uppercase tracking-wider text-slate-400">
                        Spot Heal
                      </div>
                    </div>
                  </div>

                  {/* Visual Cost Comparison Bars (Zero text bloat) */}
                  <div className="flex-1 space-y-3 font-mono text-[10px]">
                    <div className="space-y-1">
                      <div className="flex justify-between text-slate-400">
                        <span>Sandboxes</span>
                        <span>$0.62/h</span>
                      </div>
                      <ScaleBar
                        ratio={1}
                        trackClassName="h-2 w-full rounded-full bg-white/[0.06] overflow-hidden"
                        barClassName="bg-slate-600"
                      />
                    </div>
                    <div className="space-y-1">
                      <div className="flex justify-between text-emerald-300 font-semibold">
                        <span>ExoRig Spot</span>
                        <span>$0.14/h · -77%</span>
                      </div>
                      <ScaleBar
                        ratio={0.23}
                        trackClassName="h-2 w-full rounded-full bg-white/[0.06] overflow-hidden"
                        barClassName="bg-gradient-to-r from-cyan-400 to-emerald-400"
                      />
                    </div>
                  </div>
                </div>

                <div className="space-y-1.5">
                  <div className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-emerald-500/12 border border-emerald-400/30 font-mono text-[10px] text-emerald-300">
                    Cloud Foreman · 24/7 Unattended
                  </div>
                  <h3 className="text-xl font-semibold text-white tracking-tight">
                    Self-Healing AWS Spot Fleet
                  </h3>
                  <p className="text-xs text-slate-400">
                    Survives Spot interruptions &amp; crashes automatically with hard budget caps.
                  </p>
                </div>
              </SpotlightCard>
            </ScrollReveal>

            {/* CARD 4 (7 cols): Instant Game Storefront (<you>.exorig.dev) */}
            <ScrollReveal delay={STAGGER_ITEM * 3} className="lg:col-span-7">
              <SpotlightCard className="group relative h-[340px] sm:h-[360px] rounded-2xl overflow-hidden border border-white/[0.1] bg-[#06080D]">
                <img
                  src="/landing/showcase-storefront.webp"
                  alt="Floating indie game album gallery on personal exorig.dev storefront"
                  loading="lazy"
                  className="absolute inset-0 w-full h-full object-cover transition duration-500 group-hover:scale-[1.03]"
                />
                <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-[#06080D] via-[#06080D]/25 to-[#06080D]/55" />

                {/* Floating Browser Bar Mockup */}
                <div className="absolute top-4 left-4 right-4 z-20 flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 rounded-xl bg-[#070A10]/85 backdrop-blur-md border border-white/[0.12]">
                  <div className="flex items-center gap-2 font-mono text-[11px] text-cyan-200">
                    <span className="h-2 w-2 rounded-full bg-emerald-400" />
                    <span>https://&lt;you&gt;.exorig.dev</span>
                  </div>
                  <div className="flex items-center gap-1.5 font-mono text-[10px]">
                    <span className="px-2 py-0.5 rounded bg-white/[0.06] text-slate-200 inline-flex items-center gap-1">
                      <Download className="w-2.5 h-2.5 text-cyan-300" />
                      Mac · Win · Linux
                    </span>
                  </div>
                </div>

                <div className="absolute bottom-5 left-5 right-5 z-20 flex items-end justify-between gap-4">
                  <div>
                    <h3 className="text-xl font-semibold text-white tracking-tight">
                      Instant Game Storefront
                    </h3>
                    <p className="text-xs text-slate-300 mt-1">
                      Agents stage trailers, devlogs &amp; client builds — you approve in one click.
                    </p>
                  </div>
                  <Monitor className="w-5 h-5 text-emerald-300 shrink-0 hidden sm:block" />
                </div>
              </SpotlightCard>
            </ScrollReveal>
          </div>
        </section>

        {/* SECTION 4: VISUAL CLOUD RIG DECK (REPLACES BORING SPREADSHEET TABLE) */}
        <section
          id="pricing"
          className="border-t border-white/[0.06] bg-[#090C12]/80"
        >
          <div className="max-w-6xl mx-auto px-5 py-16 sm:py-20 space-y-8">
            <div className="flex flex-wrap items-end justify-between gap-4">
              <div className="space-y-1.5">
                <div className="text-[11px] font-mono uppercase tracking-[0.16em] text-emerald-400">
                  Cloud Studio Rigs
                </div>
                <h2 className="text-2xl sm:text-4xl font-semibold tracking-[-0.03em] text-white">
                  Pay per second. Cap every round.
                </h2>
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <div className="inline-flex items-center gap-1.5 text-xs font-mono text-slate-400">
                  <Cpu className="w-3.5 h-3.5 text-cyan-400" />
                  Direct AWS rates
                </div>

                <LayoutGroup id="landing-pricing-toggle">
                  <div className="inline-flex items-center gap-1 bg-[#07090D] p-1 rounded-md border border-white/[0.09]">
                    <button
                      type="button"
                      data-testid="pricing-mode-spot"
                      aria-pressed={pricingMode === 'spot'}
                      onClick={() => setPricingMode('spot')}
                      className={`relative px-3 py-1 rounded text-xs font-medium transition cursor-pointer ${
                        pricingMode === 'spot' ? 'text-emerald-200' : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {pricingMode === 'spot' && (
                        <motion.span
                          layoutId="landing-pricing-pill"
                          transition={EXORIG_PILL_SPRING}
                          aria-hidden="true"
                          className="absolute inset-0 rounded bg-emerald-500/18 border border-emerald-400/45"
                        />
                      )}
                      <span className="relative z-10">Spot (~60% off)</span>
                    </button>

                    <button
                      type="button"
                      data-testid="pricing-mode-ondemand"
                      aria-pressed={pricingMode === 'ondemand'}
                      onClick={() => setPricingMode('ondemand')}
                      className={`relative px-3 py-1 rounded text-xs font-medium transition cursor-pointer ${
                        pricingMode === 'ondemand' ? 'text-cyan-100' : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {pricingMode === 'ondemand' && (
                        <motion.span
                          layoutId="landing-pricing-pill"
                          transition={EXORIG_PILL_SPRING}
                          aria-hidden="true"
                          className="absolute inset-0 rounded bg-cyan-400/18 border border-cyan-400/45"
                        />
                      )}
                      <span className="relative z-10">On-Demand</span>
                    </button>
                  </div>
                </LayoutGroup>
              </div>
            </div>

            {/* 4 Visual Hardware Rig Cards */}
            <div
              data-testid="landing-pricing-table"
              className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4"
            >
              {COMPUTE_TIERS.map((tier, idx) => {
                const activeRate =
                  pricingMode === 'spot' && tier.spot !== '—' ? tier.spot : tier.onDemand;
                const isSpotActive = pricingMode === 'spot' && tier.spot !== '—';
                return (
                  <ScrollReveal key={tier.preset} delay={idx * STAGGER_ITEM}>
                    <SpotlightCard
                      className={`h-full rounded-xl p-5 flex flex-col justify-between gap-5 border transition ${
                        tier.featured
                          ? 'bg-gradient-to-b from-cyan-500/[0.09] via-[#0D131D] to-[#0A0E15] border-cyan-400/40 shadow-[0_0_32px_rgba(34,211,238,0.12)]'
                          : 'exorig-panel exorig-panel-interactive'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-3">
                        <HardwareDieGraphic kind={tier.kind} />
                        <span className="font-mono text-[10px] px-2 py-0.5 rounded bg-white/[0.05] border border-white/[0.08] text-slate-300">
                          {tier.preset}
                        </span>
                      </div>

                      <div className="space-y-1">
                        <div className="text-sm font-semibold text-white">{tier.role}</div>
                        <div className="font-mono text-[11px] text-slate-400">{tier.spec}</div>
                      </div>

                      <div className="space-y-3 pt-3 border-t border-white/[0.07]">
                        <div className="flex items-baseline justify-between gap-2">
                          <span
                            data-testid={`pricing-active-rate-${tier.preset}`}
                            className={`text-2xl font-mono font-semibold tabular-nums ${
                              isSpotActive ? 'text-emerald-300' : 'text-cyan-200'
                            }`}
                          >
                            {activeRate}
                          </span>
                          <span className="font-mono text-[10px] text-slate-500">
                            {isSpotActive ? 'Spot' : 'On-Demand'}
                          </span>
                        </div>
                        <ScaleBar
                          ratio={tier.bars}
                          trackClassName="h-1.5 w-full rounded-full bg-white/[0.06] overflow-hidden"
                          barClassName={
                            tier.featured
                              ? 'bg-gradient-to-r from-cyan-400 to-emerald-400'
                              : 'bg-cyan-400/60'
                          }
                        />
                      </div>
                    </SpotlightCard>
                  </ScrollReveal>
                );
              })}
            </div>
          </div>
        </section>

        {/* SECTION 5: ICONIC CLOSING CTA STAGE */}
        <section className="relative border-t border-white/[0.06] overflow-hidden">
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_60%_65%_at_50%_100%,rgba(34,211,238,0.14),transparent_70%)]"
          />
          <div className="relative max-w-4xl mx-auto px-5 py-20 text-center space-y-6">
            <h2 className="text-3xl sm:text-5xl font-semibold tracking-[-0.03em] text-white leading-tight">
              Build a studio-scale game —{' '}
              <span className="exorig-shimmer-text">solo.</span>
            </h2>
            <div className="flex flex-wrap items-center justify-center gap-3">
              <a
                href={consoleHref}
                className="inline-flex items-center gap-2 px-6 py-3 rounded-md bg-cyan-400 hover:bg-cyan-300 text-slate-950 font-semibold text-sm shadow-[0_0_32px_rgba(34,211,238,0.28)] transition"
              >
                Launch Your Studio
                <ArrowRight className="w-4 h-4" />
              </a>
              <a
                href="https://github.com/exorig/exorig"
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-2 px-6 py-3 rounded-md border border-white/[0.12] bg-white/[0.03] hover:bg-white/[0.07] text-slate-100 font-medium text-sm transition"
              >
                View on GitHub
              </a>
            </div>
          </div>
        </section>
      </main>

      {/* Minimal Footer */}
      <footer className="border-t border-white/[0.07] bg-[#07090D]">
        <div className="max-w-6xl mx-auto px-5 py-7 flex flex-wrap items-center justify-between gap-4 text-xs text-slate-500">
          <ExoRigWordmark size="sm" />
          <div className="flex flex-wrap items-center gap-5 font-mono text-[11px]">
            <a href={docsHref} className="hover:text-slate-200 transition">
              Docs
            </a>
            <a
              href="https://github.com/exorig/exorig"
              target="_blank"
              rel="noreferrer"
              className="hover:text-slate-200 transition"
            >
              GitHub
            </a>
            <a href={consoleHref} className="hover:text-cyan-300 transition">
              app.exorig.dev
            </a>
          </div>
          <div className="text-[11px] font-mono">© {new Date().getFullYear()} ExoRig</div>
        </div>
      </footer>
    </div>
  );
};
