<div align="center">
  <a href="https://exorig.dev">
    <img src="./apps/web/public/favicon.svg" alt="ExoRig" width="64" height="64" />
  </a>

  <h1>ExoRig</h1>

  <p>
    <strong>One Founder. An Army of AI Game Devs.</strong><br />
    Autonomous cloud workstations for multi-agent engineering &amp; game-studio fleets — powered by a 24/7 Cloud Foreman, 43s self-healing AWS Spot &amp; NVIDIA L4 GPUs, zero-leak Git &amp; external MCP proxies, milestone checkpoints, and built-in <code>&lt;you&gt;.exorig.dev</code> storefronts.
  </p>

  <p>
    <a href="https://exorig.dev"><img src="https://img.shields.io/badge/Website-exorig.dev-22D3EE?style=flat-square&logo=cloudflare&logoColor=070B12" alt="Website" /></a>
    <a href="https://app.exorig.dev"><img src="https://img.shields.io/badge/Console-app.exorig.dev-0F172A?style=flat-square" alt="Console" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/License-Apache--2.0-34D399?style=flat-square" alt="Apache-2.0 License" /></a>
    <img src="https://img.shields.io/badge/Stack-TypeScript_%2B_Go_%2B_AWS_CDK-38BDF8?style=flat-square" alt="TypeScript + Go + AWS CDK" />
    <img src="https://img.shields.io/badge/MCP-Native_Stdio_%2B_Zero--Leak_Proxy-818CF8?style=flat-square" alt="MCP Ready" />
    <img src="https://img.shields.io/badge/i18n-English_%7C_%E4%B8%AD%E6%96%87-64748B?style=flat-square" alt="EN / 中文" />
  </p>

  <p>
    <a href="#60-second-quickstart">Quickstart</a> ·
    <a href="#core-capabilities">Capabilities</a> ·
    <a href="#architecture">Architecture</a> ·
    <a href="#external-mcp-servers">External MCP</a> ·
    <a href="#cloud-studio-rigs">Compute Rigs</a> ·
    <a href="./ARCHITECTURE.md">Design Spec</a>
  </p>

  <br />

  <a href="https://exorig.dev">
    <img src="./apps/web/public/landing/hero-studio-world.webp" alt="ExoRig — One-Man Army AI Game Studio Cloud Fleet" width="100%" />
  </a>
</div>

---

## Core Capabilities

| Capability | What It Does |
| :--- | :--- |
| **Cloud Foreman & Event Board** | Run an autonomous Cloud Foreman (`--role foreman`) on a project-scoped append-only Event Board with atomic task leases, revision-pinned review approvals, exclusive binary path locks, and event-driven wakeups — no laptop required. |
| **43s Self-Healing Spot & NVIDIA L4 GPUs** | Provision Linux CPU, NVIDIA L4 GPU (hardware Vulkan & CUDA), and Windows Virtual-Desktop GPU rigs on AWS EC2 Spot (`~60–77%` cheaper than serverless sandboxes) with automatic 43-second Spot reclamation recovery and hard per-round spend caps. |
| **Zero-Leak Git, Secret Vault & External MCP Proxy** | Private Git credentials, external HTTP API keys, and Remote MCP Server tokens stay encrypted in AWS Secrets Manager and are injected exclusively by the Hub proxy — **never** written to worker disks, environment variables, or logs. |
| **[Tenant Asset Library](ASSET_LIBRARY.md)** | Search bilingual metadata with BM25, share immutable multi-engine packages across projects, and let workers claim collection goals under daily limits. |
| **5–10h Milestone Checkpoints** | Curated, low-noise project milestones with cadence protection (`5h` min / `8h` target reminder), Agent Markdown explanations, bound S3 artifacts (screenshots, MP4 recordings, 3D GLB models, perf reports), side-by-side milestone image diff, and 1-click Showcase draft promotion. |
| **Built-in Public Showcases (`<handle>.exorig.dev`)** | Each workspace has a customizable portfolio with a live designer, artwork galleries, interactive 3D previews, client downloads, devlogs and `draft_only` agent staging. |
| **Bilingual Studio & Single-Binary CLI (`EN / 中文`)** | Full English & Simplified Chinese Web Console with `⌘K` Command Palette, alongside the cross-platform Go CLI (`exorig`) and built-in `exorig mcp` stdio server. |

<br />

<table>
  <tr>
    <td width="33.3%" align="center">
      <img src="./apps/web/public/landing/asset-turntable.webp" alt="AI Asset & World Pipeline" width="100%" /><br />
      <strong>AI Asset &amp; World Pipeline</strong><br />
      <sub>Zero-leak external tool &amp; MCP proxies</sub>
    </td>
    <td width="33.3%" align="center">
      <img src="./apps/web/public/landing/gpu-shader-vfx.webp" alt="Real Cloud GPU Viewports" width="100%" /><br />
      <strong>Real Cloud GPU Viewports</strong><br />
      <sub>NVIDIA L4 · Hardware Vulkan &amp; CUDA</sub>
    </td>
    <td width="33.3%" align="center">
      <img src="./apps/web/public/landing/showcase-storefront.webp" alt="Built-in Game Storefront" width="100%" /><br />
      <strong>Instant Storefront</strong><br />
      <sub><code>&lt;you&gt;.exorig.dev</code> · 1-click drafts</sub>
    </td>
  </tr>
