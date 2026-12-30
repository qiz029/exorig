#!/usr/bin/env bash
set -euo pipefail

# Automated L1 GPU Golden AMI Builder for ExoRig Ubuntu 24.04 x86_64 Linux GPU Workers (us-east-2).
# Strictly L1 generic (Docker Engine, NVIDIA L4 driver + GL/EGL/Vulkan libraries,
# nvidia-container-toolkit, AWS CLI v2, jq, zstd, amazon-ssm-agent,
# /usr/local/bin/exorig-linux-worker-boot.sh, and exorig-worker.service).
#
# Uses cloud-init UserData + short-lived S3 presigned PUT logs + clean poweroff.
# Terminates the builder BEFORE launching the E2E test instance so peak GPU quota
# never exceeds a single g6.xlarge (4 vCPUs). Always cleans up instances, temp SG, and temp S3 logs on EXIT.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

AWS_PROFILE="${AWS_PROFILE:-exorig}"
AWS_REGION="${AWS_REGION:-us-east-2}"
AWS_ACCOUNT_ID="${AWS_ACCOUNT_ID:-$(aws --profile "${AWS_PROFILE}" sts get-caller-identity --query Account --output text 2>/dev/null || true)}"
INSTANCE_TYPE="${INSTANCE_TYPE:-g6.xlarge}"
VPC_ID="${VPC_ID:-}"
SUBNET_ID="${SUBNET_ID:-}"
SUBNET_CANDIDATES=()
WORKER_SECURITY_GROUP_ID="${WORKER_SECURITY_GROUP_ID:-}"
INSTANCE_PROFILE_NAME="${INSTANCE_PROFILE_NAME:-exorig-l1-worker-profile-${AWS_REGION}}"
ARTIFACTS_BUCKET="${ARTIFACTS_BUCKET:-exorig-artifacts-${AWS_ACCOUNT_ID}-${AWS_REGION}}"
ROOT_VOLUME_GB="${ROOT_VOLUME_GB:-40}"
AMI_NAME_PREFIX="${AMI_NAME_PREFIX:-exorig-linux-gpu-worker-ubuntu2404-v1}"
NVIDIA_DRIVER_SERIES="${NVIDIA_DRIVER_SERIES:-550}"
E2E_TEST_IMAGE="${E2E_TEST_IMAGE:-${AWS_ACCOUNT_ID}.dkr.ecr.${AWS_REGION}.amazonaws.com/exorig/worker-linux:latest}"
E2E_ONLY_AMI_ID="${E2E_ONLY_AMI_ID:-}"
SKIP_E2E="${SKIP_E2E:-false}"

DATE_STAMP="$(date -u +%Y%m%d-%H%M%S)"
AMI_NAME="${AMI_NAME_PREFIX}-${DATE_STAMP}"
S3_LOG_PREFIX="_ami-build/linux-gpu-${DATE_STAMP}"
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/exorig-linux-gpu-ami-${DATE_STAMP}.XXXXXX")"

BUILDER_INSTANCE_ID=""
TEST_INSTANCE_ID=""
TEMP_SG_ID=""

log() {
  printf '[%s] [build-linux-gpu-ami] %s\n' "$(date -u +%H:%M:%S)" "$*"
}

presign_put_url() {
  local s3_key="$1"
  local creds_json
  creds_json="$(aws configure export-credentials --profile "${AWS_PROFILE}" --format process)"
  AWS_CREDS_JSON="${creds_json}" AWS_REGION="${AWS_REGION}" BUCKET="${ARTIFACTS_BUCKET}" S3_KEY="${s3_key}" python3 - <<'PY'
import json, os, boto3
from botocore.config import Config
creds = json.loads(os.environ["AWS_CREDS_JSON"])
s3 = boto3.client(
    "s3",
    region_name=os.environ["AWS_REGION"],
    aws_access_key_id=creds["AccessKeyId"],
    aws_secret_access_key=creds["SecretAccessKey"],
    aws_session_token=creds.get("SessionToken"),
    config=Config(signature_version="s3v4"),
)
url = s3.generate_presigned_url(
    "put_object",
    Params={"Bucket": os.environ["BUCKET"], "Key": os.environ["S3_KEY"], "ContentType": "text/plain"},
    ExpiresIn=3600,
)
print(url)
PY
}

terminate_instance() {
  local id="$1"
  local label="$2"
  if [[ -n "${id}" ]]; then
    log "Terminating ${label} instance ${id}..."
    aws ec2 terminate-instances \
      --instance-ids "${id}" \
      --profile "${AWS_PROFILE}" \
      --region "${AWS_REGION}" >/dev/null 2>&1 || true
    aws ec2 wait instance-terminated \
      --instance-ids "${id}" \
      --profile "${AWS_PROFILE}" \
      --region "${AWS_REGION}" >/dev/null 2>&1 || true
    log "${label} instance ${id} terminated."
  fi
}

