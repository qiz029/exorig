#Requires -RunAsAdministrator
$ErrorActionPreference = "Stop"

Write-Host "[ExoRig L1] Initializing ephemeral AWS NVMe instance store scratch disk..."

$targetDriveLetter = "D"
$scratchRoot = "${targetDriveLetter}:\scratch"

# Locate unallocated/RAW NVMe ephemeral disks (exclude OS disk 0)
$nvmeDisks = Get-Disk | Where-Object {
    $_.Number -ne 0 -and
    ($_.BusType -eq "NVMe" -or $_.FriendlyName -match "Amazon EC2 NVMe Instance Storage")
}

if ($null -eq $nvmeDisks -or @($nvmeDisks).Count -eq 0) {
    Write-Host "[ExoRig L1] No ephemeral NVMe instance store disks attached on this instance type; using C:\workspace\scratch fallback."
    New-Item -ItemType Directory -Path "C:\workspace\scratch" -Force | Out-Null
    exit 0
}

$disk = @($nvmeDisks)[0]

if ($disk.PartitionStyle -eq "RAW") {
    Write-Host "[ExoRig L1] Initializing Disk $($disk.Number) as GPT..."
    Initialize-Disk -Number $disk.Number -PartitionStyle GPT -PassThru | Out-Null
}

$partition = Get-Partition -DiskNumber $disk.Number -ErrorAction SilentlyContinue |
    Where-Object { $_.Type -eq "Basic" } |
    Select-Object -First 1

if ($null -eq $partition) {
    Write-Host "[ExoRig L1] Creating NTFS partition on Disk $($disk.Number) -> ${targetDriveLetter}:\"
    $partition = New-Partition -DiskNumber $disk.Number -UseMaximumSize -DriveLetter $targetDriveLetter
    Format-Volume -Partition $partition -FileSystem NTFS -NewFileSystemLabel "EXORIG_SCRATCH" -Confirm:$false -Force | Out-Null
} elseif ($partition.DriveLetter -ne $targetDriveLetter) {
    Set-Partition -InputObject $partition -NewDriveLetter $targetDriveLetter
}

New-Item -ItemType Directory -Path $scratchRoot -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $scratchRoot "cache") -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $scratchRoot "tmp") -Force | Out-Null

# Grant full control to interactive desktop user
$acl = Get-Acl $scratchRoot
$rule = New-Object System.Security.AccessControl.FileSystemAccessRule("Users", "Modify", "ContainerInherit,ObjectInherit", "None", "Allow")
$acl.SetAccessRule($rule)
Set-Acl -Path $scratchRoot -AclObject $acl

Write-Host "[ExoRig L1] Ephemeral NVMe scratch volume mounted and ready at $scratchRoot"