</table>

---

## 60-Second Quickstart

### 1. Install the `exorig` CLI

```bash
# macOS / Linux
curl -fsSL https://exorig.dev/install.sh | sh
```

```powershell
# Windows (PowerShell)
irm https://exorig.dev/install.ps1 | iex
```

### 2. Sign In & Launch a Cloud Fleet

```bash
# Authenticate via SSO Device Flow
exorig login --device

# Sync your local Claude Code / Codex subscriptions (zero secrets in LLM context)
exorig credentials sync --provider claude-code
exorig credentials sync --provider codex

# Spawn an autonomous Cloud Foreman + GPU Worker on AWS Spot
exorig worker spawn --project <project-id> --role foreman --agent claude-code --preset 4c8g
exorig worker spawn --project <project-id> --agent codex --preset gpu-4c16g --ttl-max 8h
```

### 3. Connect Your Coding Agent (`exorig mcp` + Onboarding Skill)

Register the built-in stdio MCP server so Claude Code, Codex, or Antigravity can orchestrate cloud machines, task boards, milestones, external MCPs, and showcases natively:

```bash
claude mcp add exorig -- exorig mcp
```

Or load the 5-step interactive agent skill directly from [`skills/exorig-setup/SKILL.md`](./skills/exorig-setup/SKILL.md) (also published at `https://exorig.dev/skill.md`).

---

## External MCP Servers

Connect any third-party remote **Streamable HTTP** or **SSE** MCP server once (Web Console → **Connectors** or via CLI) and expose it natively to Claude Code and Codex across your cloud fleet with zero secret leakage:

```bash
# Register a public or authenticated remote MCP server (secrets stay in Hub Secrets Manager)
exorig mcp-server add \
  --name my-mcp \
  --url https://mcp.example.com/mcp \
  --auth bearer --secret-env MY_MCP_TOKEN

# Verify connectivity & discover upstream tools through the Hub
exorig mcp-server test my-mcp

# Sync enabled remote MCP servers into local ~/.claude.json & ~/.codex/config.toml
# (New cloud workers receive them automatically on boot via exorig-sidecar)
exorig mcp-server sync
```

## Milestone Checkpoints (`5–10h` Cadence)

Record high-signal shift milestones with bound screenshots, MP4 videos, 3D GLBs, and Agent Markdown explanations:

```bash
# Upload local captures/videos automatically to S3 and bind them to a milestone
exorig checkpoint create \
  --project <project-id> \
  --title "Combat Phase-2 & Lighting Pass" \
  --explanation "## Summary\n- Completed arena shaders\n- 400 automated playtest runs passed" \
  --artifact ./captures/arena.png --caption "1080p GPU capture" \
  --artifact ./captures/boss_fight.mp4 --caption "60fps combat loop"

# Promote a verified milestone into a <you>.exorig.dev Showcase draft in one step
exorig checkpoint promote <checkpoint-id> --project <project-id>
```

---

## Design a public showcase

