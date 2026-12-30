<#
.SYNOPSIS
    Runs example-game graphical verification and capture in Windows Session 1 and publishes evidence to L2.
.DESCRIPTION
    Executes on an ExoRig L1 Windows virtual-gui worker built from packs/env-godot-blender-win:
      1. Verifies interactive Session 1 context (no macOS WindowServer hacks needed).
      2. Runs the example-game graphical closing/audio check:
         --audio-driver Dummy --script res://tests/closing.gd -- --fight
      3. Runs Godot Movie Maker capture (via scripts/capture_run.py when bash is available or
         directly via GODOT_BIN + ffmpeg H.264/AAC matching capture_run.py flags).
      4. Extracts keyframe PNG screenshots with ffmpeg and computes SHA-256 digests.
      5. Optionally uploads artifacts to the L2 artifact bucket/prefix and registers a
         SemanticCheckpoint via POST ${EXORIG_L2_GATEWAY_URL}/v1/checkpoints.
#>
[CmdletBinding()]
param(
    [string]$WorkspaceRoot = $(if ($env:EXORIG_WORKSPACE_DIR) { $env:EXORIG_WORKSPACE_DIR } else { "C:\workspace\example-game" }),
    [ValidateSet("tour", "pull", "lesson", "all_lessons", "showcase", "plans")]
    [string]$Mode          = "showcase",
    [string]$Name          = "cp-check",
    [ValidateSet(720, 900, 1080, 1440)]
    [int]$Height           = 1080,
    [ValidateSet(30, 60)]
    [int]$Fps              = 60,
    [ValidateSet(1, 2, 4, 5)]
    [int]$Role             = 1,
    [ValidateSet(1, 2, 3, 4)]
    [int]$Stage            = 1,
    [double]$Seconds       = 0.0,
    [string]$RoomJson      = "",
    [switch]$SkipClosingCheck,
    [string]$L2GatewayUrl  = $(if ($env:EXORIG_L2_GATEWAY_URL) { $env:EXORIG_L2_GATEWAY_URL } else { "" }),
    [string]$TenantId      = $(if ($env:EXORIG_TENANT_ID)      { $env:EXORIG_TENANT_ID }      else { "" }),
    [string]$AuthToken     = $(if ($env:EXORIG_AUTH_TOKEN)     { $env:EXORIG_AUTH_TOKEN }     else { "" }),
    [string]$RepoId        = $(if ($env:EXORIG_REPO_ID)        { $env:EXORIG_REPO_ID }        else { "example-game" }),
    [string]$Branch        = $(if ($env:EXORIG_BRANCH)         { $env:EXORIG_BRANCH }         else { "main" }),
    [string]$Revision      = $(if ($env:EXORIG_REVISION)       { $env:EXORIG_REVISION }       else { "working-tree" }),
    [string]$TaskId        = $(if ($env:EXORIG_TASK_ID)        { $env:EXORIG_TASK_ID }        else { "capture-check" }),
    [string]$WorkerId      = $(if ($env:EXORIG_WORKER_ID)      { $env:EXORIG_WORKER_ID }      else { "qa-capture-worker" }),
    [string]$Intent        = "Graphical closing and capture verification for example-game",
    [string]$ArtifactBucketUri = $(if ($env:EXORIG_ARTIFACT_BUCKET_URI) { $env:EXORIG_ARTIFACT_BUCKET_URI } else { "" }),
    [string]$ArtifactPreviewBaseUrl = $(if ($env:EXORIG_ARTIFACT_PREVIEW_BASE_URL) { $env:EXORIG_ARTIFACT_PREVIEW_BASE_URL } else { "" }),
    [switch]$DryRun
)

$ErrorActionPreference = "Stop"

