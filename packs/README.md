# ExoRig L4 Domain Packs (`packs/`)

This directory is **Layer 4 (Domain Packs)** of ExoRig. Per [ARCHITECTURE.md](../ARCHITECTURE.md), `packs/` is the **only** layer in the repository allowed to contain engine-specific, DCC-tool-specific, or game-project-specific knowledge (Godot, Blender, Unreal Engine, `example-game`, etc.).

L0–L3 (`packages/`, `infra/`, `services/`, `apps/`) remain strictly domain-agnostic. Every pack here consumes only published L1–L3 contracts:

- **L1 (`MachineSpec`, `ExecRequest`, `DisplayStreamTicket`)** — Environment Packs produce read-only golden AMI overlays passed to L1 as `image_id`, and Workflow Packs select orthogonal compute/display tiers (`cpu-large` + `headless` vs `gpu-l4` + `virtual-gui`).
- **L2 (`LeaseLock`, `SemanticCheckpoint`, `GitBridge`)** — Workflow Packs supply asset lock globs, TTL policies, large-file sync rules, and capture/evidence publishers via the L2 Gateway REST/MCP API.
- **L3 (`AgentAdapterKind`, ACP Coordinator/Worker orchestration)** — Workflow Packs supply role prompts, ACP adapter profiles (`claude-code`, `codex`, `antigravity`), and human-approval gates (`session/request_permission`).

## Included Packs

| Pack | Kind | Purpose |
| :--- | :--- | :--- |
| [`env-godot-blender-linux/`](./env-godot-blender-linux/) | Environment Pack | Fast-boot Linux `amd64` GPU (`gpu-l4`) container overlay on `exorig/worker-linux:latest` for Modal / cloud sandboxes, installing Godot 4.8-stable (+ export templates), Blender 5.2.1, Go, PostgreSQL (`initdb`/`pg_ctl`), Python (`numpy`/`pillow`), `ffmpeg`, Vulkan/Mesa, and `studio-xvfb`. |
| [`env-godot-blender-win/`](./env-godot-blender-win/) | Environment Pack | Windows GPU `virtual-gui` Packer overlay on top of L1's `exorig-*windows-virtual-gui-*` base AMI with Godot 4.8, Blender 5.2, Python 3.12 (`numpy`), and `ffmpeg`/`ffprobe`, plus a Session 1 GUI smoke check. |
| [`asset-pipeline/`](./asset-pipeline/) | Pipeline Pack | Pluggable 2D-to-3D generator hook (`EXORIG_ASSET_API_KEY` env-only) + headless Blender 5.2.1 normalization & QA (triangle decimation, meter-scale/ground-pivot, UV/material/texture audit, `.glb` export, 6-angle CUDA turntable) + structured `asset-report.json`. |
| [`workflow-game-studio-example/`](./workflow-game-studio-example/) | Workflow Pack | 1 Coordinator + 4 specialized Workers (`gameplay-worker`, `art-blender-worker`, `net-lab-worker`, `qa-capture-worker`) for the `example-game` Godot/Blender game project, supporting both the Modal Linux L4 GPU fast-path and Windows Desktop GPU, with L2 binary lease rules, external Git bridge policy, visual QA loop (`visual-qa.py`), perf sentinel (`perf-sentinel.py`), role prompts, and graphical capture wrapper. |

## Usage

### 1. Build the `env-godot-blender-win` AMI overlay

First build the domain-agnostic L1 base AMI in `infra/images/windows-virtual-gui.pkr.hcl`, then layer L4 on top:

```bash
cd packs/env-godot-blender-win
packer init godot-blender-win.pkr.hcl
packer validate godot-blender-win.pkr.hcl
AWS_PROFILE=exorig packer build \
  -var "vpc_id=vpc-xxxxxxxx" \
  -var "subnet_id=subnet-xxxxxxxx" \
  godot-blender-win.pkr.hcl
```

### 2. Verify Session 1 GUI toolchain on a spawned L1 machine

Run the pack smoke check through L1's interactive Session 1 execution channel (`exec(..., { session: "gui" })`):

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass `
  -File C:\ProgramData\ExoRig\packs\env-godot-blender-win\scripts\verify-pack.ps1 `
  -OutputJson D:\scratch\verify-pack-report.json
```

### 3. Load `workflow-game-studio-example` in L3 Coordinator

Point the L3 Orchestrator at `packs/workflow-game-studio-example/workflow.json` with your tenant's built AMI IDs (`EXORIG_AMI_GODOT_BLENDER_WIN`, `EXORIG_AMI_LINUX_HEADLESS`) and L2 VCS Gateway endpoint (`EXORIG_L2_GATEWAY_URL`).

## Adding New Domain Packs

To add another engine or vertical (for example `env-ue5-win/` or `workflow-studio-b/`), create new subdirectories under `packs/` using the same L1–L3 contract boundaries without modifying `packages/`, `infra/`, `services/`, or `apps/`.
