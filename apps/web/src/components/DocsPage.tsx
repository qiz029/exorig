import React, { useEffect, useState } from 'react';
import {
  ArrowLeft,
  BookOpen,
  Boxes,
  Check,
  Copy,
  Cpu,
  Download,
  ExternalLink,
  FileCode2,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Terminal,
} from 'lucide-react';
import { GitHubRepoLink } from './GitHubRepoLink';

interface DocsPageProps {
  isAuthenticated: boolean;
  onBackToConsole: () => void;
}

interface ReleaseArtifact {
  url: string;
  sha256: string;
  size: number;
}

interface ReleaseManifest {
  version: string;
  released_at?: string;
  min_supported_version?: string;
  skill_sha256?: string;
  notes?: string;
  artifacts?: Record<string, ReleaseArtifact>;
}

const INSTALL_SH_CMD = 'curl -fsSL https://app.exorig.dev/install.sh | sh';
const INSTALL_PS1_CMD = 'irm https://app.exorig.dev/install.ps1 | iex';

const MCP_JSON_SNIPPET = `{
  "mcpServers": {
    "exorig": {
      "command": "exorig",
      "args": ["mcp"]
    }
  }
}`;

const AGENT_SETUP_PROMPT = [
  'Please help me install and configure ExoRig using the official agent-native guides:',
  '- Read https://app.exorig.dev/llms.txt and https://app.exorig.dev/skill.md',
  '',
  'Walk me through these steps:',
  '1. Install the ExoRig CLI (`curl -fsSL https://app.exorig.dev/install.sh | sh` on macOS/Linux or `irm https://app.exorig.dev/install.ps1 | iex` on Windows), which also installs the local `exorig-setup` skill.',
  '2. Optionally register the built-in MCP server (`exorig mcp`).',
  '3. Run `exorig login` (auto Device Flow on WorkOS) so I can approve sign-in in my browser, then verify `exorig whoami --json`.',
  '4. Complete workspace setup (`exorig tenant bootstrap` or `exorig tenant redeem <code>`).',
  '5. Ask which local AI subscriptions (Claude Code, Codex, Antigravity) I want to sync via `exorig credentials sync <claude|codex|antigravity> --label "..."` (never read or print plaintext secrets into chat).',
  '6. Connect GitHub (`exorig git connect` or `exorig git sync --from-gh`), create a project, mount my repositories, and help me launch my first cloud agent.',
].join('\n');