cleanup() {
  local rc=$?
  set +e
  terminate_instance "${TEST_INSTANCE_ID}" "E2E GPU test"
  terminate_instance "${BUILDER_INSTANCE_ID}" "GPU builder"
  if [[ -n "${TEMP_SG_ID}" ]]; then
    log "Deleting temporary GPU builder security group ${TEMP_SG_ID}..."
    aws ec2 delete-security-group \
      --group-id "${TEMP_SG_ID}" \
      --profile "${AWS_PROFILE}" \
      --region "${AWS_REGION}" >/dev/null 2>&1 || true
  fi
  aws s3 rm "s3://${ARTIFACTS_BUCKET}/${S3_LOG_PREFIX}/" \
    --recursive \
    --profile "${AWS_PROFILE}" \
    --region "${AWS_REGION}" >/dev/null 2>&1 || true
  rm -rf "${TMP_DIR}"
  if [[ "${rc}" -ne 0 ]]; then
    log "GPU AMI build failed with exit code ${rc}."
  fi
  exit "${rc}"
}
trap cleanup EXIT INT TERM

wait_for_instance_poweroff() {
  local instance_id="$1"
  local label="$2"
  local max_wait="${3:-1200}"
  local elapsed=0
  log "Waiting for ${label} instance ${instance_id} to complete UserData and power off (timeout ${max_wait}s)..."
  while (( elapsed < max_wait )); do
    local state
    state="$(aws ec2 describe-instances \
      --instance-ids "${instance_id}" \
      --profile "${AWS_PROFILE}" \
      --region "${AWS_REGION}" \
      --query 'Reservations[0].Instances[0].State.Name' \
      --output text 2>/dev/null || echo "pending")"
    if [[ "${state}" == "stopped" ]]; then
      log "${label} instance ${instance_id} stopped cleanly (${elapsed}s)."
      return 0
    fi
    if [[ "${state}" == "terminated" || "${state}" == "shutting-down" ]]; then
      log "ERROR: ${label} instance ${instance_id} unexpectedly entered state=${state}."
      return 1
    fi
    sleep 15
    elapsed=$((elapsed + 15))
  done
  log "ERROR: Timed out waiting for ${label} instance ${instance_id} to power off."
  return 1
}

fetch_s3_log_and_assert() {
  local s3_key="$1"
  local marker="$2"
  local label="$3"
  local out_file="${TMP_DIR}/${label}.log"

  if ! aws s3 cp "s3://${ARTIFACTS_BUCKET}/${s3_key}" "${out_file}" \
    --profile "${AWS_PROFILE}" --region "${AWS_REGION}" >/dev/null 2>&1; then
    log "ERROR: Failed to download ${label} log from s3://${ARTIFACTS_BUCKET}/${s3_key}."
    return 1
  fi

  if grep -q "${marker}" "${out_file}"; then
    log "Verified ${marker} in ${label} log!"
    grep -E '(EXORIG_GPU_AMI_|DOCKER_VERSION|AWS_CLI_VERSION|NVIDIA_SMI|VULKAN_HOST|CONTAINER_UID|CONTAINER_NVIDIA|CONTAINER_VULKAN|CONTAINER_ICD|CONTAINER_GL_LIBS|E2E_)' "${out_file}" || true
    return 0
  fi

  log "ERROR: Marker ${marker} NOT found in ${label} log. Last 120 lines:"
  tail -n 120 "${out_file}" || true
  return 1
}

# 0. Guard against exceeding GPU vCPU quota
ACTIVE_G_INSTANCES="$(aws ec2 describe-instances \
  --profile "${AWS_PROFILE}" --region "${AWS_REGION}" \
  --filters "Name=instance-state-name,Values=pending,running" "Name=instance-type,Values=g5.*,g6.*" \
  --query 'Reservations[].Instances[].InstanceId' --output text)"
if [[ -n "${ACTIVE_G_INSTANCES}" ]]; then
  log "Warning: Active GPU instances detected in ${AWS_REGION}: ${ACTIVE_G_INSTANCES}"
fi

