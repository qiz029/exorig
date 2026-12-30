# `env-godot-blender-linux` — ExoRig L4 Linux GPU Pack for `example-game`

Fast-boot Linux `amd64` container environment pack built strictly at **Layer 4** on top of the domain-agnostic L1/L3 `exorig/worker-linux:latest` image. Designed for **Modal L4 GPU** sandboxes (or AWS EC2 Linux GPU containers) running `example-game` headless tests, Xvfb graphical captures, Blender 5.2.1 background exports, and Go + PostgreSQL backend tests.

## Pre-Installed Toolchain

- **Godot `4.8-stable` (Linux x86_64)** at `/usr/local/bin/godot` (`GODOT_BIN=/usr/local/bin/godot`)
  - Official `4.8.stable` export templates extracted to `/opt/godot/export_templates/4.8.stable` and symlinked to `/home/exorig/.local/share/godot/export_templates/4.8.stable` (and `/root/.local/share/godot/export_templates/4.8.stable`).
- **Non-Root Runtime User**: Runs as `USER exorig` (UID 1000, `HOME=/home/exorig`, `WORKDIR=/workspace`) inherited from `exorig/worker-linux:latest`, so Claude Code `--dangerously-skip-permissions` and PostgreSQL `initdb`/`pg_ctl` run natively without root restrictions.
- **Blender `5.2.1` (Linux x64)** at `/opt/blender` symlinked to `/usr/local/bin/blender` (`BLENDER_BIN=/usr/local/bin/blender`).
  - Downloaded from official Blender mirrors (`mirrors.ocf.berkeley.edu` with automatic fallback to `ftp.nluug.nl` and `mirror.clarkson.edu`, since `download.blender.org` returns HTTP 403 to non-browser `curl`).
- **Headless GPU / Virtual Display / Media**: `xvfb`, `xauth`, `libvulkan1`, `mesa-vulkan-drivers`, `vulkan-tools`, `libgl1`, `libglu1-mesa`, `libxi6`, `libxcursor1`, `libxinerama1`, `libxrandr2`, `libxrender1`, `libasound2`, `libfontconfig1`, `libdbus-1-3`, `ffmpeg`, plus `/usr/local/bin/studio-xvfb` (`xvfb-run -a -s "-screen 0 1280x720x24" "$@"`) for graphical Godot tests.
- **Backend & Python Test Toolchain**:
  - **Go `1.26.2`** (`>= 1.24`, directly matching `example-game/backend/go.mod`'s `go 1.26` directive; override via `--build-arg GO_VERSION=1.24.11` if needed) + `gcc`/`libc6-dev` for `go test -race`.
  - **PostgreSQL** with `/usr/lib/postgresql/*/bin` symlinked onto `PATH` (`/opt/postgresql-bin`) so `initdb` and `pg_ctl` are directly callable.
  - **Python venv** (`/opt/studio-venv` on `PATH`) with `numpy` and `pillow`.

## Build & Push to AWS ECR

Build the L1/L3 base image (`infra/images/worker-linux/Dockerfile`) first, then overlay this L4 pack:

```bash
AWS_ACCOUNT_ID=123456789012
AWS_REGION=us-east-2
BASE_IMAGE="${AWS_ACCOUNT_ID}.dkr.ecr.${AWS_REGION}.amazonaws.com/exorig/worker-linux:latest"
PACK_IMAGE="${AWS_ACCOUNT_ID}.dkr.ecr.${AWS_REGION}.amazonaws.com/exorig/packs:env-godot-blender-linux"

aws ecr get-login-password --region "${AWS_REGION}" --profile exorig \
  | docker login --username AWS --password-stdin "${AWS_ACCOUNT_ID}.dkr.ecr.${AWS_REGION}.amazonaws.com"

docker build --platform linux/amd64 \
  --build-arg "BASE_IMAGE=${BASE_IMAGE}" \
  -t "${PACK_IMAGE}" \
  packs/env-godot-blender-linux

docker push "${PACK_IMAGE}"
```

## Spawn a Modal Linux L4 GPU Worker

Once pushed to ECR, pass the image tag via the CLI (`--image`), MCP (`exorig_spawn_worker`), or Web Console **Environment Image (optional)** field — L3 passes `machineSpec.imageId` through without any game-engine awareness:

```bash
exorig worker spawn \
  --name game-studio-linux-gpu \
  --provider modal \
  --compute gpu-l4 \
  --image "${AWS_ACCOUNT_ID}.dkr.ecr.${AWS_REGION}.amazonaws.com/exorig/packs:env-godot-blender-linux" \
  --objective "Run python3 scripts/test.py -j 4 and verify capture pipeline"
```

## Linux Notes for `example-game` Scripts

1. **`scripts/godot.sh` export-templates path on Linux**:
   `example-game/scripts/godot.sh` sets `export HOME="$ROOT/.local"` and symlinks templates into `$ROOT/.local/Library/Application Support/Godot/export_templates/4.8.stable` (the macOS path). On Linux, Godot reads export templates from **`$HOME/.local/share/godot/export_templates/4.8.stable`**.
   - When running `godot` directly (`HOME=/home/exorig`), `/home/exorig/.local/share/godot/export_templates/4.8.stable` is already pre-symlinked to `/opt/godot/export_templates/4.8.stable`.
   - When running export tasks through `scripts/godot.sh` (which overrides `HOME="$ROOT/.local"`), create a one-time symlink inside the workspace before exporting:
     ```bash
     mkdir -p "$ROOT/.local/.local/share/godot/export_templates"
     ln -sfn /opt/godot/export_templates/4.8.stable \
       "$ROOT/.local/.local/share/godot/export_templates/4.8.stable"
     ```
2. **Graphical Godot runs under Xvfb**:
   ```bash
   studio-xvfb scripts/godot.sh --audio-driver Dummy --script res://tests/closing.gd -- --fight
   ```
3. **Backend tests (`scripts/test_backend.sh`) & PostgreSQL `initdb`**:
   Because this image runs as non-root `USER exorig` (UID 1000) with `/opt/postgresql-bin/*` symlinked into `/usr/local/bin/`, `bash scripts/test_backend.sh` runs directly out of the box (no `runuser -u postgres` wrapper needed).
