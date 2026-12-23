# Phase 0 Probe Report: `EpicGames/lore` (`loreserver`)

- **Probe Date**: 2026-12-23
- **Host Environment**: macOS (`darwin/arm64`), Docker Desktop `29.7.2` (`linux/aarch64` engine with `linux/amd64` emulation)
- **Target Image**: `ghcr.io/epicgames/lore/loreserver:latest` (resolved to `v0.16.0+3224`)
- **OCI Digest**: `sha256:7a2fb1ba6e68f4e1a3dff8583aabf9e345d8d535b75e3517f9043af620b9fbe2`
- **Source Revision**: `5a7cf46c69694332c54149c14b733dbbb571ddc9` (MIT License, built `2026-12-16T13:59:41.797Z`)

---

## 1. Executive Summary

The official `ghcr.io/epicgames/lore/loreserver` OCI image **pulled, booted, and passed live network/HTTP health probes cleanly** on the local Docker daemon. All core L2 storage plugins (`aws` for immutable, mutable, and lock stores) and gRPC/QUIC/HTTP listeners are confirmed present in the official binary.

Two real-world constraints were verified and directly inform the ExoRig L2 gateway design:
1. **Single-arch image (`linux/amd64` only)**: The manifest currently publishes `linux/amd64` only. On ARM64 hosts (such as Apple Silicon workstations), containers must run with `--platform linux/amd64` emulation; production EC2 deployments in `us-east-2` should target x86_64 (`c7i`/`m7i`) unless an ARM64 image is published or built from source.
2. **Local `lore` CLI binary not pre-installed**: The `lore` client binary was not present on the probe host (`which lore` returned not found). Consequently, end-to-end client-to-server wire tests against the live container were not executed during this probe; the `l2-vcs-gateway` test suite exercises `MemoryDriver` for deterministic full-stack integration and unit-tests `LoreDriver` CLI invocations via an injectable command runner.

---

## 2. Verified Live Container Findings

### Image Metadata & Layout
- **Entrypoint**: `["loreserver"]` (binary located at `/usr/local/bin/loreserver`)
- **Exposed Ports**: `41337/tcp`, `41337/udp`, `41339/tcp`
- **Default Environment**:
  - `LORE_CONFIG_PATH=/etc/lore/config`
  - `LORE_ENV=docker`
  - `RUST_LOG=info`
- **Layered TOML Config**: `loreserver` loads compiled-in defaults (`default.toml`), then overlays `<LORE_CONFIG_PATH>/default.toml`, `<env>.toml`, `<env>_<region>.toml`, and `local.toml`.
  - Default `docker.toml` sets `[immutable_store.local] path = "/data"` and `[mutable_store.local] path = "/data"`.

### Live Runtime Verification (`docker run ... ghcr.io/epicgames/lore/loreserver:latest`)
- **Startup**: Container reached `"Server is up, waiting for shutdown signal"` in under 4 seconds under `linux/amd64` emulation.
- **Compiled-in Storage Plugins** (observed directly in JSON startup logs):
  ```text
  Registered plugins - immutable stores: ["aws"], mutable stores: ["aws"], lock stores: ["aws"], topology: ["consul"], notification: []
  ```
- **Public gRPC Services on `0.0.0.0:41337/tcp`** (TCP reachability verified via `nc -z 127.0.0.1 41337`):
  - `admin_service`
  - `storage_service`
  - `revision_service`
  - `thin_client_service`
  - `repository_service`
  - `environment_service`
  - `lock_service` (configured with `max_encoding_message_size = 16777216`)
  - `notification_service`
- **Public QUIC Transport on `0.0.0.0:41337/udp`**:
  - Powered by `quinn` with BBR congestion control, ALPNs `["urc/0.2", "lore-storage/0.4"]`.
  - Automatically generates an ephemeral self-signed certificate (`/tmp/lore-server/public-1-cert.pem`) when no cert is configured and logs a warning to supply a real certificate for production.
- **HTTP Listener on `0.0.0.0:41339/tcp`**:
  - `GET /health_check` returned **`HTTP/1.1 200 OK`** (`content-length: 0`).
  - Other guessed paths (`/`, `/health`, `/healthz`, `/ready`, `/available`, `/metrics`) returned `HTTP 404` as expected.
  - Presigned URL serving is supported when `presigned_url_hmac_key` is configured.

---

## 3. Architectural Implications for `l2-vcs-gateway`

1. **Hard Lease Lock Enforcement Required in Gateway**:
   - While `loreserver` registers `lock_service` and supports `[lock_store] mode = "aws"` / `"local"`, Lore's early lock semantics are primarily advisory and lack agent-native lease TTLs bound to `(worker_id, task_id)`.
   - `l2-vcs-gateway` implements an authoritative **Lease Lock Manager** (`internal/lease/`) backed by DynamoDB TTL (`exorig-leases`) or `MemoryStore`. Every commit passes through `CheckCommitAllowed`, rejecting protected-path commits without a live, matching lease — even when the underlying VCS lock is advisory — and auto-expiring dead worker leases to prevent zombie locks.
2. **Production Deployment Readiness (`us-east-2`)**:
   - The official image already contains AWS plugins for S3 (`immutable_store`) and DynamoDB (`mutable_store`, `lock_store`), confirming native compatibility with ExoRig L0 AWS resources.
   - Production deployments MUST configure:
     - Persistent TLS certificates for QUIC/gRPC `:41337`.
     - OIDC JWT verification (startup logs explicitly warn `No JWT verifier - Admin Service RPCs including obliterate will be unauthenticated` when `server.auth` is unset).
     - `x86_64` compute target (until upstream publishes a multi-arch `linux/arm64` manifest).
3. **Reproducing This Probe**:
   - Run `./probe/probe_lore.sh` (or `docker compose -f probe/docker-compose.lore.yml up -d`) on any machine with Docker installed.
