import crypto from 'node:crypto';
import {
  DeleteVolumeCommand,
  DescribeInstancesCommand,
  DescribeVolumesCommand,
  EC2Client,
  RunInstancesCommand,
  StartInstancesCommand,
  StopInstancesCommand,
  TerminateInstancesCommand,
  type _InstanceType,
  type RunInstancesCommandInput,
} from '@aws-sdk/client-ec2';
import {
  GetCommandInvocationCommand,
  SSMClient,
  SendCommandCommand,
} from '@aws-sdk/client-ssm';
import type {
  ComputeClass,
  DataDiskType,
  DisplayStreamOptions,
  DisplayStreamTicket,
  ExecOptions,
  ExecResult,
  MachineHandle,
  MachineSpec,
} from '../types.js';
import type {
  DestroyResult,
  L0BudgetGate,
  MachineProvider,
  SpawnHooks,
  WaitUntilReadyOptions,
} from './provider.js';

export const DEFAULT_GPU_AMI_NOT_CONFIGURED_MESSAGE =
  'Linux GPU AMI is not configured (EXORIG_LINUX_GPU_AMI_ID is unset). Refusing to fall back to a machine without hardware GPU graphics support.';

export class GpuAmiNotConfiguredError extends Error {
  readonly code = 'gpu_ami_not_configured';
  readonly statusCode = 503;

  constructor(message = DEFAULT_GPU_AMI_NOT_CONFIGURED_MESSAGE) {
    super(message);
    this.name = 'GpuAmiNotConfiguredError';
  }
}

export interface AwsEc2MachineProviderConfig {
  region: string;
  ec2Client?: Pick<EC2Client, 'send'>;
  ssmClient?: Pick<SSMClient, 'send'>;
  budgetGate: L0BudgetGate;
  defaultSubnetId?: string;
  /** Ordered list of subnet IDs across multiple AZs in the same region for automatic capacity failover. */
  defaultSubnetIds?: string[];
  defaultSecurityGroupIds?: string[];
  defaultIamInstanceProfileArn?: string;
  /** Default Windows Golden AMI ID (env EXORIG_WINDOWS_AMI_ID). */
  defaultWindowsAmiId?: string;
  /** Default Linux Worker AMI ID (env EXORIG_LINUX_AMI_ID). */
  defaultLinuxAmiId?: string;
  /** Alias for defaultLinuxAmiId. */
  linuxAmiId?: string;
  /** Default Linux GPU Worker AMI ID with NVIDIA drivers + container toolkit (env EXORIG_LINUX_GPU_AMI_ID). */
  defaultLinuxGpuAmiId?: string;
  /** Alias for defaultLinuxGpuAmiId. */
  linuxGpuAmiId?: string;
  /** Default Linux worker container image pulled by EC2 cloud-init when spec.imageId is empty or ami-*. */
  defaultLinuxContainerImage?: string;
  /** Root EBS volume size in GiB for stateful Windows / virtual-gui machines (default 150). */
  windowsRootVolumeGb?: number;
  dcvGatewayBaseUrl?: string;
  sidecarPort?: number;
  artifactsBucket?: string;
  /** Optional HTTPS URL to download latest Windows exorig-sidecar.exe on boot/upgrade. */
  windowsSidecarDownloadUrl?: string;
  /** Optional HTTPS URL to download latest Windows exorig.exe CLI on boot/upgrade. */
  windowsCliDownloadUrl?: string;
  /** When true, best-effort upgrades legacy Windows machines to passwordless DCV + AutoAdminLogon on start(). */
  autoUpgradeWindowsDesktopOnStart?: boolean;
  /** Whether to wait for sidecar HTTP /healthz 200 on spawn & start. */
  waitForSidecarHealth?: boolean;
  /** Cold-boot /healthz readiness timeout in ms (default 300000 = 5m). */
  spawnHealthzTimeoutMs?: number;
  /** Warm StartInstances /healthz readiness timeout in ms (default 120000 = 2m). */
  startHealthzTimeoutMs?: number;
  /** Poll interval for /healthz readiness checks in ms (default 2000). */
  healthzPollIntervalMs?: number;
  /** Poll interval for DescribeInstances IP/running checks in ms (default 1000). */
  describePollIntervalMs?: number;
  /** Whether destroy() waits for EC2 terminated state + EBS volume deletion verification (default true). */
  waitForTerminate?: boolean;
  /** Timeout in ms for EC2 termination & EBS volume cleanup verification (default 120000). */
  terminateTimeoutMs?: number;
  /** Injectable fetch implementation for /healthz polling in unit tests. */
  fetchFn?: typeof fetch;
  ssmPollIntervalMs?: number;
  ssmPollMaxAttempts?: number;
}

const COMPUTE_TO_INSTANCE_TYPE: Record<ComputeClass, _InstanceType> = {
  'cpu-small': 'c7i.large',
  'cpu-large': 'c7i.2xlarge',
  'gpu-l4': 'g6.xlarge',
  'gpu-a10g': 'g5.xlarge',
};

const AZ_CAPACITY_ERROR_PATTERNS = [
  'insufficientinstancecapacity',
  'insufficientcapacity',
  'spotmaxpricetoolow',
  'unsupported',
];

const SPOT_FALLBACK_ERROR_PATTERNS = [
  'insufficientinstancecapacity',
  'insufficientcapacity',
  'maxspotinstancecountexceeded',
  'spotmaxpricetoolow',
  'unsupported',
  'unauthorizedoperation',
  'accessdenied',
  'explicit deny',
  'service control policy',
];

function isAzCapacityError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; Code?: string; code?: string; message?: string };
  const text = `${e.name ?? ''} ${e.Code ?? ''} ${e.code ?? ''} ${e.message ?? ''}`.toLowerCase();
  // Account-level vCPU quota errors won't be resolved by switching AZs
  if (text.includes('vcpulimitexceeded') || text.includes('maxspotinstancecountexceeded')) {
    return false;
  }
  return AZ_CAPACITY_ERROR_PATTERNS.some((p) => text.includes(p));
}

function isSpotCapacityError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; Code?: string; code?: string; message?: string };
  const text = `${e.name ?? ''} ${e.Code ?? ''} ${e.code ?? ''} ${e.message ?? ''}`.toLowerCase();
  return SPOT_FALLBACK_ERROR_PATTERNS.some((p) => text.includes(p));
}

export function selectAwsInstanceType(spec: MachineSpec): _InstanceType {
  if (spec.compute === 'gpu-l4') {
    return (spec.vcpu ?? 0) >= 8 ? 'g6.2xlarge' : 'g6.xlarge';
  }
  if (spec.compute === 'gpu-a10g') {
    return 'g5.xlarge';
  }
  if ((spec.vcpu ?? 0) >= 16) {
    return 'c7i.4xlarge';
  }
  if (spec.compute === 'cpu-large' || (spec.vcpu ?? 0) >= 8) {
    return 'c7i.2xlarge';
  }
  if ((spec.vcpu ?? 0) >= 4) {
    return 'c7i.xlarge';
  }
  return COMPUTE_TO_INSTANCE_TYPE[spec.compute] ?? 'c7i.large';
}

/**
 * Deterministic AWS EC2 hourly compute rate (us-east-2 On-Demand / Spot)
 * used for real-time 60s cost metering and monthly budget hard-stops.
 */
