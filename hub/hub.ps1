# gpt-hub/hub.ps1 - dsh-side helper for the GPT subagent file hub.
# ASCII-only source: PowerShell reads BOM-less .ps1 as ANSI on Windows,
# so non-ASCII string literals would corrupt the parser. Runtime prompt
# text (passed via -Prompt) is unaffected. File I/O uses explicit UTF-8
# (no BOM) because the host shell defaults to the ANSI code page.
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('init', 'send', 'wait', 'status', 'list')]
  [string] $Action,

  [string] $AgentId = 'A001',
  [string] $Prompt,
  [string] $TaskId,
  [int]    $TimeoutSec = 600,
  [int]    $PollSec = 5
)

$ErrorActionPreference = 'Stop'
$Root      = Split-Path -Parent $MyInvocation.MyCommand.Path
$AgentsDir = Join-Path $Root 'agents'
$DoneDir   = Join-Path $Root 'done'
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Out-Json {
  param($Value)
  $Value | ConvertTo-Json -Depth 20 -Compress
}

function Write-TextFile([string] $path, [string] $content) {
  [System.IO.File]::WriteAllText($path, $content, $Utf8NoBom)
}

function Get-AgentDir([string] $id) { Join-Path $AgentsDir $id }
function Get-Inbox([string] $id)    { Join-Path (Get-AgentDir $id) 'inbox.json' }
function Get-Outbox([string] $id)   { Join-Path (Get-AgentDir $id) 'outbox.json' }

function New-TaskId {
  't-' + (Get-Date -Format 'yyyyMMddHHmmssfff') + '-' + (Get-Random -Minimum 1000 -Maximum 9999)
}

function Read-JsonFile([string] $path) {
  if (-not (Test-Path -LiteralPath $path)) { return $null }
  try {
    $text = [System.IO.File]::ReadAllText($path)   # UTF-8 with BOM detection
    return $text | ConvertFrom-Json
  } catch {
    return $null   # partial write - retry on the next poll
  }
}

switch ($Action) {
  'init' {
    New-Item -ItemType Directory -Force -Path $DoneDir | Out-Null
    New-Item -ItemType Directory -Force -Path (Get-AgentDir $AgentId) | Out-Null
    Out-Json @{ ok = $true; root = $Root; agent = $AgentId; inbox = (Get-Inbox $AgentId); outbox = (Get-Outbox $AgentId) }
  }

  'send' {
    if (-not $Prompt) { throw 'send requires -Prompt' }
    New-Item -ItemType Directory -Force -Path (Get-AgentDir $AgentId) | Out-Null
    $inbox = Get-Inbox $AgentId
    if (Test-Path -LiteralPath $inbox) {
      $existing = Read-JsonFile $inbox
      if ($existing -and $existing.taskId) {
        throw "agent $AgentId already has pending task $($existing.taskId) - run wait first or remove inbox.json"
      }
    }
    $taskId = if ($TaskId) { $TaskId } else { New-TaskId }
    $payload = [ordered]@{
      taskId  = $taskId
      agentId = $AgentId
      prompt  = $Prompt
      sentAt  = (Get-Date -Format 'o')
    }
    Write-TextFile $inbox ($payload | ConvertTo-Json -Depth 20)
    Out-Json @{ ok = $true; taskId = $taskId; inbox = $inbox }
  }

  'wait' {
    $inbox = Get-Inbox $AgentId
    if (-not $TaskId) {
      $pending = Read-JsonFile $inbox
      if ($pending -and $pending.taskId) { $TaskId = [string]$pending.taskId }
    }
    if (-not $TaskId) { throw 'wait requires -TaskId (or an existing inbox.json)' }
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    while ((Get-Date) -lt $deadline) {
      $out = Read-JsonFile (Get-Outbox $AgentId)
      if ($out -and ([string]$out.taskId) -eq $TaskId) {
        $status = [string]$out.status
        $text   = if ($out.text) { [string]$out.text } else { '' }
        New-Item -ItemType Directory -Force -Path $DoneDir | Out-Null
        Write-TextFile (Join-Path $DoneDir "$TaskId.json") ($out | ConvertTo-Json -Depth 20)
        $curInbox = Read-JsonFile $inbox
        if ($curInbox -and ([string]$curInbox.taskId) -eq $TaskId) {
          Remove-Item -LiteralPath $inbox -Force
        }
        Out-Json @{ ok = $true; taskId = $TaskId; agentId = $AgentId; status = $status; text = $text }
        return
      }
      Start-Sleep -Seconds $PollSec
    }
    Out-Json @{ ok = $false; status = 'timeout'; taskId = $TaskId; agentId = $AgentId }
  }

  'status' {
    $agents = if (Test-Path -LiteralPath $AgentsDir) {
      @(Get-ChildItem -LiteralPath $AgentsDir -Directory | Select-Object -ExpandProperty Name)
    } else { @() }
    $rows = foreach ($id in $agents) {
      $in  = Read-JsonFile (Get-Inbox $id)
      $out = Read-JsonFile (Get-Outbox $id)
      [ordered]@{
        agentId     = $id
        pendingTask = if ($in -and $in.taskId) { [string]$in.taskId } else { $null }
        lastResult  = if ($out -and $out.taskId) { [string]$out.taskId } else { $null }
        lastStatus  = if ($out -and $out.status) { [string]$out.status } else { $null }
      }
    }
    if (-not $rows) { $rows = @() }
    Out-Json @($rows)
  }

  'list' {
    $agents = if (Test-Path -LiteralPath $AgentsDir) {
      @(Get-ChildItem -LiteralPath $AgentsDir -Directory | Select-Object -ExpandProperty Name)
    } else { @() }
    Out-Json @($agents)
  }
}
