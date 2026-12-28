# ExoRig Generic Linux Worker Image (`exorig/worker-linux`)

Domain-agnostic `linux/amd64` base worker container image for cloud compute runtimes (Modal Sandboxes and AWS EC2 headless Linux workers).

## Included Runtime Components

- **Go Binaries (`/usr/local/bin/`)**:
  - `exorig-sidecar`: HTTP/ACP WebSocket worker daemon listening on port `9443` (`/healthz`, `/acp`, `/credentials`, `/workspace/bootstrap`, `/snapshot/upload`, `/snapshot/restore`)
  - `exorig`: ExoRig CLI binary
- **Base OS & Developer Utilities (`debian:bookworm-slim`)**:
  - `tini` (PID 1 init), `ca-certificates`, `curl`, `git`, `openssh-client`, `zstd`, `tar`, `jq`, `ripgrep`, `python3`, `python3-venv`, `python3-pip`, `procps`
- **Node.js 22 LTS & Coding Agent CLIs**:
  - `@anthropic-ai/claude-code` (`claude`), pre-registered with `exorig mcp` in `/home/exorig/.claude.json`
  - `@openai/codex` (`codex`), pre-registered with `[mcp_servers.exorig]` in `/home/exorig/.codex/config.toml`
- **Non-Clobbering MCP Entrypoint (`/usr/local/bin/exorig-worker-entrypoint.sh`)**:
  - Runs via `tini` before `exorig-sidecar` on container boot (including AWS EC2 workers with bind-mounted `/home/exorig` and restored snapshots) to idempotently ensure `exorig mcp` is registered without overwriting existing preferences, other MCP servers, or credential files (`~/.codex/auth.json`)
- **Runtime User & Directories**:
  - Non-root `USER exorig` (`uid=1000`, `gid=1000`, `HOME=/home/exorig`, shell `/bin/bash`)
  - `/workspace`: mounted repository workspace root (owned by `exorig:exorig`)
  - `/scratch`: ephemeral fast scratch directory (owned by `exorig:exorig`)

## Build Locally (`linux/amd64`)

Run from the monorepo root so the multi-stage build can compile both `services/l3-worker-sidecar` and `apps/cli`:

```bash
docker buildx build \
  --platform linux/amd64 \
  -f infra/images/worker-linux/Dockerfile \
  --build-arg EXORIG_CLI_VERSION=0.1.1 \
  --build-arg EXORIG_CLI_COMMIT="$(git rev-parse --short HEAD)" \
  --build-arg EXORIG_CLI_BUILT_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  -t exorig/worker-linux:latest \
  --load .
```

## Push to Private AWS ECR (`us-east-2`)

Ensure `ExorigHubRuntimeStack` has provisioned the `exorig/worker-linux` ECR repository:

```bash
ECR_REGISTRY="908244052941.dkr.ecr.us-east-2.amazonaws.com"

aws ecr get-login-password --region us-east-2 --profile exorig \
  | docker login --username AWS --password-stdin "${ECR_REGISTRY}"

docker buildx build \
  --platform linux/amd64 \
  --push \
  -f infra/images/worker-linux/Dockerfile \
  --build-arg EXORIG_CLI_VERSION=0.1.1 \
  --build-arg EXORIG_CLI_COMMIT="$(git rev-parse --short HEAD)" \
  --build-arg EXORIG_CLI_BUILT_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  -t "${ECR_REGISTRY}/exorig/worker-linux:latest" \
  -t "${ECR_REGISTRY}/exorig/worker-linux:$(git rev-parse --short HEAD)" \
  .
```

## Local Smoke Check

```bash
docker run --rm -d --name worker-smoke -p 9443:9443 exorig/worker-linux:latest
curl -fsS http://127.0.0.1:9443/healthz
docker exec worker-smoke exorig version --json
docker exec worker-smoke node --version
docker stop worker-smoke
```

## Layering Custom Environment Packs

Higher-level workload images can extend this base image by switching to `USER root` for OS package installation and switching back to `USER exorig` before the final runtime layer:

```dockerfile
ARG BASE_IMAGE=908244052941.dkr.ecr.us-east-2.amazonaws.com/exorig/worker-linux:latest
FROM ${BASE_IMAGE}

USER root
# Install additional packages and toolchains here, then restore ownership if needed
RUN chown -R exorig:exorig /home/exorig /workspace /scratch

USER exorig
ENV HOME=/home/exorig
WORKDIR /workspace
```