export function awsEc2HourlyRateUsd(spec: MachineSpec): number {
  const isWindows = spec.os === 'windows';
  let onDemandRate: number;
  switch (spec.compute) {
    case 'gpu-l4':
      if ((spec.vcpu ?? 0) >= 8) {
        onDemandRate = isWindows ? 1.35 : 0.978; // g6.2xlarge
      } else {
        onDemandRate = isWindows ? 1.0 : 0.805; // g6.xlarge
      }
      break;
    case 'gpu-a10g':
      onDemandRate = isWindows ? 1.35 : 1.01;
      break;
    default: {
      if (isWindows) {
        if ((spec.vcpu ?? 0) >= 16) {
          onDemandRate = 1.08;
        } else if (spec.compute === 'cpu-large' || (spec.vcpu ?? 0) >= 8) {
          onDemandRate = 0.54;
        } else if ((spec.vcpu ?? 0) >= 4) {
          onDemandRate = 0.36;
        } else {
          onDemandRate = 0.18;
        }
      } else {
        // Real AWS us-east-2 c7i Linux On-Demand rates
        if ((spec.vcpu ?? 0) >= 16) {
          onDemandRate = 0.714; // c7i.4xlarge
        } else if (spec.compute === 'cpu-large' || (spec.vcpu ?? 0) >= 8) {
          onDemandRate = 0.357; // c7i.2xlarge
        } else if ((spec.vcpu ?? 0) >= 4) {
          onDemandRate = 0.1785; // c7i.xlarge
        } else {
          onDemandRate = 0.0893; // c7i.large
        }
      }
      break;
    }
  }
  const effective =
    spec.pricing === 'spot' ? onDemandRate * 0.4 : onDemandRate;
  return Number(effective.toFixed(4));
}

const EBS_USD_PER_GB_MONTH: Record<DataDiskType, number> = {
  gp3: 0.08,
  st1: 0.045,
  sc1: 0.015,
};

export function resolveWindowsRootDiskGb(
  spec: Pick<MachineSpec, 'rootDiskGb'>,
  defaultGb = 150,
): number {
  const fallback = Math.min(2000, Math.max(150, Math.round(defaultGb)));
  if (
    typeof spec.rootDiskGb === 'number' &&
    Number.isFinite(spec.rootDiskGb) &&
    spec.rootDiskGb > 0
  ) {
    return Math.min(2000, Math.max(150, Math.round(spec.rootDiskGb)));
  }
  return fallback;
}

export function resolveDataDiskConfig(
  spec: Pick<MachineSpec, 'dataDiskGb' | 'dataDiskType'>,
): { sizeGb: number; volumeType: DataDiskType } | undefined {
  if (
    typeof spec.dataDiskGb !== 'number' ||
    !Number.isFinite(spec.dataDiskGb) ||
    spec.dataDiskGb <= 0
  ) {
    return undefined;
  }
  // AWS EBS st1/sc1 require a minimum volume size of 125 GiB
  const sizeGb = Math.min(4096, Math.max(125, Math.round(spec.dataDiskGb)));
  const volumeType: DataDiskType =
    spec.dataDiskType === 'sc1' ||
    spec.dataDiskType === 'gp3' ||
    spec.dataDiskType === 'st1'
      ? spec.dataDiskType
      : 'st1';
  return { sizeGb, volumeType };
}

/**
 * Deterministic monthly EBS storage estimate (us-east-2 USD/GB-month:
 * gp3 = $0.08, st1 = $0.045, sc1 = $0.015) for persistent EC2 worker disks.
 */
export function ebsMonthlyStorageUsd(
  spec: MachineSpec,
  defaultWindowsRootGb = 150,
): number {
  const isWindowsStateful =
    spec.os === 'windows' || spec.display === 'virtual-gui';
  const hasExplicitRoot =
    typeof spec.rootDiskGb === 'number' &&
    Number.isFinite(spec.rootDiskGb) &&
    spec.rootDiskGb > 0;
  const rootGb =
    isWindowsStateful || hasExplicitRoot
      ? resolveWindowsRootDiskGb(spec, defaultWindowsRootGb)
      : 0;
  const dataDisk = resolveDataDiskConfig(spec);

  const rootUsd = rootGb * EBS_USD_PER_GB_MONTH.gp3;
  const dataUsd = dataDisk
    ? dataDisk.sizeGb * EBS_USD_PER_GB_MONTH[dataDisk.volumeType]
    : 0;
  return Number((rootUsd + dataUsd).toFixed(2));
}

/**
 * Generates a Windows password-complexity-compliant random password without
 * shell-unsafe characters (no quotes, backticks, or dollar signs).
 */
export function generateWindowsDesktopPassword(): string {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnopqrstuvwxyz';
  const digits = '23456789';
  const symbols = '!@#%+-_=';
  const all = upper + lower + digits + symbols;
  const bytes = crypto.randomBytes(20);
  const chars: string[] = [
    upper[bytes[0] % upper.length],
    lower[bytes[1] % lower.length],
    digits[bytes[2] % digits.length],
    symbols[bytes[3] % symbols.length],
  ];
  for (let i = 4; i < 20; i++) {
    chars.push(all[bytes[i] % all.length]);
  }
  return chars.join('');
}

export const DEFAULT_WINDOWS_SIDECAR_URL =
  'https://app.exorig.dev/releases/sidecar/latest/exorig-sidecar-windows-amd64.exe';
export const DEFAULT_WINDOWS_CLI_URL =
  'https://app.exorig.dev/releases/cli/latest/exorig-windows-amd64.exe';

