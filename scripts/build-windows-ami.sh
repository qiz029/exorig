#!/usr/bin/env bash
set -euo pipefail

# Automated L1 Golden AMI Builder for ExoRig Windows Server 2022 + NVIDIA L4 + NICE DCV.
# Strictly L1 generic (pure compute workstation: GPU driver, NICE DCV, developer runtimes, exorig-sidecar).
# Always terminates the temporary builder EC2 instance and deletes temporary S3 artifacts on EXIT.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

AWS_PROFILE="${AWS_PROFILE:-exorig}"
AWS_REGION="${AWS_REGION:-us-east-2}"
AWS_ACCOUNT_ID="${AWS_ACCOUNT_ID:-$(aws --profile "${AWS_PROFILE}" sts get-caller-identity --query Account --output text 2>/dev/null || true)}"
BASE_AMI_ID="${BASE_AMI_ID:-}"
INSTANCE_TYPE="${INSTANCE_TYPE:-g6.xlarge}"
SUBNET_ID="${SUBNET_ID:-}"
SECURITY_GROUP_ID="${SECURITY_GROUP_ID:-}"
INSTANCE_PROFILE_NAME="${INSTANCE_PROFILE_NAME:-exorig-l1-worker-profile-${AWS_REGION}}"
ARTIFACTS_BUCKET="${ARTIFACTS_BUCKET:-exorig-artifacts-${AWS_ACCOUNT_ID}-${AWS_REGION}}"
VPC_CIDR="${VPC_CIDR:-10.42.0.0/16}"
ROOT_VOLUME_GB="${ROOT_VOLUME_GB:-150}"
AMI_NAME_PREFIX="${AMI_NAME_PREFIX:-exorig-windows-virtual-gui-v1}"

DATE_STAMP="$(date -u +%Y%m%d-%H%M%S)"
AMI_NAME="${AMI_NAME_PREFIX}-${DATE_STAMP}"
S3_PREFIX="_ami-build/${DATE_STAMP}"
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/exorig-win-ami-${DATE_STAMP}.XXXXXX")"

BUILDER_INSTANCE_ID=""
S3_UPLOADED=0

log() {
  printf '[%s] [build-windows-ami] %s\n' "$(date -u +%H:%M:%S)" "$*"
}

cleanup() {
  local rc=$?
  set +e
  if [[ -n "${BUILDER_INSTANCE_ID}" ]]; then
    log "Cleaning up temporary builder instance ${BUILDER_INSTANCE_ID}..."
    aws ec2 terminate-instances \
      --instance-ids "${BUILDER_INSTANCE_ID}" \
      --profile "${AWS_PROFILE}" \
      --region "${AWS_REGION}" >/dev/null 2>&1 || true
    aws ec2 wait instance-terminated \
      --instance-ids "${BUILDER_INSTANCE_ID}" \
      --profile "${AWS_PROFILE}" \
      --region "${AWS_REGION}" >/dev/null 2>&1 || true
    log "Builder instance ${BUILDER_INSTANCE_ID} terminated."
  fi
  if [[ "${S3_UPLOADED}" -eq 1 ]]; then
    log "Deleting temporary S3 staging objects s3://${ARTIFACTS_BUCKET}/${S3_PREFIX}/..."
    aws s3 rm "s3://${ARTIFACTS_BUCKET}/${S3_PREFIX}/" \
      --recursive \
      --profile "${AWS_PROFILE}" \
      --region "${AWS_REGION}" >/dev/null 2>&1 || true
  fi
  rm -rf "${TMP_DIR}"
  if [[ "${rc}" -ne 0 ]]; then
    log "Build failed with exit code ${rc}."
  fi
  exit "${rc}"
}
trap cleanup EXIT INT TERM

wait_ssm_online() {
  local instance_id="$1"
  local max_wait="${2:-600}"
  local elapsed=0
  log "Waiting for SSM agent Online on ${instance_id} (timeout ${max_wait}s)..."
  while (( elapsed < max_wait )); do
    local status
    status="$(aws ssm describe-instance-information \
      --filters "Key=InstanceIds,Values=${instance_id}" \
      --profile "${AWS_PROFILE}" \
      --region "${AWS_REGION}" \
      --query 'InstanceInformationList[0].PingStatus' \
      --output text 2>/dev/null || echo "None")"
    if [[ "${status}" == "Online" ]]; then
      log "SSM agent is Online on ${instance_id} (${elapsed}s)."
      return 0
    fi
    sleep 10
    elapsed=$((elapsed + 10))
  done
  log "ERROR: Timed out waiting for SSM Online on ${instance_id}."
  return 1
}