$godotBin   = if ($env:GODOT_BIN)   { $env:GODOT_BIN }   else { "C:\Tools\exorig-pack\godot-4.8\Godot_v4.8-stable_win64_console.exe" }
$pythonBin  = if ($env:PYTHON_BIN)  { $env:PYTHON_BIN }  else { "C:\Tools\exorig-pack\python-3.12\python.exe" }
$ffmpegBin  = if ($env:FFMPEG_BIN)  { $env:FFMPEG_BIN }  else { "C:\Tools\exorig-pack\ffmpeg\bin\ffmpeg.exe" }
$ffprobeBin = if ($env:FFPROBE_BIN) { $env:FFPROBE_BIN } else { "C:\Tools\exorig-pack\ffmpeg\bin\ffprobe.exe" }

$sessionId = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
if ($sessionId -le 0) {
    throw "run-capture-check.ps1 must run in Windows Session 1 via L1 exec(..., session='gui'). Current SessionId=$sessionId."
}

foreach ($bin in @($godotBin, $pythonBin, $ffmpegBin, $ffprobeBin)) {
    if (-not (Test-Path $bin)) {
        throw "Required pack binary missing: $bin"
    }
}

$gameDir = Join-Path $WorkspaceRoot "game"
if (-not (Test-Path (Join-Path $gameDir "project.godot"))) {
    throw "example-game game/project.godot not found under WorkspaceRoot=$WorkspaceRoot"
}

$scratchBase = if (Test-Path "D:\scratch") { "D:\scratch" } else { Join-Path $WorkspaceRoot "build\scratch" }
$runId       = "{0}-{1}" -f (Get-Date -Format "yyyyMMdd-HHmmss"), $Name
$runDir      = Join-Path $scratchBase ("example-game-capture-" + $runId)
$moviesDir   = Join-Path $WorkspaceRoot "build\movies"
$logsDir     = Join-Path $WorkspaceRoot "build\logs"
$shotsDir    = Join-Path $runDir "screenshots"

foreach ($d in @($runDir, $moviesDir, $logsDir, $shotsDir)) {
    New-Item -ItemType Directory -Path $d -Force | Out-Null
}

# Keep Godot user/cache state isolated inside scratch rather than polluting user profile
$env:APPDATA      = Join-Path $runDir "appdata"
$env:LOCALAPPDATA = Join-Path $runDir "localappdata"
New-Item -ItemType Directory -Path $env:APPDATA, $env:LOCALAPPDATA -Force | Out-Null

# Step 1: Headless import warmup
Write-Host "[example-game-capture] Importing Godot project metadata..."
$importLog = Join-Path $logsDir ("import-" + $runId + ".log")
& $godotBin --headless --path $gameDir --import *> $importLog
if ($LASTEXITCODE -ne 0) {
    throw "Godot --import failed (exit=$LASTEXITCODE). See $importLog"
}

# Step 2: Graphical closing + audio shutdown check (from example-game/AGENTS.md)
$closingStatus = "skipped"
if (-not $SkipClosingCheck) {
    Write-Host "[example-game-capture] Running graphical closing check (res://tests/closing.gd -- --fight)..."
    $closingLog = Join-Path $logsDir ("closing-" + $runId + ".log")
    & $godotBin --path $gameDir --audio-driver Dummy --script res://tests/closing.gd -- --fight *> $closingLog
    if ($LASTEXITCODE -ne 0) {
        throw "Graphical closing check failed (exit=$LASTEXITCODE). See $closingLog"
    }
    $closingText = Get-Content -Path $closingLog -Raw
    if ($closingText -match "SCRIPT ERROR|SHADER ERROR|FAILED:") {
        throw "Graphical closing check emitted script/shader errors. See $closingLog"
    }
    $closingStatus = "passed"
}

# Step 3: Godot Movie Maker capture + H.264/AAC encode (Windows-native parity with scripts/capture_run.py)
$width     = [int]($Height * 16 / 9)
$rawBase   = Join-Path $runDir "run.avi"
$scriptRef = if ($Mode -eq "plans") { "res://tests/plan_reel.gd" } else { "res://tests/reel.gd" }
$reelMode  = if ($Mode -eq "plans") { "pull" } else { $Mode }