function buildWindowsAutoLoginAndSession1Lines(params: {
  desktopPassword: string;
  sidecarDownloadUrl?: string;
  cliDownloadUrl?: string;
}): string[] {
  const sidecarUrl = (params.sidecarDownloadUrl ?? DEFAULT_WINDOWS_SIDECAR_URL).trim();
  const cliUrl = (params.cliDownloadUrl ?? DEFAULT_WINDOWS_CLI_URL).trim();
  return [
    // Configure Windows Winlogon AutoAdminLogon into interactive graphical Session 1 as Administrator
    '$wl = "HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon"',
    'Set-ItemProperty -Path $wl -Name "AutoAdminLogon" -Value "1" -Type String',
    'Set-ItemProperty -Path $wl -Name "DefaultUserName" -Value "Administrator" -Type String',
    `Set-ItemProperty -Path $wl -Name "DefaultPassword" -Value '${params.desktopPassword}' -Type String`,
    'Set-ItemProperty -Path $wl -Name "DefaultDomainName" -Value $env:COMPUTERNAME -Type String',
    'Set-ItemProperty -Path $wl -Name "ForceAutoLogon" -Value "1" -Type String',
    '$sp = "HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System"',
    'Set-ItemProperty -Path $sp -Name "DisableCAD" -Value 1 -Type DWord',
    'Set-ItemProperty -Path $sp -Name "DontDisplayLastUserName" -Value 0 -Type DWord',
    'Set-ItemProperty -Path $sp -Name "InactivityTimeoutSecs" -Value 0 -Type DWord',
    'New-Item -Path "HKLM:\\SOFTWARE\\Policies\\Microsoft\\Windows\\Personalization" -Force | Out-Null',
    'New-ItemProperty -Path "HKLM:\\SOFTWARE\\Policies\\Microsoft\\Windows\\Personalization" -Name "NoLockScreen" -Value 1 -PropertyType DWord -Force | Out-Null',
    'New-Item -Path "HKLM:\\SOFTWARE\\Microsoft\\ServerManager" -Force | Out-Null',
    'New-ItemProperty -Path "HKLM:\\SOFTWARE\\Microsoft\\ServerManager" -Name "DoNotOpenServerManagerAtLogon" -Value 1 -PropertyType DWord -Force | Out-Null',
    // Configure NICE DCV passwordless access (VPC SG restricts port 8443 strictly to Hub SG; Hub enforces JWT + tenant + 256-bit ticket)
    'New-PSDrive -Name HKU -PSProvider Registry -Root HKEY_USERS -ErrorAction SilentlyContinue | Out-Null',
    '$dcvSec = "HKU:\\S-1-5-18\\Software\\GSettings\\com\\nicesoftware\\dcv\\security"',
    'New-Item -Path $dcvSec -Force | Out-Null',
    'New-ItemProperty -Path $dcvSec -Name "authentication" -Value "none" -PropertyType String -Force | Out-Null',
    '$dcvAuto = "HKU:\\S-1-5-18\\Software\\GSettings\\com\\nicesoftware\\dcv\\session-management\\automatic-console-session"',
    'New-Item -Path $dcvAuto -Force | Out-Null',
    'New-ItemProperty -Path $dcvAuto -Name "owner" -Value "Administrator" -PropertyType String -Force | Out-Null',
    // Ensure Claude Code on Windows finds Git Bash automatically
    'if (Test-Path "C:\\Program Files\\Git\\bin\\bash.exe") {',
    '  [Environment]::SetEnvironmentVariable("CLAUDE_CODE_GIT_BASH_PATH", "C:\\Program Files\\Git\\bin\\bash.exe", "Machine")',
    '}',
    // Best-effort refresh of exorig-sidecar.exe & exorig.exe from ExoRig releases (keeps AMI up to date automatically)
    ...(sidecarUrl
      ? [
          'try {',
          '  $tmpSc = "C:\\Program Files\\ExoRig\\exorig-sidecar.exe.new"',
          `  & curl.exe --ssl-no-revoke -fsSL --max-time 45 -o $tmpSc '${sidecarUrl}'`,
          '  if ($LASTEXITCODE -eq 0 -and (Test-Path $tmpSc) -and ((Get-Item $tmpSc).Length -gt 100000)) {',
          '    Move-Item -Path $tmpSc -Destination "C:\\Program Files\\ExoRig\\exorig-sidecar.exe" -Force',
          '  }',
          '} catch {}',
        ]
      : []),
    ...(cliUrl
      ? [
          'try {',
          '  $tmpCli = "C:\\Program Files\\ExoRig\\exorig.exe.new"',
          `  & curl.exe --ssl-no-revoke -fsSL --max-time 45 -o $tmpCli '${cliUrl}'`,
          '  if ($LASTEXITCODE -eq 0 -and (Test-Path $tmpCli) -and ((Get-Item $tmpCli).Length -gt 100000)) {',
          '    Move-Item -Path $tmpCli -Destination "C:\\Program Files\\ExoRig\\exorig.exe" -Force',
          '  }',
          '} catch {}',
        ]
      : []),
    // Run ExoRigSidecar inside interactive Session 1 as Administrator (full GPU + GUI + C:\Users\Administrator)
    // with a 60s SYSTEM startup watchdog fallback so /healthz never stalls.
    "$scAction = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument '-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File \"C:\\Program Files\\ExoRig\\start-sidecar.ps1\"'",
    '$scTrigger = New-ScheduledTaskTrigger -AtLogOn -User "Administrator"',
    '$scPrincipal = New-ScheduledTaskPrincipal -UserId "Administrator" -LogonType Interactive -RunLevel Highest',
    '$scSettings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Days 0) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)',
    'Register-ScheduledTask -TaskName "ExoRigSidecar" -Action $scAction -Trigger $scTrigger -Principal $scPrincipal -Settings $scSettings -Force | Out-Null',
    "$wdAction = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument '-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -Command \"Start-Sleep -Seconds 60; if (-not (Get-Process -Name exorig-sidecar -ErrorAction SilentlyContinue)) { & ''C:\\Program Files\\ExoRig\\start-sidecar.ps1'' }\"'",
    '$wdTrigger = New-ScheduledTaskTrigger -AtStartup',
    '$wdPrincipal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest',
    'Register-ScheduledTask -TaskName "ExoRigSidecarWatchdog" -Action $wdAction -Trigger $wdTrigger -Principal $wdPrincipal -Settings $scSettings -Force | Out-Null',
  ];
}

/**
 * Builds EC2 `<powershell>` UserData configuring persistent sidecar auth,
 * local Administrator password + AutoAdminLogon into Session 1, passwordless Hub-proxied
 * NICE DCV, latest sidecar/CLI refresh, optional C:\ auto-expand, optional D:\ data disk,
 * and interactive Session 1 sidecar startup.
 */
export function buildWindowsUserDataBase64(params: {
  sidecarAuthToken: string;
  desktopPassword: string;
  sidecarPort: number;
  tenantId: string;
  workerId?: string;
  rootDiskGb?: number;
  dataDiskGb?: number;
  sidecarDownloadUrl?: string;
  cliDownloadUrl?: string;
}): string {
  const expandRootLines =
    (params.rootDiskGb ?? 150) > 150
      ? [
          'try {',
          '  $cPart = Get-Partition -DriveLetter C -ErrorAction SilentlyContinue',
          '  if ($cPart) {',
          '    $cMax = (Get-PartitionSupportedSize -DriveLetter C).SizeMax',
          '    if ($cMax -gt ($cPart.Size + 104857600)) {',
          '      Resize-Partition -DriveLetter C -Size $cMax',
          '    }',
          '  }',
          '} catch {}',
        ]
      : [];

  const mountDataDiskLines =
    (params.dataDiskGb ?? 0) > 0
      ? [
          'try {',
          '  if (-not (Get-Volume -DriveLetter D -ErrorAction SilentlyContinue)) {',
          "    $rawDisk = Get-Disk | Where-Object { $_.PartitionStyle -eq 'RAW' -and $_.Number -gt 0 } | Sort-Object Number | Select-Object -First 1",
          '    if ($rawDisk) {',
          '      Initialize-Disk -Number $rawDisk.Number -PartitionStyle GPT -Confirm:$false',
          '      New-Partition -DiskNumber $rawDisk.Number -UseMaximumSize -DriveLetter D | Format-Volume -FileSystem NTFS -NewFileSystemLabel "ExoRigData" -Confirm:$false',
          '    }',
          '  }',
          '  if (Test-Path "D:\\") {',
          '    New-Item -ItemType Directory -Force -Path "D:\\workspace" | Out-Null',
          '  }',
          '} catch {}',
        ]
      : [];

  const lines = [
    '<powershell>',
    '$ErrorActionPreference = "Continue"',
    // Stop any pre-existing AMI sidecar task/process before updating binaries and rebooting into Session 1
    'Stop-ScheduledTask -TaskName "ExoRigSidecar" -ErrorAction SilentlyContinue',
    'Get-Process -Name "exorig-sidecar" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue',
    ...expandRootLines,
    ...mountDataDiskLines,
    'New-Item -ItemType Directory -Force -Path "C:\\ProgramData\\ExoRig" | Out-Null',
    'New-Item -ItemType Directory -Force -Path "C:\\workspace" | Out-Null',
    'New-Item -ItemType Directory -Force -Path "C:\\scratch" | Out-Null',
    `net user Administrator '${params.desktopPassword}'`,
    ...buildWindowsAutoLoginAndSession1Lines({
      desktopPassword: params.desktopPassword,
      sidecarDownloadUrl: params.sidecarDownloadUrl,
      cliDownloadUrl: params.cliDownloadUrl,
    }),
    '$envLines = @(',
    `  'EXORIG_SIDECAR_TOKEN=${params.sidecarAuthToken}'`,
    `  'EXORIG_SIDECAR_PORT=${params.sidecarPort}'`,
    `  'EXORIG_TENANT_ID=${params.tenantId}'`,
    "  'EXORIG_USER_HOME=C:\\Users\\Administrator'",
    ...(params.workerId ? [`  'EXORIG_WORKER_ID=${params.workerId}'`] : []),
    ')',
    'Set-Content -Path "C:\\ProgramData\\ExoRig\\sidecar.env" -Value $envLines -Encoding UTF8',
    '$autoFlag = "C:\\ProgramData\\ExoRig\\autologon-v1.flag"',
    'if (-not (Test-Path $autoFlag)) {',
    '  Set-Content -Path $autoFlag -Value "1" -Encoding ASCII',
    '  Restart-Computer -Force',
    '  exit 0',
    '}',
    'Restart-Service -Name "dcvserver" -Force -ErrorAction SilentlyContinue',
    '$dcvExe = "C:\\Program Files\\NICE\\DCV\\Server\\bin\\dcv.exe"',
    'if (Test-Path $dcvExe) {',
    '  $sessions = & $dcvExe list-sessions 2>$null',
    '  if (-not ($sessions -match "console")) {',
    '    & $dcvExe create-session console --owner Administrator 2>$null',
    '  }',
    '}',
    'Start-ScheduledTask -TaskName "ExoRigSidecar" -ErrorAction SilentlyContinue',
    '</powershell>',
  ];
  return Buffer.from(lines.join('\r\n'), 'utf8').toString('base64');
}