# 1-5. Build & bake GPU AMI unless E2E_ONLY_AMI_ID is supplied
if [[ -n "${E2E_ONLY_AMI_ID}" ]]; then
  AMI_ID="${E2E_ONLY_AMI_ID}"
  AMI_NAME="$(aws ec2 describe-images --image-ids "${AMI_ID}" --profile "${AWS_PROFILE}" --region "${AWS_REGION}" --query 'Images[0].Name' --output text)"
  log "E2E_ONLY_AMI_ID set — skipping bake and testing existing GPU AMI ${AMI_ID} (${AMI_NAME})..."
  if [[ -n "${SUBNET_ID}" ]]; then
    SUBNET_CANDIDATES=("${SUBNET_ID}")
  else
    while IFS= read -r sn; do
      [[ -n "${sn}" ]] && SUBNET_CANDIDATES+=("${sn}")
    done < <(aws ec2 describe-subnets \
      --profile "${AWS_PROFILE}" --region "${AWS_REGION}" \
      --filters "Name=vpc-id,Values=${VPC_ID}" "Name=map-public-ip-on-launch,Values=true" \
      --query 'sort_by(Subnets, &AvailabilityZone)[::-1].SubnetId' --output text | tr '\t' '\n')
  fi
  run_instance_across_subnets() {
    local ami="$1"
    local sg="$2"
    local userdata_file="$3"
    local tag_name="$4"
    local tag_role="$5"
    local extra_bdm="$6"
    local launched_id=""
    for sn in "${SUBNET_CANDIDATES[@]}"; do
      log "Trying ${INSTANCE_TYPE} (${tag_role}) in subnet ${sn}..." >&2
      local cmd=(
        aws ec2 run-instances
        --image-id "${ami}"
        --instance-type "${INSTANCE_TYPE}"
        --subnet-id "${sn}"
        --security-group-ids "${sg}"
        --associate-public-ip-address
        --iam-instance-profile "Name=${INSTANCE_PROFILE_NAME}"
        --metadata-options "HttpEndpoint=enabled,HttpTokens=required,HttpPutResponseHopLimit=2"
        --user-data "file://${userdata_file}"
        --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=${tag_name}},{Key=Project,Value=exorig},{Key=Layer,Value=L1},{Key=Role,Value=${tag_role}}]"
                             "ResourceType=volume,Tags=[{Key=Name,Value=${tag_name}},{Key=Project,Value=exorig},{Key=Layer,Value=L1},{Key=Role,Value=${tag_role}}]"
        --profile "${AWS_PROFILE}"
        --region "${AWS_REGION}"
        --query 'Instances[0].InstanceId'
        --output text
      )
      if [[ -n "${extra_bdm}" ]]; then
        cmd+=(--block-device-mappings "${extra_bdm}")
      fi
      if launched_id="$("${cmd[@]}" 2>&1)"; then
        printf '%s\n' "${launched_id}"
        return 0
      fi
      log "Subnet ${sn} failed: ${launched_id}" >&2
    done
    log "ERROR: Failed to launch ${INSTANCE_TYPE} (${tag_role}) in any subnet." >&2
    return 1
  }
else
# 1. Resolve latest official Ubuntu 24.04 x86_64 EBS gp3 AMI in region
BASE_AMI_ID="${BASE_AMI_ID:-$(aws ssm get-parameter \
  --name /aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id \
  --profile "${AWS_PROFILE}" \
  --region "${AWS_REGION}" \
  --query 'Parameter.Value' \
  --output text)}"
log "Resolved Ubuntu 24.04 base AMI: ${BASE_AMI_ID}"

# 2. Create temporary zero-inbound builder SG
TEMP_SG_ID="$(aws ec2 create-security-group \
  --group-name "exorig-linux-gpu-ami-builder-${DATE_STAMP}" \
  --description "Temporary zero-inbound SG for ExoRig Ubuntu 24.04 GPU AMI build" \
  --vpc-id "${VPC_ID}" \
  --tag-specifications "ResourceType=security-group,Tags=[{Key=Name,Value=exorig-linux-gpu-ami-builder-${DATE_STAMP}},{Key=Project,Value=exorig},{Key=Role,Value=ami-builder}]" \
  --profile "${AWS_PROFILE}" \
  --region "${AWS_REGION}" \
  --query 'GroupId' \
  --output text)"
log "Created temporary zero-inbound GPU builder SG: ${TEMP_SG_ID}"

# 2b. Resolve candidate public subnets across all AZs for GPU capacity resilience
if [[ -n "${SUBNET_ID}" ]]; then
  SUBNET_CANDIDATES=("${SUBNET_ID}")
else
  # Prefer us-east-2b/us-east-2c where g6 capacity is deepest, then any remaining public subnets in VPC
  while IFS= read -r sn; do
    [[ -n "${sn}" ]] && SUBNET_CANDIDATES+=("${sn}")
  done < <(aws ec2 describe-subnets \
    --profile "${AWS_PROFILE}" --region "${AWS_REGION}" \
    --filters "Name=vpc-id,Values=${VPC_ID}" "Name=map-public-ip-on-launch,Values=true" \
    --query 'sort_by(Subnets, &AvailabilityZone)[::-1].SubnetId' --output text | tr '\t' '\n')
