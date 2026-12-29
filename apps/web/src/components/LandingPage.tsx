import React, { useEffect, useState } from 'react';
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

const CLI_INSTALL_CMD = 'curl -fsSL https://exorig.dev/install.sh | sh';

type HeroScenario = 'fleet' | 'spot' | 'showcase';

interface HeroScenarioSpec {
  id: HeroScenario;
  label: string;
  foremanTitle: string;
  foremanTask: string;
  nodes: Array<{
    id: string;
    name: string;
    agent: 'claude-code' | 'codex' | 'antigravity';
    os: 'linux' | 'windows';
    spec: string;
    rate: string;
    status: string;
    accent: string;
  }>;
  logs: Array<{ time: string; tag: string; msg: string; tone: 'cyan' | 'emerald' | 'amber' }>;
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
        accent: 'border-indigo-400/35',
      },
    ],
    logs: [
      { time: '09:41:02', tag: 'GIT', msg: 'git fetch origin -> 11s (ephemeral zero-leak token)', tone: 'cyan' },
      { time: '09:41:18', tag: 'BOARD', msg: 'Task #18 submitted rev c4f2a91 -> foreman approved', tone: 'emerald' },
      { time: '09:41:35', tag: 'SNAP', msg: 'Snapshot #12 saved cleanly to workspace volume', tone: 'cyan' },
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
        accent: 'border-indigo-400/35',
      },
    ],
    logs: [
      { time: '09:42:04', tag: 'SPOT', msg: 'AWS 2-min interruption notice received -> checkpointing', tone: 'amber' },
      { time: '09:42:47', tag: 'HEAL', msg: 'Self-healed Spot EC2 in 43s -> session resumed seamlessly', tone: 'emerald' },
      { time: '09:42:51', tag: 'EBS', msg: 'Orphaned volumes audited & cleaned automatically', tone: 'cyan' },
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
        accent: 'border-cyan-400/40',
      },
    ],
    logs: [
      { time: '09:44:10', tag: 'CMS', msg: 'Agent staged media/release/devlog in draft_only mode', tone: 'amber' },
      { time: '09:44:24', tag: 'APPROVE', msg: 'Owner clicked Approve & Publish -> live on handle.exorig.dev', tone: 'emerald' },
      { time: '09:44:29', tag: 'CDN', msg: 'Presigned attachment downloads active with counter', tone: 'cyan' },
    ],
  },
};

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
    gpu: 'CPU',
    spot: '$0.07/h',
    onDemand: '$0.18/h',
    bestFor: 'Fast coding agents, PR review, Foreman orchestration',
  },
  {
    preset: '8c16g',
    hardware: '8 vCPU · 16 GB RAM · Linux',
    gpu: 'CPU',
    spot: '$0.14/h',
    onDemand: '$0.36/h',
    bestFor: 'Large monorepo builds, full-stack test suites',
  },
  {
    preset: 'gpu-4c16g',
    hardware: '4 vCPU · 16 GB RAM · NVIDIA L4 (24 GB VRAM)',
    gpu: 'NVIDIA L4',
    spot: '$0.32/h',
    onDemand: '$0.81/h',
    bestFor: 'CUDA / Vulkan rendering, media generation, ML workloads',
  },
  {
    preset: 'win-gpu-8c32g',
    hardware: '8 vCPU · 32 GB RAM · NVIDIA L4 · Windows Desktop',
    gpu: 'NVIDIA L4',
    spot: '—',
    onDemand: '$1.35/h',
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
  const [copiedCli, setCopiedCli] = useState(false);

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.title = 'ExoRig — Autonomous Cloud Workstations for AI Agents';
    }
  }, []);

  const activeScenario = HERO_SCENARIOS[scenario];
  const consoleHref = resolveConsoleHref();
  const docsHref = resolveDocsHref();

  const handleCopyCli = async () => {
    try {
      await navigator.clipboard?.writeText(CLI_INSTALL_CMD);
    } catch {
      // clipboard blocked
    }
    setCopiedCli(true);
    window.setTimeout(() => setCopiedCli(false), 2000);
  };

  return (
    <div
      data-testid="exorig-landing-page"
      className="min-h-screen bg-[#07090D] text-slate-100 flex flex-col"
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
        {/* Hero Section */}
        <section className="exorig-dot-canvas border-b border-white/[0.06]">
          <div className="max-w-6xl mx-auto px-5 pt-16 pb-16 sm:pt-20 sm:pb-20 space-y-12">
            <div className="max-w-3xl mx-auto text-center space-y-6">
              <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full border border-cyan-400/25 bg-cyan-400/[0.06] text-[11px] font-mono text-cyan-200">
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 exorig-pulse-ring" />
                Autonomous Cloud Infrastructure · Multi-Agent &amp; GPU Ready
              </div>

              <h1 className="text-3xl sm:text-5xl font-semibold tracking-[-0.03em] text-white leading-[1.08]">
                Cloud workstations that ship code while you sleep.
              </h1>

              <p className="text-sm sm:text-base text-slate-400 max-w-2xl mx-auto leading-relaxed">
                Orchestrate autonomous Claude, Codex, and Antigravity fleets on self-healing AWS
                Spot &amp; NVIDIA L4 GPU workstations — protected by zero-leak Git &amp; secret
                proxies, with built-in <span className="font-mono text-slate-200">&lt;handle&gt;.exorig.dev</span>{' '}
                showcases.
              </p>

              {/* CTAs */}
              <div className="flex flex-wrap items-center justify-center gap-3 pt-1">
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

              {/* Interactive 1-Click CLI Install Bar */}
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
                  {copiedCli ? (
                    <>
                      <Check className="w-3 h-3 text-emerald-400" />
                      Copied
                    </>
                  ) : (
                    <>
                      <Copy className="w-3 h-3 text-cyan-400" />
                      Copy
                    </>
                  )}
                </button>
              </div>
            </div>

            {/* Live Animated Interactive Cloud Fleet Visual (HeroFleetCanvas) */}
            <div
              id="fleet"
              data-testid="hero-fleet-canvas"
              className="exorig-command-hero rounded-xl overflow-hidden"
            >
              {/* Window Chrome + Scenario Tabs */}
              <div className="px-4 py-3 border-b border-white/[0.08] bg-[#090D14]/90 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  <span className="h-2.5 w-2.5 rounded-full bg-white/15" />
                  <span className="h-2.5 w-2.5 rounded-full bg-white/15" />
                  <span className="h-2.5 w-2.5 rounded-full bg-emerald-400/70" />
                  <span className="ml-2 font-mono text-[11px] text-slate-400">
                    studio.exorig.dev · live fleet topology
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-1 bg-[#07090D] p-1 rounded-md border border-white/[0.08]">
                  {(Object.keys(HERO_SCENARIOS) as HeroScenario[]).map((key) => {
                    const item = HERO_SCENARIOS[key];
                    const active = scenario === key;
                    return (
                      <button
                        key={key}
                        type="button"
                        data-testid={`hero-scenario-tab-${key}`}
                        aria-pressed={active}
                        onClick={() => setScenario(key)}
                        className={`px-2.5 py-1 rounded text-[11px] font-medium transition cursor-pointer ${
                          active
                            ? 'bg-cyan-400/15 text-cyan-200 border border-cyan-400/35'
                            : 'text-slate-400 hover:text-slate-200 border border-transparent'
                        }`}
                      >
                        {item.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="p-5 sm:p-6 space-y-5">
                {/* Foreman Command Node */}
                <div className="max-w-xl mx-auto exorig-panel rounded-lg px-4 py-3 border-cyan-400/30 flex items-center justify-between gap-3">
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
                  <Sparkles className="w-4 h-4 text-cyan-400 shrink-0" />
                </div>

                {/* Animated SVG Data Paths */}
                <div className="hidden md:block -my-2">
                  <svg
                    viewBox="0 0 900 48"
                    className="w-full h-11 overflow-visible"
                    aria-hidden="true"
                  >
                    <path
                      d="M450 0 V20 C450 32 155 18 155 48"
                      fill="none"
                      stroke="rgba(34,211,238,0.22)"
                      strokeWidth="1.5"
                    />
                    <path
                      d="M450 0 V48"
                      fill="none"
                      stroke="rgba(16,185,129,0.26)"
                      strokeWidth="1.5"
                    />
                    <path
                      d="M450 0 V20 C450 32 745 18 745 48"
                      fill="none"
                      stroke="rgba(99,102,241,0.24)"
                      strokeWidth="1.5"
                    />
                    <path
                      d="M450 0 V20 C450 32 155 18 155 48"
                      fill="none"
                      stroke="#22D3EE"
                      strokeWidth="1.6"
                      className="exorig-svg-flow"
                    />
                    <path
                      d="M450 0 V48"
                      fill="none"
                      stroke="#34D399"
                      strokeWidth="1.6"
                      className="exorig-svg-flow"
                    />
                    <path
                      d="M450 0 V20 C450 32 745 18 745 48"
                      fill="none"
                      stroke="#818CF8"
                      strokeWidth="1.6"
                      className="exorig-svg-flow"
                    />
                  </svg>
                </div>

                {/* 3 Live Cloud Worker Nodes */}
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                  {activeScenario.nodes.map((node) => (
                    <div
                      key={node.id}
                      className={`exorig-worker-tile exorig-worker-tile-active rounded-lg p-3.5 space-y-2.5 ${node.accent}`}
                    >
                      <div className="flex items-start justify-between gap-2">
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

                      <div className="flex items-center gap-2 text-[11px] font-mono text-slate-300 pt-1.5 border-t border-white/[0.06]">
                        <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 animate-pulse shrink-0" />
                        <span className="truncate">{node.status}</span>
                      </div>
                    </div>
                  ))}
                </div>

                {/* Live Terminal Activity Strip */}
                <div
                  data-testid="hero-terminal-strip"
                  className="exorig-well rounded-md px-3.5 py-2.5 space-y-1.5 font-mono text-[11px]"
                >
                  {activeScenario.logs.map((entry) => (
                    <div key={entry.msg} className="flex items-center gap-2.5 min-w-0">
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
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Bento Capabilities Grid */}
        <section id="features" className="max-w-6xl mx-auto px-5 py-16 sm:py-20 space-y-8">
          <div className="space-y-2 max-w-2xl">
            <div className="text-[11px] font-mono uppercase tracking-[0.14em] text-cyan-400">
              Platform Architecture
            </div>
            <h2 className="text-2xl sm:text-3xl font-semibold tracking-[-0.025em] text-white">
              Built for autonomous engineering fleets, not ephemeral toy sandboxes.
            </h2>
          </div>

          <div
            data-testid="landing-bento-grid"
            className="grid grid-cols-1 md:grid-cols-6 gap-4"
          >
            {CAPABILITIES.map((cap, idx) => {
              const Icon = cap.icon;
              const spanCls = idx < 2 ? 'md:col-span-3' : 'md:col-span-2';
              return (
                <div
                  key={cap.title}
                  className={`${spanCls} exorig-panel exorig-panel-interactive rounded-lg p-5 space-y-3`}
                >
                  <div
                    className={`h-9 w-9 rounded-md border flex items-center justify-center ${cap.accent}`}
                  >
                    <Icon className="w-4 h-4" />
                  </div>
                  <h3 className="text-sm font-semibold text-white tracking-tight">{cap.title}</h3>
                  <p className="text-xs text-slate-400 leading-relaxed">{cap.body}</p>
                </div>
              );
            })}
          </div>
        </section>

        {/* Transparent Compute Tiers Table */}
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
              <div className="inline-flex items-center gap-1.5 text-xs font-mono text-slate-400">
                <Cpu className="w-3.5 h-3.5 text-cyan-400" />
                Per-second billing · Auto-stop on idle &amp; budget limit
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
                    <th className="py-3 px-4">Best For</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/[0.06]">
                  {COMPUTE_TIERS.map((tier) => (
                    <tr key={tier.preset} className="hover:bg-white/[0.02] transition">
                      <td className="py-3.5 px-4 font-mono font-semibold text-white whitespace-nowrap">
                        {tier.preset}
                      </td>
                      <td className="py-3.5 px-4 text-slate-300 whitespace-nowrap">
                        {tier.hardware}
                      </td>
                      <td className="py-3.5 px-4 font-mono tabular-nums font-semibold text-emerald-300 whitespace-nowrap">
                        {tier.spot}
                      </td>
                      <td className="py-3.5 px-4 font-mono tabular-nums text-slate-300 whitespace-nowrap">
                        {tier.onDemand}
                      </td>
                      <td className="py-3.5 px-4 text-slate-400">{tier.bestFor}</td>
                    </tr>
                  ))}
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