/**
 * Builds an idempotent SSM PowerShell upgrade script for pre-existing persistent
 * Windows instances (resumed from before passwordless DCV / Session 1 support).
 */
export function buildWindowsPasswordlessUpgradeScript(params: {
  desktopPassword: string;
  sidecarDownloadUrl?: string;
  cliDownloadUrl?: string;
}): string {
  const lines = [
    '$ErrorActionPreference = "Continue"',
    '$autoFlag = "C:\\ProgramData\\ExoRig\\autologon-v1.flag"',
    'if (Test-Path $autoFlag) { Write-Host "ALREADY_UPGRADED"; exit 0 }',
    'Stop-ScheduledTask -TaskName "ExoRigSidecar" -ErrorAction SilentlyContinue',
    'Get-Process -Name "exorig-sidecar" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue',
    ...buildWindowsAutoLoginAndSession1Lines(params),
    'if (Test-Path "C:\\ProgramData\\ExoRig\\sidecar.env") {',
    '  $cur = Get-Content -Path "C:\\ProgramData\\ExoRig\\sidecar.env" -Raw',
    '  if ($cur -notmatch "EXORIG_USER_HOME=") {',
    '    Add-Content -Path "C:\\ProgramData\\ExoRig\\sidecar.env" -Value "EXORIG_USER_HOME=C:\\Users\\Administrator" -Encoding UTF8',
    '  }',
    '}',
    'Set-Content -Path $autoFlag -Value "1" -Encoding ASCII',
    'Restart-Service -Name "dcvserver" -Force -ErrorAction SilentlyContinue',
    'Start-ScheduledTask -TaskName "ExoRigSidecar" -ErrorAction SilentlyContinue',
    'Write-Host "UPGRADED_WINDOWS_PASSWORDLESS"',
  ];
  return lines.join('\r\n');
}

/**
 * Builds EC2 Linux cloud-init bash UserData writing `/etc/exorig/worker.env`
 * and launching `exorig-worker.service` (or `/usr/local/bin/exorig-linux-worker-boot.sh`).
 */
export function buildLinuxUserDataBase64(params: {
  imageId: string;
  sidecarAuthToken: string;
  sidecarPort: number;
  region: string;
  tenantId: string;
  workerId?: string;
}): string {
  const envLines = [
    `EXORIG_IMAGE_ID=${params.imageId}`,
    `EXORIG_SIDECAR_TOKEN=${params.sidecarAuthToken}`,
    `EXORIG_SIDECAR_PORT=${params.sidecarPort}`,
    `EXORIG_ECR_REGION=${params.region}`,
    `EXORIG_TENANT_ID=${params.tenantId}`,
    ...(params.workerId ? [`EXORIG_WORKER_ID=${params.workerId}`] : []),
  ];
  const script = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'mkdir -p /etc/exorig',
    "cat <<'EXORIG_ENV_EOF' > /etc/exorig/worker.env",
    ...envLines,
    'EXORIG_ENV_EOF',
    'chmod 600 /etc/exorig/worker.env',
    'if command -v systemctl >/dev/null 2>&1 && systemctl list-unit-files | grep -q exorig-worker.service; then',
    '  systemctl enable --now exorig-worker.service',
    'elif [ -x /usr/local/bin/exorig-linux-worker-boot.sh ]; then',
    '  /usr/local/bin/exorig-linux-worker-boot.sh',
    'fi',
  ].join('\n');
  return Buffer.from(script, 'utf8').toString('base64');
}

export class AwsEc2MachineProvider implements MachineProvider {
  readonly driverName = 'aws-ec2';
  private readonly ec2: Pick<EC2Client, 'send'>;
  private readonly ssm: Pick<SSMClient, 'send'>;
  private readonly config: AwsEc2MachineProviderConfig;
  private readonly windowsRootVolumeGb: number;
  private readonly waitForSidecarHealth: boolean;
  private readonly spawnHealthzTimeoutMs: number;
  private readonly startHealthzTimeoutMs: number;
  private readonly healthzPollIntervalMs: number;
  private readonly describePollIntervalMs: number;
  private readonly waitForTerminate: boolean;
  private readonly terminateTimeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly handles = new Map<string, MachineHandle>();

  constructor(config: AwsEc2MachineProviderConfig) {
    this.config = config;
    this.ec2 = config.ec2Client ?? new EC2Client({ region: config.region });
    this.ssm = config.ssmClient ?? new SSMClient({ region: config.region });
    this.windowsRootVolumeGb = Math.max(30, config.windowsRootVolumeGb ?? 150);
    // In production (real EC2Client) or when fetchFn is provided, always wait for /healthz 200.
    // When a mock ec2Client is passed without fetchFn or explicit flag (legacy tests), skip HTTP poll.
    this.waitForSidecarHealth =
      config.waitForSidecarHealth ??
      (!config.ec2Client || Boolean(config.fetchFn));
    this.spawnHealthzTimeoutMs = config.spawnHealthzTimeoutMs ?? 300_000;
    this.startHealthzTimeoutMs = config.startHealthzTimeoutMs ?? 120_000;
    this.healthzPollIntervalMs = config.healthzPollIntervalMs ?? 2_000;
    this.describePollIntervalMs = config.describePollIntervalMs ?? 1_000;
    this.waitForTerminate = config.waitForTerminate ?? true;
    this.terminateTimeoutMs = config.terminateTimeoutMs ?? 120_000;
    this.fetchFn = config.fetchFn ?? fetch;
  }

  validateSpec(spec: MachineSpec): void {
    const isGpu = spec.compute === 'gpu-l4' || spec.compute === 'gpu-a10g';
    if (spec.os === 'linux' && isGpu) {
      this.resolveAmiId(spec);
    }
  }

  private resolveAmiId(spec: MachineSpec): string {
    const explicit = (spec.imageId ?? '').trim();
    if (explicit.startsWith('ami-')) {
      return explicit;
    }
    const isGpu = spec.compute === 'gpu-l4' || spec.compute === 'gpu-a10g';
    if (spec.os === 'linux' && isGpu) {
      const gpuAmi = (
        this.config.defaultLinuxGpuAmiId ?? this.config.linuxGpuAmiId
      )?.trim();
      if (gpuAmi && gpuAmi.length > 0) {
        return gpuAmi;
      }
      throw new GpuAmiNotConfiguredError();
    }
    const fallback =
      spec.os === 'windows'
        ? this.config.defaultWindowsAmiId?.trim()
        : (this.config.defaultLinuxAmiId ?? this.config.linuxAmiId)?.trim();
    if (fallback && fallback.length > 0) {
      return fallback;
    }
    if (explicit.length > 0) {
      return explicit;
    }
    const envHint =
      spec.os === 'windows'
        ? 'EXORIG_WINDOWS_AMI_ID'
        : 'EXORIG_LINUX_AMI_ID';
    throw new Error(
      `No AWS EC2 AMI configured for os="${spec.os}" compute="${spec.compute}" (set ${envHint})`,
    );
  }

  private resolveLinuxContainerImage(spec: MachineSpec): string {
    const explicit = (spec.imageId ?? '').trim();
    if (explicit && !explicit.startsWith('ami-')) {
      return explicit;
    }
    return (
      this.config.defaultLinuxContainerImage?.trim() ||
      'debian:bookworm-slim'
    );
  }

