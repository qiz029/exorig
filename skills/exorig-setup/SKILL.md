---
name: exorig-setup
description: Interactive 5-step onboarding skill for Claude Code, Codex, and Antigravity to connect a developer to ExoRig — authenticating via SSO Device Flow, joining or bootstrapping a workspace, syncing one or more local AI subscriptions without exposing secrets, mounting single or multi-repo Git projects, and launching a first cloud agent.
---

# ExoRig Agent-Native Setup (`exorig-setup`)

Guide the user through setting up their ExoRig cloud workstation workspace in **5 concise, interactive steps**. Always ask for explicit confirmation before uploading credentials, creating cloud projects, or starting billable cloud compute.

## Strict Security Invariants (Never Violate)

1. **NEVER read, `cat`, `jq`, or print secret files or tokens into the conversation.**
   - Only check whether local credential files or environment variables **exist** (for example `test -f ~/.codex/auth.json` or `[ -n "${CLAUDE_CODE_OAUTH_TOKEN:-}" ]`).
   - Always delegate credential reading and upload directly to `exorig credentials sync` or the `exorig_sync_credential` MCP tool so secret bytes go straight from local disk/env to the encrypted ExoRig API and **never** enter the LLM context or terminal output.
2. **NEVER commit `.env`, `auth.json`, `oauth_creds.json`, or API keys to any repository.**
3. **Always confirm billable actions** (workspace budget caps and launching cloud compute machines) with the user before executing.

## Preferred Interface: CLI (`--json`) or Built-in MCP (`exorig mcp`)

You can execute every step below using either:
- The single-binary `exorig` CLI with `--json` for machine-readable output, **or**
- The built-in stdio MCP server (`exorig mcp`), which exposes `exorig_status`, `exorig_bootstrap_workspace`, `exorig_redeem_invite`, `exorig_list_credentials`, `exorig_sync_credential`, `exorig_list_projects`, `exorig_create_project`, `exorig_add_project_repo`, `exorig_list_workers`, `exorig_spawn_worker`, `exorig_stop_worker`, `exorig_list_checkpoints`, and `exorig_export_checkpoint`.

---

## Step 1: Verify `exorig` CLI (and Optional MCP Registration) + Sign In

1. Check if `exorig` is available on `PATH`:
   ```bash
   command -v exorig && exorig --help | head -n 5
   ```
   - If `exorig` is not installed yet and the user is inside the ExoRig repository, offer to build it locally (`cd apps/cli && go build -o ~/.local/bin/exorig ./cmd/exorig`) or ask where their binary is located.
2. Optionally mention that the user can register ExoRig's built-in MCP server (`command: "exorig"`, `args: ["mcp"]`) in Claude Code, Codex, or Antigravity so future sessions have native ExoRig tools.
3. Check if an active session already exists:
   ```bash
   exorig whoami --json
   ```
   - If unauthenticated or expired, run browser-approved SSO Device Flow login:
     ```bash
     exorig login --device
     ```
   - Present the printed verification URL and user code clearly to the user and wait until they complete browser approval.

---

## Step 2: Join or Bootstrap a Workspace

1. Re-run `exorig whoami --json` (or `exorig_status` via MCP) and inspect `needs_onboarding` and `is_admin`:
   - If `needs_onboarding` is `false`: report the active workspace (`tenant_id`) and role, then proceed to Step 3.
   - If `needs_onboarding` is `true` and `is_admin` is `true` (platform bootstrap owner):
     - Ask the user for their desired workspace name, monthly USD hard-stop budget, and max concurrent machines (suggesting defaults such as `$150/month` and `4` machines).
     - Run:
       ```bash
       exorig tenant bootstrap --name "<workspace-name>" --budget 150 --max-workers 4 --json
       ```
   - If `needs_onboarding` is `true` and `is_admin` is `false`:
     - Ask the user for their invite code (for example `EXOR-...`) and redeem it:
       ```bash
       exorig tenant redeem "<invite-code>" --json
       ```
2. Confirm `exorig whoami --json` now shows `needs_onboarding: false`.

---

## Step 3: Sync One or More Local AI Subscriptions (Zero-Secret Handling)

ExoRig supports **multiple accounts per provider** (`claude` / `anthropic`, `codex` / `openai`, and `antigravity` / `google`) so cloud agents can automatically balance across subscriptions and avoid rate limits.

1. First check what is already configured in the workspace (masked metadata only):
   ```bash
   exorig credentials list --json
   ```
2. Perform **existence-only** checks for local AI subscriptions (NEVER print file contents or env values!):
   ```bash
   [ -n "${CLAUDE_CODE_OAUTH_TOKEN:-}" ] && echo "claude:env_present" || echo "claude:not_in_env"
   [ -f "$HOME/.codex/auth.json" ] && echo "codex:file_present" || echo "codex:file_missing"
   [ -f "$HOME/.gemini/oauth_creds.json" ] && echo "antigravity:file_present" || echo "antigravity:file_missing"
   ```
