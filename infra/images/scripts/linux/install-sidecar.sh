#!/usr/bin/env bash
set -euo pipefail

echo "[ExoRig L1] Installing NVMe mount unit and exorig-sidecar systemd service..."

install -m 0755 /tmp/exorig-init-nvme.sh /usr/local/bin/exorig-init-nvme.sh
rm -f /tmp/exorig-init-nvme.sh

cat <<'EOF' > /etc/systemd/system/exorig-nvme-scratch.service
[Unit]
Description=ExoRig L1 Ephemeral NVMe Scratch Disk Initializer
DefaultDependencies=no
After=local-fs.target
Before=docker.service exorig-sidecar.service

[Service]
Type=oneshot
ExecStart=/usr/local/bin/exorig-init-nvme.sh
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
EOF

if [ -n "${EXORIG_SIDECAR_URL:-}" ]; then
  echo "[ExoRig L1] Downloading exorig-sidecar from ${EXORIG_SIDECAR_URL}"
  curl -fsSL "${EXORIG_SIDECAR_URL}" -o /opt/exorig/bin/exorig-sidecar
  chmod 0755 /opt/exorig/bin/exorig-sidecar
else
  echo "[ExoRig L1] EXORIG_SIDECAR_URL not set; leaving placeholder hook for boot-time binary staging."
fi

cat <<'EOF' > /etc/exorig/sidecar.env
EXORIG_LISTEN_ADDR=0.0.0.0:9443
EXORIG_WORKSPACE_DIR=/workspace
EXORIG_SCRATCH_DIR=/mnt/scratch
EXORIG_DISPLAY_MODE=headless
EOF

cat <<'EOF' > /etc/systemd/system/exorig-sidecar.service
[Unit]
Description=ExoRig L1/L3 Worker Sidecar Daemon
After=network-online.target exorig-nvme-scratch.service docker.service
Wants=network-online.target

[Service]
Type=simple
User=exorig
Group=exorig
EnvironmentFile=-/etc/exorig/sidecar.env
ExecStart=/bin/sh -c 'if [ -x /opt/exorig/bin/exorig-sidecar ]; then exec /opt/exorig/bin/exorig-sidecar --listen "${EXORIG_LISTEN_ADDR}" --workspace "${EXORIG_WORKSPACE_DIR}" --scratch "${EXORIG_SCRATCH_DIR}"; else echo "Waiting for /opt/exorig/bin/exorig-sidecar binary"; sleep 15; exit 1; fi'
Restart=always
RestartSec=5
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable exorig-nvme-scratch.service
systemctl enable exorig-sidecar.service

echo "[ExoRig L1] Systemd units installed and enabled."