const FULL_DOCS_MARKDOWN = `# ExoRig CLI, MCP & Agent-Native Documentation

> Canonical URLs:
> - Docs: https://app.exorig.dev/docs
> - llms.txt: https://app.exorig.dev/llms.txt
> - Setup Skill: https://app.exorig.dev/skill.md
> - Installer (macOS/Linux): https://app.exorig.dev/install.sh
> - Installer (Windows): https://app.exorig.dev/install.ps1
> - Latest Release Manifest: https://app.exorig.dev/releases/latest.json

## 1. Quickstart & Install

macOS / Linux:
\`\`\`sh
${INSTALL_SH_CMD}
\`\`\`

Windows PowerShell:
\`\`\`powershell
${INSTALL_PS1_CMD}
\`\`\`

## 2. MCP Server (\`exorig mcp\`)

\`\`\`json
${MCP_JSON_SNIPPET}
\`\`\`

Claude Code one-liner:
\`\`\`sh
claude mcp add exorig -- exorig mcp
\`\`\`

## 3. Core CLI Commands (all support \`--json\`)

- \`exorig login\` — Sign in via browser device approval (auto Device Flow on WorkOS; pass \`--pkce\` to force localhost PKCE)
- \`exorig whoami --json\` — Inspect signed-in identity, workspace, and onboarding status
- \`exorig tenant bootstrap --name "My Workspace" --budget 150 --max-workers 4\`
- \`exorig tenant redeem <invite-code>\`
- \`exorig credentials sync <claude|codex|antigravity> --label "Account #1"\`
- \`exorig credentials list --json\`
- \`exorig git status --json\` / \`exorig git connect\` / \`exorig git repos --json\` / \`exorig git sync --from-gh\`
- \`exorig project list --json\` / \`exorig project create "<name>" --default-image <tag>\` / \`exorig project update <id> --default-image <tag>\`
- \`exorig worker spawn --project <id> --agent claude-code --preset code-cpu --vcpu 8 --model claude-opus-4-7 --effort high --auto-push-branch exorig/work --auto-push-interval 15\`
- \`exorig worker spawn --preset desktop-gpu --disk-gb 500 --data-disk-gb 1000 --data-disk-type st1\` — Persistent Windows GPU with expandable C: SSD and large D: HDD/SSD data disk
- \`exorig worker spawn --preset gpu-render --auto-artifacts-dir /workspace/output\` — Automatically collect images, videos, 3D models, and reports after every completed turn
- \`exorig worker prompt <worker-id> --prompt "<instruction>" [--model <id>] [--effort <level>]\` / \`exorig worker queue add|list|clear <worker-id>\`
- \`exorig worker interrupt <worker-id>\` / \`exorig worker steer <worker-id> "<prompt>"\` — Cancel active turn cleanly or pivot immediately while preserving session history
- \`exorig worker wait <worker-id> [--timeout 30m] [--all]\` / \`exorig worker watch [--worker <id>]\` — Block until turn/queue finishes or stream live workspace events
- \`exorig worker push [<worker-id>] [--branch <name>] [--dry-run] [--include-dirty] [--pr]\` — Safe defaults: pushes committed changes only without opening a PR (migration from old push behavior: \`exorig worker push <id> --include-dirty --pr\`) / \`exorig worker sync <worker-id> [--merge | --rebase] [--ref main]\`
- \`exorig worker logs <worker-id> --readable --follow\` / \`exorig worker artifacts <worker-id>\` / \`exorig worker pull-artifacts <worker-id> --dir /workspace/output\` / \`exorig artifact upload-dir ./out --worker <id> --ext ".png,.mp4,.glb,.json"\`
- \`exorig worker list --json\` / \`exorig worker ttl [<worker-id>] --json\` / \`exorig worker extend <worker-id> --add-minutes 120\` / \`exorig worker stop|resume|delete [--force] <worker-id>\` (safe delete verifies instance & volume cleanup and guards unpushed commits unless \`--force\`)
- \`exorig desktop open <worker-id> [--no-browser]\` (alias: \`exorig dcv open <worker-id>\`) — Launch live remote desktop session in browser
- \`exorig board state|read|wait|watch|post [--project <id>]\` — Per-project append-only event board (auto-authenticates inside cloud workers via \`EXORIG_BOARD_TOKEN\`)
- \`exorig board task create|claim|renew|release|submit|review\` — Supports resubmission history (omit \`--lease\` to resubmit from \`submitted\`/\`rejected\`) & revision-pinned approval (\`--revision <N> --commit <sha>\`) / \`exorig board lock acquire|release\` / \`exorig board round start|pause|resume|budget\` / \`exorig account overview\`
- \`exorig connector templates|list|add|update|delete|audit\` (\`--cost-per-call\`, \`--endpoint-cost\`) / \`exorig tool list|guide|call|run\` — Zero-leak external API secret vault, per-call round budget cost tracking (80% warning, 100% cap gate + graceful push/snapshot stop), dynamic usage guides & async HTTP proxy (auto-authenticates inside workers)
- \`exorig showcase status|profile|project|media|release|post\` — Manage your public project showcase CMS (media reorder, avatar/banner upload, devlog posts, client releases, agent draft staging, and 1-click approval) on \`https://<handle>.exorig.dev\`
- \`exorig checkpoint list --json\` / \`exorig checkpoint export <checkpoint-id> --policy manifest-pointer\`
- \`exorig skill status --json\` / \`exorig skill install --json\`
- \`exorig upgrade --check\` / \`exorig upgrade\`
- \`exorig version --json\`

## 4. Upgrades & Security

- \`exorig upgrade\` verifies SHA256 digests against https://app.exorig.dev/releases/latest.json before swapping the binary atomically, then runs \`exorig skill install\` so your installed skill stays locked to the CLI version.
- Credential sync reads local files/env directly inside the compiled binary and uploads over HTTPS — zero plaintext tokens are ever echoed or returned.
`;

