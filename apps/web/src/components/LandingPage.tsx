import React, { useEffect, useState } from 'react';
import { AnimatePresence, LayoutGroup, motion } from 'motion/react';
import {
  ArrowRight,
  Bot,
  Check,
  Copy,
  Cpu,
  Globe,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Terminal,
  Wallet,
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

interface HeroNodeSpec {
  id: string;
  name: string;
  agent: 'claude-code' | 'codex' | 'antigravity';
  os: 'linux' | 'windows';
  spec: string;
  rate: string;
  status: string;
  callout: string;
  accent: string;
}

interface HeroScenarioSpec {
  id: HeroScenario;
  label: string;
  foremanTitle: string;
  foremanTask: string;
  nodes: HeroNodeSpec[];
  logs: Array<{ id: string; time: string; tag: string; msg: string; tone: 'cyan' | 'emerald' | 'amber' }>;
}

const HERO_SCENARIOS: Record<HeroScenario, HeroScenarioSpec> = {
  fleet: {
    id: 'fleet',
    label: 'Autonomous Fleet',
    foremanTitle: 'Cloud Foreman · Claude Code',
    foremanTask: 'Dispatching Round #4 · 3 tasks claimed · $18.40 / $50 cap',
    nodes: [
      {
        id: 'node-claude',
        name: 'Claude · GPU L4',
        agent: 'claude-code',
        os: 'linux',
        spec: 'NVIDIA L4 · 4c16g Spot',
        rate: '$0.32/h',
        status: 'Compiling shaders',
        callout: 'GPU 0.06ms · Vulkan active',
        accent: 'border-cyan-400/35',
      },
      {
        id: 'node-codex',
        name: 'Codex · 8c16g Spot',
        agent: 'codex',
        os: 'linux',
        spec: '8 vCPU · 16 GB · Spot',
        rate: '$0.14/h',
        status: 'Running integration suite',
        callout: 'Spot 43s heal · 77% saved',
        accent: 'border-emerald-400/35',
      },
      {
        id: 'node-ag',
        name: 'Antigravity · 4c8g Spot',
        agent: 'antigravity',
        os: 'linux',
        spec: '4 vCPU · 8 GB · Spot',
        rate: '$0.07/h',
        status: 'Reviewing PR #142',
        callout: 'Zero-leak token · 11s fetch',
        accent: 'border-indigo-400/35',
      },
    ],
    logs: [
      { id: 'f1', time: '09:41:02', tag: 'GIT', msg: 'git fetch origin -> 11s (ephemeral zero-leak token)', tone: 'cyan' },
      { id: 'f2', time: '09:41:18', tag: 'BOARD', msg: 'Task #18 submitted rev c4f2a91 -> foreman approved', tone: 'emerald' },
      { id: 'f3', time: '09:41:35', tag: 'SNAP', msg: 'Snapshot #12 saved cleanly to workspace volume', tone: 'cyan' },
      { id: 'f4', time: '09:41:49', tag: 'PROXY', msg: 'Vaulted tool call metered $0.004 -> zero secrets on disk', tone: 'emerald' },
    ],
  },
  spot: {
    id: 'spot',
    label: 'Self-Healing Spot',
    foremanTitle: 'Fleet Supervisor · Zero-Downtime',
    foremanTask: 'Spot interruption detected on us-east-2a -> auto-migrated',
    nodes: [
      {
        id: 'node-claude',
        name: 'Claude · GPU L4',
        agent: 'claude-code',
        os: 'linux',
        spec: 'Re-attached EBS + Snapshot #12',
        rate: '$0.32/h',
        status: 'Recovered in 43s',
        callout: 'Spot 43s heal · state intact',
        accent: 'border-emerald-400/45',
      },
      {
        id: 'node-codex',
        name: 'Codex · 8c16g Spot',
        agent: 'codex',
        os: 'linux',
        spec: '77% cheaper than sandboxes',
        rate: '$0.14/h',
        status: 'Zero work lost',
        callout: 'Committed push · branch safe',
        accent: 'border-cyan-400/35',
      },
      {
        id: 'node-ag',
        name: 'Antigravity · 4c8g Spot',
        agent: 'antigravity',
        os: 'windows',
        spec: 'Virtual Desktop ready',
        rate: '$0.07/h',
        status: 'Streaming desktop',
        callout: 'GPU 0.06ms · 60fps stream',
        accent: 'border-indigo-400/35',
      },
    ],
    logs: [
      { id: 's1', time: '09:42:04', tag: 'SPOT', msg: 'AWS 2-min interruption notice received -> checkpointing', tone: 'amber' },
      { id: 's2', time: '09:42:47', tag: 'HEAL', msg: 'Self-healed Spot EC2 in 43s -> session resumed seamlessly', tone: 'emerald' },
      { id: 's3', time: '09:42:51', tag: 'EBS', msg: 'Orphaned volumes audited & cleaned automatically', tone: 'cyan' },
      { id: 's4', time: '09:43:05', tag: 'CAP', msg: 'Round spend $18.40 / $50.00 -> healthy headroom', tone: 'emerald' },
    ],
  },
  showcase: {
    id: 'showcase',
    label: 'Public Showcase',
    foremanTitle: 'Built-in Showcase CMS · <handle>.exorig.dev',
    foremanTask: 'Agents stage draft captures, builds & devlogs -> 1-click approve',
    nodes: [
      {
        id: 'node-claude',
        name: 'Claude · GPU L4',
        agent: 'claude-code',
        os: 'linux',
        spec: 'Rendered hero.mp4 + 3D GLB',
        rate: 'DRAFT',
        status: 'Staged for review',
        callout: 'draft_only · owner approves',
        accent: 'border-amber-400/40',
      },
      {
        id: 'node-codex',
        name: 'Codex · 8c16g Spot',
        agent: 'codex',
        os: 'linux',
        spec: 'macOS + Windows + Linux builds',
        rate: 'v1.4.0',
        status: 'SHA256 verified',
        callout: 'Presigned S3 · 302 download',
        accent: 'border-emerald-400/40',
      },
      {
        id: 'node-ag',
        name: 'Antigravity · 4c8g Spot',
        agent: 'antigravity',
        os: 'linux',
        spec: 'Devlog changelog drafted',
        rate: 'LIVE',
        status: 'Published to subdomain',
        callout: 'Zero-leak token · CMS ready',
        accent: 'border-cyan-400/40',
      },
    ],
    logs: [
      { id: 'p1', time: '09:44:10', tag: 'CMS', msg: 'Agent staged media/release/devlog in draft_only mode', tone: 'amber' },
      { id: 'p2', time: '09:44:24', tag: 'APPROVE', msg: 'Owner clicked Approve & Publish -> live on handle.exorig.dev', tone: 'emerald' },
      { id: 'p3', time: '09:44:29', tag: 'CDN', msg: 'Presigned attachment downloads active with counter', tone: 'cyan' },
      { id: 'p4', time: '09:44:41', tag: 'POST', msg: 'Devlog update published to project changelog timeline', tone: 'emerald' },
    ],
  },
};

const SCENARIO_ORDER: HeroScenario[] = ['fleet', 'spot', 'showcase'];

const PROOF_METRICS = [
  { value: '43s', label: 'Spot auto-recovery', tone: 'text-emerald-300' },
  { value: '11s', label: 'Cross-worker Git fetch', tone: 'text-cyan-300' },
  { value: '77%', label: 'Lower AWS compute cost', tone: 'text-emerald-300' },
  { value: '0', label: 'Leaked secrets on disk', tone: 'text-cyan-300' },
];

const CAPABILITIES = [
  {
    icon: Bot,
    accent: 'text-cyan-400 bg-cyan-400/10 border-cyan-400/25',
    title: 'Cloud Foreman & Event Board',
    body: '24/7 autonomous task dispatch, revision-pinned review approvals, file path leases, and event-driven wakeups so your fleet ships while you sleep.',
  },
  {
    icon: RefreshCw,
    accent: 'text-emerald-400 bg-emerald-400/10 border-emerald-400/25',
    title: 'Self-Healing AWS Spot & GPU Compute',
    body: '43s automatic recovery on Spot reclamation, NVIDIA L4 hardware Vulkan/CUDA acceleration, and 77%+ lower compute spend than serverless sandboxes.',
  },
  {
    icon: ShieldCheck,
    accent: 'text-sky-400 bg-sky-400/10 border-sky-400/25',
    title: 'Zero-Leak Git & Tool Proxy',
    body: 'On-demand short-lived Git credentials and secret-vaulted external API proxies. Your private tokens and API keys never touch worker disks or logs.',
  },
  {
    icon: Globe,
    accent: 'text-violet-400 bg-violet-400/10 border-violet-400/25',
    title: 'Built-in Public Showcases (<handle>.exorig.dev)',
    body: 'Every workspace ships with a dedicated subdomain album gallery, client release downloads, devlog posts, and draft-safe agent staging.',
  },
  {
    icon: Wallet,
    accent: 'text-amber-300 bg-amber-400/10 border-amber-400/25',
    title: 'Budget Caps & Safe Cleanup',
    body: 'Per-round compute + external tool cost caps, automatic committed-only Git push and volume snapshots before stop, and verified EBS cleanup.',
  },
];

const COMPUTE_TIERS = [
  {
    preset: '4c8g',
    hardware: '4 vCPU · 8 GB RAM · Linux',
    spot: '$0.07/h',
    onDemand: '$0.18/h',
    savings: '61% off',
    bestFor: 'Fast coding agents, PR review, Foreman orchestration',
  },
  {
    preset: '8c16g',
    hardware: '8 vCPU · 16 GB RAM · Linux',
    spot: '$0.14/h',
    onDemand: '$0.36/h',
    savings: '61% off',
    bestFor: 'Large monorepo builds, full-stack test suites',
  },
  {
    preset: 'gpu-4c16g',
    hardware: '4 vCPU · 16 GB RAM · NVIDIA L4 (24 GB VRAM)',
    spot: '$0.32/h',
    onDemand: '$0.81/h',
    savings: '60% off',
    bestFor: 'CUDA / Vulkan rendering, media generation, ML workloads',
  },
  {
    preset: 'win-gpu-8c32g',
    hardware: '8 vCPU · 32 GB RAM · NVIDIA L4 · Windows Desktop',
    spot: '—',
    onDemand: '$1.35/h',
    savings: 'On-Demand',
    bestFor: 'Windows native desktop apps, GPU visual inspection',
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

export const LandingPage: React.FC = () => {
  const [scenario, setScenario] = useState<HeroScenario>('fleet');
  const [focusedNodeId, setFocusedNodeId] = useState<string>('node-claude');
  const [autoCyclePaused, setAutoCyclePaused] = useState(false);
  const [cycleTick, setCycleTick] = useState(0);
  const [logCursor, setLogCursor] = useState(0);
  const [pricingMode, setPricingMode] = useState<PricingMode>('spot');
  const [copiedCli, setCopiedCli] = useState(false);

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.title = 'ExoRig — Autonomous Cloud Workstations for AI Agents';
    }
  }, []);

  // Auto-cycle Hero scenarios every 7s (pauses on hover or explicit click)
  useEffect(() => {
    if (autoCyclePaused || typeof window === 'undefined') return;
    const id = window.setInterval(() => {
      setScenario((curr) => {
        const nextIdx = (SCENARIO_ORDER.indexOf(curr) + 1) % SCENARIO_ORDER.length;
        return SCENARIO_ORDER[nextIdx];
      });
      setCycleTick((t) => t + 1);
    }, 7000);
    return () => window.clearInterval(id);
  }, [autoCyclePaused]);

  // Live staggered terminal log ticker every 2.6s
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const id = window.setInterval(() => {
      setLogCursor((c) => c + 1);
    }, 2600);
    return () => window.clearInterval(id);
  }, []);

  const activeScenario = HERO_SCENARIOS[scenario];
  const focusedNode =
    activeScenario.nodes.find((n) => n.id === focusedNodeId) ?? activeScenario.nodes[0];
  const visibleLogs = [0, 1, 2].map((offset) => {
    const idx = (logCursor + offset) % activeScenario.logs.length;
    return activeScenario.logs[idx];
  });

  const consoleHref = resolveConsoleHref();
  const docsHref = resolveDocsHref();

  const handleSelectScenario = (next: HeroScenario) => {
    setScenario(next);
    setAutoCyclePaused(true);
    setLogCursor(0);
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
      {/* Sticky Frosted Top Navbar */}
      <header className="sticky top-0 z-40 h-14 border-b border-white/[0.07] bg-[#07090D]/85 backdrop-blur-md">
        <div className="max-w-6xl h-full mx-auto px-5 flex items-center justify-between gap-4">
          <a href="#top" className="focus:outline-none">
            <ExoRigWordmark size="sm" />
          </a>

          <nav
            aria-label="Primary landing navigation"
            className="hidden md:flex items-center gap-6 text-xs font-medium text-slate-400"
          >
            <a href="#features" className="hover:text-white transition">
              Features
            </a>
            <a href="#fleet" className="hover:text-white transition">
              Fleet
            </a>
            <a href="#pricing" className="hover:text-white transition">
              Pricing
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
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-white hover:bg-slate-100 text-slate-950 font-semibold text-xs transition"
            >
              Open Console
              <ArrowRight className="w-3.5 h-3.5" />
            </a>
          </div>
        </div>
      </header>

      <main id="top" className="flex-1">
        {/* H1: Kinetic Obsidian Stage */}
        <section className="relative exorig-dot-canvas border-b border-white/[0.06] overflow-hidden">
          {/* Architectural Perspective Grid + Dual GPU Ambient Orbs */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 exorig-perspective-grid opacity-70"
          />
          <div
            aria-hidden="true"
            className="pointer-events-none absolute -top-24 left-[14%] h-72 w-72 rounded-full bg-cyan-400/[0.09] blur-3xl exorig-orb-float"
          />
          <div
            aria-hidden="true"
            className="pointer-events-none absolute top-28 right-[10%] h-80 w-80 rounded-full bg-emerald-400/[0.07] blur-3xl exorig-orb-float-delayed"
          />

          <div className="relative max-w-6xl mx-auto px-5 pt-16 pb-16 sm:pt-20 sm:pb-20 space-y-12">
            {/* Kinetic 30ms Staggered Hero Entrance Choreography */}
            <div className="max-w-3xl mx-auto text-center space-y-6">
              <motion.div
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: DURATION_PANEL, delay: 0, ease: EXORIG_EASE }}
                className="inline-flex items-center gap-2 px-3 py-1 rounded-full border border-cyan-400/25 bg-cyan-400/[0.06] text-[11px] font-mono text-cyan-200"
              >
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 exorig-pulse-ring" />
                Autonomous Cloud Infrastructure · Multi-Agent &amp; GPU Ready
              </motion.div>

              <motion.h1
                initial={{ opacity: 0, y: 14 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: DURATION_PANEL, delay: STAGGER_ITEM, ease: EXORIG_EASE }}
                className="text-3xl sm:text-5xl font-semibold tracking-[-0.03em] text-white leading-[1.08]"
              >
                Cloud workstations that ship code{' '}
                <span className="exorig-shimmer-text">while you sleep.</span>
              </motion.h1>

              <motion.p
                initial={{ opacity: 0, y: 12 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: DURATION_PANEL, delay: STAGGER_ITEM * 2, ease: EXORIG_EASE }}
                className="text-sm sm:text-base text-slate-400 max-w-2xl mx-auto leading-relaxed"
              >
                Orchestrate autonomous Claude, Codex, and Antigravity fleets on self-healing AWS
                Spot &amp; NVIDIA L4 GPU workstations — protected by zero-leak Git &amp; secret
                proxies, with built-in <span className="font-mono text-slate-200">&lt;handle&gt;.exorig.dev</span>{' '}
                showcases.
              </motion.p>

              {/* CTAs + Morphing CLI Copy Bar */}
              <motion.div
                initial={{ opacity: 0, y: 12 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: DURATION_PANEL, delay: STAGGER_ITEM * 3, ease: EXORIG_EASE }}
                className="space-y-4 pt-1"
              >
                <div className="flex flex-wrap items-center justify-center gap-3">
                  <a
                    href={consoleHref}
                    data-testid="landing-hero-console-cta"
                    className="inline-flex items-center gap-2 px-5 py-2.5 rounded-md bg-cyan-400 hover:bg-cyan-300 text-slate-950 font-semibold text-sm transition"
                  >
                    Open Console
                    <ArrowRight className="w-4 h-4" />
                  </a>
                  <a
                    href="https://github.com/exorig/exorig"
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-2 px-5 py-2.5 rounded-md border border-white/[0.12] bg-white/[0.03] hover:bg-white/[0.07] text-slate-100 font-medium text-sm transition"
                  >
                    View on GitHub
                  </a>
                </div>

                <div
                  data-testid="landing-cli-install-bar"
                  className="max-w-lg mx-auto exorig-panel rounded-md px-3.5 py-2 flex items-center justify-between gap-3 text-left"
                >
                  <div className="flex items-center gap-2 min-w-0 font-mono text-xs text-slate-200">
                    <Terminal className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
                    <code className="truncate">{CLI_INSTALL_CMD}</code>
                  </div>
                  <button
                    type="button"
                    data-testid="landing-cli-copy-btn"
                    onClick={() => void handleCopyCli()}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-white/[0.05] hover:bg-white/[0.1] border border-white/[0.09] font-mono text-[11px] text-slate-200 shrink-0 transition cursor-pointer"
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

            {/* H2: Live Animated Multi-Agent Fleet Theater (HeroFleetCanvas) */}
            <motion.div
              id="fleet"
              data-testid="hero-fleet-theater"
              initial={{ opacity: 0, y: 18 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: DURATION_PANEL, delay: STAGGER_ITEM * 4, ease: EXORIG_EASE }}
              onMouseEnter={() => setAutoCyclePaused(true)}
              onMouseLeave={() => setAutoCyclePaused(false)}
            >
              <SpotlightCard
                data-testid="hero-fleet-canvas"
                className="exorig-command-hero rounded-xl overflow-hidden"
              >
                {/* Window Chrome + Shared-Element Sliding Capsule Tabs */}
                <div className="px-4 py-3 border-b border-white/[0.08] bg-[#090D14]/90 flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2">
                    <span className="h-2.5 w-2.5 rounded-full bg-white/15" />
                    <span className="h-2.5 w-2.5 rounded-full bg-white/15" />
                    <span className="h-2.5 w-2.5 rounded-full bg-emerald-400/80 exorig-pulse-ring" />
                    <span className="ml-1.5 font-mono text-[11px] text-slate-400">
                      studio.exorig.dev · live fleet topology
                    </span>
                    <span className="px-1.5 py-0.5 rounded bg-emerald-500/12 border border-emerald-500/30 font-mono text-[9px] uppercase text-emerald-300">
                      LIVE
                    </span>
                  </div>

                  <LayoutGroup id="hero-scenario-tabs">
                    <div className="flex flex-wrap items-center gap-1 bg-[#07090D] p-1 rounded-md border border-white/[0.08]">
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
                                className="absolute inset-0 rounded bg-cyan-400/15 border border-cyan-400/40"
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

                <div className="p-5 sm:p-6 space-y-5">
                  {/* Foreman Command Node + Live Focused Telemetry Callout */}
                  <div className="max-w-2xl mx-auto exorig-panel rounded-lg px-4 py-3 border-cyan-400/30 flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-3 min-w-0">
                      <div className="relative shrink-0">
                        <AgentLogo agent="claude-code" size={34} />
                        <span className="absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full bg-emerald-400 ring-2 ring-[#0E1218]" />
                      </div>
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-semibold text-white truncate">
                            {activeScenario.foremanTitle}
                          </span>
                          <span className="px-1.5 py-0.5 rounded bg-cyan-400/15 border border-cyan-400/35 font-mono text-[9px] uppercase text-cyan-200">
                            Foreman
                          </span>
                        </div>
                        <div className="text-[11px] font-mono text-slate-400 truncate mt-0.5">
                          {activeScenario.foremanTask}
                        </div>
                      </div>
                    </div>

                    <span
                      data-testid="hero-telemetry-callout"
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-cyan-400/10 border border-cyan-400/30 font-mono text-[10px] text-cyan-200 shrink-0"
                    >
                      <Sparkles className="w-3 h-3 text-cyan-400" />
                      {focusedNode.callout}
                    </span>
                  </div>

                  {/* Animated SVG Telemetry Beams + Glowing Data Packets */}
                  <div className="hidden md:block -my-2">
                    <svg
                      viewBox="0 0 900 54"
                      className="w-full h-12 overflow-visible"
                      aria-hidden="true"
                    >
                      <defs>
                        <path id="exorig-beam-left" d="M450 0 V22 C450 36 155 18 155 54" />
                        <path id="exorig-beam-mid" d="M450 0 V54" />
                        <path id="exorig-beam-right" d="M450 0 V22 C450 36 745 18 745 54" />
                      </defs>

                      <use href="#exorig-beam-left" fill="none" stroke="rgba(34,211,238,0.18)" strokeWidth="1.5" />
                      <use href="#exorig-beam-mid" fill="none" stroke="rgba(16,185,129,0.22)" strokeWidth="1.5" />
                      <use href="#exorig-beam-right" fill="none" stroke="rgba(99,102,241,0.2)" strokeWidth="1.5" />

                      <use href="#exorig-beam-left" fill="none" stroke="#22D3EE" strokeWidth="1.7" className="exorig-beam-flow" />
                      <use href="#exorig-beam-mid" fill="none" stroke="#34D399" strokeWidth="1.7" className="exorig-beam-flow" />
                      <use href="#exorig-beam-right" fill="none" stroke="#818CF8" strokeWidth="1.7" className="exorig-beam-flow" />

                      <circle r="3.2" fill="#22D3EE">
                        <animateMotion dur="2.1s" repeatCount="indefinite">
                          <mpath href="#exorig-beam-left" />
                        </animateMotion>
                      </circle>
                      <circle r="3.2" fill="#34D399">
                        <animateMotion dur="1.7s" repeatCount="indefinite">
                          <mpath href="#exorig-beam-mid" />
                        </animateMotion>
                      </circle>
                      <circle r="3.2" fill="#818CF8">
                        <animateMotion dur="2.4s" repeatCount="indefinite">
                          <mpath href="#exorig-beam-right" />
                        </animateMotion>
                      </circle>
                    </svg>
                  </div>

                  {/* Interactive Click-to-Focus Machine Nodes */}
                  <LayoutGroup id="hero-focus-nodes">
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                      {activeScenario.nodes.map((node) => {
                        const isFocused = focusedNode.id === node.id;
                        return (
                          <button
                            key={node.id}
                            type="button"
                            data-testid={`hero-focus-node-${node.id}`}
                            aria-pressed={isFocused}
                            onClick={() => {
                              setFocusedNodeId(node.id);
                              setAutoCyclePaused(true);
                            }}
                            className={`relative text-left exorig-worker-tile exorig-worker-tile-active rounded-lg p-3.5 space-y-2.5 cursor-pointer transition ${node.accent}`}
                          >
                            {isFocused && (
                              <motion.span
                                layoutId="hero-focused-node"
                                transition={EXORIG_SPRING}
                                aria-hidden="true"
                                className="pointer-events-none absolute inset-0 rounded-lg ring-1 ring-cyan-400/70 bg-cyan-400/[0.04]"
                              />
                            )}
                            <div className="relative z-10 flex items-start justify-between gap-2">
                              <div className="flex items-center gap-2.5 min-w-0">
                                <AgentLogo agent={node.agent} size={30} />
                                <div className="min-w-0">
                                  <div className="text-xs font-semibold text-white truncate">
                                    {node.name}
                                  </div>
                                  <div className="flex items-center gap-1.5 text-[10px] font-mono text-slate-400">
                                    <OsLogo os={node.os} size={11} />
                                    <span className="truncate">{node.spec}</span>
                                  </div>
                                </div>
                              </div>
                              <span className="font-mono text-[10px] tabular-nums px-1.5 py-0.5 rounded bg-white/[0.05] border border-white/[0.08] text-emerald-300 shrink-0">
                                {node.rate}
                              </span>
                            </div>

                            <div className="relative z-10 flex items-center justify-between gap-2 text-[11px] font-mono text-slate-300 pt-1.5 border-t border-white/[0.06]">
                              <span className="flex items-center gap-2 min-w-0">
                                <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 animate-pulse shrink-0" />
                                <span className="truncate">{node.status}</span>
                              </span>
                              {isFocused && (
                                <span className="text-[9px] uppercase text-cyan-300 shrink-0">
                                  Focused
                                </span>
                              )}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </LayoutGroup>

                  {/* Live Staggered Terminal Activity Strip */}
                  <div
                    data-testid="hero-terminal-strip"
                    className="exorig-well rounded-md px-3.5 py-2.5 space-y-1.5 font-mono text-[11px] overflow-hidden"
                  >
                    <AnimatePresence mode="popLayout" initial={false}>
                      {visibleLogs.map((entry) => (
                        <motion.div
                          key={`${scenario}-${entry.id}`}
                          layout
                          initial={{ opacity: 0, y: 6 }}
                          animate={{ opacity: 1, y: 0 }}
                          exit={{ opacity: 0, y: -6 }}
                          transition={{ duration: DURATION_FAST, ease: EXORIG_EASE }}
                          className="flex items-center gap-2.5 min-w-0"
                        >
                          <span className="text-slate-600 tabular-nums shrink-0">{entry.time}</span>
                          <span
                            className={`px-1.5 py-0.5 rounded text-[9px] font-semibold shrink-0 ${
                              entry.tone === 'emerald'
                                ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                                : entry.tone === 'amber'
                                  ? 'bg-amber-500/15 text-amber-300 border border-amber-500/30'
                                  : 'bg-cyan-500/15 text-cyan-300 border border-cyan-500/30'
                            }`}
                          >
                            {entry.tag}
                          </span>
                          <span className="text-slate-300 truncate">{entry.msg}</span>
                        </motion.div>
                      ))}
                    </AnimatePresence>
                  </div>
                </div>
              </SpotlightCard>
            </motion.div>
          </div>
        </section>

        {/* H3: Proof Metrics Strip */}
        <section
          data-testid="landing-proof-metrics"
          className="border-b border-white/[0.06] bg-[#090C12]/80"
        >
          <div className="max-w-6xl mx-auto px-5 py-8 grid grid-cols-2 md:grid-cols-4 gap-4">
            {PROOF_METRICS.map((metric, idx) => (
              <ScrollReveal key={metric.label} delay={idx * STAGGER_ITEM}>
                <div className="exorig-panel rounded-lg px-4 py-3.5 text-center space-y-1">
                  <div className={`text-2xl sm:text-3xl font-semibold font-mono tabular-nums ${metric.tone}`}>
                    {metric.value}
                  </div>
                  <div className="text-[11px] font-mono text-slate-400">{metric.label}</div>
                </div>
              </ScrollReveal>
            ))}
          </div>
        </section>

        {/* H3: Spotlight Bento Capabilities Grid */}
        <section id="features" className="max-w-6xl mx-auto px-5 py-16 sm:py-20 space-y-8">
          <ScrollReveal className="space-y-2 max-w-2xl">
            <div className="text-[11px] font-mono uppercase tracking-[0.14em] text-cyan-400">
              Platform Architecture
            </div>
            <h2 className="text-2xl sm:text-3xl font-semibold tracking-[-0.025em] text-white">
              Built for autonomous engineering fleets, not ephemeral toy sandboxes.
            </h2>
          </ScrollReveal>

          <div
            data-testid="landing-bento-grid"
            className="grid grid-cols-1 md:grid-cols-6 gap-4"
          >
            {CAPABILITIES.map((cap, idx) => {
              const Icon = cap.icon;
              const spanCls = idx < 2 ? 'md:col-span-3' : 'md:col-span-2';
              return (
                <ScrollReveal key={cap.title} delay={idx * STAGGER_ITEM} className={spanCls}>
                  <SpotlightCard className="h-full exorig-panel exorig-panel-interactive rounded-lg p-5 space-y-3 group">
                    <div
                      className={`h-9 w-9 rounded-md border flex items-center justify-center transition-transform duration-200 group-hover:-translate-y-0.5 ${cap.accent}`}
                    >
                      <Icon className="w-4 h-4" />
                    </div>
                    <h3 className="text-sm font-semibold text-white tracking-tight">{cap.title}</h3>
                    <p className="text-xs text-slate-400 leading-relaxed">{cap.body}</p>
                  </SpotlightCard>
                </ScrollReveal>
              );
            })}
          </div>
        </section>

        {/* H3: Transparent Compute Tiers Table with Interactive Spot / On-Demand Toggle */}
        <section
          id="pricing"
          className="border-t border-white/[0.06] bg-[#090C12]/70"
        >
          <div className="max-w-6xl mx-auto px-5 py-16 sm:py-20 space-y-8">
            <div className="flex flex-wrap items-end justify-between gap-4">
              <div className="space-y-2 max-w-xl">
                <div className="text-[11px] font-mono uppercase tracking-[0.14em] text-emerald-400">
                  Transparent Compute Tiers
                </div>
                <h2 className="text-2xl sm:text-3xl font-semibold tracking-[-0.025em] text-white">
                  Direct cloud compute rates with hard spend caps.
                </h2>
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <div className="inline-flex items-center gap-1.5 text-xs font-mono text-slate-400">
                  <Cpu className="w-3.5 h-3.5 text-cyan-400" />
                  Per-second billing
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
                          className="absolute inset-0 rounded bg-emerald-500/15 border border-emerald-400/40"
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
                          className="absolute inset-0 rounded bg-cyan-400/15 border border-cyan-400/40"
                        />
                      )}
                      <span className="relative z-10">On-Demand</span>
                    </button>
                  </div>
                </LayoutGroup>
              </div>
            </div>

            <div
              data-testid="landing-pricing-table"
              className="exorig-panel rounded-lg overflow-x-auto"
            >
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-white/[0.08] bg-white/[0.015] font-mono text-[10px] uppercase tracking-[0.12em] text-slate-400">
                    <th className="py-3 px-4">Preset</th>
                    <th className="py-3 px-4">Hardware</th>
                    <th className="py-3 px-4">Spot Rate</th>
                    <th className="py-3 px-4">On-Demand</th>
                    <th className="py-3 px-4">Active Rate</th>
                    <th className="py-3 px-4">Best For</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/[0.06]">
                  {COMPUTE_TIERS.map((tier) => {
                    const activeRate =
                      pricingMode === 'spot' && tier.spot !== '—' ? tier.spot : tier.onDemand;
                    return (
                      <tr key={tier.preset} className="hover:bg-white/[0.02] transition">
                        <td className="py-3.5 px-4 font-mono font-semibold text-white whitespace-nowrap">
                          {tier.preset}
                        </td>
                        <td className="py-3.5 px-4 text-slate-300 whitespace-nowrap">
                          {tier.hardware}
                        </td>
                        <td
                          className={`py-3.5 px-4 font-mono tabular-nums whitespace-nowrap transition ${
                            pricingMode === 'spot'
                              ? 'font-semibold text-emerald-300'
                              : 'text-slate-500'
                          }`}
                        >
                          {tier.spot}
                        </td>
                        <td
                          className={`py-3.5 px-4 font-mono tabular-nums whitespace-nowrap transition ${
                            pricingMode === 'ondemand'
                              ? 'font-semibold text-cyan-200'
                              : 'text-slate-400'
                          }`}
                        >
                          {tier.onDemand}
                        </td>
                        <td className="py-3.5 px-4 whitespace-nowrap">
                          <span
                            data-testid={`pricing-active-rate-${tier.preset}`}
                            className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded font-mono tabular-nums text-[11px] border ${
                              pricingMode === 'spot' && tier.spot !== '—'
                                ? 'bg-emerald-500/12 border-emerald-400/35 text-emerald-200'
                                : 'bg-cyan-400/12 border-cyan-400/35 text-cyan-200'
                            }`}
                          >
                            {activeRate}
                          </span>
                        </td>
                        <td className="py-3.5 px-4 text-slate-400">{tier.bestFor}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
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
