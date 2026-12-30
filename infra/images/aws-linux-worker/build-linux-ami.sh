#!/usr/bin/env bash
set -euo pipefail

# Automated L1 Golden AMI Builder for ExoRig Ubuntu 24.04 x86_64 Linux Workers (us-east-2).
# Strictly L1 generic (Docker Engine, AWS CLI v2, jq, zstd, amazon-ssm-agent,
# /usr/local/bin/exorig-linux-worker-boot.sh, and exorig-worker.service).
#
# Uses cloud-init UserData + short-lived S3 presigned PUT logs + clean poweroff.
# Always terminates temporary builder/test instances, deletes temp SG, and removes temp S3 logs on EXIT.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

AWS_PROFILE="${AWS_PROFILE:-exorig}"
AWS_REGION="${AWS_REGION:-us-east-2}"
AWS_ACCOUNT_ID="${AWS_ACCOUNT_ID:-$(aws --profile "${AWS_PROFILE}" sts get-caller-identity --query Account --output text 2>/dev/null || true)}"
INSTANCE_TYPE="${INSTANCE_TYPE:-c7i.xlarge}"
VPC_ID="${VPC_ID:-}"
SUBNET_ID="${SUBNET_ID:-}"
WORKER_SECURITY_GROUP_ID="${WORKER_SECURITY_GROUP_ID:-}"
INSTANCE_PROFILE_NAME="${INSTANCE_PROFILE_NAME:-exorig-l1-worker-profile-${AWS_REGION}}"
ARTIFACTS_BUCKET="${ARTIFACTS_BUCKET:-exorig-artifacts-${AWS_ACCOUNT_ID}-${AWS_REGION}}"
ROOT_VOLUME_GB="${ROOT_VOLUME_GB:-30}"
AMI_NAME_PREFIX="${AMI_NAME_PREFIX:-exorig-linux-worker-ubuntu2404-v1}"
E2E_TEST_IMAGE="${E2E_TEST_IMAGE:-${AWS_ACCOUNT_ID}.dkr.ecr.${AWS_REGION}.amazonaws.com/exorig/worker-linux:latest}"
SKIP_E2E="${SKIP_E2E:-false}"

DATE_STAMP="$(date -u +%Y%m%d-%H%M%S)"
AMI_NAME="${AMI_NAME_PREFIX}-${DATE_STAMP}"
S3_LOG_PREFIX="_ami-build/linux-${DATE_STAMP}"
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/exorig-linux-ami-${DATE_STAMP}.XXXXXX")"

BUILDER_INSTANCE_ID=""
TEST_INSTANCE_ID=""
TEMP_SG_ID=""

log() {
  printf '[%s] [build-linux-ami] %s\n' "$(date -u +%H:%M:%S)" "$*"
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
  terminate_instance "${TEST_INSTANCE_ID}" "E2E test"
  terminate_instance "${BUILDER_INSTANCE_ID}" "builder"
  if [[ -n "${TEMP_SG_ID}" ]]; then
    log "Deleting temporary builder security group ${TEMP_SG_ID}..."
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
    log "Build failed with exit code ${rc}."
  fi
  exit "${rc}"
}
trap cleanup EXIT INT TERM

wait_for_instance_poweroff() {
  local instance_id="$1"
  local label="$2"
  local max_wait="${3:-600}"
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
    sleep 10
    elapsed=$((elapsed + 10))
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
    grep -E '(EXORIG_AMI_|DOCKER_VERSION|AWS_CLI_VERSION|JQ_VERSION|ZSTD_VERSION|SSM_AGENT_STATUS|SYSTEMD_ENABLED|UBUNTU_AMI_PROVISION_OK|E2E_)' "${out_file}" || true
    return 0
  fi

  log "ERROR: Marker ${marker} NOT found in ${label} log. Last 80 lines:"
  tail -n 80 "${out_file}" || true
  return 1
}

# 1. Resolve latest official Ubuntu 24.04 x86_64 EBS gp3 AMI in region
BASE_AMI_ID="${BASE_AMI_ID:-$(aws ssm get-parameter \
  --name /aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id \
  --profile "${AWS_PROFILE}" \
  --region "${AWS_REGION}" \
  --query 'Parameter.Value' \
  --output text)}"
log "Resolved Ubuntu 24.04 base AMI: ${BASE_AMI_ID}"