  async spawn(
    tenantId: string,
    spec: MachineSpec,
    hooks?: SpawnHooks,
  ): Promise<MachineHandle> {
    if (!tenantId || tenantId.trim().length === 0) {
      throw new Error('tenantId is required to spawn an EC2 machine');
    }

    // Enforce L0 realtime budget gate BEFORE launching compute
    await this.config.budgetGate.assertCanSpawn(tenantId, spec);

    const amiId = this.resolveAmiId(spec);
    const instanceType = selectAwsInstanceType(spec);
    const isWindowsStateful =
      spec.os === 'windows' || spec.display === 'virtual-gui';
    const resolvedRootDiskGb = resolveWindowsRootDiskGb(
      spec,
      this.windowsRootVolumeGb,
    );
    const resolvedDataDisk = resolveDataDiskConfig(spec);
    const effectivePricing =
      spec.pricing ?? (isWindowsStateful ? 'on-demand' : 'spot');
    const sidecarPort = this.config.sidecarPort ?? 9443;

    const sidecarAuthToken = crypto.randomBytes(32).toString('hex');
    const desktopUser = spec.os === 'windows' ? 'Administrator' : undefined;
    const desktopPassword =
      spec.os === 'windows' ? generateWindowsDesktopPassword() : undefined;

    const userDataBase64 =
      spec.userDataBase64 ??
      (spec.os === 'windows' && desktopPassword
        ? buildWindowsUserDataBase64({
            sidecarAuthToken,
            desktopPassword,
            sidecarPort,
            tenantId,
            workerId: spec.workerId,
            rootDiskGb: resolvedRootDiskGb,
            dataDiskGb: resolvedDataDisk?.sizeGb,
            sidecarDownloadUrl: this.config.windowsSidecarDownloadUrl,
            cliDownloadUrl: this.config.windowsCliDownloadUrl,
          })
        : spec.os === 'linux'
          ? buildLinuxUserDataBase64({
              imageId: this.resolveLinuxContainerImage(spec),
              sidecarAuthToken,
              sidecarPort,
              region: this.config.region,
              tenantId,
              workerId: spec.workerId,
            })
          : undefined);

    const tags = [
      { Key: 'Project', Value: 'exorig' },
      { Key: 'TenantId', Value: tenantId },
      { Key: 'Role', Value: 'exorig-worker' },
      { Key: 'ManagedBy', Value: 'exorig-l3' },
      { Key: 'ComputeClass', Value: spec.compute },
      { Key: 'DisplayMode', Value: spec.display },
      { Key: 'OsType', Value: spec.os },
      { Key: 'TtlIdleMinutes', Value: String(spec.ttlIdleMinutes) },
      { Key: 'TtlMaxMinutes', Value: String(spec.ttlMaxMinutes) },
      ...(spec.workerId ? [{ Key: 'WorkerId', Value: spec.workerId }] : []),
    ];

    const candidateSubnets: Array<string | undefined> = [];
    const seenSubnets = new Set<string>();
    for (const rawSub of [
      spec.subnetId,
      ...(this.config.defaultSubnetIds ?? []),
      this.config.defaultSubnetId,
    ]) {
      const s = rawSub?.trim();
      if (s && !seenSubnets.has(s)) {
        seenSubnets.add(s);
        candidateSubnets.push(s);
      }
    }
    if (candidateSubnets.length === 0) {
      candidateSubnets.push(undefined);
    }

    const securityGroupIds =
      spec.securityGroupIds ?? this.config.defaultSecurityGroupIds;
    const profileArn =
      spec.iamInstanceProfileArn ?? this.config.defaultIamInstanceProfileArn;

    const baseInput: RunInstancesCommandInput = {
      ImageId: amiId,
      InstanceType: instanceType,
      MinCount: 1,
      MaxCount: 1,
      MetadataOptions: {
        HttpEndpoint: 'enabled',
        HttpTokens: 'required',
        HttpPutResponseHopLimit: 2,
      },
      SubnetId: candidateSubnets[0],
      SecurityGroupIds: securityGroupIds,
      IamInstanceProfile: profileArn ? { Arn: profileArn } : undefined,
      UserData: userDataBase64,
      ...(isWindowsStateful
        ? {
            BlockDeviceMappings: [
              {
                DeviceName: '/dev/sda1',
                Ebs: {
                  VolumeSize: resolvedRootDiskGb,
                  VolumeType: 'gp3',
                  DeleteOnTermination: true,
                },
              },
              ...(resolvedDataDisk
                ? [
                    {
                      DeviceName: '/dev/xvdb',
                      Ebs: {
                        VolumeSize: resolvedDataDisk.sizeGb,
                        VolumeType: resolvedDataDisk.volumeType,
                        DeleteOnTermination: true,
                      },
                    },
                  ]
                : []),
            ],
          }
        : {}),
      TagSpecifications: [
        { ResourceType: 'instance', Tags: tags },
        { ResourceType: 'volume', Tags: tags },
      ],
    };

    const runAcrossSubnets = async (
      pricing: 'spot' | 'on-demand',
    ): Promise<{
      output: { Instances?: Array<{ InstanceId?: string; PrivateIpAddress?: string; Placement?: { AvailabilityZone?: string } }> };
      azFailoverUsed: boolean;
    }> => {
      let lastErr: unknown;
      for (let i = 0; i < candidateSubnets.length; i += 1) {
        const sub = candidateSubnets[i];
        const attemptInput: RunInstancesCommandInput = {
          ...baseInput,
          SubnetId: sub,
          InstanceMarketOptions:
            pricing === 'spot'
              ? {
                  MarketType: 'spot',
                  SpotOptions: {
                    SpotInstanceType: 'one-time',
                    InstanceInterruptionBehavior: 'terminate',
                  },
                }
              : undefined,
        };
        try {
          const out = await this.ec2.send(new RunInstancesCommand(attemptInput));
          return { output: out, azFailoverUsed: i > 0 };
        } catch (err) {
          lastErr = err;
          if (i < candidateSubnets.length - 1 && isAzCapacityError(err)) {
            const errMsg = err instanceof Error ? err.message : String(err);
            console.warn(
              `[aws-ec2-provider] ${pricing} ${instanceType} unavailable in subnet ${sub ?? '(default)'} (${errMsg}); retrying next AZ subnet ${candidateSubnets[i + 1]}...`,
            );
            continue;
          }
          throw err;
        }
      }
      throw lastErr;
    };

    let actualPricing = effectivePricing;
    let spotFallbackUsed = false;
    let azFailoverUsed = false;
    let output;
    try {
      const attempt = await runAcrossSubnets(effectivePricing);
      output = attempt.output;
      azFailoverUsed = attempt.azFailoverUsed;
    } catch (err) {
      if (effectivePricing === 'spot' && isSpotCapacityError(err)) {
        // Automatic Spot -> On-Demand fallback across all AZ subnets when Spot capacity is unavailable across every AZ
        actualPricing = 'on-demand';
        spotFallbackUsed = true;
        const fallbackAttempt = await runAcrossSubnets('on-demand');
        output = fallbackAttempt.output;
        azFailoverUsed = fallbackAttempt.azFailoverUsed;
      } else {
        throw err;
      }
    }
    const instance = output.Instances?.[0];
    if (!instance?.InstanceId) {
      throw new Error('EC2 RunInstances did not return an InstanceId');
    }

    let privateIp = instance.PrivateIpAddress;
    const initialHttpUrl = privateIp
      ? `http://${privateIp}:${sidecarPort}`
      : undefined;
    const initialWsUrl = privateIp
      ? `ws://${privateIp}:${sidecarPort}/acp`
      : undefined;

    const resolvedRoutingReason = spotFallbackUsed
      ? azFailoverUsed
        ? 'aws_ec2_spot_fallback_on_demand_az_failover'
        : 'aws_ec2_spot_fallback_on_demand'
      : azFailoverUsed
        ? 'aws_ec2_az_failover'
        : 'explicit_aws_ec2';

    // Persist machineId, sidecar token, and desktop credentials IMMEDIATELY after RunInstances
    // (before multi-minute IP/healthz polling) so a Hub restart never orphans this EC2 instance.
    if (hooks?.onAllocated) {
      await hooks.onAllocated({
        machineId: instance.InstanceId,
        actualProvider: 'aws-ec2',
        ...(spotFallbackUsed || azFailoverUsed ? { routingReason: resolvedRoutingReason } : {}),
        privateIp,
        sidecarHttpUrl: initialHttpUrl,
        sidecarWsUrl: initialWsUrl,
        sidecarAuthToken,
        desktopUser,
        desktopPassword,
      });
    }

    if (!privateIp) {
      privateIp = await this.waitForPrivateIp(
        instance.InstanceId,
        this.spawnHealthzTimeoutMs,
      );
      if (privateIp && hooks?.onAllocated) {
        await hooks.onAllocated({
          machineId: instance.InstanceId,
          actualProvider: 'aws-ec2',
          privateIp,
          sidecarHttpUrl: `http://${privateIp}:${sidecarPort}`,
          sidecarWsUrl: `ws://${privateIp}:${sidecarPort}/acp`,
          sidecarAuthToken,
          desktopUser,
          desktopPassword,
        });
      }
    }

    const sidecarHttpUrl = privateIp
      ? `http://${privateIp}:${sidecarPort}`
      : undefined;
    const sidecarWsUrl = privateIp
      ? `ws://${privateIp}:${sidecarPort}/acp`
      : undefined;

    if (this.waitForSidecarHealth && sidecarHttpUrl) {
      await this.waitForHealthz(sidecarHttpUrl, this.spawnHealthzTimeoutMs);
    }

    const handle: MachineHandle = {
      machineId: instance.InstanceId,
      tenantId,
      spec: {
        ...spec,
        pricing: actualPricing,
        imageId: amiId,
        ...(isWindowsStateful ? { rootDiskGb: resolvedRootDiskGb } : {}),
        ...(resolvedDataDisk
          ? {
              dataDiskGb: resolvedDataDisk.sizeGb,
              dataDiskType: resolvedDataDisk.volumeType,
            }
          : {}),
      },
      status: 'running',
      actualProvider: 'aws-ec2',
      actual_provider: 'aws-ec2',
      routingReason: resolvedRoutingReason,
      routing_reason: resolvedRoutingReason,
      privateIp,
      sidecarHttpUrl,
      sidecarWsUrl,
      sidecarAuthToken,
      desktopUser,
      desktopPassword,
      createdAt: new Date().toISOString(),
    };
    this.handles.set(handle.machineId, handle);
    return { ...handle };
  }

