# ExoRig L1 AWS Linux Worker Golden AMI (Ubuntu 24.04 x86_64)

Strictly domain-agnostic L1 Linux compute workstation AMI for running ExoRig worker containers on AWS EC2 (`c7i.*`, `g6.*`, etc.) with persistent EBS volumes and zero-SSH SSM management.

## Contents Baked Into the Golden AMIs
- **CPU Worker AMI (`build-linux-ami.sh`, `30 GB` gp3)**:
  - Ubuntu 24.04 LTS (`x86_64`), Docker Engine (`docker-ce`, `containerd.io`), AWS CLI v2, `jq`, `zstd`, `amazon-ssm-agent` (SSH disabled)
  - `/usr/local/bin/exorig-linux-worker-boot.sh` and `/etc/systemd/system/exorig-worker.service`
- **GPU Worker AMI (`build-linux-gpu-ami.sh`, `40 GB` gp3)**:
  - Everything in the CPU Worker AMI plus NVIDIA L4 open server driver + GL/EGL/Vulkan libraries (`libnvidia-gl-*`, `libvulkan1`, `vulkan-tools`, `libegl1`, `libgl1`), `/etc/modules-load.d/exorig-nvidia.conf`, and `nvidia-container-toolkit` configured for Docker
  - `exorig-linux-worker-boot.sh` automatically enables `--gpus all`, `NVIDIA_VISIBLE_DEVICES=all`, `NVIDIA_DRIVER_CAPABILITIES=all`, and `/dev/dri` device/GID passthrough for real hardware Vulkan, OpenGL/EGL, and CUDA inside non-root (`uid=1000`) containers

## Runtime Contract (`/etc/exorig/worker.env`)
EC2 UserData writes `/etc/exorig/worker.env` and starts `exorig-worker.service`:

```bash
EXORIG_IMAGE_ID=908244052941.dkr.ecr.us-east-2.amazonaws.com/exorig/worker-linux:latest
EXORIG_SIDECAR_TOKEN=<32-byte-hex-token>
EXORIG_WORKER_ID=<worker-id>
EXORIG_SIDECAR_PORT=9443
EXORIG_ECR_REGION=us-east-2
```

Persistent host directories mounted into the container (owned by `1000:1000`):
- `/var/lib/exorig/workspace` -> `/workspace`
- `/var/lib/exorig/state` -> `/state`
- `/var/lib/exorig/home` -> `/home/exorig`
- `/var/lib/exorig/scratch` -> `/scratch`

## Build & Verify
```bash
chmod +x infra/images/aws-linux-worker/build-linux-ami.sh infra/images/aws-linux-worker/build-linux-gpu-ami.sh
./infra/images/aws-linux-worker/build-linux-ami.sh
./infra/images/aws-linux-worker/build-linux-gpu-ami.sh
```
