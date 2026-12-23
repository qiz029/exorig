#Requires -RunAsAdministrator
$ErrorActionPreference = "Stop"

Write-Host "[ExoRig L1] Installing AWS NICE DCV Server, Virtual Display, and Virtual Audio..."

$stagingDir = "C:\ProgramData\ExoRig\staging\dcv"
New-Item -ItemType Directory -Path $stagingDir -Force | Out-Null

$dcvMsiUrl = "https://d1uj6qtbmh3dt5.cloudfront.net/nice-dcv-server-x64-Release.msi"
$dcvMsiPath = Join-Path $stagingDir "nice-dcv-server.msi"

Write-Host "[ExoRig L1] Downloading NICE DCV Server from $dcvMsiUrl"
Invoke-WebRequest -Uri $dcvMsiUrl -OutFile $dcvMsiPath -UseBasicParsing

Write-Host "[ExoRig L1] Installing NICE DCV Server (with virtual display & audio drivers)..."
$msiArgs = @(
    "/i", "`"$dcvMsiPath`"",
    "ADDLOCAL=ALL",
    "AUTOMATIC_SESSION_OWNER=exorig-gui",
    "/quiet",
    "/norestart",
    "/l*v", "`"$stagingDir\dcv-install.log`""
)
$proc = Start-Process -FilePath "msiexec.exe" -ArgumentList $msiArgs -Wait -PassThru
if ($proc.ExitCode -ne 0 -and $proc.ExitCode -ne 3010) {
    throw "NICE DCV MSI installation failed with exit code $($proc.ExitCode)"
}

# Configure NICE DCV Registry parameters (Console session, QUIC enabled, egress bitrate cap, external auth hook)
$dcvBaseKey = "HKU:\S-1-5-18\Software\GSettings\com\nicesoftware\dcv"
New-PSDrive -Name HKU -PSProvider Registry -Root HKEY_USERS -ErrorAction SilentlyContinue | Out-Null

$sections = @{
    "connectivity" = @{
        "enable-quic-frontend" = 1
        "web-port"             = 8443
        "quic-port"            = 8443
        "idle-timeout"         = 0
    }
    "display" = @{
        "target-fps"           = 60
        "enable-client-resize" = 1
        "max-head-resolution"  = "(3840, 2160)"
        "web-client-max-head-resolution" = "(2560, 1440)"
    }
    "session-management" = @{
        "create-session"       = 1
        "enable-gl-in-virtual-sessions" = "always-on"
    }
    "session-management\automatic-console-session" = @{
        "owner"                = "exorig-gui"
        "storage-root"         = "C:\workspace"
    }
    "security" = @{
        "authentication"       = "system"
        "administrators"       = @("Administrator", "exorig-gui")
    }
}

foreach ($section in $sections.Keys) {
    $path = Join-Path $dcvBaseKey $section
    if (-not (Test-Path $path)) {
        New-Item -Path $path -Force | Out-Null
    }
    foreach ($name in $sections[$section].Keys) {
        $val = $sections[$section][$name]
        if ($val -is [int]) {
            New-ItemProperty -Path $path -Name $name -Value $val -PropertyType DWord -Force | Out-Null
        } elseif ($val -is [array]) {
            New-ItemProperty -Path $path -Name $name -Value $val -PropertyType MultiString -Force | Out-Null
        } else {
            New-ItemProperty -Path $path -Name $name -Value $val -PropertyType String -Force | Out-Null
        }
    }
}

# Ensure Windows Audio service is set to Automatic so virtual audio sink initializes cleanly on boot
Set-Service -Name "Audiosrv" -StartupType Automatic
Set-Service -Name "AudioEndpointBuilder" -StartupType Automatic
Start-Service -Name "AudioEndpointBuilder" -ErrorAction SilentlyContinue
Start-Service -Name "Audiosrv" -ErrorAction SilentlyContinue

# Ensure NICE DCV Virtual Audio device is enabled
Get-PnpDevice -Class MEDIA -ErrorAction SilentlyContinue |
    Where-Object { $_.FriendlyName -match "DCV|Virtual" -and $_.Status -ne "OK" } |
    ForEach-Object { Enable-PnpDevice -InstanceId $_.InstanceId -Confirm:$false -ErrorAction SilentlyContinue }

# Allow internal VPC DCV traffic on Windows Firewall (Security Group restricts source strictly to DCV Gateway SG)
New-NetFirewallRule -DisplayName "ExoRig NICE DCV TCP 8443" -Direction Inbound -Protocol TCP -LocalPort 8443 -Action Allow -ErrorAction SilentlyContinue | Out-Null
New-NetFirewallRule -DisplayName "ExoRig NICE DCV UDP 8443" -Direction Inbound -Protocol UDP -LocalPort 8443 -Action Allow -ErrorAction SilentlyContinue | Out-Null

Set-Service -Name "dcvserver" -StartupType Automatic
Write-Host "[ExoRig L1] NICE DCV Server + Virtual Display + Virtual Audio configured."
