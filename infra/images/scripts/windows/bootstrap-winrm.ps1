<powershell>
$ErrorActionPreference = "Stop"

# Build-time WinRM HTTPS bootstrap strictly for ephemeral Packer builder instances.
# Production L1 instances do NOT open WinRM or SSH; they use AWS SSM Session Manager only.
Write-Host "[ExoRig L1 Packer] Bootstrapping HTTPS WinRM for image build..."

$cert = New-SelfSignedCertificate -DnsName $env:COMPUTERNAME -CertStoreLocation Cert:\LocalMachine\My
winrm quickconfig -quiet
winrm set winrm/config/service '@{AllowUnencrypted="false"}'
winrm set winrm/config/service/auth '@{Basic="true"}'
winrm create winrm/config/Listener?Address=*+Transport=HTTPS "@{Hostname=`"$($env:COMPUTERNAME)`"; CertificateThumbprint=`"$($cert.Thumbprint)`"}"

New-NetFirewallRule -DisplayName "Packer WinRM HTTPS 5986" -Direction Inbound -Protocol TCP -LocalPort 5986 -Action Allow -ErrorAction SilentlyContinue | Out-Null
Restart-Service WinRM
</powershell>
