# syntax=docker/dockerfile:1.7
# ExoRig Generic Linux Worker Image (L1/L3 Pure Compute + Sidecar + Coding Agent CLIs)
# Strictly domain-agnostic. Layer higher-level toolchains on top via FROM <this-image>.
#
# Build from the repository root:
#   docker buildx build --platform linux/amd64 \
#     -f infra/images/worker-linux/Dockerfile \
#     -t 123456789012.dkr.ecr.us-east-2.amazonaws.com/exorig/worker-linux:latest .

FROM golang:1.24-bookworm AS go-builder

ENV CGO_ENABLED=0 \
    GOWORK=off \
    GOOS=linux \
    GOARCH=amd64

ARG EXORIG_CLI_VERSION=0.1.2
ARG EXORIG_CLI_COMMIT=none
ARG EXORIG_CLI_BUILT_AT=unknown

WORKDIR /src

# 1. Build exorig-sidecar (cache Go module download separately)
COPY services/l3-worker-sidecar/go.mod services/l3-worker-sidecar/go.sum ./services/l3-worker-sidecar/
RUN cd /src/services/l3-worker-sidecar && go mod download

COPY services/l3-worker-sidecar ./services/l3-worker-sidecar
RUN cd /src/services/l3-worker-sidecar && \
    go build -trimpath -ldflags="-s -w" -o /out/exorig-sidecar ./cmd/exorig-sidecar

# 2. Build exorig CLI
COPY apps/cli ./apps/cli
RUN cd /src/apps/cli && \
    go build -trimpath \
      -ldflags="-s -w -X github.com/exorig/cli/internal/version.Version=${EXORIG_CLI_VERSION} -X github.com/exorig/cli/internal/version.Commit=${EXORIG_CLI_COMMIT} -X github.com/exorig/cli/internal/version.BuiltAt=${EXORIG_CLI_BUILT_AT}" \
      -o /out/exorig ./cmd/exorig

FROM debian:bookworm-slim AS runtime

ENV DEBIAN_FRONTEND=noninteractive \
    NODE_ENV=production \
    EXORIG_WORKSPACE_DIR=/workspace \
    EXORIG_SCRATCH_DIR=/scratch \
    EXORIG_SIDECAR_PORT=9443

# Base OS packages, Python 3, VCS, compression, search, and tini init
RUN apt-get update && \
    apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      gnupg \
      git \
      openssh-client \
      zstd \
      tar \
      jq \
      ripgrep \
      python3 \
      python3-venv \
      python3-pip \
      procps \
      tini && \
    mkdir -p /etc/apt/keyrings && \
    curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key \
      | gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg && \
    echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_22.x nodistro main" \
      > /etc/apt/sources.list.d/nodesource.list && \
    apt-get update && \
    apt-get install -y --no-install-recommends nodejs && \
    npm install -g --no-audit --no-fund \
      @anthropic-ai/claude-code \
      @openai/codex && \
    npm cache clean --force && \
    rm -rf /var/lib/apt/lists/* /tmp/* /root/.npm

# Install compiled Go binaries and non-clobbering MCP bootstrap entrypoint
COPY --from=go-builder --chmod=0755 /out/exorig-sidecar /usr/local/bin/exorig-sidecar
COPY --from=go-builder --chmod=0755 /out/exorig /usr/local/bin/exorig
COPY --chmod=0755 infra/images/worker-linux/exorig-worker-entrypoint.sh /usr/local/bin/exorig-worker-entrypoint.sh

# Create non-root runtime user exorig (UID/GID 1000), writable workspace/scratch dirs,
# and pre-register `exorig mcp` for Claude Code (~/.claude.json) and Codex (~/.codex/config.toml).
RUN groupadd --gid 1000 exorig && \
    useradd --uid 1000 --gid 1000 --home-dir /home/exorig --create-home --shell /bin/bash exorig && \
    mkdir -p /workspace /scratch /home/exorig/.config /home/exorig/.local/share /home/exorig/.claude /home/exorig/.codex && \
    HOME=/home/exorig /usr/local/bin/exorig-worker-entrypoint.sh --init-only && \
    chown -R exorig:exorig /workspace /scratch /home/exorig && \
    chmod 0755 /workspace /scratch

ENV HOME=/home/exorig \
    USER=exorig

USER exorig
WORKDIR /workspace

EXPOSE 9443

HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${EXORIG_SIDECAR_PORT}/healthz" || exit 1

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/exorig-worker-entrypoint.sh"]
CMD ["exorig-sidecar", "serve", "--port", "9443", "--workspace", "/workspace", "--scratch", "/scratch"]