const MCP_TOOLS: Array<{ name: string; purpose: string }> = [
  { name: 'exorig_status', purpose: 'Inspect operator identity, onboarding state, budget usage, projects, and active cloud agents' },
  { name: 'exorig_bootstrap_workspace', purpose: 'Create initial workspace with spend cap and concurrency limit (workspace owner)' },
  { name: 'exorig_redeem_invite', purpose: 'Redeem a single-use invite code to join or provision a workspace' },
  { name: 'exorig_list_credentials', purpose: 'List saved AI subscriptions & API keys (masked last-4 metadata only)' },
  { name: 'exorig_sync_credential', purpose: 'Read local subscription credentials directly into the encrypted vault with zero plaintext output' },
  { name: 'exorig_github_status', purpose: 'Inspect connected GitHub App installations, install URL, and PAT fallback status' },
  { name: 'exorig_list_github_repos', purpose: 'List authorized private and public GitHub repositories for one-click mounting' },
  { name: 'exorig_list_projects', purpose: 'List projects and their mounted Git repositories' },
  { name: 'exorig_create_project', purpose: 'Create a logical project container for repos, activity stream, and checkpoints' },
  { name: 'exorig_add_project_repo', purpose: 'Mount an external Git repository into a project at /workspace/<path>' },
  { name: 'exorig_list_workers', purpose: 'List cloud agents and machine states (optionally filtered by project_id)' },
  { name: 'exorig_spawn_worker', purpose: 'Launch a cloud agent with named preset (4c8g..win-gpu-8c32g), spot shorthand, ttl_max_minutes/ttl_idle_minutes, model/effort, custom image_id, auto-push branch, and provider routing' },
  { name: 'exorig_worker_ttl', purpose: 'Inspect both sandbox remaining TTL and active claimed task lease TTLs (zero arguments inside workers)' },
  { name: 'exorig_worker_extend', purpose: 'Dynamically extend a running worker max TTL deadline without restarting (owner/foreman)' },
  { name: 'exorig_prompt_worker', purpose: 'Send a follow-up prompt instruction to a running cloud agent (supports model/effort overrides)' },
  { name: 'exorig_worker_interrupt', purpose: 'Interrupt a running agent turn cleanly while preserving session history' },
  { name: 'exorig_worker_steer', purpose: 'Interrupt any active turn and steer the agent immediately onto a new prompt' },
  { name: 'exorig_worker_wait', purpose: 'Wait until the active turn (or entire prompt queue) completes, errors, or times out' },
  { name: 'exorig_queue_prompts', purpose: 'Enqueue multiple prompts into a worker server-side queue for autonomous sequential execution' },
  { name: 'exorig_push_worker', purpose: 'Push committed changes on a worker branch (safe defaults: committed-only, create_pr=false, supports dry_run=true; opt into include_dirty/create_pr)' },
  { name: 'exorig_worker_sync', purpose: 'Fetch latest origin refs inside a running worker repository without storing Git credentials on disk' },
  { name: 'exorig_worker_logs', purpose: 'Stream or inspect live worker boot, agent output, and snapshot logs with incremental cursor' },
  { name: 'exorig_stop_worker', purpose: 'Snapshot workspace state and stop the underlying cloud machine' },
  { name: 'exorig_resume_worker', purpose: 'Resume a stopped worker asynchronously from its latest snapshot' },
  { name: 'exorig_delete_worker', purpose: 'Safely delete a worker (verifies EC2 termination & volume cleanup; blocks on unpushed commits unless force=true)' },
  { name: 'exorig_list_artifacts', purpose: 'List S3 artifacts and presigned preview URLs for a worker' },
  { name: 'exorig_pull_artifact', purpose: 'Pull a file from worker /workspace or /scratch into S3 artifacts for instant preview' },
  { name: 'exorig_pull_artifacts_dir', purpose: 'Pull all matching files (images, MP4/WebM videos, .glb/.gltf 3D models, JSON reports) from a worker directory into S3 artifacts' },
  { name: 'exorig_list_checkpoints', purpose: 'List verified semantic checkpoints for a project' },
  { name: 'exorig_export_checkpoint', purpose: 'Export a checkpoint to a dedicated exorig/cp-* GitHub Pull Request branch' },
  { name: 'exorig_board_state', purpose: 'Read server-computed projected task board state (Open / In Progress / Pending Review)' },
  { name: 'exorig_board_read', purpose: 'Tail append-only project board events after a sequence cursor' },
  { name: 'exorig_board_wait', purpose: 'Block until new project board events arrive (chunked at <=45s)' },
  { name: 'exorig_board_post', purpose: 'Append a note or correction event to the project board' },
  { name: 'exorig_board_task_create', purpose: 'Create a new open task on the project board with optional VCS base revision and exclusive lock paths' },
  { name: 'exorig_board_task_claim', purpose: 'Atomically claim an open task (and acquire declared exclusive path locks) with a fenced lease token' },
  { name: 'exorig_board_task_renew', purpose: 'Renew an active task lease before expiration' },
  { name: 'exorig_board_task_submit', purpose: 'Submit completed work for a claimed task using the valid lease token and optional submitted revision' },
  { name: 'exorig_board_task_review', purpose: 'Approve, reject, or cancel a submitted task' },
  { name: 'exorig_board_lock_acquire', purpose: 'Atomically acquire exclusive board locks on normalized non-mergeable file paths' },
  { name: 'exorig_board_lock_release', purpose: 'Release exclusive board path locks by path, task, or lease token' },
  { name: 'exorig_board_round', purpose: 'Start, pause, resume, or set USD spend budget for a project board round' },
  { name: 'exorig_tool_list', purpose: 'List authorized external API tool connectors for the current project (zero secrets; works inside cloud workers)' },
  { name: 'exorig_tool_guide', purpose: 'Read the concise usage guide (model discovery, pricing, examples) for an authorized external API tool' },
  { name: 'exorig_tool_call', purpose: 'Call an external API (fal.ai, OpenAI, Replicate, ElevenLabs, custom) through the zero-leak Hub proxy' },
  { name: 'exorig_tool_run', purpose: 'Run an async external API job with automatic proxy queue polling and optional media download (--save-dir)' },
  { name: 'exorig_connector_list', purpose: 'List configured workspace API connectors with masked hints, host allowlists, and usage (owner/foreman)' },
  { name: 'exorig_account_overview', purpose: 'Inspect global machine concurrency cap, monthly spend, and cross-project board rollups' },
];

