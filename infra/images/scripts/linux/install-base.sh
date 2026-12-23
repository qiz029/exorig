#!/usr/bin/env bash
set -euo pipefail

echo "[ExoRig L1] Installing base headless Linux workstation packages..."

dnf update -y
dnf install -y \
  docker \
  amazon-ssm-agent \
  nvme-cli \
  zstd \
  jq \
  git \
  tar \
  ca-certificates \
  curl-minimal \
  xfsprogs

# Configure Docker daemon with bounded log rotation to prevent root EBS exhaustion
mkdir -p /etc/docker
cat <<'EOF' > /etc/docker/daemon.json
{
  "log-driver": "json-file",
  "log-opts": {
    "max-size": "50m",
    "max-file": "3"
  }
}
EOF

systemctl enable docker
systemctl enable amazon-ssm-agent

# Create non-privileged exorig runtime user and workspace directories
if ! id -u exorig >/dev/null 2>&1; then
  useradd --system --create-home --shell /bin/bash exorig
fi
usermod -aG docker exorig || true
usermod -aG docker ec2-user || true

mkdir -p /opt/exorig/bin /etc/exorig /var/log/exorig /workspace /mnt/scratch
chown -R exorig:exorig /opt/exorig /var/log/exorig /workspace /mnt/scratch

# Disable inbound SSH daemon in the final golden image (production access is SSM-only)
# Packer finishes its session before the next boot where sshd stays disabled.
systemctl disable sshd || true

echo "[ExoRig L1] Base Linux headless workstation setup complete."
