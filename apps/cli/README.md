# ExoRig CLI (`exorig`)

Zero-dependency single-binary Go CLI for the ExoRig multi-tenant cloud agent workstation platform.

## Build

```bash
go build -o exorig ./cmd/exorig
```

## Default Endpoints (`exorig.dev`)

- Control Plane API: `https://api.exorig.dev` (`EXORIG_API_URL`)
- Auth Provider: `cognito` or `workos` (`EXORIG_AUTH_PROVIDER`, auto-detected from `*.authkit.app`)
- Cognito OIDC Auth: `https://auth.exorig.dev` (`EXORIG_OIDC_AUTHORITY`)
- Cognito CLI Client: `8n5uni9emuim0ahnstue264bv` (`EXORIG_OIDC_CLIENT_ID`)
- Web Console: `https://app.exorig.dev` (`EXORIG_WEB_URL`)

## Commands

```bash
# Start built-in stdio MCP server for coding agents (Claude Code, Codex, Antigravity)
exorig mcp

# Authenticate using WorkOS AuthKit / Cognito OIDC (PKCE localhost callback + native RFC 8628 Device Flow)
exorig login --device
exorig --json whoami

# Bootstrap workspace (owner) or redeem an invite code
exorig tenant bootstrap --name "My Workspace" --budget 150 --max-workers 4
exorig tenant status
exorig tenant invite create --budget 150 --max-workers 4
exorig tenant redeem EXOR-INV-XXXX-XXXX

# Multi-account AI credentials vault (subscriptions + API keys; plaintext never echoed)
exorig credentials list
exorig credentials sync claude --label "Claude Max #1"
exorig credentials sync codex --label "Codex Pro #1"
exorig credentials sync antigravity --label "Antigravity Main"
exorig credentials add claude --label "Claude API Backup" --mode api_key --from-env ANTHROPIC_API_KEY
exorig credentials set-default cred-123
exorig credentials delete cred-123

# Legacy default BYOK commands (still supported)
exorig byok list
exorig byok set anthropic --from-env ANTHROPIC_API_KEY
exorig byok delete google

# Projects & multi-repository mounts
exorig project list
exorig project create "Renderer Pipeline" --preset desktop-gpu
exorig project repo add prj-123 --alias app --url https://github.com/org/app.git --mount app --branch main --policy inline
exorig project repo add prj-123 --alias assets --url https://github.com/org/assets.git --mount assets --policy manifest-pointer

# GitHub App & private repository access (PAT fallback never prints plaintext)
exorig git status
exorig git connect
exorig git repos
exorig git sync --from-gh
exorig git sync --from-env GITHUB_TOKEN

# Manage cloud workers (optionally scoped to project, account credential, and compute provider)
exorig worker spawn --project prj-123 --agent claude-code --credential auto --provider auto --os windows --compute gpu-l4 --display virtual-gui
exorig worker list --project prj-123
exorig worker stop wrk-win-01
exorig worker resume wrk-win-01 --agent codex

# Open on-demand 60fps remote desktop stream
exorig dcv wrk-win-01

# Inspect & export checkpoints safely to external Git PR branch
exorig checkpoint list --project prj-123
exorig checkpoint export cp-20261223-04 --policy manifest-pointer
```
