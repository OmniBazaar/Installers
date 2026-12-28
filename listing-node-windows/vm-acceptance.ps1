# Listing-node Windows VM acceptance harness.
#
# Run in an elevated-free Windows 10 22H2 or Windows 11 user profile, from a normal
# PowerShell window, without administrator rights:
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\vm-acceptance.ps1 `
#     -Installer C:\path\omnibazaar-listing-node-1.0.23-win-x64-setup.exe
#
# It installs the signed installer silently, checks the bundle files, starts through
# the installed wrapper, proves the numeric node-written PID, stops, starts, restarts,
# verifies uninstall keeps data/config and leaves no node running, and checks the
# Start Menu / Startup shortcuts and Add/Remove Programs publisher. It does not create
# or broadcast a chain transaction. Exit 0 means every check passed; any failure throws.
param(
  [Parameter(Mandatory = $true)]
  [string]$Installer,
  [string]$Root = (Join-Path $env:LOCALAPPDATA 'OmniBazaar\ListingNode'),
  [int]$NodePort = 3200,
  [int]$TimeoutSeconds = 60
)
$ErrorActionPreference = 'Stop'
function Pass([string]$message) { Write-Host "PASS: $message" }
function Check-Path([string]$path, [string]$label) {
  if (-not (Test-Path -LiteralPath $path)) { throw "Missing ${label}: $path" }
  Pass $label
}
function Wait-Health([int]$timeout) {
  $deadline = (Get-Date).AddSeconds($timeout)
  while ((Get-Date) -lt $deadline) {
    try {
      $r = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$NodePort/health" -TimeoutSec 3
      if ($r.StatusCode -eq 200) {
        $body = $r.Content | ConvertFrom-Json
        if ($body.component -eq 'omnibazaar-listing-node' -and $body.status -eq 'ok') { return $body }
      }
    } catch { }
    Start-Sleep -Milliseconds 500
  }
  throw "Node did not answer healthy on http://127.0.0.1:$NodePort/health within $timeout seconds"
}
function Node-Processes {
  Get-CimInstance Win32_Process |
    Where-Object { $_.CommandLine -and $_.CommandLine -match 'listing-node\.js' }
}
function Invoke-NodeCommand([string]$arguments) {
  $wrapper = Join-Path $Root 'app\obz-listing-node.cmd'
  $command = "`"$wrapper`" $arguments --root `"$Root`""
  $output = & cmd.exe /d /c $command 2>&1
  $code = $LASTEXITCODE
  Write-Host ($output -join "`n")
  if ($code -ne 0) { throw "Command failed ($code): $arguments" }
  return ($output -join "`n")
}

if (-not (Test-Path -LiteralPath $Installer)) { throw "Installer not found: $Installer" }
$installer = (Resolve-Path -LiteralPath $Installer).Path
Pass 'installer exists'

# Refuse to execute an unsigned or wrongly-signed installer, before running it.
$signature = Get-AuthenticodeSignature -LiteralPath $installer
if ($signature.Status -ne 'Valid') { throw "Installer signature is not valid: $($signature.Status)" }
$cert = $signature.SignerCertificate
if ($cert.Subject -notmatch 'O=Omni Administration Ltd' -or
    $cert.Subject -notmatch 'CN=Omni Administration Ltd' -or
    $cert.Issuer -notmatch 'CN=Certum Code Signing 2021 CA') {
  throw "Installer signer is not the expected Omni Administration Ltd Certum certificate: $($cert.Subject) / $($cert.Issuer)"
}
Pass 'installer Authenticode signature valid and issued to Omni Administration Ltd by Certum'

# A fresh VM profile should not already have a running node.
if (@(Node-Processes).Count -gt 0) { throw 'A listing-node process is already running before installation.' }

# Silent per-user install. NSIS runs the manager install and start sections.
$p = Start-Process -FilePath $installer -ArgumentList '/S' -Wait -PassThru
if ($p.ExitCode -ne 0) { throw "Installer exited $($p.ExitCode)" }
Pass 'installer exited 0'

Check-Path (Join-Path $Root 'app\node.exe') 'bundled node.exe'
Check-Path (Join-Path $Root 'app\dist\cli\listingNodeManage.js') 'manager script'
Check-Path (Join-Path $Root 'pgsql\bin\initdb.exe') 'Windows initdb.exe'
Check-Path (Join-Path $Root 'pgsql\bin\pg_ctl.exe') 'Windows pg_ctl.exe'
Check-Path (Join-Path $Root 'pgsql\bin\postgres.exe') 'Windows postgres.exe'
Check-Path (Join-Path $Root 'config\listing-node.env') 'identity file'
Check-Path (Join-Path $Root 'app\obz-listing-node.cmd') 'app wrapper'

