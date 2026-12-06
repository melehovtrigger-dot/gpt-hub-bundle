# gpt-hub-bundle/install.ps1 - install the gpt-hub plugin + hub on this machine.
# ASCII-only source: PowerShell 5.1 reads BOM-less .ps1 as ANSI.
param(
  [string]$HubPath = (Join-Path $env:USERPROFILE 'gpt-hub'),
  [string]$DshHome = (Join-Path $env:USERPROFILE '.dsh'),
  [switch]$SkipDependencies
)
$ErrorActionPreference = 'Stop'
$src = $PSScriptRoot
$pluginSrc = Join-Path $src 'plugin'
$extraPluginSrc = Join-Path $src 'plugins'
$hubSrc    = Join-Path $src 'hub'
$pluginDst = Join-Path $DshHome 'profiles\node_modules\@dsh-external\dsh-gpt-hub'
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)

# 1. plugin package
New-Item -ItemType Directory -Force -Path $pluginDst | Out-Null
Copy-Item (Join-Path $pluginSrc '*') -Destination $pluginDst -Force
Write-Host "plugin installed -> $pluginDst"

# 1b. companion plugins
$extraDsts = @(
  @{ Id = 'dsh-hub-subagents'; Src = (Join-Path $extraPluginSrc 'subagent-dispatcher') },
  @{ Id = 'dsh-hub-plan-supervisor'; Src = (Join-Path $extraPluginSrc 'plan-supervisor') }
)
foreach ($extra in $extraDsts) {
  $dst = Join-Path $DshHome ("profiles\node_modules\@dsh-external\" + $extra.Id)
  New-Item -ItemType Directory -Force -Path $dst | Out-Null
  Copy-Item (Join-Path $extra.Src '*') -Destination $dst -Force
  if (-not (Test-Path (Join-Path $dst 'dsh.plugin.json'))) { throw "companion manifest missing: $($extra.Id)" }
  Write-Host "companion plugin installed -> $dst"
}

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
if (-not $SkipDependencies -and -not (Test-Path (Join-Path $nudgerDir 'node_modules\playwright-core'))) {
  Push-Location $nudgerDir
  try { & npm.cmd install --no-audit --no-fund | Out-Host } finally { Pop-Location }
}
if ($SkipDependencies) { Write-Host "dependency install skipped by -SkipDependencies" } else { Write-Host "nudger deps ready" }

# 4. patch-layer entries (idempotent)
$patchFile = Join-Path $DshHome 'cordis.patch.yml'
$existing = if (Test-Path $patchFile) { [System.IO.File]::ReadAllText($patchFile) } else { '' }
$yamlRoot = $HubPath.Replace('\', '\\')
$blocks = @()
if ($existing -notmatch 'dsh-gpt-hub') { $blocks += "- insert:`n    - id: dsh-gpt-hub`n      name: `"@dsh-external/dsh-gpt-hub`"`n      config:`n        root: `"$yamlRoot`"`n" }
if ($existing -notmatch 'dsh-hub-subagents') { $blocks += "- insert:`n    - id: dsh-hub-subagents`n      name: `"@dsh-external/dsh-hub-subagents`"`n      config: {}`n" }
if ($existing -notmatch 'dsh-hub-plan-supervisor') { $blocks += "- insert:`n    - id: dsh-hub-plan-supervisor`n      name: `"@dsh-external/dsh-hub-plan-supervisor`"`n      config:`n        root: `"$yamlRoot`"`n" }
if ($blocks.Count -gt 0) { [System.IO.File]::WriteAllText($patchFile, $existing.TrimEnd() + "`n`n" + ($blocks -join "`n"), $utf8NoBom); Write-Host "patch entries updated -> $patchFile" } else { Write-Host "patch entries already present" }
Write-Host ""
Write-Host "Done. Next steps:"
Write-Host "  1. Restart dsh."
Write-Host "  2. In ChatGPT: create a Project, paste PROJECT_INSTRUCTION.md into its instructions."
Write-Host "  3. Create a chat in the project; first message: 'You are agent A001.'"
Write-Host "  4. Put that chat's URL into $HubPath\nudger\agents.json (key A001)."
Write-Host "  5. Run start.ps1 (or use the gpt_hub_start tool) to bring up Chrome + nudger."