  async exec(
    machineId: string,
    cmd: string,
    options: ExecOptions = { session: 'shell' },
  ): Promise<ExecResult> {
    const handle = this.handles.get(machineId);
    const isWindows = handle?.spec.os === 'windows';
    const documentName = isWindows
      ? 'AWS-RunPowerShellScript'
      : 'AWS-RunShellScript';

    const wrappedCmd =
      options.session === 'gui'
        ? isWindows
          ? `exorig-sidecar gui-exec --command ${JSON.stringify(cmd)}`
          : `DISPLAY=:0 exorig-sidecar gui-exec --command ${JSON.stringify(cmd)}`
        : cmd;

    const sendOut = await this.ssm.send(
      new SendCommandCommand({
        InstanceIds: [machineId],
        DocumentName: documentName,
        Parameters: {
          commands: [wrappedCmd],
          ...(options.workingDirectory
            ? { workingDirectory: [options.workingDirectory] }
            : {}),
        },
        TimeoutSeconds: options.timeoutSeconds ?? 300,
      }),
    );

    const commandId = sendOut.Command?.CommandId;
    if (!commandId) {
      throw new Error('SSM SendCommand did not return a CommandId');
    }

    const pollInterval = this.config.ssmPollIntervalMs ?? 250;
    const maxAttempts = this.config.ssmPollMaxAttempts ?? 20;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const inv = await this.ssm.send(
        new GetCommandInvocationCommand({
          CommandId: commandId,
          InstanceId: machineId,
        }),
      );

      const status = inv.Status;
      if (
        status === 'Success' ||
        status === 'Failed' ||
        status === 'Cancelled' ||
        status === 'TimedOut'
      ) {
        return {
          exitCode: inv.ResponseCode ?? (status === 'Success' ? 0 : 1),
          stdout: inv.StandardOutputContent ?? '',
          stderr: inv.StandardErrorContent ?? '',
          commandId,
        };
      }

      if (pollInterval > 0) {
        await new Promise((r) => setTimeout(r, pollInterval));
      }
    }

