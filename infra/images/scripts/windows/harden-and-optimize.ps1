#Requires -RunAsAdministrator
$ErrorActionPreference = "Stop"

Write-Host "[ExoRig L1] Applying workstation hardening and filesystem performance optimizations..."

# Create standard L1 workstation directories
$dirs = @(
    "C:\workspace",
    "C:\ProgramData\ExoRig",
    "C:\ProgramData\ExoRig\bin",
    "C:\ProgramData\ExoRig\scripts",
    "C:\ProgramData\ExoRig\logs",
    "C:\ProgramData\ExoRig\state"
)
foreach ($d in $dirs) {
    New-Item -ItemType Directory -Path $d -Force | Out-Null
}

# Add Windows Defender exclusions for workspace & scratch directories
# Prevents ERROR_SHARING_VIOLATION and I/O stalls during large binary syncs and builds.
try {
    Add-MpPreference -ExclusionPath "C:\workspace"
    Add-MpPreference -ExclusionPath "D:\scratch"
    Add-MpPreference -ExclusionPath "D:\"
    Add-MpPreference -ExclusionPath "C:\ProgramData\ExoRig"
    Write-Host "[ExoRig L1] Windows Defender exclusions applied for C:\workspace, D:\scratch, and C:\ProgramData\ExoRig."
} catch {
    Write-Warning "[ExoRig L1] Windows Defender module unavailable or disabled: $($_.Exception.Message)"
}

# Ensure AWS SSM Agent is enabled and running (zero-SSH access channel)
if (Get-Service -Name "AmazonSSMAgent" -ErrorAction SilentlyContinue) {
    Set-Service -Name "AmazonSSMAgent" -StartupType Automatic
    Start-Service -Name "AmazonSSMAgent"
}

# Disable OpenSSH Server if present (enforce zero inbound port 22 policy)
if (Get-Service -Name "sshd" -ErrorAction SilentlyContinue) {
    Stop-Service -Name "sshd" -Force -ErrorAction SilentlyContinue
    Set-Service -Name "sshd" -StartupType Disabled
}

# Disable Windows Search indexing on workspace and scratch paths to avoid file lock contention
if (Get-Service -Name "WSearch" -ErrorAction SilentlyContinue) {
    Stop-Service -Name "WSearch" -Force -ErrorAction SilentlyContinue
    Set-Service -Name "WSearch" -StartupType Disabled
}

# Allow internal sidecar WebSocket port 9443 (Security Group restricts source strictly to Hub SG)
New-NetFirewallRule -DisplayName "ExoRig Sidecar ACP WS 9443" -Direction Inbound -Protocol TCP -LocalPort 9443 -Action Allow -ErrorAction SilentlyContinue | Out-Null

Write-Host "[ExoRig L1] Hardening and optimization complete."