# 2. Create temporary zero-inbound builder SG (outbound allowed for Ubuntu APT + Docker + AWS CLI)
TEMP_SG_ID="$(aws ec2 create-security-group \
  --group-name "exorig-linux-ami-builder-${DATE_STAMP}" \
  --description "Temporary zero-inbound SG for ExoRig Ubuntu 24.04 AMI build" \
  --vpc-id "${VPC_ID}" \
  --tag-specifications "ResourceType=security-group,Tags=[{Key=Name,Value=exorig-linux-ami-builder-${DATE_STAMP}},{Key=Project,Value=exorig},{Key=Role,Value=ami-builder}]" \
  --profile "${AWS_PROFILE}" \
  --region "${AWS_REGION}" \
  --query 'GroupId' \
  --output text)"
log "Created temporary zero-inbound builder SG: ${TEMP_SG_ID}"

# 3. Mint presigned PUT URL for builder log & generate provisioning UserData
BUILDER_LOG_KEY="${S3_LOG_PREFIX}/builder.log"
BUILDER_LOG_PUT_URL="$(presign_put_url "${BUILDER_LOG_KEY}")"
BOOT_SCRIPT_B64="$(base64 < "${SCRIPT_DIR}/exorig-linux-worker-boot.sh" | tr -d '\n')"
UNIT_FILE_B64="$(base64 < "${SCRIPT_DIR}/exorig-worker.service" | tr -d '\n')"

{
  printf '#!/usr/bin/env bash\n'
  printf 'set -euo pipefail\n'
  printf "LOG_PUT_URL='%s'\n" "${BUILDER_LOG_PUT_URL}"
  printf "BOOT_SCRIPT_B64='%s'\n" "${BOOT_SCRIPT_B64}"
  printf "UNIT_FILE_B64='%s'\n" "${UNIT_FILE_B64}"
} > "${TMP_DIR}/01-provision-userdata.sh"

cat <<'SH' >> "${TMP_DIR}/01-provision-userdata.sh"
LOG_FILE="/tmp/exorig-ami-build.log"
exec > "${LOG_FILE}" 2>&1

finish() {
  rc=$?
  set +e
  if [ "$rc" -ne 0 ]; then
    echo "EXORIG_AMI_PROVISION_FAILED=1 rc=$rc"
  fi
  curl -fsS -X PUT -H "Content-Type: text/plain" --upload-file "${LOG_FILE}" "${LOG_PUT_URL}" >/dev/null 2>&1 || true
  rm -f "${LOG_FILE}"
  sync
  poweroff
}
trap finish EXIT

export DEBIAN_FRONTEND=noninteractive

echo "EXORIG_AMI_STAGE=apt_base"
apt-get update -y
apt-get install -y --no-install-recommends \
  ca-certificates \
  curl \
  gnupg \
  lsb-release \
  jq \
  zstd \
  unzip

echo "EXORIG_AMI_STAGE=docker_engine"
install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg | gpg --dearmor -o /etc/apt/keyrings/docker.gpg
chmod a+r /etc/apt/keyrings/docker.gpg
ARCH="$(dpkg --print-architecture)"
CODENAME="$(. /etc/os-release && echo "${VERSION_CODENAME}")"
echo "deb [arch=${ARCH} signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu ${CODENAME} stable" \
  > /etc/apt/sources.list.d/docker.list
apt-get update -y
apt-get install -y --no-install-recommends docker-ce docker-ce-cli containerd.io
systemctl enable --now docker

echo "EXORIG_AMI_STAGE=aws_cli_v2"
curl -fsSL "https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip" -o /tmp/awscliv2.zip
unzip -q /tmp/awscliv2.zip -d /tmp/awscli-install
/tmp/awscli-install/aws/install --update
rm -rf /tmp/awscliv2.zip /tmp/awscli-install

echo "EXORIG_AMI_STAGE=ssm_and_hardening"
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
echo "SSM_AGENT_STATUS=${SSM_ST}"

# Zero-SSH posture (SSM Session Manager only)
systemctl disable --now ssh.service ssh.socket >/dev/null 2>&1 || true

echo "EXORIG_AMI_STAGE=exorig_boot_unit"
printf '%s' "${BOOT_SCRIPT_B64}" | base64 -d > /usr/local/bin/exorig-linux-worker-boot.sh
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
echo "JQ_VERSION=$(jq --version)"
echo "ZSTD_VERSION=$(zstd --version 2>&1)"
echo "SYSTEMD_ENABLED=$(systemctl is-enabled exorig-worker.service)"

