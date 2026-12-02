# gpt-hub-bundle/install.ps1 - install the gpt-hub plugin + hub on this machine.
# ASCII-only source: PowerShell 5.1 reads BOM-less .ps1 as ANSI.
param(
  [string]$HubPath = (Join-Path $env:USERPROFILE 'gpt-hub'),
  [string]$DshHome = (Join-Path $env:USERPROFILE '.dsh')
)
$ErrorActionPreference = 'Stop'
$src = $PSScriptRoot
$pluginSrc = Join-Path $src 'plugin'
$hubSrc    = Join-Path $src 'hub'
$pluginDst = Join-Path $DshHome 'profiles\node_modules\@dsh-external\dsh-gpt-hub'
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)

# 1. plugin package
New-Item -ItemType Directory -Force -Path $pluginDst | Out-Null
Copy-Item (Join-Path $pluginSrc '*') -Destination $pluginDst -Force
Write-Host "plugin installed -> $pluginDst"

# 2. hub files (substitute __HUB_ROOT__ and __PC_NAME__ in the docs)
New-Item -ItemType Directory -Force -Path $HubPath | Out-Null
Copy-Item (Join-Path $hubSrc '*') -Destination $HubPath -Recurse -Force
foreach ($f in @('PROJECT_INSTRUCTION.md', 'AGENT_PROMPT.md')) {
  $p = Join-Path $HubPath $f
  if (Test-Path $p) {
    $t = [System.IO.File]::ReadAllText($p)
    $t = $t.Replace('__HUB_ROOT__', $HubPath).Replace('__PC_NAME__', $env:COMPUTERNAME)
    [System.IO.File]::WriteAllText($p, $t, $utf8NoBom)
  }
}
Write-Host "hub installed -> $HubPath"

# 3. nudger dependency (playwright-core)
$nudgerDir = Join-Path $HubPath 'nudger'
if (-not (Test-Path (Join-Path $nudgerDir 'node_modules\playwright-core'))) {
  Push-Location $nudgerDir
  try { & npm.cmd install --no-audit --no-fund | Out-Host } finally { Pop-Location }
}
Write-Host "nudger deps ready"

# 4. patch-layer entry (idempotent)
$patchFile = Join-Path $DshHome 'cordis.patch.yml'
$existing = if (Test-Path $patchFile) { [System.IO.File]::ReadAllText($patchFile) } else { '' }
if ($existing -notmatch 'dsh-gpt-hub') {
  $yamlRoot = $HubPath.Replace('\', '\\')
  $block = @"
- insert:
    - id: dsh-gpt-hub
      name: "@dsh-external/dsh-gpt-hub"
      config:
        root: "$yamlRoot"
"@
  [System.IO.File]::WriteAllText($patchFile, $existing.TrimEnd() + "`n`n" + $block, $utf8NoBom)
  Write-Host "patch entry added -> $patchFile"
} else {
  Write-Host "patch entry already present"
}

Write-Host ""
Write-Host "Done. Next steps:"
Write-Host "  1. Restart dsh."
Write-Host "  2. In ChatGPT: create a Project, paste PROJECT_INSTRUCTION.md into its instructions."
Write-Host "  3. Create a chat in the project; first message: 'You are agent A001.'"
Write-Host "  4. Put that chat's URL into $HubPath\nudger\agents.json (key A001)."
Write-Host "  5. Run start.ps1 (or use the gpt_hub_start tool) to bring up Chrome + nudger."
