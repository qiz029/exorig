$ErrorActionPreference = "Stop"

$ReleaseBaseUrl = if ($env:EXORIG_RELEASE_BASE_URL) { $env:EXORIG_RELEASE_BASE_URL.TrimEnd("/") } else { "https://app.exorig.dev" }
$InstallDir = if ($env:EXORIG_INSTALL_DIR) { $env:EXORIG_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA "ExoRig\bin" }

$Arch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToLowerInvariant()
if ($Arch -eq "x64") { $Arch = "amd64" }
if ($Arch -ne "amd64") {
    throw "Unsupported Windows architecture: $Arch (supported: amd64)"
}

$Platform = "windows/$Arch"
$ManifestUrl = "$ReleaseBaseUrl/releases/latest.json"

Write-Host "Fetching ExoRig CLI release manifest ($Platform)..."
$Manifest = Invoke-RestMethod -Uri $ManifestUrl -UseBasicParsing
$Version = $Manifest.version
$Artifact = $Manifest.artifacts.$Platform

if (-not $Version -or -not $Artifact -or -not $Artifact.url -or -not $Artifact.sha256) {
    throw "No release artifact found for $Platform in $ManifestUrl"
}

$DownloadUrl = $Artifact.url
if ($DownloadUrl -notmatch "^https?://") {
    if ($DownloadUrl.StartsWith("/")) {
        $DownloadUrl = "$ReleaseBaseUrl$DownloadUrl"
    } else {
        $DownloadUrl = "$ReleaseBaseUrl/$DownloadUrl"
    }
}

$ExpectedSha = $Artifact.sha256.ToLowerInvariant()
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
$TmpExe = Join-Path $InstallDir ".exorig-install-$PID.exe"
$TargetExe = Join-Path $InstallDir "exorig.exe"

try {
    Write-Host "Downloading exorig v$Version ($Platform)..."
    Invoke-WebRequest -Uri $DownloadUrl -OutFile $TmpExe -UseBasicParsing

    $ActualSha = (Get-FileHash -Path $TmpExe -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($ActualSha -ne $ExpectedSha) {
        throw "SHA-256 checksum mismatch: expected $ExpectedSha, got $ActualSha"
    }
    Write-Host "Verified SHA-256: $ActualSha"

    if (Test-Path $TargetExe) {
        $OldExe = "$TargetExe.old"
        Remove-Item -Path $OldExe -Force -ErrorAction SilentlyContinue
        Move-Item -Path $TargetExe -Destination $OldExe -Force
    }
    Move-Item -Path $TmpExe -Destination $TargetExe -Force
} finally {
    if (Test-Path $TmpExe) {
        Remove-Item -Path $TmpExe -Force -ErrorAction SilentlyContinue
    }
}

$UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
$PathEntries = if ($UserPath) { $UserPath.Split(";") | Where-Object { $_ -ne "" } } else { @() }
if (-not ($PathEntries -contains $InstallDir)) {
    $NewPath = ($PathEntries + $InstallDir) -join ";"
    [Environment]::SetEnvironmentVariable("Path", $NewPath, "User")
    $env:Path = "$InstallDir;$env:Path"
    Write-Host "Added $InstallDir to your User PATH."
}

Write-Host "Installed exorig v$Version to $TargetExe"
& $TargetExe skill install

Write-Host ""
Write-Host "Next steps:"
Write-Host "  exorig login --device"
Write-Host "  exorig whoami"