3. Tell the user which local providers were detected and ask:
   - Which subscriptions (or API keys) they want to connect, and
   - What friendly **account label** to assign each (e.g., `"Claude Max #1"`, `"Codex Pro #1"`, `"Antigravity Main"`), plus whether they want to add additional accounts for pool load-balancing.
4. Upon explicit user consent, sync each selected account without ever reading the secret into chat:
   - **Claude Code**:
     ```bash
     # If CLAUDE_CODE_OAUTH_TOKEN is already set, or after user runs `claude setup-token`
     exorig credentials sync claude --label "<label>" --default --json
     ```
   - **Codex**:
     ```bash
     # Reads ~/.codex/auth.json directly (if missing, instruct user to run `codex login --device-auth` first)
     exorig credentials sync codex --label "<label>" --default --json
     ```
   - **Antigravity**:
     ```bash
     # Reads ~/.gemini/oauth_creds.json or ANTIGRAVITY_OAUTH_TOKEN directly
     exorig credentials sync antigravity --label "<label>" --default --json
     ```
   - Repeat with distinct labels (omitting `--default`) for any additional subscription accounts the user wants in their pool.
5. Verify with `exorig credentials list --json` (confirming only masked `last4` metadata is shown).

---

## Step 4: Detect Repositories & Create a Multi-Repo Project

1. Inspect the current working directory (and immediate child directories) for 1..N Git repositories and detect whether large binary directories exist:
   ```bash
   # Check current repo remote & branch
   git rev-parse --is-inside-work-tree 2>/dev/null && git remote -v && git branch --show-current
   # Check child directories for multi-repo layouts
   for d in */; do
     if [ -d "${d}.git" ]; then
       echo "REPO_DIR=${d%/} REMOTE=$(git -C "$d" remote get-url origin 2>/dev/null) BRANCH=$(git -C "$d" branch --show-current 2>/dev/null)"
     fi
   done
   ```
2. Propose a clear plan to the user:
   - **Project name** (e.g., derived from the root folder name)
   - **Default machine preset**:
     - `code-cpu` (Linux 4 vCPU, headless — general engineering & builds)
     - `gpu-render` (Linux L4 GPU, headless — GPU compute & headless rendering)
     - `desktop-gpu` (Windows L4 GPU, virtual desktop — interactive GUI workflows)
   - **Default agent**: `claude-code`, `codex`, or `antigravity`
   - **Mounted repositories**: for each repo, its `alias`, `git_url`, `default_branch`, workspace `mount_path` (e.g. `app`, `libs/core` -> mounted at `/workspace/<mount_path>`), and `large_file_policy`:
     - `inline` (small text/code repositories)
     - `git-lfs` (repositories already using Git LFS)
     - `manifest-pointer` (repositories with large binary assets that should stay in ExoRig object storage while PRs carry lightweight pointers)
3. After user confirmation, create the project and attach each repo:
   ```bash
   exorig project create "<project-name>" --preset <code-cpu|gpu-render|desktop-gpu> --agent <claude-code|codex|antigravity> --json
   exorig project repo add "<project-id>" \
     --alias "<alias>" \
     --url "<git-url>" \
     --branch "<default-branch>" \
     --mount "<mount-path>" \
     --policy "<inline|git-lfs|manifest-pointer>" \
     --json
   ```

---

## Step 5: Launch First Cloud Agent & Open the Web Console

1. Offer to launch the user's first cloud agent for the new project, explaining:
   - `--provider auto` automatically routes across AWS EC2 and Modal GPU capacity (respecting quotas and cost).
   - `--credential auto` automatically balances across all synced accounts for the chosen agent.
   - All checkpoint exports create non-force PR branches (`exorig/cp-*`) and never mutate `main`.
2. After the user confirms, map their chosen preset (`code-cpu`: `--os linux --compute cpu-large --display headless`; `gpu-render`: `--os linux --compute gpu-l4 --display headless`; `desktop-gpu`: `--os windows --compute gpu-l4 --display virtual-gui`) and run:
   ```bash
   exorig worker spawn \
     --project "<project-id>" \
     --agent "<claude-code|codex|antigravity>" \
     --os "<linux|windows>" \
     --compute "<cpu-small|cpu-large|gpu-l4|gpu-a10g>" \
     --display "<headless|virtual-gui>" \
     --provider auto \
     --credential auto \
     --json
   ```
3. Summarize what was configured (workspace, masked account labels, project + mounted repos, and active agent if launched) and hand the user the Web Console URL for live activity streaming, inline approvals, checkpoints, and one-click Remote Desktop:
   - **Web Console**: `https://app.exorig.dev`
