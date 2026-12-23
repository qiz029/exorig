# ExoRig L1 Golden Machine Images (Packer HCL)

Pure OS workstation base images for L1 Machine Runtime (strictly domain-agnostic):

- `windows-virtual-gui.pkr.hcl`: Windows Server 2022 GPU virtual desktop image with:
  - NVIDIA GRID/Gaming driver installation hook (AWS S3 hosted driver bucket)
  - AWS NICE DCV Server + Virtual Display + Virtual Audio device
  - Auto-login into interactive graphical Session 1 (defeating Windows Session 0 isolation)
  - Lockscreen, screensaver, and display sleep permanently disabled
  - Windows Defender exclusions for workspace and scratch directories
  - Ephemeral NVMe local instance store auto-initialization script (`D:\scratch`)
  - `exorig-sidecar` Windows service + Session 1 interactive GUI host registration
- `linux-headless.pkr.hcl`: Amazon Linux 2023 headless workstation image with:
  - Docker Engine, AWS SSM Agent, `nvme-cli`, `zstd`, `jq`, `git`
  - Boot-time NVMe local instance store mount unit (`/mnt/scratch`)
  - `exorig-sidecar` systemd service unit

## Usage

```bash
# Validate recipes
packer init windows-virtual-gui.pkr.hcl
packer validate windows-virtual-gui.pkr.hcl

packer init linux-headless.pkr.hcl
packer validate linux-headless.pkr.hcl

# Build in target AWS account (profile: exorig, region: us-east-2)
AWS_PROFILE=exorig packer build \
  -var "vpc_id=vpc-xxxxxxxx" \
  -var "subnet_id=subnet-xxxxxxxx" \
  linux-headless.pkr.hcl

AWS_PROFILE=exorig packer build \
  -var "vpc_id=vpc-xxxxxxxx" \
  -var "subnet_id=subnet-xxxxxxxx" \
  windows-virtual-gui.pkr.hcl
```
