# ExoRig (`exorig`)

Multi-tenant, layered cloud workstation infrastructure for **1 persistent Coordinator + N elastic Worker Agents**, built with a strict unidirectional five-layer architecture (`L0` through `L4`).

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the full design specification and architectural boundaries.

## Layered Architecture

| Layer | Directory | Language | Responsibility |
| :--- | :--- | :--- | :--- |
| **Shared Contracts** | `packages/schemas/`, `packages/contracts/`, `packages/contracts-go/` | JSON Schema, TypeScript (Zod), Go | Versioned cross-language L0–L3 schemas and types |
| **L0 · Cloud Substrate** | `infra/l0-substrate/` | TypeScript (AWS CDK) | Multi-tenant VPC, Cognito OIDC, IAM/ABAC, S3, DynamoDB, realtime budget guard |
| **L1 · Machine Runtime** | `infra/l1-machine-runtime/`, `infra/images/` | TypeScript (AWS CDK), Packer HCL | Pure compute provisioning (`windows`/`linux`, `headless`/`virtual-gui`), NICE DCV, idle reaper |
| **L2 · Shared State & VCS** | `services/l2-vcs-gateway/` | Go | Binary-friendly VCS gateway (`Lore` driver), TTL lease locks, semantic checkpoints, external Git bridge |
| **L3 · Agent Orchestration** | `services/l3-orchestrator/`, `services/l3-worker-sidecar/` | TypeScript, Go | Persistent Coordinator, ACP JSON-RPC 2.0 client/bridge, dual-track S3 worker snapshots, Spot interruption handling |
| **User Entrypoints** | `apps/web/`, `apps/cli/` | TypeScript (React/Vite), Go | Multi-tenant Web console and single-binary `exorig` CLI sharing unified OIDC auth |
| **L4 · Domain Packs** | `packs/` | Packer / Workflow specs | Domain-specific environment recipes and workflow packs (strictly isolated above L3) |

## Architectural Boundary Rule

`L0`–`L3`, shared contracts (`packages/`), and user entrypoints (`apps/`) are strictly domain-agnostic infrastructure primitives. Domain-specific tooling and workflow packs live exclusively in `packs/` (`L4`).

## Shared Contracts (`v1`)

- **JSON Schemas**: `packages/schemas/v1/` (`index.json` catalog)
  - `common.schema.json`
  - `l0-substrate.schema.json`
  - `l1-machine.schema.json`
  - `l2-vcs.schema.json`
  - `l3-runtime.schema.json`
- **TypeScript + Zod**: `@exorig/contracts` in `packages/contracts/`
- **Go**: `github.com/exorig/contracts` in `packages/contracts-go/`

## Agent-Native Setup (`exorig mcp` + `skills/exorig-setup`)

New developers can onboard in minutes directly from Claude Code, Codex, or Antigravity using the bundled Agent Skill and single-binary CLI MCP server:

- **Onboarding Skill**: [`skills/exorig-setup/SKILL.md`](./skills/exorig-setup/SKILL.md) — 5-step interactive workflow covering SSO Device Flow login (`exorig login --device`), workspace bootstrap/invite redemption, zero-secret multi-account subscription sync (`exorig credentials sync`), multi-repo project mounting, and launching a first cloud agent.
- **Built-in Stdio MCP Server**: Register `exorig mcp` with your coding agent for native tools (`exorig_status`, `exorig_sync_credential`, `exorig_create_project`, `exorig_spawn_worker`, `exorig_export_checkpoint`, etc.) — secrets are synced directly from local disk/env to the ExoRig API without ever entering LLM context.
- **Machine-Readable CLI**: Every command in `exorig` supports `--json` for deterministic agent automation, and live visual monitoring/approvals/Remote Desktop are available at `https://app.exorig.dev`.

## L4 Domain Packs (`packs/`)

All engine-specific and project-specific environment recipes and multi-agent workflows live strictly in [`packs/`](./packs/README.md) and consume only L1–L3 contracts:

- [`packs/env-godot-blender-win/`](./packs/env-godot-blender-win/) — Windows GPU `virtual-gui` Environment Pack (`pack.json`, Packer overlay `godot-blender-win.pkr.hcl` on top of L1's `exorig-*windows-virtual-gui-*` AMI, Godot 4.8 + Blender 5.2 + Python 3.12 + `ffmpeg` installer and Session 1 GUI smoke check).
- [`packs/workflow-game-studio-example/`](./packs/workflow-game-studio-example/) — Workflow Pack (`workflow.json`, L2 TTL `lock-rules.yaml`, `git-bridge.yaml`, Coordinator + 4 specialized Worker prompts, and Windows Session 1 capture wrapper `scripts/run-capture-check.ps1`).

## Verification Commands

```bash
# TypeScript typecheck across all workspaces
npm run typecheck

# Contracts, Infrastructure (CDK), L3 Orchestrator tests & Web build
npm run test:contracts
npm run test:infra
npm run synth:infra
npm run test:l3
npm run build:web

# Go tests across all workspace modules (go.work)
npm run test:go
```

## License

Licensed under the [Apache License, Version 2.0](./LICENSE).