# Shortcuts created by the installer.
$startMenu = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\OmniBazaar Listing Node'
Check-Path $startMenu 'Start Menu folder'
foreach ($name in @('Open dashboard.lnk', 'Start the node.lnk', 'Stop the node.lnk', 'Register this node.lnk', 'Status.lnk', 'View the log.lnk', 'Diagnose.lnk')) {
  Check-Path (Join-Path $startMenu $name) "Start Menu shortcut $name"
}
Check-Path (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup\OmniBazaar Listing Node.lnk') 'Startup shortcut'

$uninstallKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\OmniBazaarListingNode'
$publisher = (Get-ItemProperty -LiteralPath $uninstallKey).Publisher
if ($publisher -ne 'Omni Administration Ltd') { throw "Wrong Publisher in Add/Remove Programs: $publisher" }
Pass 'registry Publisher is Omni Administration Ltd'

# Ensure installed state is healthy, then test start/status/stop/start/restart.
Invoke-NodeCommand 'start' | Out-Null
$health = Wait-Health $TimeoutSeconds
Pass "health ok (component=$($health.component), status=$($health.status))"
$pidFile = Join-Path $Root 'listing-node.pid'
Check-Path $pidFile 'node-written PID file'
$pid1 = [int](Get-Content -LiteralPath $pidFile -Raw).Trim()
if ($pid1 -le 0) { throw "PID file is not numeric: $pid1" }
$status = Invoke-NodeCommand 'status'
if ($status -notmatch [string]$pid1) { throw 'status output does not show the node PID' }
Pass "status shows node PID $pid1"

# Process identity: the PID must be a real node process, not the cmd wrapper.
$proc = Get-CimInstance Win32_Process -Filter "ProcessId = $pid1"
if (-not $proc -or $proc.CommandLine -notmatch 'listing-node\.js') { throw "PID $pid1 is not the listing-node process" }
Pass "PID $pid1 is the node process"

# Stop: node first, then bundled PostgreSQL.
Invoke-NodeCommand 'stop' | Out-Null
Start-Sleep -Milliseconds 500
if (@(Node-Processes).Count -gt 0) { throw 'Node process still running after stop' }
if (Test-Path -LiteralPath $pidFile) { throw 'PID file still present after stop' }
$postgres = @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine -match 'postgres\.exe' -and $_.CommandLine -match [regex]::Escape($Root) })
if ($postgres.Count -gt 0) { throw 'Bundled PostgreSQL still running after stop' }
Pass 'stop stopped node and PostgreSQL in order'

# Start again and verify a new PID, then restart and verify another new PID.
Invoke-NodeCommand 'start' | Out-Null
Wait-Health $TimeoutSeconds | Out-Null
$pid2 = [int](Get-Content -LiteralPath $pidFile -Raw).Trim()
if ($pid2 -le 0 -or $pid2 -eq $pid1) { throw "start did not produce a new node PID (old $pid1, new $pid2)" }
Pass "restart/start produced new PID $pid2"

Invoke-NodeCommand 'restart' | Out-Null
Wait-Health $TimeoutSeconds | Out-Null
$pid3 = [int](Get-Content -LiteralPath $pidFile -Raw).Trim()
if ($pid3 -le 0 -or $pid3 -eq $pid2) { throw "restart did not produce a new node PID (old $pid2, new $pid3)" }
Pass "restart produced new PID $pid3"
$identityBefore = Get-Content -LiteralPath (Join-Path $Root 'config\listing-node.env') -Raw

# Uninstall silently (/S) must stop the node, remove software/launchers, and keep data/config.
$uninstaller = Join-Path $Root 'uninstall.exe'
Check-Path $uninstaller 'uninstaller'
$u = Start-Process -FilePath $uninstaller -ArgumentList '/S' -Wait -PassThru
if ($u.ExitCode -ne 0) { throw "Uninstaller exited $($u.ExitCode)" }
Start-Sleep -Milliseconds 500
if (@(Node-Processes).Count -gt 0) { throw 'Node process still running after uninstall' }
if (Test-Path -LiteralPath (Join-Path $Root 'app')) { throw 'app directory remains after uninstall' }
if (Test-Path -LiteralPath (Join-Path $Root 'pgsql')) { throw 'pgsql directory remains after uninstall' }
foreach ($launcher in @('start-node.bat', 'start-hidden.vbs')) {
  if (Test-Path -LiteralPath (Join-Path $Root $launcher)) { throw "$launcher remains after uninstall" }
}
Check-Path (Join-Path $Root 'config\listing-node.env') 'identity kept after uninstall'
if (-not (Test-Path -LiteralPath (Join-Path $Root 'data'))) { throw 'data directory was not kept after uninstall' }
if ((Get-Content -LiteralPath (Join-Path $Root 'config\listing-node.env') -Raw) -ne $identityBefore) { throw 'identity changed during uninstall' }
if (Test-Path -LiteralPath $uninstallKey) { throw 'uninstall registry key remains' }
if (Test-Path -LiteralPath $startMenu) { throw 'Start Menu folder remains after uninstall' }
if (Test-Path -LiteralPath (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup\OmniBazaar Listing Node.lnk')) { throw 'Startup shortcut remains after uninstall' }
Pass 'uninstall stopped node, removed software/shortcuts/launchers, kept data and config'
Write-Host 'VM ACCEPTANCE PASSED'
