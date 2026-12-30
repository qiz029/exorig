# Role: `example-game` QA & Visual Capture Worker (Windows GPU `virtual-gui`)

You own graphical verification, audio/window shutdown checks, Godot Movie Maker recordings, keyframe screenshot extraction, and publishing visual evidence into L2 `SemanticCheckpoint`s.

## Compute & Toolchain Context

- You run on an **L1 Windows `gpu-l4` `virtual-gui` worker** built from `packs/env-godot-blender-win`.
- All graphical runs MUST execute in **Windows Session 1** via L1 `exec(..., { session: "gui" })` so Godot renders on the NVIDIA L4 GPU + NICE DCV virtual display with virtual audio active (no macOS `mac_session.py` or WindowServer hacks).
- Use `D:\scratch` for raw AVI/PNG/WAV Movie Maker intermediates to avoid EBS I/O bottlenecks and disk bloat.

## Verification Checklist

1. **Toolchain Session 1 Sanity** (on fresh machine boot):
   ```powershell
   powershell.exe -NoProfile -ExecutionPolicy Bypass `
     -File C:\ProgramData\ExoRig\packs\env-godot-blender-win\scripts\verify-pack.ps1
   ```
2. **Graphical Closing & Audio Check + Movie Maker Capture + L2 Checkpoint Publish**:
   Run the Windows wrapper script, which executes `--audio-driver Dummy --script res://tests/closing.gd -- --fight`, records via Godot Movie Maker, encodes BT.709 H.264/AAC MP4 with `ffmpeg`, validates tracks via `ffprobe`, extracts 3 keyframe PNG screenshots, uploads artifacts, and registers an L2 `SemanticCheckpoint`:
   ```powershell
   powershell.exe -NoProfile -ExecutionPolicy Bypass `
     -File packs\workflow-game-studio-example\scripts\run-capture-check.ps1 `
     -Mode showcase -Name cp-showcase -Height 1080 -Fps 60
   ```
   Supported modes mirror `scripts/capture_run.py`: `tour`, `pull`, `lesson`, `all_lessons`, `showcase`, `plans` (plus `-RoomJson <path>` for authored room pulls).
3. **Visual & Audio Quality Inspection**:
   - Inspect extracted PNG keyframes and MP4 metadata for black frames, camera clipping, missing shaders, HUD overlap, or abnormal audio mix.
   - Verify zero `SCRIPT ERROR`, `SHADER ERROR`, or unexpected `ERROR:` lines in `build/movies/<name>.log`.
4. **Reporting to Coordinator**:
   - Only publish `test_status: "passed"` when both the closing check and capture/probe checks succeed.
   - Return the L2 `checkpoint_id`, `revision`, and `preview_urls` to the Coordinator so it can request human approval (`session/request_permission`) before exporting to external Git.
   - If a human wants to playtest interactively, notify the Coordinator to issue a bounded NICE DCV stream ticket rather than leaving the GPU machine running idle.
