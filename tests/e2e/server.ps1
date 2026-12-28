# Starts an SSH server on the throwaway Windows machine of a GitHub workflow, for a test user with a password.
# The app talks to servers with sh, so the SSH server gets the shell that comes with Git.
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') { throw 'This changes logins and services, so it only runs on a throwaway GitHub machine.' }

$password = 'aA1!' + [guid]::NewGuid().ToString('N')
Write-Host "::add-mask::$password"
"E2E_PASSWORD=$password" | Out-File $env:GITHUB_ENV -Append -Encoding utf8
New-LocalUser dmtest -Password (ConvertTo-SecureString $password -AsPlainText -Force) | Out-Null

if (-not (Get-Service sshd -ErrorAction SilentlyContinue)) { Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0 | Out-Null }
New-Item HKLM:\SOFTWARE\OpenSSH -Force | Out-Null
New-ItemProperty HKLM:\SOFTWARE\OpenSSH -Name DefaultShell -Value 'C:\Program Files\Git\bin\bash.exe' -Force | Out-Null
Set-Service sshd -StartupType Manual
# Windows Server 2025 lets in only this group.
if (Get-LocalGroup 'OpenSSH Users' -ErrorAction SilentlyContinue) { Add-LocalGroupMember 'OpenSSH Users' dmtest }
Start-Service sshd
Get-Service sshd | Out-Host