fi
if [[ "${#SUBNET_CANDIDATES[@]}" -eq 0 ]]; then
  log "ERROR: No public subnets found in VPC ${VPC_ID}."
  exit 1
fi
log "Candidate public subnets for ${INSTANCE_TYPE}: ${SUBNET_CANDIDATES[*]}"

run_instance_across_subnets() {
  local ami="$1"
  local sg="$2"
  local userdata_file="$3"
  local tag_name="$4"
  local tag_role="$5"
  local extra_bdm="$6"
  local launched_id=""

  for sn in "${SUBNET_CANDIDATES[@]}"; do
    log "Trying ${INSTANCE_TYPE} (${tag_role}) in subnet ${sn}..." >&2
    local cmd=(
      aws ec2 run-instances
      --image-id "${ami}"
      --instance-type "${INSTANCE_TYPE}"
      --subnet-id "${sn}"
      --security-group-ids "${sg}"
      --associate-public-ip-address
      --iam-instance-profile "Name=${INSTANCE_PROFILE_NAME}"
      --metadata-options "HttpEndpoint=enabled,HttpTokens=required,HttpPutResponseHopLimit=2"
      --user-data "file://${userdata_file}"
      --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=${tag_name}},{Key=Project,Value=exorig},{Key=Layer,Value=L1},{Key=Role,Value=${tag_role}}]"
                           "ResourceType=volume,Tags=[{Key=Name,Value=${tag_name}},{Key=Project,Value=exorig},{Key=Layer,Value=L1},{Key=Role,Value=${tag_role}}]"
      --profile "${AWS_PROFILE}"
      --region "${AWS_REGION}"
      --query 'Instances[0].InstanceId'
      --output text
    )
    if [[ -n "${extra_bdm}" ]]; then
      cmd+=(--block-device-mappings "${extra_bdm}")
    fi
    if launched_id="$("${cmd[@]}" 2>&1)"; then
      printf '%s\n' "${launched_id}"
      return 0
    fi
    log "Subnet ${sn} failed: ${launched_id}" >&2
  done
  log "ERROR: Failed to launch ${INSTANCE_TYPE} (${tag_role}) in any subnet." >&2
  return 1
}

# 3. Mint presigned PUT URL for builder log & generate provisioning UserData
BUILDER_LOG_KEY="${S3_LOG_PREFIX}/builder.log"
BUILDER_LOG_PUT_URL="$(presign_put_url "${BUILDER_LOG_KEY}")"
BOOT_SCRIPT_GZ_B64="$(gzip -9 -c "${SCRIPT_DIR}/exorig-linux-worker-boot.sh" | base64 | tr -d '\n')"
UNIT_FILE_B64="$(base64 < "${SCRIPT_DIR}/exorig-worker.service" | tr -d '\n')"

{
  printf '#!/usr/bin/env bash\n'
  printf 'set -euo pipefail\n'
  printf "LOG_PUT_URL='%s'\n" "${BUILDER_LOG_PUT_URL}"
  printf "BOOT_SCRIPT_GZ_B64='%s'\n" "${BOOT_SCRIPT_GZ_B64}"
  printf "UNIT_FILE_B64='%s'\n" "${UNIT_FILE_B64}"
  printf "NVIDIA_DRIVER_SERIES='%s'\n" "${NVIDIA_DRIVER_SERIES}"
} > "${TMP_DIR}/01-provision-gpu-userdata.sh"

cat <<'SH' >> "${TMP_DIR}/01-provision-gpu-userdata.sh"
LOG_FILE="/tmp/exorig-gpu-ami-build.log"
exec > "${LOG_FILE}" 2>&1

finish() {
  rc=$?
  set +e
  if [ "$rc" -ne 0 ]; then
    echo "EXORIG_GPU_AMI_PROVISION_FAILED=1 rc=$rc"
  fi
  curl -fsS -X PUT -H "Content-Type: text/plain" --upload-file "${LOG_FILE}" "${LOG_PUT_URL}" >/dev/null 2>&1 || true
  rm -f "${LOG_FILE}"
  sync
  poweroff
}
trap finish EXIT

export DEBIAN_FRONTEND=noninteractive

echo "EXORIG_GPU_AMI_STAGE=apt_base"
apt-get update -y
apt-get install -y --no-install-recommends \
  ca-certificates \
  curl \
  gnupg \
  lsb-release \
  jq \
  zstd \
  unzip \
  pciutils \
  kmod \
  libvulkan1 \
  vulkan-tools \
  libegl1 \
  libgl1 \
  libglvnd0