rm -f /etc/exorig/worker.env
apt-get autoremove -y
apt-get clean
rm -rf /var/lib/apt/lists/* /var/tmp/*
cloud-init clean --logs --seed
echo "UBUNTU_AMI_PROVISION_OK=1"
SH

# 4. Launch temporary c7i.xlarge builder instance
log "Launching temporary ${INSTANCE_TYPE} builder in ${SUBNET_ID}..."
BUILDER_INSTANCE_ID="$(aws ec2 run-instances \
  --image-id "${BASE_AMI_ID}" \
  --instance-type "${INSTANCE_TYPE}" \
  --subnet-id "${SUBNET_ID}" \
  --security-group-ids "${TEMP_SG_ID}" \
  --associate-public-ip-address \
  --iam-instance-profile "Name=${INSTANCE_PROFILE_NAME}" \
  --metadata-options "HttpEndpoint=enabled,HttpTokens=required,HttpPutResponseHopLimit=2" \
  --user-data "file://${TMP_DIR}/01-provision-userdata.sh" \
  --block-device-mappings "[{\"DeviceName\":\"/dev/sda1\",\"Ebs\":{\"VolumeSize\":${ROOT_VOLUME_GB},\"VolumeType\":\"gp3\",\"DeleteOnTermination\":true}}]" \
  --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=exorig-linux-ami-builder-${DATE_STAMP}},{Key=Project,Value=exorig},{Key=Layer,Value=L1},{Key=Role,Value=ami-builder}]" \
                       "ResourceType=volume,Tags=[{Key=Name,Value=exorig-linux-ami-builder-${DATE_STAMP}},{Key=Project,Value=exorig},{Key=Layer,Value=L1},{Key=Role,Value=ami-builder}]" \
  --profile "${AWS_PROFILE}" \
  --region "${AWS_REGION}" \
  --query 'Instances[0].InstanceId' \
  --output text)"
log "Launched builder instance: ${BUILDER_INSTANCE_ID}"

wait_for_instance_poweroff "${BUILDER_INSTANCE_ID}" "builder" 600
fetch_s3_log_and_assert "${BUILDER_LOG_KEY}" "UBUNTU_AMI_PROVISION_OK=1" "builder"

# 5. Create Golden AMI from the cleanly stopped builder instance
log "Creating Golden AMI ${AMI_NAME}..."
AMI_ID="$(aws ec2 create-image \
  --instance-id "${BUILDER_INSTANCE_ID}" \
  --name "${AMI_NAME}" \
  --description "ExoRig L1 Ubuntu 24.04 x86_64 Linux Worker Golden AMI (Docker Engine, AWS CLI v2, jq, zstd, SSM, exorig-worker.service)" \
  --tag-specifications "ResourceType=image,Tags=[{Key=Name,Value=${AMI_NAME}},{Key=Project,Value=exorig},{Key=Layer,Value=L1},{Key=OsFamily,Value=linux},{Key=DisplayMode,Value=headless},{Key=ManagedBy,Value=build-linux-ami}]" \
                       "ResourceType=snapshot,Tags=[{Key=Name,Value=${AMI_NAME}},{Key=Project,Value=exorig},{Key=Layer,Value=L1},{Key=OsFamily,Value=linux},{Key=DisplayMode,Value=headless},{Key=ManagedBy,Value=build-linux-ami}]" \
  --profile "${AWS_PROFILE}" \
  --region "${AWS_REGION}" \
  --query 'ImageId' \
  --output text)"

log "Created AMI: ${AMI_ID} — waiting for state=available..."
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
  log "ERROR: Timed out waiting for AMI ${AMI_ID} (last state=${AMI_STATE})."
  exit 1
fi
log "AMI ${AMI_ID} is available!"

# Terminate builder instance and temp SG right away before E2E test
terminate_instance "${BUILDER_INSTANCE_ID}" "builder"
BUILDER_INSTANCE_ID=""
if [[ -n "${TEMP_SG_ID}" ]]; then
  aws ec2 delete-security-group --group-id "${TEMP_SG_ID}" --profile "${AWS_PROFILE}" --region "${AWS_REGION}" >/dev/null 2>&1 || true
  TEMP_SG_ID=""
fi

# 6. E2E smoke test of the newly baked AMI in the REAL Worker SG (sg-0def15494cfac0889)
if [[ "${SKIP_E2E}" != "true" ]]; then
  log "Running E2E smoke test of ${AMI_ID} on short-lived ${INSTANCE_TYPE} in Worker SG ${WORKER_SECURITY_GROUP_ID}..."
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
  } > "${TMP_DIR}/02-e2e-userdata.sh"

  cat <<'SH' >> "${TMP_DIR}/02-e2e-userdata.sh"
LOG_FILE="/tmp/exorig-ami-e2e.log"
exec > "${LOG_FILE}" 2>&1

finish() {
  rc=$?
  set +e
  if [ "$rc" -ne 0 ]; then
    echo "E2E_LINUX_AMI_FAILED=1 rc=$rc"
    journalctl -u exorig-worker.service -n 40 --no-pager || true
    docker logs --tail 40 exorig-worker || true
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
EXORIG_WORKER_ID=ami-e2e-smoke
EXORIG_SIDECAR_PORT=9443
EXORIG_ECR_REGION=${AWS_REGION}
ENVEOF
chmod 0600 /etc/exorig/worker.env

systemctl enable --now exorig-worker.service

HEALTHZ_BODY="$(curl -fsS http://127.0.0.1:9443/healthz)"
echo "E2E_HEALTHZ_200=${HEALTHZ_BODY}"

CONTAINER_ID_OUT="$(docker exec exorig-worker id)"
echo "E2E_CONTAINER_ID=${CONTAINER_ID_OUT}"
echo "${CONTAINER_ID_OUT}" | grep -q 'uid=1000'

UNAUTH_CODE="$(curl -sS -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' -d '{"dir":"/workspace"}' http://127.0.0.1:9443/artifacts/list-dir)"
AUTH_CODE="$(curl -sS -o /dev/null -w '%{http_code}' -X POST -H "Authorization: Bearer ${TEST_TOKEN}" -H 'Content-Type: application/json' -d '{"dir":"/workspace"}' http://127.0.0.1:9443/artifacts/list-dir)"
echo "E2E_BEARER_CHECK=unauth:${UNAUTH_CODE},auth:${AUTH_CODE}"
test "${UNAUTH_CODE}" = "401"
test "${AUTH_CODE}" = "200"

docker exec exorig-worker sh -lc 'test -w /workspace && test -w /home/exorig && test -w /state && test -w /scratch'
echo "E2E_PERSISTENT_VOLUMES_WRITABLE=1"
echo "E2E_LINUX_AMI_ALL_CHECKS_PASSED=1"
SH

  TEST_INSTANCE_ID="$(aws ec2 run-instances \
    --image-id "${AMI_ID}" \
    --instance-type "${INSTANCE_TYPE}" \
    --subnet-id "${SUBNET_ID}" \
    --security-group-ids "${WORKER_SECURITY_GROUP_ID}" \
    --associate-public-ip-address \
    --iam-instance-profile "Name=${INSTANCE_PROFILE_NAME}" \
    --metadata-options "HttpEndpoint=enabled,HttpTokens=required,HttpPutResponseHopLimit=2" \
    --user-data "file://${TMP_DIR}/02-e2e-userdata.sh" \
    --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=exorig-linux-ami-e2e-${DATE_STAMP}},{Key=Project,Value=exorig},{Key=Layer,Value=L1},{Key=Role,Value=ami-e2e-test}]" \
                         "ResourceType=volume,Tags=[{Key=Name,Value=exorig-linux-ami-e2e-${DATE_STAMP}},{Key=Project,Value=exorig},{Key=Layer,Value=L1},{Key=Role,Value=ami-e2e-test}]" \
    --profile "${AWS_PROFILE}" \
    --region "${AWS_REGION}" \
    --query 'Instances[0].InstanceId' \
    --output text)"
  log "Launched E2E test instance: ${TEST_INSTANCE_ID}"

  wait_for_instance_poweroff "${TEST_INSTANCE_ID}" "E2E test" 480
  fetch_s3_log_and_assert "${E2E_LOG_KEY}" "E2E_LINUX_AMI_ALL_CHECKS_PASSED=1" "e2e"

  terminate_instance "${TEST_INSTANCE_ID}" "E2E test"
  TEST_INSTANCE_ID=""
fi

log "EXORIG_LINUX_AMI_ID=${AMI_ID} AMI_NAME=${AMI_NAME}"
echo "EXORIG_LINUX_AMI_ID=${AMI_ID}"
echo "AMI_NAME=${AMI_NAME}"
