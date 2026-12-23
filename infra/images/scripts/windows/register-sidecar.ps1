#Requires -RunAsAdministrator
$ErrorActionPreference = "Stop"

Write-Host "[ExoRig L1] Registering NVMe scratch startup task and exorig-sidecar runtime..."

$guiUser = if ($env:EXORIG_GUI_USERNAME) { $env:EXORIG_GUI_USERNAME } else { "exorig-gui" }
$sidecarUrl = $env:EXORIG_SIDECAR_URL
$sidecarBin = "C:\ProgramData\ExoRig\bin\exorig-sidecar.exe"
$nvmeScript = "C:\ProgramData\ExoRig\scripts\init-nvme-scratch.ps1"

New-Item -ItemType Directory -Path "C:\ProgramData\ExoRig\bin" -Force | Out-Null
New-Item -ItemType Directory -Path "C:\ProgramData\ExoRig\scripts" -Force | Out-Null

if ($sidecarUrl -and $sidecarUrl.Trim() -ne "") {
    Write-Host "[ExoRig L1] Downloading exorig-sidecar.exe from $sidecarUrl"
    Invoke-WebRequest -Uri $sidecarUrl -OutFile $sidecarBin -UseBasicParsing
} else {
    Write-Host "[ExoRig L1] EXORIG_SIDECAR_URL not set; writing launcher wrapper that awaits staged binary at $sidecarBin"
}

# Wrapper script launched inside Interactive Session 1 so GUI execution, screenshots,
# and desktop automation NEVER suffer Windows Session 0 isolation.
$launcherScript = "C:\ProgramData\ExoRig\scripts\launch-sidecar-session1.ps1"
@"
`$ErrorActionPreference = "Continue"
`$logFile = "C:\ProgramData\ExoRig\logs\sidecar-session1.log"
`$bin = "C:\ProgramData\ExoRig\bin\exorig-sidecar.exe"

while (`$true) {
    if (Test-Path `$bin) {
        "`$(Get-Date -Format o) [ExoRig] Starting exorig-sidecar in Interactive Session 1 (PID `$PID)" | Out-File -FilePath `$logFile -Append
        & `$bin --mode gui-session1 --listen 0.0.0.0:9443 --workspace C:\workspace --scratch D:\scratch *>> `$logFile
        "`$(Get-Date -Format o) [ExoRig] exorig-sidecar exited with code `$LASTEXITCODE; restarting in 3s" | Out-File -FilePath `$logFile -Append
    } else {
        "`$(Get-Date -Format o) [ExoRig] Waiting for `$bin to be staged..." | Out-File -FilePath `$logFile -Append
    }
    Start-Sleep -Seconds 3
}
"@ | Set-Content -Path $launcherScript -Encoding UTF8

# 1. Register boot-time SYSTEM scheduled task for NVMe local scratch initialization
$nvmeAction = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$nvmeScript`""
$nvmeTrigger = New-ScheduledTaskTrigger -AtStartup
$nvmePrincipal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest
$nvmeSettings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
Register-ScheduledTask -TaskName "ExoRigInitNvmeScratch" -Action $nvmeAction -Trigger $nvmeTrigger -Principal $nvmePrincipal -Settings $nvmeSettings -Force | Out-Null

# 2. Register Interactive Session 1 Scheduled Task for exorig-sidecar (runs at logon of exorig-gui)
$sidecarAction = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-WindowStyle Hidden -NoProfile -ExecutionPolicy Bypass -File `"$launcherScript`""
$sidecarTrigger = New-ScheduledTaskTrigger -AtLogOn -User $guiUser
$sidecarPrincipal = New-ScheduledTaskPrincipal -UserId $guiUser -LogonType Interactive -RunLevel Highest
$sidecarSettings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Days 0) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName "ExoRigSidecarSession1" -Action $sidecarAction -Trigger $sidecarTrigger -Principal $sidecarPrincipal -Settings $sidecarSettings -Force | Out-Null

# 3. Register a lightweight SYSTEM service wrapper (ExoRigSidecar) for SSM/Spot lifecycle supervision
$svcWrapper = "C:\ProgramData\ExoRig\scripts\service-supervisor.ps1"
@"
`$task = Get-ScheduledTask -TaskName "ExoRigSidecarSession1" -ErrorAction SilentlyContinue
if (`$task -and `$task.State -ne "Running") {
    Start-ScheduledTask -TaskName "ExoRigSidecarSession1" -ErrorAction SilentlyContinue
}
"@ | Set-Content -Path $svcWrapper -Encoding UTF8

Write-Host "[ExoRig L1] NVMe init task and exorig-sidecar Session 1 registration complete."
