#Requires -RunAsAdministrator
$ErrorActionPreference = "Stop"

Write-Host "[ExoRig L1] Installing NVIDIA GRID/Gaming GPU driver..."

$flavor = if ($env:EXORIG_NVIDIA_FLAVOR) { $env:EXORIG_NVIDIA_FLAVOR.ToLowerInvariant() } else { "grid" }
$stagingDir = "C:\ProgramData\ExoRig\staging\nvidia"
New-Item -ItemType Directory -Path $stagingDir -Force | Out-Null

# AWS official S3 bucket for EC2 Windows NVIDIA drivers
$bucket = "ec2-windows-nvidia-drivers"
$keyPrefix = if ($flavor -eq "gaming") { "latest" } else { "grid-latest" }

try {
    $objects = Get-S3Object -BucketName $bucket -KeyPrefix $keyPrefix -Region us-east-1
    $installerObj = $objects | Where-Object { $_.Key -match "\.exe$" } | Sort-Object LastModified -Descending | Select-Object -First 1

    if ($null -eq $installerObj) {
        Write-Warning "No NVIDIA installer found under s3://$bucket/$keyPrefix; falling back to latest/"
        $objects = Get-S3Object -BucketName $bucket -KeyPrefix "latest" -Region us-east-1
        $installerObj = $objects | Where-Object { $_.Key -match "\.exe$" } | Sort-Object LastModified -Descending | Select-Object -First 1
    }

    if ($null -ne $installerObj) {
        $localInstaller = Join-Path $stagingDir (Split-Path $installerObj.Key -Leaf)
        Write-Host "[ExoRig L1] Downloading s3://$bucket/$($installerObj.Key) -> $localInstaller"
        Copy-S3Object -BucketName $bucket -Key $installerObj.Key -LocalFile $localInstaller -Region us-east-1

        Write-Host "[ExoRig L1] Running silent NVIDIA driver installation..."
        $proc = Start-Process -FilePath $localInstaller -ArgumentList "-s -n" -Wait -PassThru
        Write-Host "[ExoRig L1] NVIDIA installer exited with code $($proc.ExitCode)"
    } else {
        Write-Warning "[ExoRig L1] Skipping NVIDIA download (no matching installer artifact available in builder env)."
    }
} catch {
    Write-Warning "[ExoRig L1] NVIDIA S3 driver download hook failed: $($_.Exception.Message). Ensure builder role has s3:GetObject on $bucket."
}

# Configure GRID/vGaming registry settings for AWS EC2 virtual display support
$gridRegPath = "HKLM:\SOFTWARE\NVIDIA Corporation\Global\GridLicensing"
if (-not (Test-Path $gridRegPath)) {
    New-Item -Path $gridRegPath -Force | Out-Null
}
New-ItemProperty -Path $gridRegPath -Name "FeatureType" -Value 0 -PropertyType DWord -Force | Out-Null
New-ItemProperty -Path $gridRegPath -Name "IgnoreSP" -Value 1 -PropertyType DWord -Force | Out-Null

# Disable TCC mode fallback and optimize GPU compute/graphics scheduling
$nvSvcPath = "HKLM:\SYSTEM\CurrentControlSet\Services\nvlddmkm\Global"
if (-not (Test-Path $nvSvcPath)) {
    New-Item -Path $nvSvcPath -Force | Out-Null
}
New-ItemProperty -Path $nvSvcPath -Name "vGamingMarketplace" -Value 2 -PropertyType DWord -Force | Out-Null

Write-Host "[ExoRig L1] NVIDIA driver provisioning hook complete."