    throw new Error(
      `Timed out waiting for SSM command ${commandId} on instance ${machineId}`,
    );
  }

  async screenshot(machineId: string): Promise<Buffer> {
    const res = await this.exec(
      machineId,
      'exorig-sidecar screenshot --format base64',
      { session: 'gui', timeoutSeconds: 30 },
    );
    if (res.exitCode !== 0) {
      throw new Error(`Screenshot command failed on ${machineId}: ${res.stderr}`);
    }
    return Buffer.from(res.stdout.trim(), 'base64');
  }

  async recordScreen(machineId: string, seconds: number): Promise<string> {
    const bucket = this.config.artifactsBucket ?? 'exorig-artifacts';
    const key = `recordings/${machineId}/${Date.now()}.mp4`;
    const targetUri = `s3://${bucket}/${key}`;
    const res = await this.exec(
      machineId,
      `exorig-sidecar record-screen --seconds ${Math.max(1, Math.floor(seconds))} --output ${targetUri}`,
      { session: 'gui', timeoutSeconds: Math.max(60, seconds + 30) },
    );
    if (res.exitCode !== 0) {
      throw new Error(`recordScreen failed on ${machineId}: ${res.stderr}`);
    }
    return res.stdout.trim() || targetUri;
  }

  async getDisplayStreamUrl(
    machineId: string,
    options: DisplayStreamOptions = { ttlMinutes: 30 },
  ): Promise<DisplayStreamTicket> {
    const gateway =
      this.config.dcvGatewayBaseUrl ?? 'https://dcv.exorig.internal';
    const expiresAt = new Date(
      Date.now() + options.ttlMinutes * 60_000,
    ).toISOString();
    const bitrateParam = options.maxBitrateKbps
      ? `&maxBitrateKbps=${options.maxBitrateKbps}`
      : '';
    return {
      machineId,
      url: `${gateway}/session/${encodeURIComponent(machineId)}?ttl=${options.ttlMinutes}${bitrateParam}`,
      expiresAt,
      protocol: 'nice-dcv',
    };
  }

  async stop(machineId: string): Promise<void> {
    const handle = this.handles.get(machineId);
    try {
      await this.ec2.send(new StopInstancesCommand({ InstanceIds: [machineId] }));
      if (handle) {
        handle.status = 'stopped';
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (
        msg.includes('Spot Instance') ||
        msg.includes('one-time Spot') ||
        msg.includes('cannot be stopped') ||
        msg.includes('UnsupportedOperation')
      ) {
        // One-time Spot instances cannot be stopped via StopInstances on AWS EC2;
        // terminate cleanly instead (snapshot was already captured before stop).
        await this.destroy(machineId);
        return;
      }
      throw err;
    }
  }

  async start(machineId: string): Promise<MachineHandle> {
    await this.ec2.send(new StartInstancesCommand({ InstanceIds: [machineId] }));
    const existing = this.handles.get(machineId);
    const sidecarPort = this.config.sidecarPort ?? 9443;

    const { privateIp, imageId } = await this.waitForRunningInstance(
      machineId,
      this.startHealthzTimeoutMs,
      existing?.privateIp,
    );

    const sidecarHttpUrl = privateIp
      ? `http://${privateIp}:${sidecarPort}`
      : existing?.sidecarHttpUrl;
    const sidecarWsUrl = privateIp
      ? `ws://${privateIp}:${sidecarPort}/acp`
      : existing?.sidecarWsUrl;

    if (this.waitForSidecarHealth && sidecarHttpUrl) {
      await this.waitForHealthz(sidecarHttpUrl, this.startHealthzTimeoutMs);
    }

    // Best-effort one-time upgrade for pre-existing persistent Windows instances so they also
    // get passwordless Hub-proxied DCV, AutoAdminLogon, CLAUDE_CODE_GIT_BASH_PATH, and latest sidecar/CLI.
    if (
      this.config.autoUpgradeWindowsDesktopOnStart &&
      existing?.spec.os === 'windows' &&
      existing.desktopPassword
    ) {
      const upgradeScript = buildWindowsPasswordlessUpgradeScript({
        desktopPassword: existing.desktopPassword,
        sidecarDownloadUrl: this.config.windowsSidecarDownloadUrl,
        cliDownloadUrl: this.config.windowsCliDownloadUrl,
      });
      void this.ssm
        .send(
          new SendCommandCommand({
            InstanceIds: [machineId],
            DocumentName: 'AWS-RunPowerShellScript',
            Parameters: { commands: upgradeScript.split('\r\n') },
            TimeoutSeconds: 180,
          }),
        )
        .catch(() => undefined);
    }

    const updated: MachineHandle = {
      machineId,
      tenantId: existing?.tenantId ?? 'unknown',
      spec: existing?.spec ?? {
        os: 'windows',
        compute: 'gpu-l4',
        display: 'virtual-gui',
        scratchNvme: false,
        pricing: 'on-demand',
        imageId: imageId ?? '',
        ttlIdleMinutes: 20,
        ttlMaxMinutes: 240,
      },
      status: 'running',
      actualProvider: 'aws-ec2',
      actual_provider: 'aws-ec2',
      privateIp,
      sidecarHttpUrl,
      sidecarWsUrl,
      sidecarAuthToken: existing?.sidecarAuthToken,
      desktopUser: existing?.desktopUser,
      desktopPassword: existing?.desktopPassword,
      createdAt: existing?.createdAt ?? new Date().toISOString(),
    };
    this.handles.set(machineId, updated);
    return { ...updated };
  }

  async waitUntilReady(
    machineId: string,
    options?: WaitUntilReadyOptions,
  ): Promise<MachineHandle> {
    const existing = this.handles.get(machineId);
    const sidecarPort = this.config.sidecarPort ?? 9443;

    const { privateIp, imageId } = await this.waitForRunningInstance(
      machineId,
      this.spawnHealthzTimeoutMs,
      options?.privateIp ?? existing?.privateIp,
    );

    const sidecarHttpUrl = privateIp
      ? `http://${privateIp}:${sidecarPort}`
      : (options?.sidecarHttpUrl ?? existing?.sidecarHttpUrl);
    const sidecarWsUrl = sidecarHttpUrl
      ? `${sidecarHttpUrl.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://')}/acp`
      : existing?.sidecarWsUrl;

    if (this.waitForSidecarHealth && sidecarHttpUrl) {
      await this.waitForHealthz(sidecarHttpUrl, this.spawnHealthzTimeoutMs);
    }

    const handle: MachineHandle = {
      machineId,
      tenantId: options?.tenantId ?? existing?.tenantId ?? 'unknown',
      spec: options?.spec ??
        existing?.spec ?? {
          os: 'windows',
          compute: 'gpu-l4',
          display: 'virtual-gui',
          scratchNvme: false,
          pricing: 'on-demand',
          imageId: imageId ?? '',
          ttlIdleMinutes: 20,
          ttlMaxMinutes: 240,
        },
      status: 'running',
      actualProvider: 'aws-ec2',
      actual_provider: 'aws-ec2',
      privateIp,
      sidecarHttpUrl,
      sidecarWsUrl,
      sidecarAuthToken: options?.sidecarAuthToken ?? existing?.sidecarAuthToken,
      desktopUser: options?.desktopUser ?? existing?.desktopUser,
      desktopPassword: options?.desktopPassword ?? existing?.desktopPassword,
      createdAt: existing?.createdAt ?? new Date().toISOString(),
    };
    this.handles.set(machineId, handle);
    return { ...handle };
  }

  async destroy(machineId: string): Promise<DestroyResult> {
    const capturedVolumeIds = new Set<string>();
    let instanceAlreadyMissing = false;

    const isAwsNotFound = (
      err: unknown,
      expectedCode: 'InvalidInstanceID.NotFound' | 'InvalidVolume.NotFound',
    ): boolean => {
      if (!err || typeof err !== 'object') {
        return String(err).includes(expectedCode);
      }
      const rec = err as { name?: string; code?: string; Code?: string; message?: string };
      const msg = rec.message ?? String(err);
      if (
        rec.name === expectedCode ||
        rec.code === expectedCode ||
        rec.Code === expectedCode ||
        msg.includes(expectedCode)
      ) {
        return true;
      }
      if (
        expectedCode === 'InvalidVolume.NotFound' &&
        /The volume ['"].+['"] does not exist/i.test(msg)
      ) {
        return true;
      }
      if (
        expectedCode === 'InvalidInstanceID.NotFound' &&
        /The instance ID ['"].+['"] does not exist/i.test(msg)
      ) {
        return true;
      }
      return false;
    };

    const collectVolumesFromDescribe = (
      desc: unknown,
    ): { hasReservation: boolean; stateName?: string } => {
      const reservations = (
        desc as {
          Reservations?: Array<{
            Instances?: Array<{
              State?: { Name?: string };
              BlockDeviceMappings?: Array<{ Ebs?: { VolumeId?: string } }>;
            }>;
          }>;
        }
      )?.Reservations;
      if (!Array.isArray(reservations) || reservations.length === 0) {
        return { hasReservation: false };
      }
      const inst = reservations[0]?.Instances?.[0];
      if (!inst) {
        return { hasReservation: false };
      }
      for (const bdm of inst.BlockDeviceMappings ?? []) {
        const vid = bdm.Ebs?.VolumeId?.trim();
        if (vid) capturedVolumeIds.add(vid);
      }
      return { hasReservation: true, stateName: inst.State?.Name };
    };

    // 1. Inspect instance BEFORE termination to capture attached EBS volume IDs
    try {
      const preDesc = await this.ec2.send(
        new DescribeInstancesCommand({ InstanceIds: [machineId] }),
      );
      collectVolumesFromDescribe(preDesc);
    } catch (err) {
      if (isAwsNotFound(err, 'InvalidInstanceID.NotFound')) {
        instanceAlreadyMissing = true;
      } else {
        throw err;
      }
    }

    // 2. Issue TerminateInstancesCommand (works whether running, stopping, or already stopped!)
    if (!instanceAlreadyMissing) {
      try {
        await this.ec2.send(
          new TerminateInstancesCommand({ InstanceIds: [machineId] }),
        );
      } catch (err) {
        if (isAwsNotFound(err, 'InvalidInstanceID.NotFound')) {
          instanceAlreadyMissing = true;
        } else {
          throw err;
        }
      }
    }

    let finalInstanceState = instanceAlreadyMissing ? 'terminated' : undefined;
    const deletedVolumeIds = new Set<string>();

    // 3. Verify EC2 terminated state + EBS volume deletion
    if (this.waitForTerminate && !instanceAlreadyMissing) {
      const deadline = Date.now() + Math.max(0, this.terminateTimeoutMs);
      while (true) {
        let stateName: string | undefined;
        let hasReservation = false;
        try {
          const desc = await this.ec2.send(
            new DescribeInstancesCommand({ InstanceIds: [machineId] }),
          );
          const info = collectVolumesFromDescribe(desc);
          hasReservation = info.hasReservation;
          stateName = info.stateName;
        } catch (err) {
          if (isAwsNotFound(err, 'InvalidInstanceID.NotFound')) {
            finalInstanceState = 'terminated';
            break;
          }
          throw err;
        }

        // Empty DescribeInstances response (mock or instance already purged) -> treat as terminated
        if (!hasReservation) {
          finalInstanceState = 'terminated';
          break;
        }
        finalInstanceState = stateName;
        if (stateName === 'terminated') {
          break;
        }
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          throw new Error(
            `EC2 instance ${machineId} did not reach terminated state within ${this.terminateTimeoutMs}ms (last state: ${stateName ?? 'unknown'})`,
          );
        }
        const sleepMs = Math.min(remainingMs, Math.max(0, this.describePollIntervalMs));
        if (sleepMs > 0) {
          await new Promise((r) => setTimeout(r, sleepMs));
        }
      }

      // 4. Verify all captured EBS volumes are deleting/deleted/gone; actively delete any orphaned 'available' volume!
      let remainingVolumes = Array.from(capturedVolumeIds);
      if (remainingVolumes.length > 0) {
        const volDeadline = Date.now() + Math.max(0, this.terminateTimeoutMs);
        while (remainingVolumes.length > 0) {
          const volumes: Array<{ VolumeId?: string; State?: string }> = [];
          try {
            const vDesc = (await this.ec2.send(
              new DescribeVolumesCommand({ VolumeIds: remainingVolumes }),
            )) as { Volumes?: Array<{ VolumeId?: string; State?: string }> };
            if (Array.isArray(vDesc?.Volumes)) {
              volumes.push(...vDesc.Volumes);
            }
          } catch (err) {
            if (isAwsNotFound(err, 'InvalidVolume.NotFound')) {
              if (remainingVolumes.length === 1) {
                break;
              }
              // When checking multiple volumes and one already disappeared, inspect each individually
              // so no surviving volume is missed.
              for (const vid of remainingVolumes) {
                try {
                  const single = (await this.ec2.send(
                    new DescribeVolumesCommand({ VolumeIds: [vid] }),
                  )) as { Volumes?: Array<{ VolumeId?: string; State?: string }> };
                  if (Array.isArray(single?.Volumes)) {
                    volumes.push(...single.Volumes);
                  }
                } catch (singleErr) {
                  if (!isAwsNotFound(singleErr, 'InvalidVolume.NotFound')) {
                    throw singleErr;
                  }
                }
              }
            } else {
              throw err;
            }
          }

          if (volumes.length === 0) {
            break;
          }

          const stillActive: string[] = [];
          const stillActiveIds: string[] = [];
          for (const vol of volumes) {
            const vid = vol.VolumeId?.trim();
            if (!vid) continue;
            const st = (vol.State ?? '').toLowerCase();
            if (st === 'deleting' || st === 'deleted') {
              continue;
            }
            if (st === 'available') {
              try {
                await this.ec2.send(new DeleteVolumeCommand({ VolumeId: vid }));
                deletedVolumeIds.add(vid);
              } catch (err) {
                if (!isAwsNotFound(err, 'InvalidVolume.NotFound')) {
                  throw err;
                }
              }
              continue;
            }
            stillActive.push(`${vid}(${st || 'unknown'})`);
            stillActiveIds.push(vid);
          }

          if (stillActive.length === 0) {
            break;
          }
          remainingVolumes = stillActiveIds;

          const remainingMs = volDeadline - Date.now();
          if (remainingMs <= 0) {
            throw new Error(
              `EBS volume cleanup verification failed for ${machineId}: volumes still active (${stillActive.join(', ')})`,
            );
          }
          const sleepMs = Math.min(remainingMs, Math.max(0, this.describePollIntervalMs));
          if (sleepMs > 0) {
            await new Promise((r) => setTimeout(r, sleepMs));
          }
        }
      }
    }

    const handle = this.handles.get(machineId);
    if (handle) {
      handle.status = 'terminated';
    }
    return {
      instanceState: finalInstanceState ?? 'terminated',
      verified: true,
      checkedVolumeIds: Array.from(capturedVolumeIds),
      deletedVolumeIds: Array.from(deletedVolumeIds),
    };
  }

  async status(machineId: string): Promise<MachineHandle['status']> {
    try {
      const desc = await this.ec2.send(
        new DescribeInstancesCommand({ InstanceIds: [machineId] }),
      );
      const stateName =
        desc.Reservations?.[0]?.Instances?.[0]?.State?.Name ?? '';
      if (stateName === 'running' || stateName === 'pending') {
        return 'running';
      }
      if (stateName === 'stopped' || stateName === 'stopping') {
        return 'stopped';
      }
      if (stateName === 'terminated' || stateName === 'shutting-down') {
        return 'terminated';
      }
      return this.handles.get(machineId)?.status ?? 'running';
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('InvalidInstanceID.NotFound')) {
        return 'terminated';
      }
      return this.handles.get(machineId)?.status ?? 'running';
    }
  }

  private async waitForPrivateIp(
    instanceId: string,
    timeoutMs: number,
  ): Promise<string | undefined> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() <= deadline) {
      const desc = await this.ec2.send(
        new DescribeInstancesCommand({ InstanceIds: [instanceId] }),
      );
      const inst = desc.Reservations?.[0]?.Instances?.[0];
      if (inst?.PrivateIpAddress) {
        return inst.PrivateIpAddress;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      if (this.describePollIntervalMs > 0) {
        await new Promise((r) =>
          setTimeout(r, Math.min(this.describePollIntervalMs, remaining)),
        );
      } else {
        break;
      }
    }
    return undefined;
  }

  private async waitForRunningInstance(
    instanceId: string,
    timeoutMs: number,
    fallbackIp?: string,
  ): Promise<{ privateIp?: string; imageId?: string }> {
    const deadline = Date.now() + timeoutMs;
    let lastIp = fallbackIp;
    let lastImageId: string | undefined;

    while (Date.now() <= deadline) {
      const desc = await this.ec2.send(
        new DescribeInstancesCommand({ InstanceIds: [instanceId] }),
      );
      const inst = desc.Reservations?.[0]?.Instances?.[0];
      if (inst?.ImageId) lastImageId = inst.ImageId;
      if (inst?.PrivateIpAddress) lastIp = inst.PrivateIpAddress;

      const stateName = inst?.State?.Name;
      if (
        stateName === 'terminated' ||
        stateName === 'shutting-down' ||
        stateName === 'stopped' ||
        stateName === 'stopping'
      ) {
        throw new Error(
          `EC2 instance "${instanceId}" is in non-running state "${stateName}"`,
        );
      }
      if ((!stateName || stateName === 'running') && lastIp) {
        return { privateIp: lastIp, imageId: lastImageId };
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      if (this.describePollIntervalMs > 0) {
        await new Promise((r) =>
          setTimeout(r, Math.min(this.describePollIntervalMs, remaining)),
        );
      } else {
        break;
      }
    }
    return { privateIp: lastIp, imageId: lastImageId };
  }

  private async waitForHealthz(
    sidecarHttpUrl: string,
    timeoutMs: number,
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    const healthUrl = `${sidecarHttpUrl.replace(/\/+$/, '')}/healthz`;
    let delayMs = Math.max(10, this.healthzPollIntervalMs);
    let lastError = 'no response';

    while (Date.now() <= deadline) {
      try {
        const res = await this.fetchFn(healthUrl, {
          method: 'GET',
          signal: AbortSignal.timeout(5_000),
        });
        if (res.status === 200) {
          return;
        }
        lastError = `HTTP ${res.status}`;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await new Promise((r) => setTimeout(r, Math.min(delayMs, remaining)));
      delayMs = Math.min(Math.round(delayMs * 1.3), 5_000);
    }

    throw new Error(
      `Timed out waiting for AWS EC2 sidecar readiness at ${healthUrl} after ${timeoutMs}ms (last: ${lastError})`,
    );
  }
}
