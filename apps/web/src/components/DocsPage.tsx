import React, { useEffect, useState } from 'react';
import {
  ArrowLeft,
  BookOpen,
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
import { ExoRigMark } from './ExoRigLogo';
import { GitHubRepoLink } from './GitHubRepoLink';
import { LanguageToggle } from './LanguageToggle';
import { useI18n } from '../i18n/I18nContext';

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

const MCP_TOOLS: Array<{ name: string; purpose: string; purposeZh: string }> = [
  {
    name: 'exorig_status',
    purpose: 'Inspect operator identity, onboarding state, budget usage, projects, and active cloud agents',
    purposeZh: '查看当前操作员身份、引导状态、预算使用、项目列表与活跃云端智能体',
  },
  {
    name: 'exorig_bootstrap_workspace',
    purpose: 'Create initial workspace with spend cap and concurrency limit (workspace owner)',
    purposeZh: '创建初始工作空间并设置月度预算上限与并发机器上限（工作空间所有者）',
  },
  {
    name: 'exorig_redeem_invite',
    purpose: 'Redeem a single-use invite code to join or provision a workspace',
    purposeZh: '兑换一次性邀请码以加入或初始化工作空间',
  },
  {
    name: 'exorig_list_credentials',
    purpose: 'List saved AI subscriptions & API keys (masked last-4 metadata only)',
    purposeZh: '列出已保存的 AI 订阅与 API 密钥（仅返回后四位脱敏元数据）',
  },
  {
    name: 'exorig_sync_credential',
    purpose: 'Read local subscription credentials directly into the encrypted vault with zero plaintext output',
    purposeZh: '直接读取本地订阅凭据并上传至加密凭据库，零明文输出',
  },
  {
    name: 'exorig_github_status',
    purpose: 'Inspect connected GitHub App installations, install URL, and PAT fallback status',
    purposeZh: '查看已连接的 GitHub App 安装状态、安装链接及 PAT 备用令牌状态',
  },
  {
    name: 'exorig_list_github_repos',
    purpose: 'List authorized private and public GitHub repositories for one-click mounting',
    purposeZh: '列出已授权的私有和公开 GitHub 仓库以便一键挂载',
  },
  {
    name: 'exorig_list_projects',
    purpose: 'List projects and their mounted Git repositories',
    purposeZh: '列出工作空间内的项目及其挂载的 Git 仓库',
  },
  {
    name: 'exorig_create_project',
    purpose: 'Create a logical project container for repos, activity stream, and checkpoints',
    purposeZh: '创建逻辑项目容器以组织代码仓库、动态流与检查点',
  },
  {
    name: 'exorig_add_project_repo',
    purpose: 'Mount an external Git repository into a project at /workspace/<path>',
    purposeZh: '将外部 Git 仓库挂载到项目的 /workspace/<path> 目录',
  },
  {
    name: 'exorig_list_workers',
    purpose: 'List cloud agents and machine states (optionally filtered by project_id)',
    purposeZh: '列出云端智能体与机器状态（可按 project_id 过滤）',
  },
  {
    name: 'exorig_spawn_worker',
    purpose: 'Launch a cloud agent with named preset (4c8g..win-gpu-8c32g), spot shorthand, ttl_max_minutes/ttl_idle_minutes, model/effort, custom image_id, auto-push branch, and provider routing',
    purposeZh: '按命名规格预设（4c8g..win-gpu-8c32g）启动云端智能体，支持竞价模式、最长/空闲 TTL、模型与推理强度、自定义镜像、自动推送分支与云商路由',
  },
  {
    name: 'exorig_worker_ttl',
    purpose: 'Inspect both sandbox remaining TTL and active claimed task lease TTLs (zero arguments inside workers)',
    purposeZh: '查看沙箱剩余生存时间及当前领取任务的租约剩余时间（在云主机内无需参数）',
  },
  {
    name: 'exorig_worker_extend',
    purpose: 'Dynamically extend a running worker max TTL deadline without restarting (owner/foreman)',
    purposeZh: '在不重启的情况下动态延长运行中机器的最长生存期限（所有者/总控）',
  },
  {
    name: 'exorig_prompt_worker',
    purpose: 'Send a follow-up prompt instruction to a running cloud agent (supports model/effort overrides)',
    purposeZh: '向运行中的云端智能体发送后续指令（支持覆盖模型与推理强度）',
  },
  {
    name: 'exorig_worker_interrupt',
    purpose: 'Interrupt a running agent turn cleanly while preserving session history',
    purposeZh: '干净中断正在执行的智能体轮次并保留完整会话历史',
  },
  {
    name: 'exorig_worker_steer',
    purpose: 'Interrupt any active turn and steer the agent immediately onto a new prompt',
    purposeZh: '中断当前执行轮次并立即引导智能体转向新指令',
  },
  {
    name: 'exorig_worker_wait',
    purpose: 'Wait until the active turn (or entire prompt queue) completes, errors, or times out',
    purposeZh: '阻塞等待当前轮次（或整个指令队列）完成、报错或超时',
  },
  {
    name: 'exorig_queue_prompts',
    purpose: 'Enqueue multiple prompts into a worker server-side queue for autonomous sequential execution',
    purposeZh: '向机器的服务端队列追加多条指令以实现自主顺序执行',
  },
  {
    name: 'exorig_push_worker',
    purpose: 'Push committed changes on a worker branch (safe defaults: committed-only, create_pr=false, supports dry_run=true; opt into include_dirty/create_pr)',
    purposeZh: '推送机器分支上的已提交改动（安全默认：仅推送已提交改动且不自动建 PR，支持 dry_run=true，可按需开启 include_dirty/create_pr）',
  },
  {
    name: 'exorig_worker_sync',
    purpose: 'Fetch latest origin refs inside a running worker repository without storing Git credentials on disk',
    purposeZh: '在运行中机器的仓库内拉取最新远端引用，磁盘不留存任何 Git 凭据',
  },
  {
    name: 'exorig_worker_logs',
    purpose: 'Stream or inspect live worker boot, agent output, and snapshot logs with incremental cursor',
    purposeZh: '通过增量游标实时流式查看机器启动、智能体输出与快照日志',
  },
  {
    name: 'exorig_stop_worker',
    purpose: 'Snapshot workspace state and stop the underlying cloud machine',
    purposeZh: '保存工作区状态快照并停止底层云主机',
  },
  {
    name: 'exorig_resume_worker',
    purpose: 'Resume a stopped worker asynchronously from its latest snapshot',
    purposeZh: '从最新快照异步恢复已停止的云主机',
  },
  {
    name: 'exorig_delete_worker',
    purpose: 'Safely delete a worker (verifies EC2 termination & volume cleanup; blocks on unpushed commits unless force=true)',
    purposeZh: '安全删除机器（校验实例销毁与磁盘清理；存在未推送提交时默认拦截，除非指定 force=true）',
  },
  {
    name: 'exorig_list_artifacts',
    purpose: 'List S3 artifacts and presigned preview URLs for a worker',
    purposeZh: '列出机器对应的 S3 产物与预签名预览链接',
  },
  {
    name: 'exorig_pull_artifact',
    purpose: 'Pull a file from worker /workspace or /scratch into S3 artifacts for instant preview',
    purposeZh: '将机器 /workspace 或 /scratch 中的单个文件拉取到 S3 产物以便即时预览',
  },
  {
    name: 'exorig_pull_artifacts_dir',
    purpose: 'Pull all matching files (images, MP4/WebM videos, .glb/.gltf 3D models, JSON reports) from a worker directory into S3 artifacts',
    purposeZh: '将机器目录中所有匹配文件（图片、MP4/WebM 视频、.glb/.gltf 3D 模型、JSON 报告）批量拉取到 S3 产物',
  },
  {
    name: 'exorig_list_checkpoints',
    purpose: 'List verified semantic checkpoints for a project',
    purposeZh: '列出项目下已验证的语义检查点',
  },
  {
    name: 'exorig_export_checkpoint',
    purpose: 'Export a checkpoint to a dedicated exorig/cp-* GitHub Pull Request branch',
    purposeZh: '将检查点导出到独立的 exorig/cp-* GitHub Pull Request 分支',
  },
  {
    name: 'exorig_board_state',
    purpose: 'Read server-computed projected task board state (Open / In Progress / Pending Review)',
    purposeZh: '读取服务端计算的任务看板状态（待领取 / 进行中 / 待审核）',
  },
  {
    name: 'exorig_board_read',
    purpose: 'Tail append-only project board events after a sequence cursor',
    purposeZh: '按序列游标读取追加式项目看板事件',
  },
  {
    name: 'exorig_board_wait',
    purpose: 'Block until new project board events arrive (chunked at <=45s)',
    purposeZh: '阻塞等待新的项目看板事件到达（单次分段不超过 45 秒）',
  },
  {
    name: 'exorig_board_post',
    purpose: 'Append a note or correction event to the project board',
    purposeZh: '向项目看板追加备注或纠偏指令事件',
  },
  {
    name: 'exorig_board_task_create',
    purpose: 'Create a new open task on the project board with optional VCS base revision and exclusive lock paths',
    purposeZh: '在项目看板上创建待领取任务，可选指定版本基准与独占文件锁路径',
  },
  {
    name: 'exorig_board_task_claim',
    purpose: 'Atomically claim an open task (and acquire declared exclusive path locks) with a fenced lease token',
    purposeZh: '原子领取待领取任务（并获取声明的独占路径锁），返回带围栏的租约令牌',
  },
  {
    name: 'exorig_board_task_renew',
    purpose: 'Renew an active task lease before expiration',
    purposeZh: '在租约过期前续期当前任务的活跃租约',
  },
  {
    name: 'exorig_board_task_submit',
    purpose: 'Submit completed work for a claimed task using the valid lease token and optional submitted revision',
    purposeZh: '凭有效租约令牌提交已领取任务的成果及可选提交版本',
  },
  {
    name: 'exorig_board_task_review',
    purpose: 'Approve, reject, or cancel a submitted task',
    purposeZh: '批准、退回或取消已提交的任务',
  },
  {
    name: 'exorig_board_lock_acquire',
    purpose: 'Atomically acquire exclusive board locks on normalized non-mergeable file paths',
    purposeZh: '对规范化的不可合并文件路径原子申请看板独占锁',
  },
  {
    name: 'exorig_board_lock_release',
    purpose: 'Release exclusive board path locks by path, task, or lease token',
    purposeZh: '按路径、任务或租约令牌释放看板独占文件锁',
  },
  {
    name: 'exorig_board_round',
    purpose: 'Start, pause, resume, or set USD spend budget for a project board round',
    purposeZh: '启动、暂停、恢复项目看板轮次或设置轮次美元预算上限',
  },
  {
    name: 'exorig_tool_list',
    purpose: 'List authorized external API tool connectors for the current project (zero secrets; works inside cloud workers)',
    purposeZh: '列出当前项目已授权的外部 API 工具代理（零密钥暴露，可在云主机内直接调用）',
  },
  {
    name: 'exorig_tool_guide',
    purpose: 'Read the concise usage guide (model discovery, pricing, examples) for an authorized external API tool',
    purposeZh: '读取已授权外部 API 工具的精简使用指南（模型发现、定价与示例）',
  },
  {
    name: 'exorig_tool_call',
    purpose: 'Call an external API (fal.ai, OpenAI, Replicate, ElevenLabs, custom) through the zero-leak Hub proxy',
    purposeZh: '通过零泄露中控代理调用外部 API（fal.ai、OpenAI、Replicate、ElevenLabs 或自定义服务）',
  },
  {
    name: 'exorig_tool_run',
    purpose: 'Run an async external API job with automatic proxy queue polling and optional media download (--save-dir)',
    purposeZh: '运行异步外部 API 任务，支持代理队列自动轮询与可选媒体自动下载（--save-dir）',
  },
  {
    name: 'exorig_connector_list',
    purpose: 'List configured workspace API connectors with masked hints, host allowlists, and usage (owner/foreman)',
    purposeZh: '列出工作空间已配置的 API 工具代理、脱敏提示、主机白名单与用量（所有者/总控）',
  },
  {
    name: 'exorig_account_overview',
    purpose: 'Inspect global machine concurrency cap, monthly spend, and cross-project board rollups',
    purposeZh: '查看全局并发机器上限、月度支出及跨项目看板汇总',
  },
];

const CLI_COMMANDS: Array<{ cmd: string; description: string; descriptionZh: string }> = [
  {
    cmd: 'exorig login [--pkce]',
    description: 'Authenticate via browser approval (auto Device Flow on WorkOS)',
    descriptionZh: '通过浏览器授权登录（WorkOS 自动使用设备流）',
  },
  {
    cmd: 'exorig whoami --json',
    description: 'Show authenticated user, workspace ID, and onboarding state',
    descriptionZh: '查看当前登录用户、工作空间 ID 与引导状态',
  },
  {
    cmd: 'exorig tenant bootstrap [flags]',
    description: 'Provision the initial workspace (owner only)',
    descriptionZh: '初始化首个工作空间（仅所有者）',
  },
  {
    cmd: 'exorig tenant redeem <code>',
    description: 'Redeem an invite code to join a workspace',
    descriptionZh: '使用邀请码加入工作空间',
  },
  {
    cmd: 'exorig credentials sync <provider>',
    description: 'Sync local Claude/Codex/Antigravity subscriptions without echoing secrets',
    descriptionZh: '同步本地 Claude/Codex/Antigravity 订阅凭据且不回显明文密钥',
  },
  {
    cmd: 'exorig credentials list --json',
    description: 'List connected AI accounts (masked last-4 only)',
    descriptionZh: '列出已连接的 AI 账号（仅显示后四位脱敏标识）',
  },
  {
    cmd: 'exorig git status / connect / repos',
    description: 'Manage GitHub App installations and list accessible repositories',
    descriptionZh: '管理 GitHub App 安装状态并列出可访问的代码仓库',
  },
  {
    cmd: 'exorig git sync --from-gh',
    description: 'Upload a Fine-Grained GitHub PAT directly from gh CLI without printing plaintext',
    descriptionZh: '直接从 gh CLI 上传细粒度 GitHub PAT，全程不打印明文',
  },
  {
    cmd: 'exorig project list / create / repo add',
    description: 'Manage projects and multi-repository workspace mounts',
    descriptionZh: '管理项目与多仓库工作区挂载',
  },
  {
    cmd: 'exorig project update <id> --default-image <tag>',
    description: 'Set a default container environment image inherited by all project workers',
    descriptionZh: '为项目所有机器设置默认继承的容器环境镜像',
  },
  {
    cmd: 'exorig worker presets [--json]',
    description: 'List all 6 named machine presets (4c8g, 8c16g, 16c32g, gpu-4c16g, gpu-8c32g, win-gpu-8c32g) with specs and OD/Spot rates',
    descriptionZh: '列出全部 6 种命名机器预设（4c8g、8c16g、16c32g、gpu-4c16g、gpu-8c32g、win-gpu-8c32g）及其规格和按需/竞价费率',
  },
  {
    cmd: 'exorig worker spawn --preset <tier> [--spot] [--model <id>]',
    description: 'Launch cloud agents with named presets (4c8g..win-gpu-8c32g), --spot (-60% Linux), --disk-gb / --data-disk-gb, or --auto-push-branch',
    descriptionZh: '按命名规格启动云端智能体，支持 --spot（Linux 立省 60%）、--disk-gb / --data-disk-gb 持久盘与 --auto-push-branch 自动推送',
  },
  {
    cmd: 'exorig worker prompt <id> --prompt "..." [--model]',
    description: 'Send a follow-up task prompt (exits non-zero on error stop_reason)',
    descriptionZh: '向机器发送后续任务指令（遇错误停止原因时返回非零退出码）',
  },
  {
    cmd: 'exorig worker queue add|list|clear <id>',
    description: 'Enqueue, inspect, or clear autonomous server-side prompt queues',
    descriptionZh: '添加、查看或清空服务端自主指令队列',
  },
  {
    cmd: 'exorig worker interrupt / steer <id> "<prompt>"',
    description: 'Interrupt an active turn cleanly or pivot immediately while preserving session context',
    descriptionZh: '干净中断当前轮次或立即转向新指令，同时保留完整会话上下文',
  },
  {
    cmd: 'exorig worker wait / watch <id>',
    description: 'Block until turn/queue finishes (--all, --timeout) or stream live events',
    descriptionZh: '阻塞等待轮次/队列结束（支持 --all、--timeout）或实时订阅工作区事件',
  },
  {
    cmd: 'exorig worker push [<id>] [--dry-run] [--include-dirty] [--pr]',
    description: 'Safe defaults: push committed changes only without opening a PR (migration from old behavior: exorig worker push <id> --include-dirty --pr)',
    descriptionZh: '安全默认：仅推送已提交改动且不自动创建 PR（兼容旧行为可使用 exorig worker push <id> --include-dirty --pr）',
  },
  {
    cmd: 'exorig worker sync <id> [--merge|--rebase]',
    description: 'Fetch, merge, or rebase latest origin refs inside a running worker without storing Git credentials on disk',
    descriptionZh: '在运行中机器内拉取、合并或变基最新远端引用，磁盘不存储任何 Git 凭据',
  },
  {
    cmd: 'exorig worker logs <id> [--readable] --follow',
    description: 'Stream concise readable or raw worker logs with automatic token refresh',
    descriptionZh: '流式查看简洁可读或原始机器日志，并自动刷新鉴权令牌',
  },
  {
    cmd: 'exorig worker artifacts / pull-artifacts <id> --dir <dir>',
    description: 'List preview artifacts or pull single files / entire folders directly from a running worker',
    descriptionZh: '列出可预览产物，或直接从运行中机器拉取单文件与整个产物目录',
  },
  {
    cmd: 'exorig artifact upload-dir <dir> --worker <id> [--ext ...]',
    description: 'Batch-upload matching local files (PNG, MP4, GLB, JSON reports) via presigned URLs',
    descriptionZh: '通过预签名链接批量上传本地匹配产物（PNG、MP4、GLB、JSON 报告等）',
  },
  {
    cmd: 'exorig worker list / ttl / extend / stop / resume / delete',
    description: 'Inspect workers & remaining sandbox/task TTL, extend live deadlines (+add-minutes), snapshot-stop, resume, and delete',
    descriptionZh: '查看机器与沙箱/任务剩余 TTL、在线延期（+add-minutes）、快照停机、恢复与安全删除',
  },
  {
    cmd: 'exorig board state / read / wait / watch / post',
    description: 'Coordinate multiple workers via per-project append-only event board (auto-auth inside workers)',
    descriptionZh: '通过项目级追加事件看板协作多台云主机（云主机内自动鉴权）',
  },
  {
    cmd: 'exorig board task create|claim|renew|submit|review',
    description: 'Atomic leased task handoff with VCS revision tracking (--base-rev/--rev), --lock paths, and approval review',
    descriptionZh: '带租约的原子任务流转，支持版本追踪（--base-rev/--rev）、独占锁路径与审核审批',
  },
  {
    cmd: 'exorig board lock acquire|release --path <p>...',
    description: 'Acquire or release atomic exclusive file locks on non-mergeable project paths',
    descriptionZh: '对不可合并的项目文件路径原子申请或释放独占文件锁',
  },
  {
    cmd: 'exorig board round start|pause|resume|budget',
    description: 'Manage project rounds and per-round USD spend caps',
    descriptionZh: '管理项目执行轮次及单轮美元支出上限',
  },
  {
    cmd: 'exorig connector templates|list|add|update|delete|audit',
    description: 'Store and rotate external API keys in the zero-leak vault with host allowlists and rate limits',
    descriptionZh: '在零泄露密钥库中存储和轮换外部 API 密钥，支持主机白名单与限流',
  },
  {
    cmd: 'exorig tool list / guide / call / run',
    description: 'Discover external APIs, read usage guides, call endpoints, or run async queue jobs with automatic media download',
    descriptionZh: '发现外部 API、阅读使用指南、调用接口或运行带自动媒体下载的异步队列任务',
  },
  {
    cmd: 'exorig account overview --json',
    description: 'Read-only global machine cap, monthly spend, and cross-project rollups',
    descriptionZh: '只读查看全局并发上限、月度支出与跨项目看板汇总',
  },
  {
    cmd: 'exorig desktop open <id> [--no-browser]',
    description: 'Open an interactive Windows GPU remote desktop session in your browser (alias: dcv open)',
    descriptionZh: '在浏览器中打开交互式 Windows GPU 远程桌面会话（别名：dcv open）',
  },
  {
    cmd: 'exorig checkpoint list / export',
    description: 'Inspect checkpoints and open GitHub Pull Requests on exorig/cp-* branches',
    descriptionZh: '查看检查点并导出到 exorig/cp-* 分支发起 GitHub Pull Request',
  },
  {
    cmd: 'exorig skill status / install',
    description: 'Verify or reinstall the embedded exorig-setup agent skill across local editors',
    descriptionZh: '检查或在本地编辑器中重新安装内置的 exorig-setup 智能体技能',
  },
  {
    cmd: 'exorig upgrade [--check]',
    description: 'SHA256-verified atomic self-upgrade with automatic embedded skill sync',
    descriptionZh: '经 SHA256 校验的原子自升级，并自动同步内置技能',
  },
  {
    cmd: 'exorig version --json',
    description: 'Print CLI version, commit SHA, build timestamp, platform, and skill SHA256',
    descriptionZh: '输出 CLI 版本号、提交 SHA、构建时间、平台信息与技能 SHA256',
  },
];

const NAV_SECTIONS = [
  { id: 'quickstart', label: 'Quickstart & Install', labelZh: '快速开始与安装' },
  { id: 'agent-setup', label: 'Agent-Native Setup', labelZh: '智能体原生配置' },
  { id: 'mcp', label: 'MCP Server', labelZh: 'MCP 服务' },
  { id: 'cli', label: 'CLI Reference', labelZh: 'CLI 命令参考' },
  { id: 'upgrades-security', label: 'Upgrades & Security', labelZh: '升级与安全' },
];

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const DocsPage: React.FC<DocsPageProps> = ({ isAuthenticated, onBackToConsole }) => {
  const { isZh, tx } = useI18n();
  const [osTab, setOsTab] = useState<'unix' | 'windows'>('unix');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [manifest, setManifest] = useState<ReleaseManifest | null>(null);

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.title = tx('Docs & CLI — ExoRig', '文档与 CLI — ExoRig');
    }
  }, [tx]);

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
              {isAuthenticated
                ? tx('Back to Console', '返回控制台')
                : tx('Sign In', '登录')}
            </button>

            <div className="flex items-center gap-2">
              <ExoRigMark size={26} />
              <span className="text-sm font-semibold text-white tracking-tight">
                {tx('ExoRig Docs & CLI', 'ExoRig 文档与 CLI')}
              </span>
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
            <LanguageToggle />
            <button
              type="button"
              onClick={() => void copyText(FULL_DOCS_MARKDOWN, 'full-docs')}
              className="inline-flex items-center gap-1.5 px-3 py-1 rounded-md bg-cyan-400 hover:bg-cyan-300 text-slate-950 font-medium text-xs transition cursor-pointer"
            >
              {copiedKey === 'full-docs' ? (
                <>
                  <Check className="w-3.5 h-3.5" />
                  {tx('Copied Markdown', '已复制 Markdown')}
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5" />
                  {tx('Copy Full Docs for Agent (Markdown)', '复制完整文档给智能体 (Markdown)')}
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
              {tx('On This Page', '本页目录')}
            </div>
            {NAV_SECTIONS.map((sec) => (
              <a
                key={sec.id}
                href={`#${sec.id}`}
                className="block px-2.5 py-1.5 rounded-md text-xs font-medium text-slate-400 hover:text-white hover:bg-white/[0.04] transition"
              >
                {isZh ? sec.labelZh : sec.label}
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
              {tx('Developer & Agent Documentation', '开发者与智能体文档')}
            </div>
            <h1 className="text-2xl sm:text-3xl font-semibold tracking-tight text-white">
              {tx(
                'Install the ExoRig CLI & Connect Your Coding Agent',
                '安装 ExoRig CLI 并连接你的编程智能体',
              )}
            </h1>
            <p className="text-sm text-slate-400 max-w-2xl leading-relaxed">
              {tx(
                'Manage cloud workspaces, sync local AI subscriptions securely, mount private GitHub repositories, launch GPU/CPU agents, and open Pull Requests from your terminal or directly inside Claude Code, Codex, and Antigravity.',
                '通过终端或直接在 Claude Code、Codex 与 Antigravity 中管理云端工作空间、安全同步本地 AI 订阅、挂载私有 GitHub 仓库、启动 GPU/CPU 智能体并发起 Pull Request。',
              )}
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
                  <h2 className="text-sm font-semibold tracking-tight text-white">
                    {tx('Quickstart & Install', '快速开始与安装')}
                  </h2>
                  <p className="text-xs text-slate-400">
                    {tx(
                      'Single-binary Go CLI with SHA256 verification and automatic embedded skill installation',
                      '单二进制 Go CLI，内置 SHA256 校验并自动安装内嵌智能体技能',
                    )}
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
                      {tx('Copied', '已复制')}
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5" />
                      {tx('Copy Command', '复制命令')}
                    </>
                  )}
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
                <div className="exorig-well rounded-md p-3 space-y-1">
                  <div className="font-mono text-cyan-400">{tx('1. Authenticate', '1. 登录鉴权')}</div>
                  <div className="font-mono text-[11px] text-slate-300">exorig login</div>
                </div>
                <div className="exorig-well rounded-md p-3 space-y-1">
                  <div className="font-mono text-cyan-400">{tx('2. Sync Subscription', '2. 同步订阅凭据')}</div>
                  <div className="font-mono text-[11px] text-slate-300">exorig credentials sync claude</div>
                </div>
                <div className="exorig-well rounded-md p-3 space-y-1">
                  <div className="font-mono text-cyan-400">{tx('3. Launch & Push PR', '3. 启动并推送 PR')}</div>
                  <div className="font-mono text-[11px] text-slate-300">exorig worker spawn --vcpu 8</div>
                </div>
              </div>

              {artifactEntries.length > 0 && (
                <div className="exorig-well rounded-md p-4 space-y-2.5">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-semibold text-white">
                      {isZh
                        ? `直接下载二进制包 (v${manifest?.version.replace(/^v/, '')})`
                        : `Direct Binary Downloads (v${manifest?.version.replace(/^v/, '')})`}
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
                          {formatFileSize(art.size) || tx('Download', '下载')}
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
                  <h2 className="text-sm font-semibold tracking-tight text-white">
                    {tx('Agent-Native Setup', '智能体原生配置')}
                  </h2>
                  <p className="text-xs text-slate-400">
                    {tx(
                      'Paste one prompt into Claude Code, Codex, or Antigravity to set up ExoRig end-to-end',
                      '将下方提示词粘贴到 Claude Code、Codex 或 Antigravity，即可一站式完成 ExoRig 端到端配置',
                    )}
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
                    {tx('Prompt Copied', '已复制提示词')}
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5" />
                    {tx('Copy Agent Setup Prompt', '复制智能体配置提示词')}
                  </>
                )}
              </button>
            </div>

            <div className="p-5 space-y-4">
              <pre className="exorig-well rounded-md p-4 font-mono text-[11px] text-slate-200 whitespace-pre-wrap leading-relaxed">
                {AGENT_SETUP_PROMPT}
              </pre>

              <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-mono">
                <span className="text-slate-400 mr-1">
                  {tx('Machine-readable endpoints:', '机器可读端点：')}
                </span>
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
                  <h2 className="text-sm font-semibold tracking-tight text-white">
                    {tx('MCP Server (exorig mcp)', 'MCP 服务 (exorig mcp)')}
                  </h2>
                  <p className="text-xs text-slate-400">
                    {tx(
                      'Expose ExoRig as a native Model Context Protocol stdio tool server in Claude Code, Codex, or Antigravity',
                      '将 ExoRig 以原生 Model Context Protocol (stdio) 工具服务形式接入 Claude Code、Codex 或 Antigravity',
                    )}
                  </p>
                </div>
              </div>
            </div>

            <div className="p-5 space-y-5">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="space-y-2">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-medium text-slate-300">
                      {tx('MCP Client JSON Config', 'MCP 客户端 JSON 配置')}
                    </span>
                    <button
                      type="button"
                      onClick={() => void copyText(MCP_JSON_SNIPPET, 'mcp-json')}
                      className="inline-flex items-center gap-1 text-[11px] font-mono text-cyan-400 hover:text-cyan-300 cursor-pointer"
                    >
                      {copiedKey === 'mcp-json' ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                      {copiedKey === 'mcp-json' ? tx('Copied', '已复制') : tx('Copy JSON', '复制 JSON')}
                    </button>
                  </div>
                  <pre className="exorig-well rounded-md p-3.5 font-mono text-xs text-emerald-200 overflow-x-auto">
                    {MCP_JSON_SNIPPET}
                  </pre>
                </div>

                <div className="space-y-2">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-medium text-slate-300">
                      {tx('Claude Code Quick Registration', 'Claude Code 快速注册')}
                    </span>
                    <button
                      type="button"
                      onClick={() => void copyText('claude mcp add exorig -- exorig mcp', 'claude-mcp')}
                      className="inline-flex items-center gap-1 text-[11px] font-mono text-cyan-400 hover:text-cyan-300 cursor-pointer"
                    >
                      {copiedKey === 'claude-mcp' ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                      {copiedKey === 'claude-mcp' ? tx('Copied', '已复制') : tx('Copy', '复制')}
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
                      <th className="px-4 py-2.5 border-b border-white/[0.06]">{tx('MCP Tool', 'MCP 工具')}</th>
                      <th className="px-4 py-2.5 border-b border-white/[0.06]">{tx('Description', '功能说明')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/[0.05]">
                    {MCP_TOOLS.map((tool) => (
                      <tr key={tool.name} className="hover:bg-white/[0.02]">
                        <td className="px-4 py-2.5 font-mono text-cyan-300 whitespace-nowrap">{tool.name}</td>
                        <td className="px-4 py-2.5 text-slate-300">{isZh ? tool.purposeZh : tool.purpose}</td>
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
                <h2 className="text-sm font-semibold tracking-tight text-white">
                  {tx('CLI Reference', 'CLI 命令参考')}
                </h2>
                <p className="text-xs text-slate-400">
                  {isZh ? (
                    <>
                      在任意命令前后附加 <code className="font-mono text-cyan-300">--json</code> 即可输出结构化 JSON 结果
                    </>
                  ) : (
                    <>
                      Pass <code className="font-mono text-cyan-300">--json</code> before or after any command for structured output
                    </>
                  )}
                </p>
              </div>
            </div>

            <div className="p-5">
              <div className="overflow-x-auto exorig-well rounded-md">
                <table className="w-full text-left text-xs">
                  <thead className="bg-white/[0.02] text-slate-400 font-mono text-[11px]">
                    <tr>
                      <th className="px-4 py-2.5 border-b border-white/[0.06]">{tx('Command', '命令')}</th>
                      <th className="px-4 py-2.5 border-b border-white/[0.06]">{tx('Purpose', '用途说明')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/[0.05]">
                    {CLI_COMMANDS.map((item) => (
                      <tr key={item.cmd} className="hover:bg-white/[0.02]">
                        <td className="px-4 py-2.5 font-mono text-slate-100 whitespace-nowrap">{item.cmd}</td>
                        <td className="px-4 py-2.5 text-slate-300">{isZh ? item.descriptionZh : item.description}</td>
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
              <h3 className="text-sm font-semibold tracking-tight text-white">
                {tx('SHA256-Verified Self-Upgrade', 'SHA256 校验自升级')}
              </h3>
              <p className="text-xs text-slate-400 leading-relaxed">
                {isZh ? (
                  <>
                    随时运行 <code className="font-mono text-cyan-300">exorig upgrade</code>。CLI 会拉取{' '}
                    <code className="font-mono text-slate-300">/releases/latest.json</code>，验证 SHA256 摘要后再原子替换二进制文件，确保环境始终最新。
                  </>
                ) : (
                  <>
                    Run <code className="font-mono text-cyan-300">exorig upgrade</code> at any time. The CLI fetches{' '}
                    <code className="font-mono text-slate-300">/releases/latest.json</code>, verifies the SHA256 digest
                    before atomically replacing the binary, and keeps your environment current.
                  </>
                )}
              </p>
            </div>

            <div className="exorig-panel rounded-lg p-5 space-y-2">
              <div className="h-7 w-7 rounded-md bg-white/[0.04] border border-white/[0.08] flex items-center justify-center text-violet-400">
                <Sparkles className="w-3.5 h-3.5" />
              </div>
              <h3 className="text-sm font-semibold tracking-tight text-white">
                {tx('Embedded Skill Parity', '内置技能版本同步')}
              </h3>
              <p className="text-xs text-slate-400 leading-relaxed">
                {isZh ? (
                  <>
                    <code className="font-mono text-slate-300">exorig-setup</code> 智能体技能直接编译进二进制中。每次安装和升级都会自动运行{' '}
                    <code className="font-mono text-cyan-300">exorig skill install</code>，保证本地智能体始终使用匹配的参数与流程。
                  </>
                ) : (
                  <>
                    The <code className="font-mono text-slate-300">exorig-setup</code> agent skill is compiled directly into
                    the binary. Every install and upgrade automatically runs{' '}
                    <code className="font-mono text-cyan-300">exorig skill install</code> so your local agents always use
                    matching flags and workflows.
                  </>
                )}
              </p>
            </div>

            <div className="exorig-panel rounded-lg p-5 space-y-2">
              <div className="h-7 w-7 rounded-md bg-white/[0.04] border border-white/[0.08] flex items-center justify-center text-emerald-400">
                <ShieldCheck className="w-3.5 h-3.5" />
              </div>
              <h3 className="text-sm font-semibold tracking-tight text-white">
                {tx('Zero-Secret Credential Sync', '零明文凭据同步')}
              </h3>
              <p className="text-xs text-slate-400 leading-relaxed">
                {isZh ? (
                  <>
                    <code className="font-mono text-cyan-300">exorig credentials sync</code> 与{' '}
                    <code className="font-mono text-cyan-300">exorig git sync --from-gh</code> 在 Go 二进制内部直接读取令牌并加密上传至工作空间凭据库——明文永远不会进入 stdout、stderr 或智能体对话记录。
                  </>
                ) : (
                  <>
                    <code className="font-mono text-cyan-300">exorig credentials sync</code> and{' '}
                    <code className="font-mono text-cyan-300">exorig git sync --from-gh</code> read tokens directly in Go
                    and upload them straight to your encrypted workspace vault — plaintext never enters stdout, stderr, or
                    agent chat transcripts.
                  </>
                )}
              </p>
            </div>
          </section>
        </main>
      </div>
    </div>
  );
};
