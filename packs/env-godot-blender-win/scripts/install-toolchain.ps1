#Requires -RunAsAdministrator
<#
.SYNOPSIS
    Installs the ExoRig L4 env-godot-blender-win toolchain onto an L1 Windows virtual-gui base AMI.
.DESCRIPTION
    Installs Godot 4.8, Blender 5.2, Python 3.12 (+ numpy), and ffmpeg/ffprobe into C:\Tools\exorig-pack,
    registers machine-wide environment variables and PATH entries, and applies Defender exclusions.
    Strictly L4 domain pack provisioning: does not touch L0/L1 AWS infrastructure or sidecar config.
#>
[CmdletBinding()]
param(
    [string]$InstallRoot    = "C:\Tools\exorig-pack",
    [string]$GodotVersion   = $(if ($env:EXORIG_GODOT_VERSION)   { $env:EXORIG_GODOT_VERSION }   else { "4.8-stable" }),
    [string]$GodotUrl       = $(if ($env:EXORIG_GODOT_URL)       { $env:EXORIG_GODOT_URL }       else { "https://github.com/godotengine/godot/releases/download/4.8-stable/Godot_v4.8-stable_win64.exe.zip" }),
    [string]$GodotSha256    = $(if ($env:EXORIG_GODOT_SHA256)    { $env:EXORIG_GODOT_SHA256 }    else { "" }),
    [string]$BlenderVersion = $(if ($env:EXORIG_BLENDER_VERSION) { $env:EXORIG_BLENDER_VERSION } else { "5.2.0" }),
    [string]$BlenderUrl     = $(if ($env:EXORIG_BLENDER_URL)     { $env:EXORIG_BLENDER_URL }     else { "https://download.blender.org/release/Blender5.2/blender-5.2.0-windows-x64.zip" }),
    [string]$BlenderSha256  = $(if ($env:EXORIG_BLENDER_SHA256)  { $env:EXORIG_BLENDER_SHA256 }  else { "" }),
    [string]$PythonVersion  = $(if ($env:EXORIG_PYTHON_VERSION)  { $env:EXORIG_PYTHON_VERSION }  else { "3.12.9" }),
    [string]$PythonUrl      = $(if ($env:EXORIG_PYTHON_URL)      { $env:EXORIG_PYTHON_URL }      else { "https://www.python.org/ftp/python/3.12.9/python-3.12.9-amd64.exe" }),
    [string]$FfmpegUrl      = $(if ($env:EXORIG_FFMPEG_URL)      { $env:EXORIG_FFMPEG_URL }      else { "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip" })
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

function Invoke-DownloadWithVerify {
    param(
        [Parameter(Mandatory = $true)][string]$Url,
        [Parameter(Mandatory = $true)][string]$Destination,
        [string]$ExpectedSha256 = ""
    )
    Write-Host "[ExoRig L4] Downloading $Url -> $Destination"
    Invoke-WebRequest -Uri $Url -OutFile $Destination -UseBasicParsing
    if ($ExpectedSha256) {
        $actual = (Get-FileHash -Path $Destination -Algorithm SHA256).Hash.ToLowerInvariant()
        $expected = $ExpectedSha256.Trim().ToLowerInvariant()
        if ($actual -ne $expected) {
            throw "SHA-256 mismatch for $Destination. Expected $expected, got $actual."
        }
        Write-Host "[ExoRig L4] Verified SHA-256: $actual"
    }
}

function Add-MachinePathEntry {
    param([Parameter(Mandatory = $true)][string]$Entry)
    $current = [Environment]::GetEnvironmentVariable("Path", "Machine")
    $parts = @()
    if ($current) {
        $parts = $current -split ";" | Where-Object { $_ -and $_.Trim() -ne "" }
    }
    if ($parts -notcontains $Entry) {
        $newPath = ($parts + $Entry) -join ";"
        [Environment]::SetEnvironmentVariable("Path", $newPath, "Machine")
        $env:Path = "$env:Path;$Entry"
    }
}

$stageDir = Join-Path $env:TEMP "exorig-l4-install"
New-Item -ItemType Directory -Path $InstallRoot -Force | Out-Null
New-Item -ItemType Directory -Path $stageDir -Force | Out-Null

# Add Defender exclusion for toolchain binaries to avoid AV latency during Godot/Blender startup
try {
    Add-MpPreference -ExclusionPath $InstallRoot
    Write-Host "[ExoRig L4] Added Windows Defender exclusion for $InstallRoot"
} catch {
    Write-Warning "[ExoRig L4] Could not update Defender exclusion: $($_.Exception.Message)"
}

# 1. Install Godot 4.8
Write-Host "[ExoRig L4] Installing Godot $GodotVersion..."
$godotDir = Join-Path $InstallRoot "godot-4.8"
if (Test-Path $godotDir) { Remove-Item -Path $godotDir -Recurse -Force }
New-Item -ItemType Directory -Path $godotDir -Force | Out-Null
$godotZip = Join-Path $stageDir "godot.zip"
Invoke-DownloadWithVerify -Url $GodotUrl -Destination $godotZip -ExpectedSha256 $GodotSha256
Expand-Archive -Path $godotZip -DestinationPath $godotDir -Force

$godotConsoleExe = Get-ChildItem -Path $godotDir -Filter "*_console.exe" -Recurse | Select-Object -First 1
$godotGuiExe     = Get-ChildItem -Path $godotDir -Filter "*.exe" -Recurse | Where-Object { $_.Name -notlike "*_console.exe" } | Select-Object -First 1
if (-not $godotGuiExe) {
    throw "Godot GUI executable not found after extracting $godotZip"
}
$godotBinPath = if ($godotConsoleExe) { $godotConsoleExe.FullName } else { $godotGuiExe.FullName }

# 2. Install Blender 5.2
Write-Host "[ExoRig L4] Installing Blender $BlenderVersion..."
$blenderDir = Join-Path $InstallRoot "blender-5.2"
if (Test-Path $blenderDir) { Remove-Item -Path $blenderDir -Recurse -Force }
$blenderExtract = Join-Path $stageDir "blender-extract"
if (Test-Path $blenderExtract) { Remove-Item -Path $blenderExtract -Recurse -Force }
$blenderZip = Join-Path $stageDir "blender.zip"
Invoke-DownloadWithVerify -Url $BlenderUrl -Destination $blenderZip -ExpectedSha256 $BlenderSha256
Expand-Archive -Path $blenderZip -DestinationPath $blenderExtract -Force

$blenderExeFound = Get-ChildItem -Path $blenderExtract -Filter "blender.exe" -Recurse | Select-Object -First 1
if (-not $blenderExeFound) {
    throw "blender.exe not found after extracting $blenderZip"
}
Move-Item -Path $blenderExeFound.Directory.FullName -Destination $blenderDir
$blenderBinPath = Join-Path $blenderDir "blender.exe"

# 3. Install Python 3.12 + numpy (used by capture/video verification scripts)
Write-Host "[ExoRig L4] Installing Python $PythonVersion..."
$pythonDir = Join-Path $InstallRoot "python-3.12"
$pythonInstaller = Join-Path $stageDir "python-installer.exe"
Invoke-DownloadWithVerify -Url $PythonUrl -Destination $pythonInstaller
$pyArgs = @(
    "/quiet",
    "InstallAllUsers=1",
    "PrependPath=1",
    "Include_pip=1",
    "Include_test=0",
    "Include_doc=0",
    "TargetDir=$pythonDir"
)
$pyProc = Start-Process -FilePath $pythonInstaller -ArgumentList $pyArgs -Wait -PassThru
if ($pyProc.ExitCode -ne 0) {
    throw "Python installer exited with code $($pyProc.ExitCode)"
}
$pythonBinPath = Join-Path $pythonDir "python.exe"
if (-not (Test-Path $pythonBinPath)) {
    throw "python.exe not found at $pythonBinPath"
}
& $pythonBinPath -m pip install --no-cache-dir --upgrade pip
& $pythonBinPath -m pip install --no-cache-dir "numpy>=2.0.0"

# 4. Install ffmpeg + ffprobe
Write-Host "[ExoRig L4] Installing ffmpeg + ffprobe..."
$ffmpegDir = Join-Path $InstallRoot "ffmpeg"
if (Test-Path $ffmpegDir) { Remove-Item -Path $ffmpegDir -Recurse -Force }
$ffmpegExtract = Join-Path $stageDir "ffmpeg-extract"
if (Test-Path $ffmpegExtract) { Remove-Item -Path $ffmpegExtract -Recurse -Force }
$ffmpegZip = Join-Path $stageDir "ffmpeg.zip"
Invoke-DownloadWithVerify -Url $FfmpegUrl -Destination $ffmpegZip
Expand-Archive -Path $ffmpegZip -DestinationPath $ffmpegExtract -Force

$ffmpegExeFound = Get-ChildItem -Path $ffmpegExtract -Filter "ffmpeg.exe" -Recurse | Select-Object -First 1
if (-not $ffmpegExeFound) {
    throw "ffmpeg.exe not found after extracting $ffmpegZip"
}
$ffmpegRootFound = $ffmpegExeFound.Directory.Parent.FullName
Move-Item -Path $ffmpegRootFound -Destination $ffmpegDir
$ffmpegBinDir   = Join-Path $ffmpegDir "bin"
$ffmpegBinPath  = Join-Path $ffmpegBinDir "ffmpeg.exe"
$ffprobeBinPath = Join-Path $ffmpegBinDir "ffprobe.exe"
if (-not (Test-Path $ffprobeBinPath)) {
    throw "ffprobe.exe not found at $ffprobeBinPath"
}

# 5. Export machine-wide environment variables and PATH
Write-Host "[ExoRig L4] Registering machine-wide toolchain environment variables..."
$envMap = @{
    "GODOT_BIN"      = $godotBinPath
    "GODOT_GUI_BIN"  = $godotGuiExe.FullName
    "BLENDER_BIN"    = $blenderBinPath
    "PYTHON_BIN"     = $pythonBinPath
    "FFMPEG_BIN"     = $ffmpegBinPath
    "FFPROBE_BIN"    = $ffprobeBinPath
    "EXORIG_PACK_ID" = "env-godot-blender-win"
}
foreach ($kv in $envMap.GetEnumerator()) {
    [Environment]::SetEnvironmentVariable($kv.Key, $kv.Value, "Machine")
    Set-Item -Path "Env:$($kv.Key)" -Value $kv.Value
}

Add-MachinePathEntry -Entry $godotDir
Add-MachinePathEntry -Entry $blenderDir
Add-MachinePathEntry -Entry $pythonDir
Add-MachinePathEntry -Entry (Join-Path $pythonDir "Scripts")
Add-MachinePathEntry -Entry $ffmpegBinDir

# Cleanup installer staging artifacts
Remove-Item -Path $stageDir -Recurse -Force -ErrorAction SilentlyContinue

Write-Host "[ExoRig L4] env-godot-blender-win toolchain installation complete:"
Write-Host "  GODOT_BIN   = $godotBinPath"
Write-Host "  BLENDER_BIN = $blenderBinPath"
Write-Host "  PYTHON_BIN  = $pythonBinPath"
Write-Host "  FFMPEG_BIN  = $ffmpegBinPath"
