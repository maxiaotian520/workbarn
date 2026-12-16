# Publish the source of an installed Workbarn release to its git remote (called by Install-Candidate.ps1 after a
# successful install, or by hand).
#
# Only code is published: the repository's .gitignore keeps data, releases and private folders out, and leftover
# uncommitted changes are committed only under the code folders listed below (never stray files elsewhere). The
# pre-push hook (tools/hooks/pre-push -> tools/publish/check.py) refuses a push that would publish a secret or a
# private file. Nothing is ever force-pushed: when the remote has commits this copy lacks, the push is skipped.
#
#   powershell -ExecutionPolicy Bypass -File scripts\workbarn\Publish-Source.ps1 [-Workspace <repo>] [-RunId <id>] [-Title <text>] [-PushOnly] [-DryRun]
#
# -PushOnly (the nightly task Workbarn-PublishNightly, 03:00): push only commits that already exist; uncommitted
# changes are left alone, because another conversation may be in the middle of editing them.
#
# The outcome is appended to data\platform\publish.log and written to data\platform\publish-state.json.
param([string]$Workspace, [string]$RunId = 'manual', [string]$Title = '', [string]$Branch = 'main', [switch]$PushOnly, [switch]$DryRun)
$ErrorActionPreference = 'Stop'
$platformRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
if (-not $Workspace) { $Workspace = $platformRoot }
$Workspace = [IO.Path]::GetFullPath($Workspace)
$stateDir = Join-Path $platformRoot 'data\platform'
[IO.Directory]::CreateDirectory($stateDir) | Out-Null
$logFile = Join-Path $stateDir 'publish.log'

# Folders and root files that hold code or its documentation. Anything else stays uncommitted.
$codePaths = @('packages', 'core', 'connectors', 'scripts', 'tools', 'docs', 'resources', 'runtime', 'tests', 'examples', '.github',
  'README.md', 'README.zh-CN.md', 'Explanation.md', 'PROJECT_MAP.md', 'CONTRIBUTING.md', 'CONTRIBUTING.zh.md',
  'AGENTS.md', 'CLAUDE.md', 'NOTICE', 'LICENSE', 'package.json', 'bun.lock', 'justfile', 'tsconfig.json',
  'vitest.config.ts', 'playwright.config.ts', 'uno.config.ts', '.gitignore')

function Write-Log([string]$message) {
  $line = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + ' [' + $RunId + '] ' + $message
  Write-Host $line
  if (-not $DryRun) { Add-Content -LiteralPath $logFile -Value $line -Encoding utf8 }
}
function Save-State([bool]$pushed, [string]$detail, [string]$commit) {
  if ($DryRun) { return }
  $state = @{ runId = $RunId; at = (Get-Date).ToUniversalTime().ToString('o'); pushed = $pushed; detail = $detail; commit = $commit }
  [IO.File]::WriteAllText((Join-Path $stateDir 'publish-state.json'), ($state | ConvertTo-Json), [Text.UTF8Encoding]::new($false))
}
function Invoke-Git([string[]]$arguments) {
  $previous = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  $out = & git -C $Workspace @arguments 2>&1 | ForEach-Object { "$_" }
  $code = $LASTEXITCODE; $ErrorActionPreference = $previous
  return [pscustomobject]@{ Code = $code; Text = ($out -join "`n").Trim() }
}

try {
  if (-not (Test-Path -LiteralPath (Join-Path $Workspace '.git'))) { throw 'not a git repository: ' + $Workspace }
  $remote = Invoke-Git @('remote', 'get-url', 'origin')
  if ($remote.Code -ne 0) { throw 'no "origin" remote' }
  $current = (Invoke-Git @('rev-parse', '--abbrev-ref', 'HEAD')).Text
  if ($current -ne $Branch) { Write-Log ('skipped: on branch ' + $current + ', only ' + $Branch + ' is published'); Save-State $false ('branch ' + $current) ''; exit 0 }

  # Leftover changes of this release, limited to the code folders.
  $existing = @($codePaths | Where-Object { Test-Path -LiteralPath (Join-Path $Workspace $_) })
  $pending = (Invoke-Git (@('status', '--porcelain', '--') + $existing)).Text
  if ($pending -and $PushOnly) { Write-Log ('push only: ' + @($pending -split "`n").Count + ' uncommitted code file(s) left for their own install') }
  elseif ($pending) {
    $count = @($pending -split "`n").Count
    if ($DryRun) { Write-Log ('would commit ' + $count + ' changed code file(s)') }
    else {
      [void](Invoke-Git (@('add', '--') + $existing))
      $subject = 'chore(release): publish ' + $RunId
      $body = if ($Title) { $Title } else { 'Source of the installed release ' + $RunId + '.' }
      $commit = Invoke-Git @('commit', '-m', $subject, '-m', $body)
      if ($commit.Code -ne 0) { throw ('commit failed: ' + $commit.Text) }
      Write-Log ('committed ' + $count + ' changed code file(s)')
    }
  }
  $other = (Invoke-Git @('status', '--porcelain')).Text
  if ($other -and -not $PushOnly) { Write-Log ('left uncommitted (outside the code folders): ' + ((@($other -split "`n") | Select-Object -First 5) -join '; ')) }

  $fetch = Invoke-Git @('fetch', 'origin', $Branch)
  if ($fetch.Code -ne 0) { throw ('fetch failed: ' + $fetch.Text) }
  $behind = [int](Invoke-Git @('rev-list', '--count', ('HEAD..origin/' + $Branch))).Text
  $ahead = [int](Invoke-Git @('rev-list', '--count', ('origin/' + $Branch + '..HEAD'))).Text
  $head = (Invoke-Git @('rev-parse', '--short', 'HEAD')).Text
  if ($behind -gt 0) {
    Write-Log ('not pushed: ' + $Branch + ' on the remote has ' + $behind + ' commit(s) this copy lacks; merge them first (never force-pushed)')
    Save-State $false ('remote ahead by ' + $behind) $head; exit 0
  }
  if ($ahead -eq 0) { Write-Log 'nothing to publish: the remote already has this source'; Save-State $true 'up to date' $head; exit 0 }
  if ($DryRun) { Write-Log ('would push ' + $ahead + ' commit(s) to origin/' + $Branch + ' (pre-push privacy check runs first)'); exit 0 }
  # The pre-push hook runs the privacy check and refuses the push when it finds anything private.
  $push = Invoke-Git @('push', 'origin', ('HEAD:' + $Branch))
  if ($push.Code -ne 0) { throw ('push refused: ' + $push.Text) }
  Write-Log ('pushed ' + $ahead + ' commit(s) to origin/' + $Branch + ' at ' + $head)
  Save-State $true ('pushed ' + $ahead + ' commit(s)') $head
  exit 0
} catch {
  # Publishing never undoes an install; it reports and the next install (or a manual run) tries again.
  Write-Log ('NOT published: ' + $_.Exception.Message)
  Save-State $false $_.Exception.Message ''
  exit 1
}