echo "EXORIG_GPU_AMI_STAGE=nvidia_driver"
KVER="$(uname -r)"
echo "EXORIG_GPU_AMI_KERNEL=${KVER}"
# Prefer prebuilt open kernel modules for exact running AWS kernel (instant, Ada Lovelace L4 native),
# falling back to DKMS driver if the exact prebuilt module package is unavailable.
if apt-cache show "linux-modules-nvidia-${NVIDIA_DRIVER_SERIES}-server-open-${KVER}" >/dev/null 2>&1; then
  echo "EXORIG_GPU_AMI_DRIVER_MODE=prebuilt-server-open"
  apt-get install -y --no-install-recommends \
    "linux-modules-nvidia-${NVIDIA_DRIVER_SERIES}-server-open-${KVER}" \
    "nvidia-utils-${NVIDIA_DRIVER_SERIES}-server" \
    "libnvidia-compute-${NVIDIA_DRIVER_SERIES}-server" \
    "libnvidia-gl-${NVIDIA_DRIVER_SERIES}-server" \
    "libnvidia-decode-${NVIDIA_DRIVER_SERIES}-server" \
    "libnvidia-encode-${NVIDIA_DRIVER_SERIES}-server" \
    "libnvidia-extra-${NVIDIA_DRIVER_SERIES}-server" \
    nvidia-modprobe
else
  echo "EXORIG_GPU_AMI_DRIVER_MODE=dkms-server-open"
  apt-get install -y --no-install-recommends \
    "linux-headers-${KVER}" \
    "nvidia-driver-${NVIDIA_DRIVER_SERIES}-server-open" \
    "libnvidia-gl-${NVIDIA_DRIVER_SERIES}-server" \
    nvidia-modprobe
fi

# Ensure NVIDIA kernel modules load automatically on every fresh boot before exorig-worker.service
cat <<'MODEOF' > /etc/modules-load.d/exorig-nvidia.conf
nvidia
nvidia_uvm
nvidia_modeset
nvidia_drm
MODEOF

depmod -a || true
modprobe nvidia
modprobe nvidia_uvm || true
modprobe nvidia_modeset || true
modprobe nvidia_drm || true
nvidia-modprobe -u -c=0 || true

echo "EXORIG_GPU_AMI_STAGE=verify_host_gpu_and_vulkan"
NVIDIA_SMI_LINE="$(nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv,noheader)"
echo "NVIDIA_SMI_HOST=${NVIDIA_SMI_LINE}"
echo "${NVIDIA_SMI_LINE}" | grep -qi "L4"

echo "VULKAN_HOST_ICD=$(ls -la /usr/share/vulkan/icd.d/ /etc/vulkan/icd.d/ 2>/dev/null || true)"
VULKAN_SUMMARY="$(vulkaninfo --summary 2>&1 || true)"
echo "${VULKAN_SUMMARY}"
echo "${VULKAN_SUMMARY}" | grep -qi "NVIDIA L4"
echo "VULKAN_HOST_L4_OK=1"

echo "EXORIG_GPU_AMI_STAGE=docker_engine"
install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg | gpg --dearmor -o /etc/apt/keyrings/docker.gpg
chmod a+r /etc/apt/keyrings/docker.gpg
ARCH="$(dpkg --print-architecture)"
CODENAME="$(. /etc/os-release && echo "${VERSION_CODENAME}")"
echo "deb [arch=${ARCH} signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu ${CODENAME} stable" \
  > /etc/apt/sources.list.d/docker.list
apt-get update -y
apt-get install -y --no-install-recommends docker-ce docker-ce-cli containerd.io

echo "EXORIG_GPU_AMI_STAGE=nvidia_container_toolkit"
curl -fsSL https://nvidia.github.io/libnvidia-container/gpgkey \
  | gpg --dearmor -o /etc/apt/keyrings/nvidia-container-toolkit-keyring.gpg
chmod a+r /etc/apt/keyrings/nvidia-container-toolkit-keyring.gpg
curl -fsSL https://nvidia.github.io/libnvidia-container/stable/deb/nvidia-container-toolkit.list \
  | sed 's#deb https://#deb [signed-by=/etc/apt/keyrings/nvidia-container-toolkit-keyring.gpg] https://#g' \
  > /etc/apt/sources.list.d/nvidia-container-toolkit.list
apt-get update -y
apt-get install -y --no-install-recommends nvidia-container-toolkit
nvidia-ctk runtime configure --runtime=docker
systemctl enable --now docker
systemctl restart docker
docker info --format '{{json .Runtimes}}' | grep -qi 'nvidia'
echo "EXORIG_GPU_AMI_DOCKER_NVIDIA_RUNTIME_OK=1"

