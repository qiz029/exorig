#!/usr/bin/env bash
set -euo pipefail

# ExoRig L1 AWS Linux Worker Container Boot Script.
# Reads /etc/exorig/worker.env (written by EC2 UserData), logs into ECR using the
# EC2 instance profile, pulls EXORIG_IMAGE_ID, mounts persistent host volumes owned
# by UID/GID 1000, and runs exorig-sidecar inside the container.

ENV_FILE="${EXORIG_WORKER_ENV_FILE:-/etc/exorig/worker.env}"
if [[ ! -f "${ENV_FILE}" ]]; then
  echo "[exorig-linux-worker-boot] ${ENV_FILE} not found; waiting for UserData."
  exit 0
fi

# shellcheck disable=SC1090
set -a
source "${ENV_FILE}"
set +a

EXORIG_IMAGE_ID="${EXORIG_IMAGE_ID:-}"
EXORIG_SIDECAR_TOKEN="${EXORIG_SIDECAR_TOKEN:-}"
EXORIG_WORKER_ID="${EXORIG_WORKER_ID:-}"
EXORIG_SIDECAR_PORT="${EXORIG_SIDECAR_PORT:-9443}"
EXORIG_ECR_REGION="${EXORIG_ECR_REGION:-us-east-2}"

if [[ -z "${EXORIG_IMAGE_ID}" ]]; then
  echo "[exorig-linux-worker-boot] ERROR: EXORIG_IMAGE_ID is empty in ${ENV_FILE}" >&2
  exit 1
fi

# Authenticate to Amazon ECR when EXORIG_IMAGE_ID targets an ECR registry
if [[ "${EXORIG_IMAGE_ID}" == *".dkr.ecr."* ]]; then
  ECR_REGISTRY="${EXORIG_IMAGE_ID%%/*}"
  echo "[exorig-linux-worker-boot] Logging into ECR registry ${ECR_REGISTRY} (region=${EXORIG_ECR_REGION})..."
  aws ecr get-login-password --region "${EXORIG_ECR_REGION}" \
    | docker login --username AWS --password-stdin "${ECR_REGISTRY}"
fi

echo "[exorig-linux-worker-boot] Pulling worker image ${EXORIG_IMAGE_ID}..."
if ! docker pull "${EXORIG_IMAGE_ID}"; then
  if docker image inspect "${EXORIG_IMAGE_ID}" >/dev/null 2>&1; then
    echo "[exorig-linux-worker-boot] Warning: docker pull failed; reusing cached local image ${EXORIG_IMAGE_ID}."
  else
    echo "[exorig-linux-worker-boot] ERROR: Failed to pull ${EXORIG_IMAGE_ID} and no local image exists." >&2
    exit 1
  fi
fi

# Prepare persistent host directories owned by UID/GID 1000 (non-root container user)
mkdir -p \
  /var/lib/exorig/workspace \
  /var/lib/exorig/state \
  /var/lib/exorig/scratch \
  /var/lib/exorig/home \
  /var/lib/exorig/home/.config \
  /var/lib/exorig/home/.local/share \
  /var/lib/exorig/home/.claude \
  /var/lib/exorig/home/.codex

chown 1000:1000 \
  /var/lib/exorig \
  /var/lib/exorig/workspace \
  /var/lib/exorig/state \
  /var/lib/exorig/scratch \
  /var/lib/exorig/home \
  /var/lib/exorig/home/.config \
  /var/lib/exorig/home/.local \
  /var/lib/exorig/home/.local/share \
  /var/lib/exorig/home/.claude \
  /var/lib/exorig/home/.codex

# Optional GPU passthrough if host has an NVIDIA GPU and container runtime
GPU_ARGS=()
if command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi >/dev/null 2>&1; then
  if docker info --format '{{json .Runtimes}}' 2>/dev/null | grep -qi 'nvidia'; then
    echo "[exorig-linux-worker-boot] NVIDIA GPU and container runtime detected; enabling --gpus all."
    GPU_ARGS=(--gpus all)
  fi
fi

# Replace any prior container cleanly while preserving /var/lib/exorig/* host volumes
if docker ps -a --format '{{.Names}}' | grep -qx 'exorig-worker'; then
  echo "[exorig-linux-worker-boot] Replacing existing exorig-worker container..."
  docker rm -f exorig-worker >/dev/null
fi

echo "[exorig-linux-worker-boot] Starting exorig-worker on 0.0.0.0:${EXORIG_SIDECAR_PORT} (UID 1000:1000)..."
docker run -d \
  --name exorig-worker \
  --restart unless-stopped \
  --network host \
  --user 1000:1000 \
  "${GPU_ARGS[@]}" \
  -v /var/lib/exorig/workspace:/workspace \
  -v /var/lib/exorig/state:/state \
  -v /var/lib/exorig/home:/home/exorig \
  -v /var/lib/exorig/scratch:/scratch \
  -e "EXORIG_SIDECAR_TOKEN=${EXORIG_SIDECAR_TOKEN}" \
  -e "EXORIG_WORKER_ID=${EXORIG_WORKER_ID}" \
  -e "EXORIG_SIDECAR_PORT=${EXORIG_SIDECAR_PORT}" \
  -e "HOME=/home/exorig" \
  -e "USER=exorig" \
  "${EXORIG_IMAGE_ID}" \
  exorig-sidecar serve --listen "0.0.0.0:${EXORIG_SIDECAR_PORT}" --workspace /workspace --scratch /scratch

echo "[exorig-linux-worker-boot] Waiting for local sidecar /healthz on 127.0.0.1:${EXORIG_SIDECAR_PORT}..."
for _ in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:${EXORIG_SIDECAR_PORT}/healthz" >/dev/null 2>&1; then
    echo "[exorig-linux-worker-boot] Sidecar healthy on 127.0.0.1:${EXORIG_SIDECAR_PORT}."
    exit 0
  fi
  sleep 1
done

echo "[exorig-linux-worker-boot] ERROR: Sidecar failed to become healthy within 30s." >&2
docker logs --tail 50 exorig-worker || true
exit 1