$godotArgs = @(
    "--path", $gameDir,
    "--resolution", "${width}x${Height}",
    "--disable-vsync",
    "--fixed-fps", "$Fps",
    "--write-movie", $rawBase,
    "--script", $scriptRef,
    "--",
    "--mode=$reelMode",
    "--role=$Role",
    "--stage=$Stage",
    "--seconds=$Seconds"
)
if ($Mode -eq "showcase") {
    $godotArgs += "--clean"
}
if ($RoomJson) {
    $resolvedRoom = (Resolve-Path $RoomJson).Path
    $godotArgs += "--room=$resolvedRoom"
}

$captureLog = Join-Path $moviesDir ($Name + ".log")
Write-Host "[example-game-capture] Recording mode=$Mode resolution=${width}x${Height}@${Fps}fps..."
& $godotBin @godotArgs *> $captureLog
$captureExit = $LASTEXITCODE
$captureText = Get-Content -Path $captureLog -Raw
if ($captureExit -ne 0 -or $captureText -match "SCRIPT ERROR|SHADER ERROR|FAILED:") {
    throw "Godot Movie Maker capture failed (exit=$captureExit). See $captureLog"
}

$mp4Out = Join-Path $moviesDir ($Name + ".mp4")
$vf     = "scale=${width}:${Height}:out_color_matrix=bt709:out_range=tv:flags=lanczos,format=yuv420p"
Write-Host "[example-game-capture] Encoding BT.709 H.264/AAC MP4 -> $mp4Out"
& $ffmpegBin -nostdin -hide_banner -loglevel error -xerror -y `
    -i $rawBase `
    -c:v libx264 -crf 17 -preset fast -vf $vf `
    -colorspace bt709 -color_trc bt709 -color_primaries bt709 `
    -c:a aac -b:a 224k -movflags +faststart $mp4Out
if ($LASTEXITCODE -ne 0 -or -not (Test-Path $mp4Out)) {
    throw "ffmpeg MP4 encoding failed (exit=$LASTEXITCODE)"
}

# Validate encoded streams with ffprobe
$probeJson = (& $ffprobeBin -v error -show_streams -show_format -of json $mp4Out) -join "`n"
if ($LASTEXITCODE -ne 0) {
    throw "ffprobe validation failed for $mp4Out"
}
$probeObj   = $probeJson | ConvertFrom-Json
$videoTrack = $probeObj.streams | Where-Object { $_.codec_type -eq "video" } | Select-Object -First 1
$audioTrack = $probeObj.streams | Where-Object { $_.codec_type -eq "audio" } | Select-Object -First 1
if (-not $videoTrack -or -not $audioTrack) {
    throw "Captured MP4 is missing required video or audio track: $mp4Out"
}
$durationSec = [double]$probeObj.format.duration

# Step 4: Extract 3 representative keyframe PNG screenshots (start, middle, end) for visual review
$sampleTimestamps = @(
    [math]::Max(0.5, $durationSec * 0.15),
    [math]::Max(1.0, $durationSec * 0.50),
    [math]::Max(1.5, $durationSec * 0.85)
)
$screenshots = @()
for ($i = 0; $i -lt $sampleTimestamps.Count; $i++) {
    $ts      = [math]::Round($sampleTimestamps[$i], 2)
    $shotPng = Join-Path $shotsDir ("{0}-frame-{1:D2}.png" -f $Name, ($i + 1))
    & $ffmpegBin -nostdin -hide_banner -loglevel error -y -ss $ts -i $mp4Out -frames:v 1 $shotPng
    if ($LASTEXITCODE -eq 0 -and (Test-Path $shotPng)) {
        $screenshots += $shotPng
    }
}

$mp4Hash = (Get-FileHash -Path $mp4Out -Algorithm SHA256).Hash.ToLowerInvariant()
$localArtifacts = @($mp4Out) + $screenshots

# Step 5: Publish artifacts to tenant-scoped S3 prefix (if configured) and register L2 SemanticCheckpoint
# L1 Worker IAM ABAC restricts S3 writes strictly to s3://<artifacts-bucket>/${aws:PrincipalTag/TenantId}/*
$uploadedUris    = @()
$previewUrls     = @()
$effectiveTenant = if ($TenantId) { $TenantId } else { "local-dev" }
$artifactPrefix  = "$effectiveTenant/checkpoints/$TaskId/$runId"