run_ssm_ps() {
  local step_name="$1"
  local ps_file="$2"
  local timeout_sec="${3:-1800}"

  log "Running SSM PowerShell step: ${step_name}..."
  local params_json="${TMP_DIR}/${step_name}.params.json"
  node -e '
    const fs = require("node:fs");
    const script = fs.readFileSync(process.argv[1], "utf8");
    const lines = script.replace(/\r\n/g, "\n").split("\n");
    fs.writeFileSync(process.argv[2], JSON.stringify({ commands: lines }));
  ' "${ps_file}" "${params_json}"

  local cmd_id
  cmd_id="$(aws ssm send-command \
    --instance-ids "${BUILDER_INSTANCE_ID}" \
    --document-name "AWS-RunPowerShellScript" \
    --comment "ExoRig Windows AMI build: ${step_name}" \
    --timeout-seconds "${timeout_sec}" \
    --parameters "file://${params_json}" \
    --profile "${AWS_PROFILE}" \
    --region "${AWS_REGION}" \
    --query 'Command.CommandId' \
    --output text)"
  log "SSM CommandId (${step_name}): ${cmd_id}"

  local elapsed=0
  local status="Pending"
  while (( elapsed < timeout_sec + 120 )); do
    sleep 10
    elapsed=$((elapsed + 10))
    status="$(aws ssm get-command-invocation \
      --command-id "${cmd_id}" \
      --instance-id "${BUILDER_INSTANCE_ID}" \
      --profile "${AWS_PROFILE}" \
      --region "${AWS_REGION}" \
      --query 'Status' \
      --output text 2>/dev/null || echo "Pending")"
    case "${status}" in
      Pending|InProgress|Delayed)
        continue
        ;;
      Success)
        log "SSM step ${step_name} SUCCEEDED (${elapsed}s)."
        aws ssm get-command-invocation \
          --command-id "${cmd_id}" \
          --instance-id "${BUILDER_INSTANCE_ID}" \
          --profile "${AWS_PROFILE}" \
          --region "${AWS_REGION}" \
          --query 'StandardOutputContent' \
          --output text
        return 0
        ;;
      *)
        log "ERROR: SSM step ${step_name} ended with status=${status}."
        echo "--- STDOUT ---"
        aws ssm get-command-invocation \
          --command-id "${cmd_id}" \
          --instance-id "${BUILDER_INSTANCE_ID}" \
          --profile "${AWS_PROFILE}" \
          --region "${AWS_REGION}" \
          --query 'StandardOutputContent' \
          --output text || true
        echo "--- STDERR ---"
        aws ssm get-command-invocation \
          --command-id "${cmd_id}" \
          --instance-id "${BUILDER_INSTANCE_ID}" \
          --profile "${AWS_PROFILE}" \
          --region "${AWS_REGION}" \
          --query 'StandardErrorContent' \
          --output text || true
        return 1
        ;;
    esac
  done
  log "ERROR: Timed out polling SSM command ${cmd_id} (${step_name})."
  return 1
}

# 1. Cross-compile Windows amd64 Go binaries
log "Cross-compiling exorig-sidecar.exe and exorig.exe (windows/amd64)..."
(
  cd "${REPO_ROOT}/services/l3-worker-sidecar"
  GOOS=windows GOARCH=amd64 CGO_ENABLED=0 \
    go build -trimpath -ldflags="-s -w" -o "${TMP_DIR}/exorig-sidecar.exe" ./cmd/exorig-sidecar
)
(
  cd "${REPO_ROOT}/apps/cli"
  GOOS=windows GOARCH=amd64 CGO_ENABLED=0 \
    go build -trimpath -ldflags="-s -w" -o "${TMP_DIR}/exorig.exe" ./cmd/exorig
)
ls -lh "${TMP_DIR}/exorig-sidecar.exe" "${TMP_DIR}/exorig.exe"

# 2. Upload temporarily to S3 and generate 2-hour presigned HTTPS GET URLs
log "Uploading Windows binaries to s3://${ARTIFACTS_BUCKET}/${S3_PREFIX}/..."
S3_UPLOADED=1
aws s3 cp "${TMP_DIR}/exorig-sidecar.exe" "s3://${ARTIFACTS_BUCKET}/${S3_PREFIX}/exorig-sidecar.exe" \
  --profile "${AWS_PROFILE}" --region "${AWS_REGION}"
aws s3 cp "${TMP_DIR}/exorig.exe" "s3://${ARTIFACTS_BUCKET}/${S3_PREFIX}/exorig.exe" \
  --profile "${AWS_PROFILE}" --region "${AWS_REGION}"

SIDECAR_URL="$(aws s3 presign "s3://${ARTIFACTS_BUCKET}/${S3_PREFIX}/exorig-sidecar.exe" \
  --expires-in 7200 --profile "${AWS_PROFILE}" --region "${AWS_REGION}")"
CLI_URL="$(aws s3 presign "s3://${ARTIFACTS_BUCKET}/${S3_PREFIX}/exorig.exe" \
  --expires-in 7200 --profile "${AWS_PROFILE}" --region "${AWS_REGION}")"