echo "EXORIG_GPU_AMI_STAGE=aws_cli_v2"
curl -fsSL "https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip" -o /tmp/awscliv2.zip
unzip -q /tmp/awscliv2.zip -d /tmp/awscli-install
/tmp/awscli-install/aws/install --update
rm -rf /tmp/awscliv2.zip /tmp/awscli-install

echo "EXORIG_GPU_AMI_STAGE=ssm_and_hardening"
if snap list amazon-ssm-agent >/dev/null 2>&1; then
  systemctl enable --now snap.amazon-ssm-agent.amazon-ssm-agent.service
  SSM_ST="$(systemctl is-active snap.amazon-ssm-agent.amazon-ssm-agent.service)"
elif systemctl list-unit-files | grep -q amazon-ssm-agent; then
  systemctl enable --now amazon-ssm-agent
  SSM_ST="$(systemctl is-active amazon-ssm-agent)"
else
  snap install amazon-ssm-agent --classic
  systemctl enable --now snap.amazon-ssm-agent.amazon-ssm-agent.service
  SSM_ST="$(systemctl is-active snap.amazon-ssm-agent.amazon-ssm-agent.service)"
fi
echo "EXORIG_GPU_AMI_SSM_STATUS=${SSM_ST}"

# Zero-SSH posture (SSM Session Manager only)
systemctl disable --now ssh.service ssh.socket >/dev/null 2>&1 || true

echo "EXORIG_GPU_AMI_STAGE=exorig_boot_unit"
printf '%s' "${BOOT_SCRIPT_GZ_B64}" | base64 -d | gunzip -c > /usr/local/bin/exorig-linux-worker-boot.sh
chmod 0755 /usr/local/bin/exorig-linux-worker-boot.sh
bash -n /usr/local/bin/exorig-linux-worker-boot.sh

printf '%s' "${UNIT_FILE_B64}" | base64 -d > /etc/systemd/system/exorig-worker.service
chmod 0644 /etc/systemd/system/exorig-worker.service

mkdir -p /etc/exorig /var/lib/exorig/workspace /var/lib/exorig/state /var/lib/exorig/scratch /var/lib/exorig/home
chown -R 1000:1000 /var/lib/exorig

systemctl daemon-reload
systemctl enable exorig-worker.service

echo "DOCKER_VERSION=$(docker --version)"
echo "AWS_CLI_VERSION=$(aws --version 2>&1)"
echo "EXORIG_GPU_AMI_SYSTEMD_ENABLED=$(systemctl is-enabled exorig-worker.service)"

