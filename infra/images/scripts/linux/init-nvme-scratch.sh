#!/usr/bin/env bash
set -euo pipefail

MOUNT_POINT="/mnt/scratch"
mkdir -p "${MOUNT_POINT}"

# Identify the first unmounted AWS EC2 NVMe Instance Store device (ephemeral local scratch).
EPHEMERAL_DEV=""
for dev in /dev/nvme*n1; do
  [ -b "${dev}" ] || continue
  MODEL="$(nvme id-ctrl "${dev}" 2>/dev/null | awk -F: '/mn[[:space:]]*:/ {gsub(/^[ \t]+|[ \t]+$/, "", $2); print $2}' || true)"
  if [[ "${MODEL}" == *"Amazon EC2 NVMe Instance Storage"* ]]; then
    if ! findmnt -n "${dev}" >/dev/null 2>&1; then
      EPHEMERAL_DEV="${dev}"
      break
    fi
  fi
done

if [ -z "${EPHEMERAL_DEV}" ]; then
  echo "[ExoRig L1] No ephemeral NVMe instance store detected; using root-backed ${MOUNT_POINT}."
  mkdir -p "${MOUNT_POINT}/workspace" "${MOUNT_POINT}/cache" "${MOUNT_POINT}/tmp"
  exit 0
fi

echo "[ExoRig L1] Formatting and mounting ephemeral NVMe ${EPHEMERAL_DEV} at ${MOUNT_POINT}..."
if ! blkid "${EPHEMERAL_DEV}" >/dev/null 2>&1; then
  mkfs.xfs -f "${EPHEMERAL_DEV}"
fi

mount -o noatime,discard "${EPHEMERAL_DEV}" "${MOUNT_POINT}"
mkdir -p "${MOUNT_POINT}/workspace" "${MOUNT_POINT}/cache" "${MOUNT_POINT}/tmp"

if id -u exorig >/dev/null 2>&1; then
  chown -R exorig:exorig "${MOUNT_POINT}"
fi

chmod 1777 "${MOUNT_POINT}/tmp"
echo "[ExoRig L1] Ephemeral NVMe scratch volume ready at ${MOUNT_POINT}."