if ($ArtifactBucketUri -and -not $DryRun) {
    if (-not $TenantId) {
        throw "TenantId (or EXORIG_TENANT_ID) is required when uploading to ArtifactBucketUri to satisfy L1 ABAC tenant prefix isolation."
    }
    $awsCli = Get-Command "aws" -ErrorAction SilentlyContinue
    if (-not $awsCli) {
        throw "ArtifactBucketUri was specified ($ArtifactBucketUri) but aws CLI is not installed."
    }
    $bucketTrimmed = $ArtifactBucketUri.TrimEnd("/")
    foreach ($file in $localArtifacts) {
        $leaf  = Split-Path -Leaf $file
        $s3Uri = "$bucketTrimmed/$artifactPrefix/$leaf"
        & aws s3 cp $file $s3Uri --only-show-errors
        if ($LASTEXITCODE -ne 0) {
            throw "Failed uploading artifact $file -> $s3Uri"
        }
        $uploadedUris += $s3Uri
        if ($ArtifactPreviewBaseUrl) {
            $previewUrls += ($ArtifactPreviewBaseUrl.TrimEnd("/") + "/$artifactPrefix/$leaf")
        } else {
            $previewUrls += $s3Uri
        }
    }
} else {
    foreach ($file in $localArtifacts) {
        $previewUrls += ("file:///" + ($file -replace "\\", "/"))
    }
}

$summaryText = "example-game capture [$Mode/$Name] passed (${width}x${Height}@${Fps}fps, $([math]::Round($durationSec, 2))s, closing=$closingStatus, sha256=$($mp4Hash.Substring(0, 12)))"

$checkpointPayload = [ordered]@{
    tenant_id    = $effectiveTenant
    repo_id      = $RepoId
    branch       = $Branch
    revision     = $Revision
    task_id      = $TaskId
    agent_id     = $WorkerId
    intent       = $Intent
    summary      = $summaryText
    test_status  = "passed"
    preview_urls = $previewUrls
    metadata     = [ordered]@{
        pack_id            = "workflow-game-studio-example"
        capture_mode       = $Mode
        capture_name       = $Name
        closing_check      = $closingStatus
        video_codec        = "$($videoTrack.codec_name)"
        audio_codec        = "$($audioTrack.codec_name)"
        resolution         = "${width}x${Height}"
        fps                = "$Fps"
        duration_seconds   = "$([math]::Round($durationSec, 3))"
        mp4_sha256         = $mp4Hash
        screenshot_count   = "$($screenshots.Count)"
        artifact_uris_json = ($uploadedUris | ConvertTo-Json -Compress)
    }
}

$reportPath = Join-Path $moviesDir ($Name + ".exorig-checkpoint.json")
$checkpointPayload | ConvertTo-Json -Depth 6 | Set-Content -Path $reportPath -Encoding UTF8
Write-Host "[example-game-capture] Wrote checkpoint metadata -> $reportPath"

if ($L2GatewayUrl -and -not $DryRun) {
    $endpoint = $L2GatewayUrl.TrimEnd("/") + "/v1/checkpoints"
    $headers  = @{ "Content-Type" = "application/json" }
    if ($AuthToken) {
        $headers["Authorization"] = "Bearer $AuthToken"
    } elseif ($TenantId) {
        $headers["X-Tenant-Id"] = $TenantId
    }
    Write-Host "[example-game-capture] Publishing SemanticCheckpoint to $endpoint ..."
    $resp = Invoke-RestMethod -Method Post -Uri $endpoint -Headers $headers -Body ($checkpointPayload | ConvertTo-Json -Depth 6)
    Write-Host ("[example-game-capture] Published L2 checkpoint id={0}" -f $resp.id)
} else {
    Write-Host "[example-game-capture] L2 publish skipped (DryRun=$DryRun, L2GatewayUrl='$L2GatewayUrl')."
}

Write-Host "[example-game-capture] SUCCESS: $summaryText"
exit 0