rm -f /etc/exorig/worker.env
apt-get autoremove -y
apt-get clean
rm -rf /var/lib/apt/lists/* /var/tmp/*
cloud-init clean --logs --seed
echo "EXORIG_GPU_AMI_PROVISION_OK=1"
SH

# 4. Launch temporary g6.xlarge builder instance across candidate subnets
BUILDER_INSTANCE_ID="$(run_instance_across_subnets \
  "${BASE_AMI_ID}" \
  "${TEMP_SG_ID}" \
  "${TMP_DIR}/01-provision-gpu-userdata.sh" \
  "exorig-linux-gpu-ami-builder-${DATE_STAMP}" \
  "ami-builder" \
  "[{\"DeviceName\":\"/dev/sda1\",\"Ebs\":{\"VolumeSize\":${ROOT_VOLUME_GB},\"VolumeType\":\"gp3\",\"DeleteOnTermination\":true}}]")"
log "Launched GPU builder instance: ${BUILDER_INSTANCE_ID}"

wait_for_instance_poweroff "${BUILDER_INSTANCE_ID}" "GPU builder" 1200
fetch_s3_log_and_assert "${BUILDER_LOG_KEY}" "EXORIG_GPU_AMI_PROVISION_OK=1" "builder"

# 5. Create Golden GPU AMI from cleanly stopped builder instance
log "Creating Golden GPU AMI ${AMI_NAME}..."
AMI_ID="$(aws ec2 create-image \
  --instance-id "${BUILDER_INSTANCE_ID}" \
  --name "${AMI_NAME}" \
  --description "ExoRig L1 Ubuntu 24.04 x86_64 Linux GPU Worker Golden AMI (NVIDIA L4 driver, Vulkan/GL/EGL, nvidia-container-toolkit, Docker, AWS CLI v2, SSM)" \
  --tag-specifications "ResourceType=image,Tags=[{Key=Name,Value=${AMI_NAME}},{Key=Project,Value=exorig},{Key=Layer,Value=L1},{Key=OsFamily,Value=linux},{Key=Accelerator,Value=nvidia-gpu},{Key=DisplayMode,Value=headless},{Key=ManagedBy,Value=build-linux-gpu-ami}]" \
                       "ResourceType=snapshot,Tags=[{Key=Name,Value=${AMI_NAME}},{Key=Project,Value=exorig},{Key=Layer,Value=L1},{Key=OsFamily,Value=linux},{Key=Accelerator,Value=nvidia-gpu},{Key=DisplayMode,Value=headless},{Key=ManagedBy,Value=build-linux-gpu-ami}]" \
  --profile "${AWS_PROFILE}" \
  --region "${AWS_REGION}" \
  --query 'ImageId' \
  --output text)"

log "Created GPU AMI: ${AMI_ID} — waiting for state=available..."
AMI_WAIT_ELAPSED=0
AMI_STATE="pending"
while (( AMI_WAIT_ELAPSED < 1200 )); do
  AMI_STATE="$(aws ec2 describe-images \
    --image-ids "${AMI_ID}" \
    --profile "${AWS_PROFILE}" \
    --region "${AWS_REGION}" \
    --query 'Images[0].State' \
    --output text 2>/dev/null || echo "pending")"
  if [[ "${AMI_STATE}" == "available" ]]; then
    break
  fi
  if [[ "${AMI_STATE}" == "failed" || "${AMI_STATE}" == "deregistered" ]]; then
    log "ERROR: AMI ${AMI_ID} entered state=${AMI_STATE}."
    exit 1
  fi
  sleep 15
  AMI_WAIT_ELAPSED=$((AMI_WAIT_ELAPSED + 15))
done
if [[ "${AMI_STATE}" != "available" ]]; then
  log "ERROR: Timed out waiting for GPU AMI ${AMI_ID} (last state=${AMI_STATE})."
  exit 1
fi
log "GPU AMI ${AMI_ID} is available!"

# Terminate builder instance and temp SG BEFORE launching E2E test (keeps peak GPU usage <= 4 vCPUs)
terminate_instance "${BUILDER_INSTANCE_ID}" "GPU builder"
BUILDER_INSTANCE_ID=""
if [[ -n "${TEMP_SG_ID}" ]]; then
  aws ec2 delete-security-group --group-id "${TEMP_SG_ID}" --profile "${AWS_PROFILE}" --region "${AWS_REGION}" >/dev/null 2>&1 || true
  TEMP_SG_ID=""
fi
fi

# 6. E2E hardware GPU container smoke test in the REAL Worker SG (sg-0def15494cfac0889)
if [[ "${SKIP_E2E}" != "true" ]]; then
  log "Running E2E GPU container smoke test of ${AMI_ID} on short-lived ${INSTANCE_TYPE} in Worker SG ${WORKER_SECURITY_GROUP_ID} (image=${E2E_TEST_IMAGE})..."
  E2E_LOG_KEY="${S3_LOG_PREFIX}/e2e.log"
  E2E_LOG_PUT_URL="$(presign_put_url "${E2E_LOG_KEY}")"
  TEST_TOKEN="$(openssl rand -hex 24)"

  {
    printf '#!/usr/bin/env bash\n'
    printf 'set -euo pipefail\n'
    printf "LOG_PUT_URL='%s'\n" "${E2E_LOG_PUT_URL}"
    printf "E2E_TEST_IMAGE='%s'\n" "${E2E_TEST_IMAGE}"
    printf "TEST_TOKEN='%s'\n" "${TEST_TOKEN}"
    printf "AWS_REGION='%s'\n" "${AWS_REGION}"
  } > "${TMP_DIR}/02-e2e-gpu-userdata.sh"

  cat <<'SH' >> "${TMP_DIR}/02-e2e-gpu-userdata.sh"
LOG_FILE="/tmp/exorig-gpu-ami-e2e.log"
exec > "${LOG_FILE}" 2>&1

finish() {
  rc=$?
  set +e
  if [ "$rc" -ne 0 ]; then
    echo "E2E_GPU_AMI_FAILED=1 rc=$rc"
    journalctl -u exorig-worker.service -n 50 --no-pager || true
    docker logs --tail 50 exorig-worker || true
  fi
  curl -fsS -X PUT -H "Content-Type: text/plain" --upload-file "${LOG_FILE}" "${LOG_PUT_URL}" >/dev/null 2>&1 || true
  sync
  poweroff
}
trap finish EXIT

mkdir -p /etc/exorig
cat <<ENVEOF > /etc/exorig/worker.env
EXORIG_IMAGE_ID=${E2E_TEST_IMAGE}
EXORIG_SIDECAR_TOKEN=${TEST_TOKEN}
EXORIG_WORKER_ID=gpu-ami-e2e-smoke
EXORIG_SIDECAR_PORT=9443
EXORIG_ECR_REGION=${AWS_REGION}
ENVEOF
chmod 0600 /etc/exorig/worker.env

systemctl enable --now exorig-worker.service

# 1. Verify sidecar /healthz (200) and Bearer auth (401 without token, 200 with token)
HEALTH_CODE="$(curl -sS -o /tmp/health.out -w '%{http_code}' http://127.0.0.1:9443/healthz)"
echo "E2E_HEALTHZ_CODE=${HEALTH_CODE}"
test "${HEALTH_CODE}" = "200"

UNAUTH_CODE="$(curl -sS -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' -d '{"dir":"/workspace"}' http://127.0.0.1:9443/artifacts/list-dir)"
AUTH_CODE="$(curl -sS -o /dev/null -w '%{http_code}' -X POST -H "Authorization: Bearer ${TEST_TOKEN}" -H 'Content-Type: application/json' -d '{"dir":"/workspace"}' http://127.0.0.1:9443/artifacts/list-dir)"
echo "E2E_UNAUTH_CODE=${UNAUTH_CODE} E2E_AUTH_CODE=${AUTH_CODE}"
test "${UNAUTH_CODE}" = "401"
test "${AUTH_CODE}" = "200"

# 2. Verify non-root UID 1000 inside running exorig-worker container
CUID="$(docker exec exorig-worker id -u)"
echo "CONTAINER_UID=${CUID}"
test "${CUID}" = "1000"

# 3. Verify nvidia-smi inside running non-root container detects NVIDIA L4
CNVIDIA="$(docker exec exorig-worker nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv,noheader)"
echo "CONTAINER_NVIDIA_SMI=${CNVIDIA}"
echo "${CNVIDIA}" | grep -qi "L4"

# 4. Verify Vulkan ICD JSON + NVIDIA GL/EGL libraries exist inside container
CICD="$(docker exec exorig-worker sh -c 'ls -la /usr/share/vulkan/icd.d/nvidia_icd.json /etc/vulkan/icd.d/nvidia_icd.json /usr/share/glvnd/egl_vendor.d/10_nvidia.json 2>/dev/null || true')"
echo "CONTAINER_ICD=${CICD}"
echo "${CICD}" | grep -q "nvidia_icd.json"

CGL="$(docker exec exorig-worker sh -c 'find /usr/lib /lib -maxdepth 4 \( -name "libGLX_nvidia.so*" -o -name "libEGL_nvidia.so*" \) 2>/dev/null | head -n 10')"
echo "CONTAINER_GL_LIBS=${CGL}"
echo "${CGL}" | grep -q "libGLX_nvidia.so"
echo "${CGL}" | grep -q "libEGL_nvidia.so"

# 5. Verify hardware Vulkan device (NVIDIA L4, NOT llvmpipe-only) when vulkaninfo is installed in container
if docker exec exorig-worker sh -c 'command -v vulkaninfo >/dev/null 2>&1'; then
  CVULKAN="$(docker exec exorig-worker vulkaninfo --summary 2>&1 || true)"
  echo "${CVULKAN}"
  echo "${CVULKAN}" | grep -qi "NVIDIA L4"
  echo "CONTAINER_VULKAN_L4_OK=1"
else
  echo "CONTAINER_VULKAN_INFO_SKIPPED=vulkaninfo_not_in_base_image"
fi

echo "E2E_GPU_AMI_PASS=1"
SH

  TEST_INSTANCE_ID="$(run_instance_across_subnets \
    "${AMI_ID}" \
    "${WORKER_SECURITY_GROUP_ID}" \
    "${TMP_DIR}/02-e2e-gpu-userdata.sh" \
    "exorig-linux-gpu-ami-e2e-${DATE_STAMP}" \
    "ami-e2e-test" \
    "")"
  log "Launched E2E GPU test instance: ${TEST_INSTANCE_ID}"

  wait_for_instance_poweroff "${TEST_INSTANCE_ID}" "E2E GPU test" 600
  fetch_s3_log_and_assert "${E2E_LOG_KEY}" "E2E_GPU_AMI_PASS=1" "e2e"

  terminate_instance "${TEST_INSTANCE_ID}" "E2E GPU test"
  TEST_INSTANCE_ID=""
fi

log "======================================================================"
log "SUCCESS: ExoRig Ubuntu 24.04 Linux GPU Golden AMI built & verified!"
log "EXORIG_LINUX_GPU_AMI_ID=${AMI_ID}"
log "AMI_NAME=${AMI_NAME}"
log "REGION=${AWS_REGION}"
log "======================================================================"