# 3. Launch temporary On-Demand g6.xlarge builder instance
log "Launching temporary ${INSTANCE_TYPE} builder from ${BASE_AMI_ID} in ${SUBNET_ID} (${ROOT_VOLUME_GB} GB gp3)..."
BUILDER_INSTANCE_ID="$(aws ec2 run-instances \
  --image-id "${BASE_AMI_ID}" \
  --instance-type "${INSTANCE_TYPE}" \
  --subnet-id "${SUBNET_ID}" \
  --security-group-ids "${SECURITY_GROUP_ID}" \
  --associate-public-ip-address \
  --iam-instance-profile "Name=${INSTANCE_PROFILE_NAME}" \
  --metadata-options "HttpEndpoint=enabled,HttpTokens=required,HttpPutResponseHopLimit=2" \
  --block-device-mappings "[{\"DeviceName\":\"/dev/sda1\",\"Ebs\":{\"VolumeSize\":${ROOT_VOLUME_GB},\"VolumeType\":\"gp3\",\"DeleteOnTermination\":true}}]" \
  --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=exorig-windows-ami-builder-${DATE_STAMP}},{Key=Project,Value=exorig},{Key=Layer,Value=L1},{Key=Role,Value=ami-builder}]" \
                       "ResourceType=volume,Tags=[{Key=Name,Value=exorig-windows-ami-builder-${DATE_STAMP}},{Key=Project,Value=exorig},{Key=Layer,Value=L1},{Key=Role,Value=ami-builder}]" \
  --profile "${AWS_PROFILE}" \
  --region "${AWS_REGION}" \
  --query 'Instances[0].InstanceId' \
  --output text)"

log "Launched builder instance: ${BUILDER_INSTANCE_ID}"
aws ec2 wait instance-running \
  --instance-ids "${BUILDER_INSTANCE_ID}" \
  --profile "${AWS_PROFILE}" \
  --region "${AWS_REGION}"
wait_ssm_online "${BUILDER_INSTANCE_ID}" 600

# 4. Stage 1: Install NVIDIA L4 GRID driver from AWS official public S3 bucket
cat <<'PS1' > "${TMP_DIR}/01-nvidia-driver.ps1"
$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

Write-Host "[Stage 1] Querying AWS official ec2-windows-nvidia-drivers S3 bucket (latest/)..."
$staging = "C:\ProgramData\ExoRig\staging\nvidia"
New-Item -ItemType Directory -Path $staging -Force | Out-Null

$listUrl = "https://ec2-windows-nvidia-drivers.s3.amazonaws.com/?list-type=2&prefix=latest/"
[xml]$listing = (Invoke-WebRequest -Uri $listUrl -UseBasicParsing).Content
$keys = @($listing.ListBucketResult.Contents | ForEach-Object { $_.Key } | Where-Object { $_ -match "\.exe$" })
$driverKey = $keys | Where-Object { $_ -match "server2022" } | Select-Object -First 1
if (-not $driverKey) {
  $driverKey = $keys | Select-Object -First 1
}
if (-not $driverKey) {
  throw "No NVIDIA Windows driver .exe found in ec2-windows-nvidia-drivers/latest/"
}

$driverUrl = "https://ec2-windows-nvidia-drivers.s3.amazonaws.com/$driverKey"
$driverExe = Join-Path $staging (Split-Path $driverKey -Leaf)
Write-Host "[Stage 1] Downloading $driverUrl -> $driverExe"
& curl.exe --ssl-no-revoke -fsSL --retry 3 --retry-delay 5 -o $driverExe $driverUrl
if ($LASTEXITCODE -ne 0) { throw "Failed to download NVIDIA driver ($LASTEXITCODE)" }

Write-Host "[Stage 1] Installing NVIDIA GRID driver silently..."
$proc = Start-Process -FilePath $driverExe -ArgumentList "-s -n" -Wait -PassThru
Write-Host "[Stage 1] NVIDIA installer exit code: $($proc.ExitCode)"
if ($proc.ExitCode -ne 0 -and $proc.ExitCode -ne 1 -and $proc.ExitCode -ne 3010) {
  throw "NVIDIA installer failed with unexpected exit code $($proc.ExitCode)"
}

# Configure AWS EC2 NVIDIA GRID licensing & virtual display settings
$gridReg = "HKLM:\SOFTWARE\NVIDIA Corporation\Global\GridLicensing"
New-Item -Path $gridReg -Force | Out-Null
New-ItemProperty -Path $gridReg -Name "FeatureType" -Value 0 -PropertyType DWord -Force | Out-Null
New-ItemProperty -Path $gridReg -Name "IgnoreSP" -Value 1 -PropertyType DWord -Force | Out-Null

