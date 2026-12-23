<#
.SYNOPSIS
    Session 1 smoke check for the ExoRig L4 env-godot-blender-win environment pack.
.DESCRIPTION
    Verifies on a Windows L1 virtual-gui workstation (without macOS WindowServer hacks):
      1. Interactive Windows Session 1 execution (not trapped in Session 0).
      2. GPU + virtual display presence (NVIDIA / NICE DCV virtual display).
      3. Virtual audio render device / Windows Audio availability.
      4. Godot 4.8 CLI + graphical launch and deterministic frame/exit check in Session 1.
      5. Blender 5.2 background execution and glTF/GLB binary export verification.
      6. Python 3.12 (+ numpy) and ffmpeg/ffprobe availability.
.PARAMETER AllowSession0BuildCheck
    Allows Packer WinRM build-time validation (Session 0) to verify binaries, Blender headless export,
    Python/numpy, and ffmpeg while marking Session 1 GUI launch as skipped until first interactive boot.
.PARAMETER OutputJson
    Optional path to write a structured JSON verification report.
#>
[CmdletBinding()]
param(
    [switch]$AllowSession0BuildCheck,
    [string]$OutputJson = ""
)

$ErrorActionPreference = "Stop"

$godotBin   = if ($env:GODOT_BIN)   { $env:GODOT_BIN }   else { "C:\Tools\exorig-pack\godot-4.8\Godot_v4.8-stable_win64_console.exe" }
$blenderBin = if ($env:BLENDER_BIN) { $env:BLENDER_BIN } else { "C:\Tools\exorig-pack\blender-5.2\blender.exe" }
$pythonBin  = if ($env:PYTHON_BIN)  { $env:PYTHON_BIN }  else { "C:\Tools\exorig-pack\python-3.12\python.exe" }
$ffmpegBin  = if ($env:FFMPEG_BIN)  { $env:FFMPEG_BIN }  else { "C:\Tools\exorig-pack\ffmpeg\bin\ffmpeg.exe" }
$ffprobeBin = if ($env:FFPROBE_BIN) { $env:FFPROBE_BIN } else { "C:\Tools\exorig-pack\ffmpeg\bin\ffprobe.exe" }

$scratchBase = if (Test-Path "D:\scratch") { "D:\scratch" } else { $env:TEMP }
$workDir = Join-Path $scratchBase ("verify-pack-" + [Guid]::NewGuid().ToString("N").Substring(0, 8))
New-Item -ItemType Directory -Path $workDir -Force | Out-Null

$report = [ordered]@{
    pack_id    = "env-godot-blender-win"
    timestamp  = (Get-Date).ToUniversalTime().ToString("o")
    hostname   = $env:COMPUTERNAME
    session_id = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
    passed     = $false
    checks     = [ordered]@{}
}

function Add-CheckResult {
    param(
        [string]$Name,
        [string]$Status,
        [string]$Detail
    )
    $report.checks[$Name] = [ordered]@{
        status = $Status
        detail = $Detail
    }
    Write-Host ("[verify-pack] {0,-30} {1,-8} {2}" -f $Name, $Status.ToUpperInvariant(), $Detail)
}

