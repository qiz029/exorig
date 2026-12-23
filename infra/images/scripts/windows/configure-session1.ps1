#Requires -RunAsAdministrator
$ErrorActionPreference = "Stop"

Write-Host "[ExoRig L1] Configuring interactive graphical Session 1 auto-login (defeating Session 0 isolation)..."

$username = if ($env:EXORIG_GUI_USERNAME) { $env:EXORIG_GUI_USERNAME } else { "exorig-gui" }
$password = if ($env:EXORIG_GUI_PASSWORD) { $env:EXORIG_GUI_PASSWORD } else { "ChangeMe-BuildTime-Only!9" }

$securePassword = ConvertTo-SecureString $password -AsPlainText -Force

# 1. Create dedicated interactive desktop user (member of Administrators & Remote Desktop Users)
$existingUser = Get-LocalUser -Name $username -ErrorAction SilentlyContinue
if ($null -eq $existingUser) {
    New-LocalUser -Name $username -Password $securePassword -FullName "ExoRig Interactive Session User" -PasswordNeverExpires -AccountNeverExpires | Out-Null
} else {
    Set-LocalUser -Name $username -Password $securePassword -PasswordNeverExpires $true
}
Add-LocalGroupMember -Group "Administrators" -Member $username -ErrorAction SilentlyContinue
Add-LocalGroupMember -Group "Remote Desktop Users" -Member $username -ErrorAction SilentlyContinue

# 2. Configure Windows Winlogon AutoAdminLogon into interactive graphical Console / Session 1
$winlogonPath = "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon"
Set-ItemProperty -Path $winlogonPath -Name "AutoAdminLogon" -Value "1" -Type String
Set-ItemProperty -Path $winlogonPath -Name "DefaultUserName" -Value $username -Type String
Set-ItemProperty -Path $winlogonPath -Name "DefaultPassword" -Value $password -Type String
Set-ItemProperty -Path $winlogonPath -Name "DefaultDomainName" -Value $env:COMPUTERNAME -Type String
Set-ItemProperty -Path $winlogonPath -Name "ForceAutoLogon" -Value "1" -Type String

# Disable Ctrl+Alt+Del requirement and legal notice dialogs that block Session 1 logon
$sysPolicyPath = "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System"
Set-ItemProperty -Path $sysPolicyPath -Name "DisableCAD" -Value 1 -Type DWord
Set-ItemProperty -Path $sysPolicyPath -Name "legalnoticecaption" -Value "" -Type String
Set-ItemProperty -Path $sysPolicyPath -Name "legalnoticetext" -Value "" -Type String

# 3. Permanently disable Lock Screen, Screensaver, Monitor Timeout, Sleep, and Hibernate
$personalizationPath = "HKLM:\SOFTWARE\Policies\Microsoft\Windows\Personalization"
if (-not (Test-Path $personalizationPath)) {
    New-Item -Path $personalizationPath -Force | Out-Null
}
New-ItemProperty -Path $personalizationPath -Name "NoLockScreen" -Value 1 -PropertyType DWord -Force | Out-Null

$systemPoliciesUser = "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System"
New-ItemProperty -Path $systemPoliciesUser -Name "InactivityTimeoutSecs" -Value 0 -PropertyType DWord -Force | Out-Null

$defaultDesktopPath = "Registry::HKEY_USERS\.DEFAULT\Control Panel\Desktop"
if (Test-Path $defaultDesktopPath) {
    Set-ItemProperty -Path $defaultDesktopPath -Name "ScreenSaveActive" -Value "0" -Type String
    Set-ItemProperty -Path $defaultDesktopPath -Name "ScreenSaverIsSecure" -Value "0" -Type String
    Set-ItemProperty -Path $defaultDesktopPath -Name "ScreenSaveTimeOut" -Value "0" -Type String
}

$scrPolicyPath = "HKLM:\SOFTWARE\Policies\Microsoft\Windows\Control Panel\Desktop"
if (-not (Test-Path $scrPolicyPath)) {
    New-Item -Path $scrPolicyPath -Force | Out-Null
}
New-ItemProperty -Path $scrPolicyPath -Name "ScreenSaveActive" -Value "0" -PropertyType String -Force | Out-Null
New-ItemProperty -Path $scrPolicyPath -Name "ScreenSaverIsSecure" -Value "0" -PropertyType String -Force | Out-Null

# Power settings: High Performance, never turn off monitor, never sleep or hibernate
powercfg /setactive 8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c
powercfg /change monitor-timeout-ac 0
powercfg /change monitor-timeout-dc 0
powercfg /change standby-timeout-ac 0
powercfg /change standby-timeout-dc 0
powercfg /change hibernate-timeout-ac 0
powercfg /change disk-timeout-ac 0
powercfg /hibernate off

# Disable Server Manager auto-launch on interactive login so desktop stays clean
$smPath = "HKLM:\SOFTWARE\Microsoft\ServerManager"
if (-not (Test-Path $smPath)) {
    New-Item -Path $smPath -Force | Out-Null
}
New-ItemProperty -Path $smPath -Name "DoNotOpenServerManagerAtLogon" -Value 1 -PropertyType DWord -Force | Out-Null

Write-Host "[ExoRig L1] Session 1 interactive auto-login and always-awake display policies configured."