const CLI_COMMANDS: Array<{ cmd: string; description: string }> = [
  { cmd: 'exorig login [--pkce]', description: 'Authenticate via browser approval (auto Device Flow on WorkOS)' },
  { cmd: 'exorig whoami --json', description: 'Show authenticated user, workspace ID, and onboarding state' },
  { cmd: 'exorig tenant bootstrap [flags]', description: 'Provision the initial workspace (owner only)' },
  { cmd: 'exorig tenant redeem <code>', description: 'Redeem an invite code to join a workspace' },
  { cmd: 'exorig credentials sync <provider>', description: 'Sync local Claude/Codex/Antigravity subscriptions without echoing secrets' },
  { cmd: 'exorig credentials list --json', description: 'List connected AI accounts (masked last-4 only)' },
  { cmd: 'exorig git status / connect / repos', description: 'Manage GitHub App installations and list accessible repositories' },
  { cmd: 'exorig git sync --from-gh', description: 'Upload a Fine-Grained GitHub PAT directly from gh CLI without printing plaintext' },
  { cmd: 'exorig project list / create / repo add', description: 'Manage projects and multi-repository workspace mounts' },
  { cmd: 'exorig project update <id> --default-image <tag>', description: 'Set a default container environment image inherited by all project workers' },
  { cmd: 'exorig worker presets [--json]', description: 'List all 6 named machine presets (4c8g, 8c16g, 16c32g, gpu-4c16g, gpu-8c32g, win-gpu-8c32g) with specs and OD/Spot rates' },
  { cmd: 'exorig worker spawn --preset <tier> [--spot] [--model <id>]', description: 'Launch cloud agents with named presets (4c8g..win-gpu-8c32g), --spot (-60% Linux), --disk-gb / --data-disk-gb, or --auto-push-branch' },
  { cmd: 'exorig worker prompt <id> --prompt "..." [--model]', description: 'Send a follow-up task prompt (exits non-zero on error stop_reason)' },
  { cmd: 'exorig worker queue add|list|clear <id>', description: 'Enqueue, inspect, or clear autonomous server-side prompt queues' },
  { cmd: 'exorig worker interrupt / steer <id> "<prompt>"', description: 'Interrupt an active turn cleanly or pivot immediately while preserving session context' },
  { cmd: 'exorig worker wait / watch <id>', description: 'Block until turn/queue finishes (--all, --timeout) or stream live events' },
  { cmd: 'exorig worker push [<id>] [--dry-run] [--include-dirty] [--pr]', description: 'Safe defaults: push committed changes only without opening a PR (migration from old behavior: exorig worker push <id> --include-dirty --pr)' },
  { cmd: 'exorig worker sync <id> [--merge|--rebase]', description: 'Fetch, merge, or rebase latest origin refs inside a running worker without storing Git credentials on disk' },
  { cmd: 'exorig worker logs <id> [--readable] --follow', description: 'Stream concise readable or raw worker logs with automatic token refresh' },
  { cmd: 'exorig worker artifacts / pull-artifacts <id> --dir <dir>', description: 'List preview artifacts or pull single files / entire folders directly from a running worker' },
  { cmd: 'exorig artifact upload-dir <dir> --worker <id> [--ext ...]', description: 'Batch-upload matching local files (PNG, MP4, GLB, JSON reports) via presigned URLs' },
  { cmd: 'exorig worker list / ttl / extend / stop / resume / delete', description: 'Inspect workers & remaining sandbox/task TTL, extend live deadlines (+add-minutes), snapshot-stop, resume, and delete' },
  { cmd: 'exorig board state / read / wait / watch / post', description: 'Coordinate multiple workers via per-project append-only event board (auto-auth inside workers)' },
  { cmd: 'exorig board task create|claim|renew|submit|review', description: 'Atomic leased task handoff with VCS revision tracking (--base-rev/--rev), --lock paths, and approval review' },
  { cmd: 'exorig board lock acquire|release --path <p>...', description: 'Acquire or release atomic exclusive file locks on non-mergeable project paths' },
  { cmd: 'exorig board round start|pause|resume|budget', description: 'Manage project rounds and per-round USD spend caps' },
  { cmd: 'exorig connector templates|list|add|update|delete|audit', description: 'Store and rotate external API keys in the zero-leak vault with host allowlists and rate limits' },
  { cmd: 'exorig tool list / guide / call / run', description: 'Discover external APIs, read usage guides, call endpoints, or run async queue jobs with automatic media download' },
  { cmd: 'exorig account overview --json', description: 'Read-only global machine cap, monthly spend, and cross-project rollups' },
  { cmd: 'exorig desktop open <id> [--no-browser]', description: 'Open an interactive Windows GPU remote desktop session in your browser (alias: dcv open)' },
  { cmd: 'exorig checkpoint list / export', description: 'Inspect checkpoints and open GitHub Pull Requests on exorig/cp-* branches' },
  { cmd: 'exorig skill status / install', description: 'Verify or reinstall the embedded exorig-setup agent skill across local editors' },
  { cmd: 'exorig upgrade [--check]', description: 'SHA256-verified atomic self-upgrade with automatic embedded skill sync' },
  { cmd: 'exorig version --json', description: 'Print CLI version, commit SHA, build timestamp, platform, and skill SHA256' },
];

