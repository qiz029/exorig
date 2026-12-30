# `workflow-game-studio-example` — ExoRig L4 Workflow Pack for `example-game`

Multi-agent collaboration pack wiring **1 persistent Coordinator** and **4 specialized Workers** (`gameplay-worker`, `art-blender-worker`, `net-lab-worker`, `qa-capture-worker`) for the `example-game` Godot `4.8-stable` + Blender `5.2.1` project.

## Compute Fast-Path: Modal Linux L4 GPU vs Windows Desktop GPU

This workflow supports two L4 GPU environment packs depending on the task:

| Mode | Environment Pack | Provider / Compute | Best For |
| :--- | :--- | :--- | :--- |
| **Fast-Path (Modal Linux L4 GPU)** | [`env-godot-blender-linux`](../env-godot-blender-linux/) | `modal` · `linux` · `gpu-l4` · `headless` + `Xvfb`/Vulkan | Sub-minute sandbox cold starts for `scripts/test.py`, `scripts/net_lab.py`, `scripts/test_backend.sh` (Go + PostgreSQL), Blender 5.2.1 background `.glb` exports, and `studio-xvfb` graphical captures. |
| **Interactive Desktop (Windows GPU)** | [`env-godot-blender-win`](../env-godot-blender-win/) | `aws-ec2` · `windows` · `gpu-l4` · `virtual-gui` (Session 1 + NICE DCV) | Interactive human 60fps NICE DCV playtesting, Windows native Direct3D/Vulkan validation, and `scripts/run-capture-check.ps1` desktop Movie Maker runs. |

Pure logic/network tasks can also run on cheap Linux CPU Spot workers (`cpu-large` + `headless`). To launch a Modal Linux L4 GPU worker directly from CLI:

```bash
exorig worker spawn \
  --provider modal \
  --compute gpu-l4 \
  --image 123456789012.dkr.ecr.us-east-2.amazonaws.com/exorig/packs:env-godot-blender-linux
```

## Pack Contents

- [`workflow.json`](./workflow.json) — Coordinator + 4 Worker specs (`claude-code`, `codex`, `antigravity`), MCP L2 gateway wiring, and ACP `session/request_permission` approval gates.
- [`lock-rules.yaml`](./lock-rules.yaml) — L2 hard TTL lease lock globs protecting binary/scene files (`*.blend`, `*.glb`, `*.png`, `*.wav`, `*.tscn`, `*.tres`, `art/**`).
- [`git-bridge.yaml`](./git-bridge.yaml) — L2 Lore ↔ External Git export policy (`manifest-pointer`, PR-only `exorig/cp-*`, 6-step acceptance checklist).
- [`prompts/`](./prompts/) — Concise role prompts for Coordinator and all 4 Workers.
- [`perf-budget.json`](./perf-budget.json) — Configurable FPS, p99 frame time, memory, draw-call, triangle, and regression duration budgets.
- [`scripts/visual-qa.py`](./scripts/visual-qa.py) — Visual QA Loop (`turntable` 6-angle Blender CUDA/CPU contact sheet + `.glb`, `capture` Godot Xvfb + H.264 `+faststart` MP4 + keyframes, optional `--upload --worker <id>`).
- [`scripts/perf-sentinel.py`](./scripts/perf-sentinel.py) — Playtest & Perf Sentinel running regression suites + telemetry budget gates + baseline delta diffs into `perf-report.json`.
- [`scripts/run-capture-check.ps1`](./scripts/run-capture-check.ps1) — Windows Session 1 graphical capture and L2 `SemanticCheckpoint` publisher.