Open **Showcase → Site design** in the [web console](https://app.exorig.dev). The site at `https://<handle>.exorig.dev` belongs to the entire workspace. Its owner can feature work from several projects.

1. Choose a template and adjust the colors, typography and motion. The console’s own **Appearance** menu changes only this browser.
2. In **Hero**, choose the featured project and position the image. The hero and page background can use different images from published projects.
3. In **Sections**, arrange projects, gallery images, updates, links and the studio introduction. Drag sections or use the arrow buttons. Empty sections stay hidden.
4. Check the desktop and phone previews. **Save draft** keeps design changes private. **Publish design** applies the design to the public site. **Restore classic layout** clears the design and its saved draft while preserving all project content.

Edit the studio identity in **Profile** and manage visibility in **Projects & posts**. These controls take effect independently of design drafts. Hiding a section leaves published projects accessible by URL. To remove a project or image from the public site, change its publication status. For interactive previews, use a self-contained GLB or glTF with embedded textures and buffers.

## Architecture

ExoRig enforces a **strict unidirectional five-layer architecture (`L0`–`L4`)**. Everything in `L0`–`L3`, `packages/`, and `apps/` is 100% domain-agnostic infrastructure; engine-specific toolchains and multi-agent workflows live exclusively in [`packs/`](./packs/README.md) (`L4`).

```mermaid
flowchart TB
  User["Founder / Local Agent<br/>Web Console (app.exorig.dev) · CLI (exorig) · MCP"]

  subgraph Hub["L3 · ExoRig Control Plane (Hub)"]
    Coord["Coordinator & Cloud Foreman Wakeups"]
    Board["Append-Only Event Board & Leases"]
    Proxy["Zero-Leak Git, HTTP Tool & Remote MCP Proxy"]
    Meta["Milestone Checkpoints & Public Showcase CMS"]
  end

  subgraph Compute["L1 · Elastic Cloud Fleet (AWS EC2 Spot / GPU / Modal)"]
    W1["Cloud Foreman<br/>4c8g Spot"]
    W2["GPU Worker<br/>NVIDIA L4 · Sidecar"]
    W3["CPU / Win Worker<br/>Sidecar + Remote Desktop"]
  end

  subgraph Substrate["L0 · Cloud Substrate (AWS CDK)"]
    Auth["WorkOS / Cognito OIDC & ABAC"]
    Vault["Secrets Manager Vault & Hard Budget Caps"]
    Store["DynamoDB · S3 Artifacts & Snapshots · CloudFront"]
  end

  Public["Public Storefront<br/>&lt;handle&gt;.exorig.dev"]
  Ext["External APIs & Remote MCP Servers"]

  User --> Hub
  Hub --> Compute
  Compute -->|"Short-lived token only<br/>(Zero secrets on disk)"| Proxy
  Proxy --> Ext
  Hub --> Substrate
  Meta --> Public
```

### Layered Repository Layout

| Layer | Directory | Stack | Responsibility |
| :--- | :--- | :--- | :--- |
| **Shared Contracts** | `packages/schemas/`, `packages/contracts/`, `packages/contracts-go/` | JSON Schema, TypeScript (Zod), Go | Versioned cross-language L0–L3 schemas & validators |
| **L0 · Cloud Substrate** | `infra/l0-substrate/`, `infra/web-edge/` | TypeScript (AWS CDK) | Multi-tenant VPC, OIDC, IAM/ABAC, S3, DynamoDB, CloudFront wildcard `*.exorig.dev`, realtime budget guard |
| **L1 · Machine Runtime** | `infra/l1-machine-runtime/`, `infra/images/` | TypeScript (AWS CDK), Packer, Docker | Pure compute provisioning (`linux`/`windows`, CPU/GPU), NICE DCV, idle reaper, Spot handler |
| **L2 · Shared State & VCS** | `services/l2-vcs-gateway/` | Go | Binary-friendly VCS gateway (`Lore` driver), TTL lease locks, Git bridge |
| **L3 · Agent Orchestration** | `services/l3-orchestrator/`, `services/l3-worker-sidecar/` | TypeScript, Go | Persistent Coordinator, Cloud Foreman, Event Board, Milestone Checkpoints, Showcase CMS, Zero-Leak Tool & Remote MCP Proxy, Sidecar daemon |
| **User Entrypoints** | `apps/web/`, `apps/cli/` | React / Vite / Tailwind / Motion, Go | Bilingual (`EN / 中文`) Studio Console, Flagship Landing, Public Showcase Portal, single-binary `exorig` CLI & MCP server |
| **L4 · Domain Packs** | `packs/` | Docker, Packer, Python, Workflow specs | Strictly isolated engine recipes & example studio workflows (see [`packs/README.md`](./packs/README.md)) |

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the complete system specification.

---

## Cloud Studio Rigs

Direct AWS compute rates billed per second, with hard per-round spend caps (compute + external tools):

| Preset | Hardware | Spot Rate | On-Demand | Typical Role |
| :--- | :--- | :---: | :---: | :--- |
| `4c8g` | 4 vCPU · 8 GB RAM · Linux | **`$0.07/h`** | `$0.18/h` | Cloud Foreman, PR review, QA automation |
| `8c16g` | 8 vCPU · 16 GB RAM · Linux | **`$0.14/h`** | `$0.36/h` | Monorepo builds, gameplay & integration suites |
| `gpu-4c16g` | 4 vCPU · 16 GB RAM · **NVIDIA L4 (24 GB VRAM)** | **`$0.32/h`** | `$0.81/h` | Hardware Vulkan/CUDA rendering, 3D assets, shaders |
| `win-gpu-8c32g` | 8 vCPU · 32 GB RAM · **NVIDIA L4** · Windows Desktop | `—` | **`$1.35/h`** | Windows native studio & GPU visual inspection |

---

## Development & Verification

```bash
# TypeScript typecheck across all workspaces
npm run typecheck

# Contracts, Infrastructure (CDK), L3 Orchestrator tests & Web build
npm run test:contracts
npm run test:infra
npm run synth:infra
npm run test:l3
npm --prefix apps/web test
npm run build:web

# Go tests across all workspace modules (CLI, Sidecar, L2 VCS Gateway, Contracts)
npm run test:go
```

## License

Copyright © 2026 ExoRig Contributors.  
Licensed under the **[Apache License, Version 2.0](./LICENSE)**.