const NAV_SECTIONS = [
  { id: 'quickstart', label: 'Quickstart & Install' },
  { id: 'agent-setup', label: 'Agent-Native Setup' },
  { id: 'mcp', label: 'MCP Server' },
  { id: 'cli', label: 'CLI Reference' },
  { id: 'upgrades-security', label: 'Upgrades & Security' },
];

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const DocsPage: React.FC<DocsPageProps> = ({ isAuthenticated, onBackToConsole }) => {
  const [osTab, setOsTab] = useState<'unix' | 'windows'>('unix');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [manifest, setManifest] = useState<ReleaseManifest | null>(null);

  useEffect(() => {
    if (typeof fetch !== 'function') return;
    let cancelled = false;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    fetch('/releases/latest.json', {
      headers: { Accept: 'application/json' },
      signal: controller?.signal,
    })
      .then(async (res) => {
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as ReleaseManifest;
        if (!cancelled && data && typeof data.version === 'string') {
          setManifest(data);
        }
      })
      .catch(() => {
        // Optional progressive enhancement — silently hidden when manifest is unavailable
      });

    return () => {
      cancelled = true;
      controller?.abort();
    };
  }, []);

  const copyText = async (text: string, key: string) => {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard) {
        await navigator.clipboard.writeText(text);
      }
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((curr) => (curr === key ? null : curr));
      }, 2200);
    } catch {
      // Clipboard blocked in restricted context
    }
  };

  const activeInstallCmd = osTab === 'unix' ? INSTALL_SH_CMD : INSTALL_PS1_CMD;
  const artifactEntries = manifest?.artifacts ? Object.entries(manifest.artifacts) : [];

  return (
    <div className="min-h-screen exorig-hero-glow text-slate-100 flex flex-col">
      {/* Sticky Top Bar */}
      <header className="sticky top-0 z-30 min-h-12 border-b border-white/[0.07] bg-[#0A0D13]/90 backdrop-blur-md px-5 py-2">
        <div className="max-w-6xl mx-auto flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={onBackToConsole}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-white/[0.08] bg-white/[0.03] hover:bg-white/[0.06] hover:border-white/[0.14] text-slate-200 text-xs font-medium transition cursor-pointer"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              {isAuthenticated ? 'Back to Console' : 'Sign In'}
            </button>

            <div className="flex items-center gap-2">
              <div className="h-7 w-7 rounded-md bg-cyan-400/12 border border-cyan-400/30 flex items-center justify-center text-cyan-400">
                <Boxes className="w-4 h-4" />
              </div>
              <span className="text-sm font-semibold text-white tracking-tight">ExoRig Docs &amp; CLI</span>
              {manifest?.version && (
                <span className="text-[11px] font-mono tabular-nums px-2 py-0.5 rounded bg-emerald-500/10 text-emerald-300 border border-emerald-500/25">
                  v{manifest.version.replace(/^v/, '')}
                </span>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <a
              href="/llms.txt"
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-white/[0.08] bg-white/[0.03] hover:bg-white/[0.06] hover:border-white/[0.14] text-[11px] font-mono text-slate-300 hover:text-white transition"
            >
              /llms.txt
              <ExternalLink className="w-3 h-3" />
            </a>
            <a
              href="/skill.md"
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-white/[0.08] bg-white/[0.03] hover:bg-white/[0.06] hover:border-white/[0.14] text-[11px] font-mono text-slate-300 hover:text-white transition"
            >
              /skill.md
              <ExternalLink className="w-3 h-3" />
            </a>
            <GitHubRepoLink />
            <button
              type="button"
              onClick={() => void copyText(FULL_DOCS_MARKDOWN, 'full-docs')}
              className="inline-flex items-center gap-1.5 px-3 py-1 rounded-md bg-cyan-400 hover:bg-cyan-300 text-slate-950 font-medium text-xs transition cursor-pointer"
            >
              {copiedKey === 'full-docs' ? (
                <>
                  <Check className="w-3.5 h-3.5" />
                  Copied Markdown
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5" />
                  Copy Full Docs for Agent (Markdown)
                </>
              )}
            </button>
          </div>
        </div>
      </header>

      {/* Main Content Layout */}
      <div className="max-w-6xl w-full mx-auto px-5 py-8 flex flex-col lg:flex-row gap-8 flex-1">
        {/* Sticky Sidebar Section Nav */}
        <aside className="lg:w-52 shrink-0">
          <nav className="lg:sticky lg:top-20 space-y-0.5">
            <div className="px-2.5 pb-2 text-[10px] font-mono uppercase tracking-[0.12em] text-slate-500">
              On This Page
            </div>
            {NAV_SECTIONS.map((sec) => (
              <a
                key={sec.id}
                href={`#${sec.id}`}
                className="block px-2.5 py-1.5 rounded-md text-xs font-medium text-slate-400 hover:text-white hover:bg-white/[0.04] transition"
              >
                {sec.label}
              </a>
            ))}
          </nav>
        </aside>

        {/* Documentation Sections */}
        <main className="flex-1 min-w-0 space-y-8 pb-16">
          {/* Intro Hero */}
          <div className="space-y-2.5">
            <div className="inline-flex items-center gap-1.5 text-[11px] font-mono px-2.5 py-0.5 rounded bg-white/[0.04] border border-white/[0.09] text-cyan-400">
              <BookOpen className="w-3.5 h-3.5" />
              Developer &amp; Agent Documentation
            </div>
            <h1 className="text-2xl sm:text-3xl font-semibold tracking-tight text-white">
              Install the ExoRig CLI &amp; Connect Your Coding Agent
            </h1>
            <p className="text-sm text-slate-400 max-w-2xl leading-relaxed">
              Manage cloud workspaces, sync local AI subscriptions securely, mount private GitHub repositories,
              launch GPU/CPU agents, and open Pull Requests from your terminal or directly inside Claude Code, Codex,
              and Antigravity.
            </p>
          </div>

          {/* 1. Quickstart & Install */}
          <section id="quickstart" className="scroll-mt-20 exorig-panel rounded-lg overflow-hidden">
            <div className="px-5 py-3.5 border-b border-white/[0.07] bg-white/[0.015] flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <div className="h-7 w-7 rounded-md bg-white/[0.04] border border-white/[0.08] flex items-center justify-center text-cyan-400">
                  <Download className="w-3.5 h-3.5" />
                </div>
                <div>
                  <h2 className="text-sm font-semibold tracking-tight text-white">Quickstart &amp; Install</h2>
                  <p className="text-xs text-slate-400">
                    Single-binary Go CLI with SHA256 verification and automatic embedded skill installation
                  </p>
                </div>
              </div>

              <div className="inline-flex exorig-well rounded-md p-0.5 text-xs">
                <button
                  type="button"
                  onClick={() => setOsTab('unix')}
                  className={`px-2.5 py-1 rounded font-medium transition cursor-pointer ${
                    osTab === 'unix'
                      ? 'bg-white/[0.09] text-white'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  macOS / Linux
                </button>
                <button
                  type="button"
                  onClick={() => setOsTab('windows')}
                  className={`px-2.5 py-1 rounded font-medium transition cursor-pointer ${
                    osTab === 'windows'
                      ? 'bg-white/[0.09] text-white'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Windows PowerShell
                </button>
              </div>
            </div>

            <div className="p-5 space-y-4">
              <div className="exorig-well rounded-md p-3.5 flex flex-wrap items-center justify-between gap-3">
                <code className="font-mono text-xs sm:text-sm text-cyan-300 break-all">{activeInstallCmd}</code>
                <button
                  type="button"
                  onClick={() => void copyText(activeInstallCmd, `install-${osTab}`)}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-white/[0.09] bg-white/[0.04] hover:bg-white/[0.08] text-xs font-medium text-slate-200 transition cursor-pointer shrink-0"
                >
                  {copiedKey === `install-${osTab}` ? (
                    <>
                      <Check className="w-3.5 h-3.5 text-emerald-400" />
                      Copied
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5" />
                      Copy Command
                    </>
                  )}
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
                <div className="exorig-well rounded-md p-3 space-y-1">
                  <div className="font-mono text-cyan-400">1. Authenticate</div>
                  <div className="font-mono text-[11px] text-slate-300">exorig login</div>
                </div>
                <div className="exorig-well rounded-md p-3 space-y-1">
                  <div className="font-mono text-cyan-400">2. Sync Subscription</div>
                  <div className="font-mono text-[11px] text-slate-300">exorig credentials sync claude</div>
                </div>
                <div className="exorig-well rounded-md p-3 space-y-1">
                  <div className="font-mono text-cyan-400">3. Launch &amp; Push PR</div>
                  <div className="font-mono text-[11px] text-slate-300">exorig worker spawn --vcpu 8</div>
                </div>
              </div>

              {artifactEntries.length > 0 && (
                <div className="exorig-well rounded-md p-4 space-y-2.5">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-semibold text-white">
                      Direct Binary Downloads (v{manifest?.version.replace(/^v/, '')})
                    </span>
                    <a
                      href="/releases/latest.json"
                      target="_blank"
                      rel="noreferrer"
                      className="font-mono text-[11px] text-cyan-400 hover:text-cyan-300"
                    >
                      releases/latest.json
                    </a>
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                    {artifactEntries.map(([platform, art]) => (
                      <a
                        key={platform}
                        href={art.url}
                        className="rounded-md border border-white/[0.08] bg-[#0E1218] hover:border-white/[0.16] px-3 py-2 flex items-center justify-between gap-2 text-xs transition"
                      >
                        <div className="min-w-0">
                          <div className="font-mono text-slate-100 font-medium">{platform}</div>
                          <div className="font-mono text-[10px] text-slate-500 truncate">
                            sha256: {art.sha256.slice(0, 16)}…
                          </div>
                        </div>
                        <span className="text-[11px] font-mono tabular-nums text-cyan-400 shrink-0">
                          {formatFileSize(art.size) || 'Download'}
                        </span>
                      </a>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </section>

          {/* 2. Agent-Native Setup */}
          <section id="agent-setup" className="scroll-mt-20 exorig-panel rounded-lg overflow-hidden">
            <div className="px-5 py-3.5 border-b border-white/[0.07] bg-white/[0.015] flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <div className="h-7 w-7 rounded-md bg-cyan-400/12 border border-cyan-400/30 flex items-center justify-center text-cyan-400">
                  <Sparkles className="w-3.5 h-3.5" />
                </div>
                <div>
                  <h2 className="text-sm font-semibold tracking-tight text-white">Agent-Native Setup</h2>
                  <p className="text-xs text-slate-400">
                    Paste one prompt into Claude Code, Codex, or Antigravity to set up ExoRig end-to-end
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={() => void copyText(AGENT_SETUP_PROMPT, 'agent-prompt')}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-cyan-400 hover:bg-cyan-300 text-slate-950 font-medium text-xs transition cursor-pointer"
              >
                {copiedKey === 'agent-prompt' ? (
                  <>
                    <Check className="w-3.5 h-3.5" />
                    Prompt Copied
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5" />
                    Copy Agent Setup Prompt
                  </>
                )}
              </button>
            </div>

            <div className="p-5 space-y-4">
              <pre className="exorig-well rounded-md p-4 font-mono text-[11px] text-slate-200 whitespace-pre-wrap leading-relaxed">
                {AGENT_SETUP_PROMPT}
              </pre>

              <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-mono">
                <span className="text-slate-400 mr-1">Machine-readable endpoints:</span>
                {[
                  { label: '/llms.txt', href: '/llms.txt' },
                  { label: '/skill.md', href: '/skill.md' },
                  { label: '/install.sh', href: '/install.sh' },
                  { label: '/releases/latest.json', href: '/releases/latest.json' },
                ].map((ep) => (
                  <a
                    key={ep.href}
                    href={ep.href}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-white/[0.08] bg-white/[0.03] hover:bg-white/[0.06] hover:border-white/[0.14] text-slate-300 hover:text-white transition"
                  >
                    <FileCode2 className="w-3 h-3 text-cyan-400" />
                    {ep.label}
                  </a>
                ))}
              </div>
            </div>
          </section>

          {/* 3. MCP Server */}
          <section id="mcp" className="scroll-mt-20 exorig-panel rounded-lg overflow-hidden">
            <div className="px-5 py-3.5 border-b border-white/[0.07] bg-white/[0.015] flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <div className="h-7 w-7 rounded-md bg-white/[0.04] border border-white/[0.08] flex items-center justify-center text-emerald-400">
                  <Cpu className="w-3.5 h-3.5" />
                </div>
                <div>
                  <h2 className="text-sm font-semibold tracking-tight text-white">MCP Server (exorig mcp)</h2>
                  <p className="text-xs text-slate-400">
                    Expose ExoRig as a native Model Context Protocol stdio tool server in Claude Code, Codex, or Antigravity
                  </p>
                </div>
              </div>
            </div>

            <div className="p-5 space-y-5">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="space-y-2">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-medium text-slate-300">MCP Client JSON Config</span>
                    <button
                      type="button"
                      onClick={() => void copyText(MCP_JSON_SNIPPET, 'mcp-json')}
                      className="inline-flex items-center gap-1 text-[11px] font-mono text-cyan-400 hover:text-cyan-300 cursor-pointer"
                    >
                      {copiedKey === 'mcp-json' ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                      {copiedKey === 'mcp-json' ? 'Copied' : 'Copy JSON'}
                    </button>
                  </div>
                  <pre className="exorig-well rounded-md p-3.5 font-mono text-xs text-emerald-200 overflow-x-auto">
                    {MCP_JSON_SNIPPET}
                  </pre>
                </div>

                <div className="space-y-2">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-medium text-slate-300">Claude Code Quick Registration</span>
                    <button
                      type="button"
                      onClick={() => void copyText('claude mcp add exorig -- exorig mcp', 'claude-mcp')}
                      className="inline-flex items-center gap-1 text-[11px] font-mono text-cyan-400 hover:text-cyan-300 cursor-pointer"
                    >
                      {copiedKey === 'claude-mcp' ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                      {copiedKey === 'claude-mcp' ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                  <pre className="exorig-well rounded-md p-3.5 font-mono text-xs text-cyan-200 overflow-x-auto">
                    {`claude mcp add exorig -- exorig mcp\n\n# Verify stdio server responds cleanly\nexorig version --json`}
                  </pre>
                </div>
              </div>

              <div className="overflow-x-auto exorig-well rounded-md">
                <table className="w-full text-left text-xs">
                  <thead className="bg-white/[0.02] text-slate-400 font-mono text-[11px]">
                    <tr>
                      <th className="px-4 py-2.5 border-b border-white/[0.06]">MCP Tool</th>
                      <th className="px-4 py-2.5 border-b border-white/[0.06]">Description</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/[0.05]">
                    {MCP_TOOLS.map((tool) => (
                      <tr key={tool.name} className="hover:bg-white/[0.02]">
                        <td className="px-4 py-2.5 font-mono text-cyan-300 whitespace-nowrap">{tool.name}</td>
                        <td className="px-4 py-2.5 text-slate-300">{tool.purpose}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </section>

          {/* 4. CLI Reference */}
          <section id="cli" className="scroll-mt-20 exorig-panel rounded-lg overflow-hidden">
            <div className="px-5 py-3.5 border-b border-white/[0.07] bg-white/[0.015] flex items-center gap-2.5">
              <div className="h-7 w-7 rounded-md bg-white/[0.04] border border-white/[0.08] flex items-center justify-center text-cyan-400">
                <Terminal className="w-3.5 h-3.5" />
              </div>
              <div>
                <h2 className="text-sm font-semibold tracking-tight text-white">CLI Reference</h2>
                <p className="text-xs text-slate-400">
                  Pass <code className="font-mono text-cyan-300">--json</code> before or after any command for structured output
                </p>
              </div>
            </div>

            <div className="p-5">
              <div className="overflow-x-auto exorig-well rounded-md">
                <table className="w-full text-left text-xs">
                  <thead className="bg-white/[0.02] text-slate-400 font-mono text-[11px]">
                    <tr>
                      <th className="px-4 py-2.5 border-b border-white/[0.06]">Command</th>
                      <th className="px-4 py-2.5 border-b border-white/[0.06]">Purpose</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/[0.05]">
                    {CLI_COMMANDS.map((item) => (
                      <tr key={item.cmd} className="hover:bg-white/[0.02]">
                        <td className="px-4 py-2.5 font-mono text-slate-100 whitespace-nowrap">{item.cmd}</td>
                        <td className="px-4 py-2.5 text-slate-300">{item.description}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </section>

          {/* 5. Upgrades & Security */}
          <section id="upgrades-security" className="scroll-mt-20 grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="exorig-panel rounded-lg p-5 space-y-2">
              <div className="h-7 w-7 rounded-md bg-white/[0.04] border border-white/[0.08] flex items-center justify-center text-cyan-400">
                <RefreshCw className="w-3.5 h-3.5" />
              </div>
              <h3 className="text-sm font-semibold tracking-tight text-white">SHA256-Verified Self-Upgrade</h3>
              <p className="text-xs text-slate-400 leading-relaxed">
                Run <code className="font-mono text-cyan-300">exorig upgrade</code> at any time. The CLI fetches{' '}
                <code className="font-mono text-slate-300">/releases/latest.json</code>, verifies the SHA256 digest
                before atomically replacing the binary, and keeps your environment current.
              </p>
            </div>

            <div className="exorig-panel rounded-lg p-5 space-y-2">
              <div className="h-7 w-7 rounded-md bg-white/[0.04] border border-white/[0.08] flex items-center justify-center text-violet-400">
                <Sparkles className="w-3.5 h-3.5" />
              </div>
              <h3 className="text-sm font-semibold tracking-tight text-white">Embedded Skill Parity</h3>
              <p className="text-xs text-slate-400 leading-relaxed">
                The <code className="font-mono text-slate-300">exorig-setup</code> agent skill is compiled directly into
                the binary. Every install and upgrade automatically runs{' '}
                <code className="font-mono text-cyan-300">exorig skill install</code> so your local agents always use
                matching flags and workflows.
              </p>
            </div>

            <div className="exorig-panel rounded-lg p-5 space-y-2">
              <div className="h-7 w-7 rounded-md bg-white/[0.04] border border-white/[0.08] flex items-center justify-center text-emerald-400">
                <ShieldCheck className="w-3.5 h-3.5" />
              </div>
              <h3 className="text-sm font-semibold tracking-tight text-white">Zero-Secret Credential Sync</h3>
              <p className="text-xs text-slate-400 leading-relaxed">
                <code className="font-mono text-cyan-300">exorig credentials sync</code> and{' '}
                <code className="font-mono text-cyan-300">exorig git sync --from-gh</code> read tokens directly in Go
                and upload them straight to your encrypted workspace vault — plaintext never enters stdout, stderr, or
                agent chat transcripts.
              </p>
            </div>
          </section>
        </main>
      </div>
    </div>
  );
};
