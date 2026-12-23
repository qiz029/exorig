#!/usr/bin/env bash
set -euo pipefail

IMAGE="${LORE_IMAGE:-ghcr.io/epicgames/lore/loreserver:0.16.0}"
CONTAINER_NAME="exorig-lore-probe-$$"
HTTP_PORT="${LORE_HTTP_PORT:-41339}"
GRPC_PORT="${LORE_GRPC_PORT:-41337}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

cleanup() {
  if docker ps -a --format '{{.Names}}' 2>/dev/null | grep -qx "${CONTAINER_NAME}"; then
    docker rm -f "${CONTAINER_NAME}" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

echo "=== ExoRig L2 Phase 0 Probe: EpicGames/lore ==="
echo "Target image: ${IMAGE}"

if ! command -v docker >/dev/null 2>&1; then
  echo "[ERROR] docker CLI not found on PATH." >&2
  exit 1
fi

if ! docker info >/dev/null 2>&1; then
  echo "[ERROR] Docker daemon is not running or not reachable." >&2
  exit 1
fi

echo "--- 1. Host & Docker Info ---"
docker info --format 'Docker Server: {{.ServerVersion}} ({{.OSType}}/{{.Architecture}})'

echo "--- 2. Inspect OCI Manifest ---"
docker manifest inspect "${IMAGE}" | head -n 40

echo "--- 3. Pull Image ---"
docker pull --platform linux/amd64 "${IMAGE}"

echo "--- 4. Inspect Image Labels & Entrypoint ---"
docker image inspect "${IMAGE}" --format 'Entrypoint={{json .Config.Entrypoint}} ExposedPorts={{json .Config.ExposedPorts}} Version={{index .Config.Labels "org.opencontainers.image.version"}} Revision={{index .Config.Labels "org.opencontainers.image.revision"}}'

echo "--- 5. Boot Ephemeral loreserver Container ---"
docker run -d \
  --name "${CONTAINER_NAME}" \
  --platform linux/amd64 \
  -p "${GRPC_PORT}:41337/tcp" \
  -p "${GRPC_PORT}:41337/udp" \
  -p "${HTTP_PORT}:41339/tcp" \
  -v "${SCRIPT_DIR}/config/local.toml:/etc/lore/config/local.toml:ro" \
  "${IMAGE}" >/dev/null

echo "Waiting for loreserver HTTP /health_check on port ${HTTP_PORT}..."
READY=0
for i in $(seq 1 20); do
  CODE="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 2 "http://127.0.0.1:${HTTP_PORT}/health_check" || true)"
  if [ "${CODE}" = "200" ]; then
    echo "[OK] GET http://127.0.0.1:${HTTP_PORT}/health_check -> HTTP 200 (attempt ${i})"
    READY=1
    break
  fi
  sleep 1
done

if [ "${READY}" -ne 1 ]; then
  echo "[FAIL] loreserver did not become healthy on /health_check" >&2
  docker logs "${CONTAINER_NAME}" 2>&1 | tail -n 40 >&2
  exit 1
fi

echo "--- 6. Verify TCP Port ${GRPC_PORT} (gRPC) ---"
if command -v nc >/dev/null 2>&1; then
  nc -z -v -w 3 127.0.0.1 "${GRPC_PORT}"
else
  echo "[SKIP] nc not installed; skipped raw TCP check on :${GRPC_PORT}"
fi

echo "--- 7. Verify Registered Plugins & Services from Startup Logs ---"
docker logs "${CONTAINER_NAME}" 2>&1 | grep -E "Server version:|Registered plugins|Registered public gRPC services|Lore Public QUIC Server|Starting Lore HTTP Server" || true

echo "--- 8. Check Local lore CLI Availability ---"
if command -v lore >/dev/null 2>&1; then
  echo "[OK] lore CLI found: $(command -v lore)"
  lore --version || true
else
  echo "[INFO] lore CLI binary is NOT installed on this host. Gateway tests use MemoryDriver + LoreDriver mock runner."
fi

echo "=== Probe Complete ==="