Remove-Item -Path $staging -Recurse -Force -ErrorAction SilentlyContinue
$bootTime = (Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToString("o")
Write-Host "[Stage 1] Complete. Pre-reboot LastBootUpTime=$bootTime"
PS1

run_ssm_ps "01-nvidia-driver" "${TMP_DIR}/01-nvidia-driver.ps1" 1800

log "Rebooting builder instance ${BUILDER_INSTANCE_ID} to activate NVIDIA L4 kernel driver..."
aws ec2 reboot-instances \
  --instance-ids "${BUILDER_INSTANCE_ID}" \
  --profile "${AWS_PROFILE}" \
  --region "${AWS_REGION}"
sleep 60
wait_ssm_online "${BUILDER_INSTANCE_ID}" 600

# 5. Stage 2: Install NICE DCV Server, Git, Node 22 LTS, Python 3.12, Claude Code, Codex, ExoRig sidecar & CLI
{
  printf "\$vpcCidr = '%s'\n" "${VPC_CIDR}"
  printf "\$sidecarUrl = '%s'\n" "${SIDECAR_URL}"
  printf "\$cliUrl = '%s'\n" "${CLI_URL}"
} > "${TMP_DIR}/02-dcv-and-toolchains.ps1"

cat <<'PS1' >> "${TMP_DIR}/02-dcv-and-toolchains.ps1"
$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$staging = "C:\ProgramData\ExoRig\staging"
New-Item -ItemType Directory -Path $staging -Force | Out-Null
New-Item -ItemType Directory -Path "C:\Program Files\ExoRig" -Force | Out-Null
New-Item -ItemType Directory -Path "C:\ProgramData\ExoRig\logs" -Force | Out-Null
New-Item -ItemType Directory -Path "C:\workspace" -Force | Out-Null
New-Item -ItemType Directory -Path "C:\scratch" -Force | Out-Null
New-Item -ItemType Directory -Path "C:\ProgramData\npm" -Force | Out-Null

function Add-MachinePath([string]$dir) {
  $curr = [Environment]::GetEnvironmentVariable("Path", "Machine")
  $parts = $curr -split ";" | Where-Object { $_ -ne "" }
  if ($parts -notcontains $dir) {
    $next = ($parts + $dir) -join ";"
    [Environment]::SetEnvironmentVariable("Path", $next, "Machine")
  }
  if (($env:Path -split ";") -notcontains $dir) {
    $env:Path = "$env:Path;$dir"
  }
}

Write-Host "[Stage 2] Verifying NVIDIA L4 GPU via nvidia-smi..."
$nvSmi = "C:\Windows\System32\nvidia-smi.exe"
if (-not (Test-Path $nvSmi)) { $nvSmi = "C:\Program Files\NVIDIA Corporation\NVSMI\nvidia-smi.exe" }
if (-not (Test-Path $nvSmi)) { throw "nvidia-smi.exe not found after NVIDIA driver install" }
& $nvSmi
if ($LASTEXITCODE -ne 0) { throw "nvidia-smi failed with exit code $LASTEXITCODE" }

# --- Install NICE DCV Server (Windows x64) ---
Write-Host "[Stage 2] Downloading NICE DCV Server MSI..."
$dcvMsi = Join-Path $staging "nice-dcv-server-x64-Release.msi"
& curl.exe --ssl-no-revoke -fsSL --retry 3 --retry-delay 5 -o $dcvMsi "https://d1uj6qtbmh3dt5.cloudfront.net/nice-dcv-server-x64-Release.msi"
if ($LASTEXITCODE -ne 0) { throw "Failed to download NICE DCV MSI" }

Write-Host "[Stage 2] Installing NICE DCV Server..."
$dcvProc = Start-Process -FilePath "msiexec.exe" -ArgumentList @(
  "/i", "`"$dcvMsi`"",
  "ADDLOCAL=ALL",
  "AUTOMATIC_SESSION_OWNER=Administrator",
  "/quiet",
  "/norestart"
) -Wait -PassThru
if ($dcvProc.ExitCode -ne 0 -and $dcvProc.ExitCode -ne 3010) {
  throw "NICE DCV MSI installation failed with exit code $($dcvProc.ExitCode)"
}

# Configure NICE DCV registry (HTTPS+WSS on 8443 through Hub reverse proxy, QUIC disabled)
New-PSDrive -Name HKU -PSProvider Registry -Root HKEY_USERS -ErrorAction SilentlyContinue | Out-Null
$dcvBase = "HKU:\S-1-5-18\Software\GSettings\com\nicesoftware\dcv"
$dcvCfg = @{
  "connectivity" = @{
    "enable-quic-frontend" = 0
    "web-port"             = 8443
    "idle-timeout"         = 0
  }
  "display" = @{
    "target-fps"                     = 60
    "enable-client-resize"           = 1
    "max-head-resolution"            = "(3840, 2160)"
    "web-client-max-head-resolution" = "(2560, 1440)"
  }
  "session-management" = @{
    "create-session"                = 1
    "enable-gl-in-virtual-sessions" = "always-on"
  }
  "session-management\automatic-console-session" = @{
    "owner"        = "Administrator"
    "storage-root" = "C:\workspace"
  }
  "security" = @{
    "authentication" = "none"
  }
}
foreach ($sec in $dcvCfg.Keys) {
  $p = Join-Path $dcvBase $sec
  New-Item -Path $p -Force | Out-Null
  foreach ($k in $dcvCfg[$sec].Keys) {
    $v = $dcvCfg[$sec][$k]
    if ($v -is [int]) {
      New-ItemProperty -Path $p -Name $k -Value $v -PropertyType DWord -Force | Out-Null
    } else {
      New-ItemProperty -Path $p -Name $k -Value $v -PropertyType String -Force | Out-Null
    }
  }
}
Add-MachinePath "C:\Program Files\NICE\DCV\Server\bin"
Set-Service -Name "Audiosrv" -StartupType Automatic -ErrorAction SilentlyContinue
Set-Service -Name "AudioEndpointBuilder" -StartupType Automatic -ErrorAction SilentlyContinue
Start-Service -Name "AudioEndpointBuilder" -ErrorAction SilentlyContinue
Start-Service -Name "Audiosrv" -ErrorAction SilentlyContinue
Set-Service -Name "dcvserver" -StartupType Automatic
Restart-Service -Name "dcvserver" -Force

# Restrict Windows Firewall for DCV 8443 and Sidecar 9443 strictly to VPC CIDR
Get-NetFirewallRule -DisplayName "*DCV*" -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue
Get-NetFirewallRule -DisplayName "ExoRig *" -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue
New-NetFirewallRule -DisplayName "ExoRig NICE DCV TCP 8443 (VPC)" `
  -Direction Inbound -Protocol TCP -LocalPort 8443 -RemoteAddress $vpcCidr -Action Allow | Out-Null
New-NetFirewallRule -DisplayName "ExoRig Sidecar TCP 9443 (VPC)" `
  -Direction Inbound -Protocol TCP -LocalPort 9443 -RemoteAddress $vpcCidr -Action Allow | Out-Null

# Disable sleep, lockscreen, screensaver for uninterrupted virtual desktop sessions
powercfg /change monitor-timeout-ac 0 | Out-Null
powercfg /change standby-timeout-ac 0 | Out-Null
powercfg /h off | Out-Null
New-Item -Path "HKLM:\SOFTWARE\Policies\Microsoft\Windows\Personalization" -Force | Out-Null
New-ItemProperty -Path "HKLM:\SOFTWARE\Policies\Microsoft\Windows\Personalization" -Name "NoLockScreen" -Value 1 -PropertyType DWord -Force | Out-Null

# Windows Defender exclusions for ExoRig workspace/scratch/binaries
Add-MpPreference -ExclusionPath "C:\workspace", "C:\scratch", "C:\Program Files\ExoRig", "C:\ProgramData\ExoRig" -ErrorAction SilentlyContinue

# --- Install Git for Windows ---
Write-Host "[Stage 2] Downloading Git for Windows..."
$gitRelease = Invoke-RestMethod -Uri "https://api.github.com/repos/git-for-windows/git/releases/latest" -Headers @{ "User-Agent" = "ExoRig-AMI-Builder" }
$gitAsset = $gitRelease.assets | Where-Object { $_.name -match "^Git-.*-64-bit\.exe$" } | Select-Object -First 1
if (-not $gitAsset) { throw "Could not locate Git for Windows 64-bit installer asset" }
$gitExe = Join-Path $staging $gitAsset.name
& curl.exe --ssl-no-revoke -fsSL --retry 3 --retry-delay 5 -o $gitExe $gitAsset.browser_download_url
if ($LASTEXITCODE -ne 0) { throw "Failed to download Git for Windows" }
Write-Host "[Stage 2] Installing Git for Windows..."
$gitProc = Start-Process -FilePath $gitExe -ArgumentList "/VERYSILENT /NORESTART /NOCANCEL /SP-" -Wait -PassThru
if ($gitProc.ExitCode -ne 0) { throw "Git installation failed with exit code $($gitProc.ExitCode)" }
Add-MachinePath "C:\Program Files\Git\cmd"
[Environment]::SetEnvironmentVariable("CLAUDE_CODE_GIT_BASH_PATH", "C:\Program Files\Git\bin\bash.exe", "Machine")
& "C:\Program Files\Git\cmd\git.exe" config --system http.sslBackend openssl

# --- Install Node.js 22 LTS ---
Write-Host "[Stage 2] Downloading Node.js 22 LTS..."
$nodeShas = (Invoke-WebRequest -Uri "https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt" -UseBasicParsing).Content
$nodeMatch = [regex]::Match($nodeShas, "(node-v22\.[0-9]+\.[0-9]+-x64\.msi)")
if (-not $nodeMatch.Success) { throw "Could not resolve Node.js 22 LTS x64 MSI filename" }
$nodeMsiName = $nodeMatch.Groups[1].Value
$nodeMsi = Join-Path $staging $nodeMsiName
& curl.exe --ssl-no-revoke -fsSL --retry 3 --retry-delay 5 -o $nodeMsi "https://nodejs.org/dist/latest-v22.x/$nodeMsiName"
if ($LASTEXITCODE -ne 0) { throw "Failed to download Node.js 22 LTS MSI" }
Write-Host "[Stage 2] Installing Node.js 22 LTS ($nodeMsiName)..."
$nodeProc = Start-Process -FilePath "msiexec.exe" -ArgumentList @("/i", "`"$nodeMsi`"", "/quiet", "/norestart") -Wait -PassThru
if ($nodeProc.ExitCode -ne 0 -and $nodeProc.ExitCode -ne 3010) { throw "Node.js installation failed ($($nodeProc.ExitCode))" }
Add-MachinePath "C:\Program Files\nodejs"

# --- Install Python 3.12 ---
Write-Host "[Stage 2] Downloading Python 3.12.8..."
$pyExe = Join-Path $staging "python-3.12.8-amd64.exe"
& curl.exe --ssl-no-revoke -fsSL --retry 3 --retry-delay 5 -o $pyExe "https://www.python.org/ftp/python/3.12.8/python-3.12.8-amd64.exe"
if ($LASTEXITCODE -ne 0) { throw "Failed to download Python 3.12.8" }
Write-Host "[Stage 2] Installing Python 3.12.8..."
$pyProc = Start-Process -FilePath $pyExe -ArgumentList "/quiet InstallAllUsers=1 PrependPath=1 Include_test=0" -Wait -PassThru
if ($pyProc.ExitCode -ne 0 -and $pyProc.ExitCode -ne 3010) { throw "Python installation failed ($($pyProc.ExitCode))" }
Add-MachinePath "C:\Program Files\Python312"
Add-MachinePath "C:\Program Files\Python312\Scripts"

# --- Install @anthropic-ai/claude-code and @openai/codex globally in system-wide prefix ---
Write-Host "[Stage 2] Installing @anthropic-ai/claude-code and @openai/codex..."
Add-MachinePath "C:\ProgramData\npm"
$env:NPM_CONFIG_PREFIX = "C:\ProgramData\npm"
$ErrorActionPreference = "Continue"
& "C:\Program Files\nodejs\npm.cmd" config set prefix "C:\ProgramData\npm" --global
& "C:\Program Files\nodejs\npm.cmd" install -g @anthropic-ai/claude-code @openai/codex
$npmRc = $LASTEXITCODE
$ErrorActionPreference = "Stop"
if ($npmRc -ne 0) { throw "npm global install failed ($npmRc)" }

# --- Install ExoRig sidecar & CLI binaries ---
Write-Host "[Stage 2] Installing exorig-sidecar.exe and exorig.exe..."
& curl.exe --ssl-no-revoke -fsSL --retry 3 --retry-delay 5 -o "C:\Program Files\ExoRig\exorig-sidecar.exe" $sidecarUrl
if ($LASTEXITCODE -ne 0) { throw "Failed to download exorig-sidecar.exe" }
& curl.exe --ssl-no-revoke -fsSL --retry 3 --retry-delay 5 -o "C:\Program Files\ExoRig\exorig.exe" $cliUrl
if ($LASTEXITCODE -ne 0) { throw "Failed to download exorig.exe" }
Add-MachinePath "C:\Program Files\ExoRig"

# --- Write startup PowerShell supervisor script & register ExoRigSidecar Scheduled Task ---
$startScript = @'
$ErrorActionPreference = "Continue"
$logDir = "C:\ProgramData\ExoRig\logs"
New-Item -ItemType Directory -Path $logDir -Force | Out-Null
$logFile = Join-Path $logDir "sidecar.log"
$envFile = "C:\ProgramData\ExoRig\sidecar.env"
$bin = "C:\Program Files\ExoRig\exorig-sidecar.exe"

# Ensure Machine PATH is loaded into service process
$env:Path = [Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [Environment]::GetEnvironmentVariable("Path", "User")
New-Item -ItemType Directory -Path "C:\workspace" -Force | Out-Null
New-Item -ItemType Directory -Path "C:\scratch" -Force | Out-Null

function Load-SidecarEnv {
  if (Test-Path $envFile) {
    Get-Content -Path $envFile | ForEach-Object {
      $line = $_.TrimStart([char]0xFEFF).Trim()
      if ($line -eq "" -or $line.StartsWith("#")) { return }
      $idx = $line.IndexOf("=")
      if ($idx -gt 0) {
        $k = $line.Substring(0, $idx).TrimStart([char]0xFEFF).Trim()
        $v = $line.Substring($idx + 1).Trim()
        if (($v.StartsWith('"') -and $v.EndsWith('"')) -or ($v.StartsWith("'") -and $v.EndsWith("'"))) {
          $v = $v.Substring(1, $v.Length - 2)
        }
        [Environment]::SetEnvironmentVariable($k, $v, "Process")
      }
    }
  }
}

# On first boot, wait briefly for EC2Launch UserData to materialize sidecar.env
# (on Stop->Resume, sidecar.env already persists on C:\ so this loop exits immediately).
while (-not ((Test-Path $envFile) -and ((Get-Item $envFile).Length -gt 0))) {
  "$(Get-Date -Format o) [ExoRig] Waiting for $envFile to be written by UserData..." | Out-File -FilePath $logFile -Append -Encoding UTF8
  Start-Sleep -Seconds 2
}

while ($true) {
  Load-SidecarEnv
  $port = if ($env:EXORIG_SIDECAR_PORT) { $env:EXORIG_SIDECAR_PORT } else { "9443" }
  "$(Get-Date -Format o) [ExoRig] Starting exorig-sidecar.exe serve --port $port --workspace C:\workspace --scratch C:\scratch" | Out-File -FilePath $logFile -Append -Encoding UTF8
  & $bin serve --port $port --workspace C:\workspace --scratch C:\scratch *>> $logFile
  "$(Get-Date -Format o) [ExoRig] exorig-sidecar.exe exited with code $LASTEXITCODE; restarting in 3s" | Out-File -FilePath $logFile -Append -Encoding UTF8
  Start-Sleep -Seconds 3
}
'@
Set-Content -Path "C:\Program Files\ExoRig\start-sidecar.ps1" -Value $startScript -Encoding UTF8

$action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument '-NoProfile -ExecutionPolicy Bypass -File "C:\Program Files\ExoRig\start-sidecar.ps1"'
$trigger = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Days 0) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName "ExoRigSidecar" -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null

# Clean staging installers to keep AMI snapshot small
Remove-Item -Path $staging -Recurse -Force -ErrorAction SilentlyContinue
Write-Host "[Stage 2] All runtimes, NICE DCV, firewall rules, and ExoRigSidecar scheduled task installed."
PS1

run_ssm_ps "02-dcv-and-toolchains" "${TMP_DIR}/02-dcv-and-toolchains.ps1" 1800

# 6. Stage 3: Verify all tools & configure EC2Launch v2 so UserData runs cleanly on every fresh launch
cat <<'PS1' > "${TMP_DIR}/03-verify-and-ec2launch-reset.ps1"
$ErrorActionPreference = "Stop"
$env:Path = [Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [Environment]::GetEnvironmentVariable("Path", "User")

Write-Host "=== VERIFY: NVIDIA L4 GPU ==="
$nvOut = & nvidia-smi --query-gpu=name,driver_version,memory.total --format=csv,noheader
Write-Host "NVIDIA_SMI=$nvOut"
if ($nvOut -notmatch "NVIDIA") { throw "nvidia-smi did not detect NVIDIA GPU: $nvOut" }

Write-Host "=== VERIFY: NICE DCV Server ==="
$dcvVer = (& dcv version) -join " "
Write-Host "DCV_VERSION=$dcvVer"
$dcvSvc = (Get-Service -Name "dcvserver").Status
Write-Host "DCV_SERVICE=$dcvSvc"
if ($dcvSvc -ne "Running") { throw "dcvserver service is not Running ($dcvSvc)" }
New-PSDrive -Name HKU -PSProvider Registry -Root HKEY_USERS -ErrorAction SilentlyContinue | Out-Null
$dcvConn = Get-ItemProperty -Path "HKU:\S-1-5-18\Software\GSettings\com\nicesoftware\dcv\connectivity"
Write-Host "DCV_QUIC_ENABLED=$($dcvConn.'enable-quic-frontend') DCV_WEB_PORT=$($dcvConn.'web-port')"
$dcvPortOpen = (Test-NetConnection -ComputerName 127.0.0.1 -Port 8443 -WarningAction SilentlyContinue).TcpTestSucceeded
Write-Host "DCV_TCP_8443_LISTENING=$dcvPortOpen"
if (-not $dcvPortOpen) { throw "NICE DCV Server is not listening on localhost:8443" }

Write-Host "=== VERIFY: Developer Toolchains ==="
$ErrorActionPreference = "Continue"
$gitVer = (& git --version 2>&1) -join " "
$gitRc = $LASTEXITCODE
$nodeVer = (& node --version 2>&1) -join " "
$nodeRc = $LASTEXITCODE
$pyVer = (& python --version 2>&1) -join " "
$pyRc = $LASTEXITCODE
$claudeVer = (& claude --version 2>&1) -join " "
$claudeRc = $LASTEXITCODE
$codexVer = (& codex --version 2>&1) -join " "
$codexRc = $LASTEXITCODE
$cliVer = (& exorig.exe version 2>&1) -join " "
$cliRc = $LASTEXITCODE
$sidecarCaps = (& exorig-sidecar.exe capabilities 2>&1) -join " "
$sidecarCapsRc = $LASTEXITCODE
$sidecarHelp = (& exorig-sidecar.exe --help 2>&1) -join " "
$ErrorActionPreference = "Stop"

Write-Host "GIT_VERSION=$gitVer"
Write-Host "NODE_VERSION=$nodeVer"
Write-Host "PYTHON_VERSION=$pyVer"
Write-Host "CLAUDE_VERSION=$claudeVer"
Write-Host "CODEX_VERSION=$codexVer"
Write-Host "EXORIG_CLI_VERSION=$cliVer"
Write-Host "EXORIG_SIDECAR_CAPS=$sidecarCaps"
Write-Host "EXORIG_SIDECAR_HELP=$sidecarHelp"

if ($gitRc -ne 0) { throw "git check failed ($gitRc)" }
if ($nodeRc -ne 0) { throw "node check failed ($nodeRc)" }
if ($pyRc -ne 0) { throw "python check failed ($pyRc)" }
if ($claudeRc -ne 0) { throw "claude check failed ($claudeRc)" }
if ($codexRc -ne 0) { throw "codex check failed ($codexRc)" }
if ($cliRc -ne 0) { throw "exorig.exe check failed ($cliRc)" }
if ($sidecarCapsRc -ne 0) { throw "exorig-sidecar.exe capabilities failed ($sidecarCapsRc)" }

$task = Get-ScheduledTask -TaskName "ExoRigSidecar"
Write-Host "SCHEDULED_TASK=$($task.TaskName) State=$($task.State)"

Write-Host "=== VERIFY: Firewall Rules ==="
Get-NetFirewallRule -DisplayName "ExoRig *" | ForEach-Object {
  $port = $_ | Get-NetFirewallPortFilter
  $addr = $_ | Get-NetFirewallAddressFilter
  Write-Host "FW_RULE=$($_.DisplayName) Proto=$($port.Protocol) LocalPort=$($port.LocalPort) Remote=$($addr.RemoteAddress)"
}

# Remove any build-time sidecar.env or logs before snapshotting
Remove-Item -Path "C:\ProgramData\ExoRig\sidecar.env" -Force -ErrorAction SilentlyContinue
Remove-Item -Path "C:\ProgramData\ExoRig\logs\*" -Force -ErrorAction SilentlyContinue

# Reset EC2Launch v2 agent state so UserData runs cleanly on every fresh instance launched from this AMI
$ec2Launch = "C:\Program Files\Amazon\EC2Launch\ec2launch.exe"
if (-not (Test-Path $ec2Launch)) {
  throw "EC2Launch v2 binary not found at $ec2Launch"
}
Write-Host "=== Configuring EC2Launch v2 reset for UserData execution on next boot ==="
& $ec2Launch reset
if ($LASTEXITCODE -ne 0) {
  throw "ec2launch.exe reset failed with exit code $LASTEXITCODE"
}
Write-Host "EC2LAUNCH_RESET=OK"
Write-Host "ALL_AMI_VERIFICATIONS_PASSED=1"
PS1

run_ssm_ps "03-verify-and-ec2launch-reset" "${TMP_DIR}/03-verify-and-ec2launch-reset.ps1" 600

# 7. Stop builder instance cleanly before snapshotting
log "Stopping builder instance ${BUILDER_INSTANCE_ID}..."
aws ec2 stop-instances \
  --instance-ids "${BUILDER_INSTANCE_ID}" \
  --profile "${AWS_PROFILE}" \
  --region "${AWS_REGION}" >/dev/null
aws ec2 wait instance-stopped \
  --instance-ids "${BUILDER_INSTANCE_ID}" \
  --profile "${AWS_PROFILE}" \
  --region "${AWS_REGION}"
log "Builder instance stopped cleanly."

# 8. Create Golden AMI and wait for available
log "Creating Golden AMI ${AMI_NAME}..."
AMI_ID="$(aws ec2 create-image \
  --instance-id "${BUILDER_INSTANCE_ID}" \
  --name "${AMI_NAME}" \
  --description "ExoRig L1 Windows Server 2022 virtual-gui GPU workstation (NVIDIA L4, NICE DCV 8443 HTTPS/WSS, Git, Node 22, Python 3.12, Claude Code, Codex, exorig-sidecar)" \
  --tag-specifications "ResourceType=image,Tags=[{Key=Name,Value=${AMI_NAME}},{Key=Project,Value=exorig},{Key=Layer,Value=L1},{Key=OsFamily,Value=windows},{Key=DisplayMode,Value=virtual-gui},{Key=ManagedBy,Value=build-windows-ami}]" \
                       "ResourceType=snapshot,Tags=[{Key=Name,Value=${AMI_NAME}},{Key=Project,Value=exorig},{Key=Layer,Value=L1},{Key=OsFamily,Value=windows},{Key=DisplayMode,Value=virtual-gui},{Key=ManagedBy,Value=build-windows-ami}]" \
  --profile "${AWS_PROFILE}" \
  --region "${AWS_REGION}" \
  --query 'ImageId' \
  --output text)"

log "Created AMI: ${AMI_ID} — waiting for state=available (up to 30 minutes for 150 GB Windows volume)..."
AMI_WAIT_ELAPSED=0
AMI_STATE="pending"
while (( AMI_WAIT_ELAPSED < 1800 )); do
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
  sleep 20
  AMI_WAIT_ELAPSED=$((AMI_WAIT_ELAPSED + 20))
done
if [[ "${AMI_STATE}" != "available" ]]; then
  log "ERROR: Timed out waiting for AMI ${AMI_ID} (last state=${AMI_STATE})."
  exit 1
fi

log "AMI_READY: AMI_ID=${AMI_ID} AMI_NAME=${AMI_NAME}"
echo "AMI_ID=${AMI_ID}"
echo "AMI_NAME=${AMI_NAME}"
