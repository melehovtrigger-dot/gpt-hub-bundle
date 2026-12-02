# gpt-hub/start.ps1 - bring up Chrome (CDP) + nudger for gpt-hub. Idempotent.
$ErrorActionPreference = 'Stop'
$hub    = Join-Path $env:USERPROFILE 'gpt-hub'
$chrome = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
$profile = Join-Path $hub 'chrome-profile'
$port   = 9222
$nudgerDir = Join-Path $hub 'nudger'
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { $node = 'C:\Program Files\nodejs\node.exe' }

function Test-Port($p) {
  try { return [bool](Test-NetConnection -ComputerName 127.0.0.1 -Port $p -WarningAction SilentlyContinue -InformationLevel Quiet) }
  catch { return $false }
}

if (Test-Port $port) {
  Write-Host "Chrome already up (port $port)"
} else {
  Start-Process -FilePath $chrome -ArgumentList "--remote-debugging-port=$port", "--user-data-dir=$profile", "--no-first-run", "--no-default-browser-check", "--no-session-restore", "https://chatgpt.com/"
  Write-Host "Chrome started on port $port"
}

$pidFile = Join-Path $nudgerDir 'nudger.pid'
$nudgerAlive = $false
$pidVal = 0
if (Test-Path $pidFile) {
  if ([int]::TryParse((Get-Content $pidFile -Raw).Trim(), [ref]$pidVal)) {
    $nudgerAlive = [bool](Get-Process -Id $pidVal -ErrorAction SilentlyContinue)
  }
}
if ($nudgerAlive) {
  Write-Host "Nudger already running (pid $pidVal)"
} else {
  $outLog = Join-Path $nudgerDir 'nudger.log'
  $errLog = Join-Path $nudgerDir 'nudger.err.log'
  Start-Process -FilePath $node -ArgumentList "nudger.mjs" -WorkingDirectory $nudgerDir -WindowStyle Hidden -RedirectStandardOutput $outLog -RedirectStandardError $errLog
  Write-Host "Nudger started"
}
Write-Host "Done."