try {
    # 1. Session 1 check (defeat Windows Session 0 isolation)
    $sessionId = $report.session_id
    if ($sessionId -gt 0) {
        Add-CheckResult -Name "windows_session_1" -Status "passed" -Detail "Running in interactive Session $sessionId (user: $env:USERNAME)"
    } elseif ($AllowSession0BuildCheck) {
        Add-CheckResult -Name "windows_session_1" -Status "skipped" -Detail "Session 0 permitted during Packer WinRM build; re-run via L1 exec(session='gui') after boot."
    } else {
        throw "Process is running in Session 0 (non-interactive). Invoke via L1 exec(..., session='gui') to run in Session 1."
    }

    # 2. Virtual Display & GPU adapter check
    $videoAdapters = @(Get-CimInstance -ClassName Win32_VideoController -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Name) ($($_.CurrentHorizontalResolution)x$($_.CurrentVerticalResolution))" })
    $nvidiaSmi = Get-Command "nvidia-smi" -ErrorAction SilentlyContinue
    $gpuInfo = if ($nvidiaSmi) {
        (& nvidia-smi --query-gpu=name,driver_version --format=csv,noheader 2>$null) -join "; "
    } else {
        ""
    }
    $displayDetail = "adapters=[$($videoAdapters -join ', ')]; nvidia_smi=[$gpuInfo]"
    if ($videoAdapters.Count -eq 0 -and -not $AllowSession0BuildCheck) {
        throw "No Win32_VideoController adapters detected: $displayDetail"
    }
    Add-CheckResult -Name "gpu_and_virtual_display" -Status "passed" -Detail $displayDetail

    # 3. Virtual Audio device / Windows Audio service check
    $audioDevices = @(Get-CimInstance -ClassName Win32_SoundDevice -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Name) [$($_.Status)]" })
    $audioSvc = Get-Service -Name "Audiosrv" -ErrorAction SilentlyContinue
    $audioDetail = "service=$($audioSvc.Status); devices=[$($audioDevices -join ', ')]"
    if (-not $AllowSession0BuildCheck -and ($null -eq $audioSvc -or $audioSvc.Status -ne "Running")) {
        throw "Windows Audio service (Audiosrv) is not running: $audioDetail"
    }
    Add-CheckResult -Name "virtual_audio" -Status "passed" -Detail $audioDetail

    # 4. Verify Python 3.12 + numpy + ffmpeg/ffprobe
    foreach ($binPath in @($godotBin, $blenderBin, $pythonBin, $ffmpegBin, $ffprobeBin)) {
        if (-not (Test-Path $binPath)) {
            throw "Required toolchain binary missing: $binPath"
        }
    }
    $pyOut = (& $pythonBin -c "import sys, numpy; print(f'python={sys.version.split()[0]} numpy={numpy.__version__}')" 2>&1) -join " "
    if ($LASTEXITCODE -ne 0) { throw "Python/numpy check failed: $pyOut" }
    Add-CheckResult -Name "python_3_12_and_numpy" -Status "passed" -Detail $pyOut.Trim()

    $ffOut = (& $ffmpegBin -version 2>&1 | Select-Object -First 1)
    if ($LASTEXITCODE -ne 0) { throw "ffmpeg check failed: $ffOut" }
    $fpOut = (& $ffprobeBin -version 2>&1 | Select-Object -First 1)
    if ($LASTEXITCODE -ne 0) { throw "ffprobe check failed: $fpOut" }
    Add-CheckResult -Name "ffmpeg_and_ffprobe" -Status "passed" -Detail "$ffOut | $fpOut"

    # 5. Godot 4.8 headless + graphical Session 1 launch smoke test
    $godotVer = (& $godotBin --headless --version 2>&1) -join " "
    if ($LASTEXITCODE -ne 0) { throw "Godot --version failed: $godotVer" }
    Add-CheckResult -Name "godot_4_8_cli" -Status "passed" -Detail $godotVer.Trim()

    $godotProj = Join-Path $workDir "godot-smoke"
    New-Item -ItemType Directory -Path $godotProj -Force | Out-Null
    Set-Content -Path (Join-Path $godotProj "project.godot") -Encoding UTF8 -Value @"
config_version=5

[application]
config/name="ExoRigPackSmoke"
"@
    Set-Content -Path (Join-Path $godotProj "smoke.gd") -Encoding UTF8 -Value @"
extends SceneTree

func _initialize() -> void:
	var adapter := RenderingServer.get_video_adapter_name()
	var driver := DisplayServer.get_name()
	print("SMOKE_OK driver=" + driver + " adapter=" + adapter)
	quit(0)
"@

    if ($sessionId -gt 0) {
        $guiLog = Join-Path $workDir "godot-gui.log"
        & $godotBin --path $godotProj --resolution 640x360 --audio-driver Dummy --script res://smoke.gd *> $guiLog
        $guiExit = $LASTEXITCODE
        $guiText = Get-Content -Path $guiLog -Raw
        if ($guiExit -ne 0 -or $guiText -notmatch "SMOKE_OK") {
            throw "Godot graphical Session 1 smoke launch failed (exit=$guiExit): $guiText"
        }
        $matchLine = ($guiText -split "`r?`n" | Where-Object { $_ -match "SMOKE_OK" } | Select-Object -First 1)
        Add-CheckResult -Name "godot_4_8_graphical_launch" -Status "passed" -Detail $matchLine.Trim()
    } else {
        # Packer Session 0 build check: verify script execution in headless mode
        $hlLog = Join-Path $workDir "godot-headless.log"
        & $godotBin --headless --path $godotProj --script res://smoke.gd *> $hlLog
        $hlExit = $LASTEXITCODE
        $hlText = Get-Content -Path $hlLog -Raw
        if ($hlExit -ne 0 -or $hlText -notmatch "SMOKE_OK") {
            throw "Godot headless smoke check failed (exit=$hlExit): $hlText"
        }
        Add-CheckResult -Name "godot_4_8_graphical_launch" -Status "skipped" -Detail "Headless script smoke passed in Session 0; graphical Session 1 check runs post-boot."
    }

    # 6. Blender 5.2 background GLB export smoke test
    $blenderVer = (& $blenderBin --version 2>&1 | Select-Object -First 1)
    if ($LASTEXITCODE -ne 0) { throw "Blender --version failed: $blenderVer" }

    $glbOut = Join-Path $workDir "smoke-cube.glb"
    $blenderScript = Join-Path $workDir "export_smoke.py"
    Set-Content -Path $blenderScript -Encoding UTF8 -Value @"
import bpy
import sys

out_path = sys.argv[-1]
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.mesh.primitive_cube_add(size=1.0)
bpy.ops.export_scene.gltf(filepath=out_path, export_format='GLB')
print('BLENDER_GLB_EXPORT_OK', out_path)
"@

    $blLog = Join-Path $workDir "blender-export.log"
    & $blenderBin --background --factory-startup --python $blenderScript -- $glbOut *> $blLog
    $blExit = $LASTEXITCODE
    if ($blExit -ne 0 -or -not (Test-Path $glbOut)) {
        $blText = Get-Content -Path $blLog -Raw
        throw "Blender background GLB export failed (exit=$blExit): $blText"
    }
    $glbBytes = [System.IO.File]::ReadAllBytes($glbOut)
    if ($glbBytes.Length -lt 12 -or [System.Text.Encoding]::ASCII.GetString($glbBytes, 0, 4) -ne "glTF") {
        throw "Exported GLB failed magic header check (bytes=$($glbBytes.Length))"
    }
    Add-CheckResult -Name "blender_5_2_background_export" -Status "passed" -Detail "$blenderVer | exported smoke-cube.glb ($($glbBytes.Length) bytes, valid glTF header)"

    $report.passed = $true
} finally {
    if ($OutputJson) {
        $outParent = Split-Path -Parent $OutputJson
        if ($outParent -and -not (Test-Path $outParent)) {
            New-Item -ItemType Directory -Path $outParent -Force | Out-Null
        }
        $report | ConvertTo-Json -Depth 6 | Set-Content -Path $OutputJson -Encoding UTF8
    }
    Remove-Item -Path $workDir -Recurse -Force -ErrorAction SilentlyContinue
}

if (-not $report.passed) {
    exit 1
}
Write-Host "[verify-pack] ALL CHECKS PASSED"
exit 0
