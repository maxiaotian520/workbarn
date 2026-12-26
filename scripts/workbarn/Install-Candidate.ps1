# Installs a registered, validated Workbarn candidate from a detached terminal.
#
#   powershell -ExecutionPolicy Bypass -File scripts\workbarn\Install-Candidate.ps1 -RunId <id> [-CheckOnly]
#
# -CheckOnly : rehearse integrity verification and the data backup without closing or switching anything.
# -PruneOnly : only remove release copies beyond the newest -KeepReleases (default 3); add -DryRun to list them.
#              A successful install does the same cleanup at the end when data\platform\release-retention.json
#              ({"keep": N}) exists.
# Otherwise:
# 1. Closes Workbarn (graceful first, forced after a timeout) so the data snapshot is consistent.
# 2. Activates through IntegrationService.activate (integrity check, data backup, atomic pointer switch).
# 3. Starts the new release and confirms it is running.
# On any failure it rolls back to the previous release, restarts Workbarn and, unless
# -NoCliOnFailure is given, opens Claude Code in this terminal to continue the work.
# A failed install never leaves Workbarn closed: processes still on their way out are waited for, then it is
# started and checked (see Restore-Workbarn).
#
# Activation runs IntegrationService bundled to CommonJS inside the candidate's own electron.exe
# (ELECTRON_RUN_AS_NODE): the data backup needs better-sqlite3, which comes with the candidate.
param([string]$RunId, [switch]$CheckOnly, [switch]$NoCliOnFailure, [int]$CloseTimeoutSeconds = 45,
  [switch]$PruneOnly, [switch]$DryRun, [int]$KeepReleases = 3)
$ErrorActionPreference = 'Stop'
$platformRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
. (Join-Path $PSScriptRoot 'BuildEnvironment.ps1')
$releases = [IO.Path]::GetFullPath((Join-Path $platformRoot 'releases')) + [IO.Path]::DirectorySeparatorChar

function Remove-OldReleases {
  # Owner's rule (2026-12-21): the active release and the two before it; $KeepReleases counts all three. Each is ~1.3 GB plus a ~0.8 GB data
  # backup, and ~90 of them had nearly filled drive D. Never removed: the current and the previous release (the
  # rollback target), a release any running process uses, and directories no run in updates.json owns
  # (initial, installers, unknown ones). A removed run's data backup (data\backups\<run id>) goes with it, unless
  # current-release.json still points at that backup.
  $updates = Join-Path $platformRoot 'data\platform\updates.json'
  $script = "const s=require(process.argv[1]);process.stdout.write(JSON.stringify({current:s.currentRelease||'',previous:s.previousRelease||'',runs:(s.runs||[]).filter(r=>r.release).map(r=>({id:r.id,release:r.release}))}))"
  $state = (& (Join-Path $platformRoot 'runtime\node.exe') -e $script $updates) | ConvertFrom-Json
  $full = { param($x) if ($x) { [IO.Path]::GetFullPath([string]$x).TrimEnd('\').ToLowerInvariant() } }
  $pinned = @($state.current, $state.previous)
  $pinnedBackups = @()
  $pointer = Join-Path $platformRoot 'current-release.json'
  if (Test-Path -LiteralPath $pointer) {
    $p = Get-Content -LiteralPath $pointer -Raw | ConvertFrom-Json
    $pinned += @($p.path, $p.previous)
    $pinnedBackups += @($p.backup, $p.restoreFrom)
  }
  $pinned = @($pinned | ForEach-Object { & $full $_ } | Where-Object { $_ })
  $pinnedBackups = @($pinnedBackups | ForEach-Object { & $full $_ } | Where-Object { $_ })
  $root = $releases.TrimEnd('\').ToLowerInvariant()
  $busy = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($releases, [StringComparison]::OrdinalIgnoreCase) } |
    ForEach-Object { (Join-Path $releases ($_.Path.Substring($releases.Length).Split('\')[0])).ToLowerInvariant() } | Select-Object -Unique)
  $owned = @{}
  foreach ($r in $state.runs) {
    $dir = & $full $r.release
    if ($dir -and (Split-Path $dir -Parent) -eq $root -and (Test-Path -LiteralPath $dir)) { $owned[$dir] = $r.id }
  }
  $byAge = @(Get-ChildItem -LiteralPath $releases -Directory | Where-Object { $owned.ContainsKey($_.FullName.ToLowerInvariant()) } |
    Sort-Object CreationTime -Descending)
  $newest = @($byAge | Select-Object -First ([Math]::Max($KeepReleases, 1)) | ForEach-Object { $_.FullName.ToLowerInvariant() })
  $doomed = @($byAge | Where-Object {
      $k = $_.FullName.ToLowerInvariant()
      ($newest -notcontains $k) -and ($pinned -notcontains $k) -and ($busy -notcontains $k)
    })
  $freed = 0L; $failed = @()
  foreach ($dir in $doomed) {
    $targets = @($dir.FullName)
    $backup = Join-Path $platformRoot ('data\backups\' + $owned[$dir.FullName.ToLowerInvariant()])
    if ((Test-Path -LiteralPath $backup) -and ($pinnedBackups -notcontains (& $full $backup))) { $targets += $backup }
    foreach ($t in $targets) {
      $size = [long](Get-ChildItem -LiteralPath $t -Recurse -File -Force -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum
      if ($DryRun) { Write-Host ('  would remove {0}  ({1:N2} GB)' -f $t, ($size / 1GB)); $freed += $size; continue }
      try { Remove-Item -LiteralPath $t -Recurse -Force -ErrorAction Stop; $freed += $size }
      catch { $failed += $t; Write-Warning ('Could not remove ' + $t + ': ' + $_.Exception.Message) }
    }
  }
  $kept = @($byAge | Where-Object { $doomed -notcontains $_ } | ForEach-Object Name)
  $others = @(Get-ChildItem -LiteralPath $releases -Directory | Where-Object { -not $owned.ContainsKey($_.FullName.ToLowerInvariant()) } | ForEach-Object Name)
  $verb = if ($DryRun) { 'Would free' } else { 'Freed' }
  Write-Host ('{0} {1:N1} GB from {2} release(s) beyond the newest {3}. Kept: {4}' -f $verb, ($freed / 1GB), $doomed.Count, $KeepReleases, ($kept -join ', '))
  if ($others) { Write-Host ('Left alone (no registered run owns them): ' + ($others -join ', ')) }
  if ($failed) { Write-Host ('Not removed (in use or locked; the next install retries): ' + ($failed -join ', ')) }
}

if ($PruneOnly) {
  Remove-OldReleases
  exit 0
}
if ($RunId -notmatch '^[A-Za-z0-9._-]+$') { throw 'Invalid run id.' }
$reports = Join-Path $platformRoot ('.updates\reports\' + $RunId)
[IO.Directory]::CreateDirectory($reports) | Out-Null
$log = Join-Path $reports 'install.log'
$activationLog = Join-Path $reports 'activation.log'
Start-Transcript -LiteralPath $log -Append | Out-Null
# Windows PowerShell's ConvertFrom-Json rejects keys that differ only by case, so read the run with Node.
$runJson = & (Join-Path $platformRoot 'runtime\node.exe') -e "const s=require(process.argv[1]);const r=(s.runs||[]).find(x=>x.id===process.argv[2]);process.stdout.write(JSON.stringify(r?{workspace:r.workspace,release:r.release}:{}))" (Join-Path $platformRoot 'data\platform\updates.json') $RunId
$run = $runJson | ConvertFrom-Json
if (-not $run.workspace -or -not $run.release) { throw ('Run ' + $RunId + ' is not registered.') }
$candidate = [IO.Path]::GetFullPath($run.release)
$expectedExe = Join-Path $candidate 'Workbarn.exe'

function Get-PlatformProcesses {
  Get-Process -Name Workbarn, workbarncore -ErrorAction SilentlyContinue |
    Where-Object { $_.Path -and $_.Path.StartsWith($releases, [StringComparison]::OrdinalIgnoreCase) }
}
function Wait-PlatformExit([int]$seconds) {
  # True once no Workbarn / workbarncore process of this platform is left; false when some still are after $seconds.
  $deadline = (Get-Date).AddSeconds($seconds)
  while ((Get-PlatformProcesses) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 500 }
  return -not (Get-PlatformProcesses)
}
function New-ActivationTool {
  # Outside any node_modules tree so `better-sqlite3` resolves only through NODE_PATH.
  $work = Join-Path ([IO.Path]::GetTempPath()) ('workbarn-install-' + $RunId)
  [IO.Directory]::CreateDirectory($work) | Out-Null
  $services = ([IO.Path]::GetFullPath($run.workspace) + '\packages\desktop\src\process\services\workbarn\').Replace('\', '/')
  $entry = @'
import fs from 'node:fs';
import path from 'node:path';
import { StateStore } from '__SERVICES__stateStore';
import { IntegrationService } from '__SERVICES__IntegrationService';
import { backupDesktop, verifyRelease } from '__SERVICES__releaseSafety';
import { validateSelection } from '__SERVICES__updatePolicy';

const root = '__ROOT__';
const [command, runId, logFile] = process.argv.slice(2);
const log = (line: string) => fs.appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`);

async function main(): Promise<void> {
  const store = new StateStore(path.join(root, 'data', 'platform'));
  if (command === 'check') {
    const state = store.read();
    const run = state.runs.find((item: { id: string }) => item.id === runId);
    if (!run || run.status !== 'ready' || !run.release || !run.seal) throw new Error('Run is not a sealed ready candidate.');
    await verifyRelease(run.release, run.seal, validateSelection(state.features, run.featureIds));
    const backup = await backupDesktop(root, 'install-check-' + runId);
    fs.rmSync(backup, { recursive: true, force: true });
    log('check passed: integrity verified and data backup rehearsed');
    return;
  }
  const service = new IntegrationService(root, store);
  const next = command === 'activate' ? await service.activate(runId) : await service.rollback();
  log(`${command} done: currentRelease=${next.currentRelease}`);
}

main().catch((error: unknown) => {
  log(`${command} FAILED: ${error instanceof Error ? error.stack : String(error)}`);
  process.exit(1);
});
'@
  $entry = $entry.Replace('__SERVICES__', $services).Replace('__ROOT__', $platformRoot.Replace('\', '/'))
  $entryFile = Join-Path $work 'activate.ts'
  [IO.File]::WriteAllText($entryFile, $entry, [Text.UTF8Encoding]::new($false))
  # releaseSafety loads better-sqlite3 through a dynamic import(), which ignores NODE_PATH, so link the
  # candidate's copy of it next to the bundle.
  $modules = Join-Path $work 'node_modules'
  [IO.Directory]::CreateDirectory($modules) | Out-Null
  $link = Join-Path $modules 'better-sqlite3'
  if (Test-Path -LiteralPath $link) { [IO.Directory]::Delete($link) }
  New-Item -ItemType Junction -Path $link -Target (Join-Path $candidate '.runtime\node_modules\better-sqlite3') | Out-Null
  $bundle = Join-Path $work 'activate.cjs'
  Push-Location -LiteralPath $run.workspace
  try {
    & bun x esbuild $entryFile --bundle --platform=node --format=cjs --target=node22 --external:better-sqlite3 --external:electron ('--outfile=' + $bundle) ('--tsconfig=' + (Join-Path $run.workspace 'tsconfig.json')) --log-level=warning
    if ($LASTEXITCODE -ne 0) { throw ('Bundling the activation tool failed: ' + $LASTEXITCODE) }
  } finally { Pop-Location }
  return $bundle
}
function Invoke-Activation([string]$command) {
  $electron = Join-Path $candidate 'electron.exe'
  $previousRunAsNode = $env:ELECTRON_RUN_AS_NODE
  $previousNodePath = $env:NODE_PATH
  $previousNoAsar = $env:ELECTRON_NO_ASAR
  $env:ELECTRON_RUN_AS_NODE = '1'
  # Hash .asar archives as plain files (like the build's manifest) instead of Electron's virtual directories.
  $env:ELECTRON_NO_ASAR = '1'
  $env:NODE_PATH = Join-Path $candidate '.runtime\node_modules'
  try {
    $process = Start-Process -FilePath $electron -ArgumentList @(('"' + $script:tool + '"'), $command, $RunId, ('"' + $activationLog + '"')) -WorkingDirectory $platformRoot -NoNewWindow -Wait -PassThru
  } finally {
    $env:ELECTRON_RUN_AS_NODE = $previousRunAsNode
    $env:NODE_PATH = $previousNodePath
    $env:ELECTRON_NO_ASAR = $previousNoAsar
  }
  if (Test-Path -LiteralPath $activationLog) { Get-Content -LiteralPath $activationLog -Tail 5 | ForEach-Object { Write-Host ('  ' + $_) } }
  if ($process.ExitCode -ne 0) { throw ('Activation step "' + $command + '" failed: ' + $process.ExitCode) }
}
function Close-Workbarn {
  # Newer releases block a close they cannot attribute to the user; this file tells them the installer asked.
  $allowClose = Join-Path $platformRoot 'data\desktop\workbarn-allow-close'
  Set-Content -LiteralPath $allowClose -Value (Get-Date -Format o) -Encoding ascii
  foreach ($process in Get-PlatformProcesses | Where-Object { $_.ProcessName -eq 'Workbarn' }) {
    [void]$process.CloseMainWindow()
  }
  $deadline = (Get-Date).AddSeconds($CloseTimeoutSeconds)
  while ((Get-PlatformProcesses) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 500 }
  # An older release closes without using the request up; never leave it for the next start.
  Remove-Item -LiteralPath $allowClose -Force -ErrorAction SilentlyContinue
  $remaining = Get-PlatformProcesses
  if ($remaining) {
    Write-Host ('Forcing ' + @($remaining).Count + ' remaining Workbarn process(es) to close.')
    $remaining | Stop-Process -Force -ErrorAction SilentlyContinue
    # Dozens of forced processes need more than a moment to go (a fixed 3 seconds failed an install on 2026-11-30):
    # wait up to 30 seconds in all, forcing whatever is left once more halfway.
    if (-not (Wait-PlatformExit 15)) {
      Get-PlatformProcesses | Stop-Process -Force -ErrorAction SilentlyContinue
      [void](Wait-PlatformExit 15)
    }
  }
  if (Get-PlatformProcesses) { throw 'Workbarn did not close.' }
}
function Save-BrowserProfile {
  # A new Electron major version brings a new Chromium, which converts the browser profile (sign-ins, site data) and
  # leaves nothing an older one can read. Only then the profile is saved next to the data backup, without its caches;
  # Start-Platform.ps1 puts it back together with the data after a rollback.
  $pointer = Get-Content -LiteralPath (Join-Path $platformRoot 'current-release.json') -Raw | ConvertFrom-Json
  $major = { param($release) ([IO.File]::ReadAllText((Join-Path $release 'version'))).Trim().Split('.')[0] }
  $from = & $major $pointer.path
  $to = & $major $candidate
  if ($from -eq $to) { return }
  Write-Host ('      Electron ' + $from + ' -> ' + $to + ': saving the browser profile ...')
  $desktop = Join-Path $platformRoot 'data\desktop'
  $target = Join-Path $platformRoot ('data\backups\' + $RunId + '\profile')
  if (Test-Path -LiteralPath $target) { Remove-Item -LiteralPath $target -Recurse -Force }
  [IO.Directory]::CreateDirectory($target) | Out-Null
  foreach ($name in 'Local State', 'Preferences', 'DIPS', 'DIPS-wal', 'SharedStorage', 'SharedStorage-wal') {
    $file = Join-Path $desktop $name
    if (Test-Path -LiteralPath $file -PathType Leaf) { Copy-Item -LiteralPath $file -Destination $target }
  }
  foreach ($name in 'Network', 'Local Storage', 'Session Storage', 'Shared Dictionary', 'IndexedDB', 'Partitions') {
    $folder = Join-Path $desktop $name
    if (-not (Test-Path -LiteralPath $folder -PathType Container)) { continue }
    & robocopy $folder (Join-Path $target $name) /E /XJ /MT:8 /R:2 /W:1 /NFL /NDL /NJH /NJS /NP /XD Cache 'Code Cache' GPUCache DawnGraphiteCache DawnWebGPUCache | Out-Null
    # robocopy: 8 and above mean that something was not copied.
    if ($LASTEXITCODE -ge 8) { throw ('The browser profile could not be saved (' + $name + ', robocopy ' + $LASTEXITCODE + ').') }
  }
}
function Restore-Workbarn {
  # After a failed install Workbarn must be running again. Processes that were told to close may still be on their
  # way out: a start made now would quit against them (single-instance lock) and nothing would be left running, so
  # they are waited for first. A Workbarn that never closed is left as it is.
  if ($script:closing) { [void](Wait-PlatformExit 30) }
  foreach ($attempt in 1..2) {
    if (-not (Get-Process -Name Workbarn -ErrorAction SilentlyContinue)) {
      Write-Host ('Starting Workbarn again (attempt ' + $attempt + ') ...')
      & (Join-Path $PSScriptRoot 'Start-Platform.ps1')
    }
    # It must stay up, not only show up.
    Start-Sleep -Seconds 12
    if (Get-Process -Name Workbarn -ErrorAction SilentlyContinue) { Write-Host 'Workbarn is running.'; return }
  }
  Write-Host 'Workbarn is NOT running; start it from Workbarn.exe.' -ForegroundColor Red
}
function Update-Worker {
  # The weekly scheduled check (and the in-app catch-up) run runtime\update-worker.cjs, not the release,
  # so rebuild it from the activated source; the old file is only replaced after a successful bundle.
  $target = Join-Path $platformRoot 'runtime\update-worker.cjs'
  $temporary = $target + '.new'
  Push-Location -LiteralPath $run.workspace
  try {
    & bun x esbuild 'packages/desktop/src/process/services/workbarn/updates/updateWorker.ts' --bundle --platform=node --format=cjs --external:better-sqlite3 ('--outfile=' + $temporary) ('--tsconfig=' + (Join-Path $run.workspace 'tsconfig.json')) --log-level=warning
    if ($LASTEXITCODE -ne 0) { throw ('Bundling the update worker failed: ' + $LASTEXITCODE) }
  } finally { Pop-Location }
  Move-Item -LiteralPath $temporary -Destination $target -Force
}
function Wait-Backend([string]$exe) {
  # A window alone does not mean Workbarn works: its backend can refuse the database and exit (2026-12-16), and the
  # window then only shows an error. The same backend process must listen for 10 seconds. A backend that is alive but
  # still upgrading a large database gets up to 10 minutes; one that stays away for 90 seconds has failed.
  $folder = (Split-Path $exe -Parent).TrimEnd('\') + '\'
  $deadline = (Get-Date).AddMinutes(10)
  $lastSeen = Get-Date
  $steady = 0
  $since = $null
  while ((Get-Date) -lt $deadline) {
    $core = @(Get-Process -Name workbarncore -ErrorAction SilentlyContinue |
      Where-Object { $_.Path -and $_.Path.StartsWith($folder, [StringComparison]::OrdinalIgnoreCase) })
    if ($core.Count) { $lastSeen = Get-Date }
    $listening = @($core | Where-Object { Get-NetTCPConnection -State Listen -OwningProcess $_.Id -ErrorAction SilentlyContinue } | ForEach-Object Id)
    if ($listening.Count -and $listening -contains $steady) {
      if (((Get-Date) - $since).TotalSeconds -ge 10) { return $true }
    } elseif ($listening.Count) { $steady = $listening[0]; $since = Get-Date }
    else { $steady = 0 }
    if (((Get-Date) - $lastSeen).TotalSeconds -ge 90) { return $false }
    Start-Sleep -Seconds 2
  }
  return $false
}
function Wait-Release([string]$exe) {
  # A new-release process that shows up and exits again (e.g. because an old instance still holds the single-instance
  # lock) is not a successful start: require it to stay up with no Workbarn from any other release running.
  $deadline = (Get-Date).AddSeconds(90)
  while ((Get-Date) -lt $deadline) {
    $running = @(Get-Process -Name Workbarn -ErrorAction SilentlyContinue | Where-Object { $_.Path })
    $others = @($running | Where-Object { $_.Path -ine $exe })
    if ($others.Count) {
      Write-Host ('Closing ' + $others.Count + ' Workbarn process(es) still running from another release: ' + (($others | Select-Object -ExpandProperty Path -Unique) -join ', '))
      $others | Stop-Process -Force -ErrorAction SilentlyContinue
      Start-Sleep -Seconds 2
      & (Join-Path $PSScriptRoot 'Start-Platform.ps1')
    } elseif (($running | Where-Object { $_.Path -ieq $exe }).Count) {
      Start-Sleep -Seconds 10
      $after = @(Get-Process -Name Workbarn -ErrorAction SilentlyContinue | Where-Object { $_.Path })
      if (($after | Where-Object { $_.Path -ieq $exe }).Count -and -not ($after | Where-Object { $_.Path -ine $exe }).Count) { return $true }
    }
    Start-Sleep -Seconds 1
  }
  return $false
}

$switched = $false
# Set once this install has asked Workbarn to close.
$script:closing = $false
try {
  Write-Host '[0/4] Preparing the activation tool ...'
  $script:tool = New-ActivationTool
  if ($CheckOnly) {
    Invoke-Activation 'check'
    Write-Host ('Check passed for ' + $RunId + ': integrity verified and data backup rehearsed. Nothing was switched.') -ForegroundColor Green
    Stop-Transcript | Out-Null
    exit 0
  }
  # The data backup takes about 3 GB. Find out before anything is closed, not halfway through the switch.
  & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'Clean-Leftovers.ps1') -NeedFreeGB 5
  if ($LASTEXITCODE -eq 3) { throw 'Less than 5 GB free on the drive, also after removing build leftovers. Nothing was changed.' }
  Write-Host ('[1/4] Closing Workbarn before installing ' + $RunId + ' ...')
  $script:closing = $true
  Close-Workbarn
  Write-Host '[2/4] Verifying integrity, backing up data and switching release ...'
  Save-BrowserProfile
  Invoke-Activation 'activate'
  $switched = $true
  Write-Host '      Refreshing the weekly update worker from the activated source ...'
  try { Update-Worker } catch { Write-Warning ('Update worker not refreshed; weekly checks keep the previous worker: ' + $_.Exception.Message) }
  Write-Host '[3/4] Starting the new release ...'
  # Something may have reopened the old release while step 2 ran (it takes minutes); close it again first, or the new
  # release would quit against the old instance and the old one would keep running.
  if (Get-PlatformProcesses) {
    Write-Host '      Workbarn was reopened during the switch; closing it again ...'
    Close-Workbarn
  }
  & (Join-Path $PSScriptRoot 'Start-Platform.ps1')
  if (-not (Wait-Release $expectedExe)) { throw 'The new release did not start within 90 seconds.' }
  Write-Host '      Waiting for the backend to answer ...'
  if (-not (Wait-Backend $expectedExe)) { throw 'The window opened, but the backend does not run. See data\desktop\logs.' }
  Write-Host ('[4/4] Installed ' + $RunId + '. Workbarn is running from ' + $expectedExe) -ForegroundColor Green
  # Every installed release publishes its source (code only) to the git remote; a failed push never undoes the install.
  Write-Host '      Publishing the source to GitHub ...'
  try {
    & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'Publish-Source.ps1') -Workspace $run.workspace -RunId $RunId
    if ($LASTEXITCODE -ne 0) { Write-Warning 'Source not published; see data\platform\publish.log. The next install tries again.' }
  } catch { Write-Warning ('Source not published: ' + $_.Exception.Message) }
  # Only once the owner has set the rule: data\platform\release-retention.json = {"keep": N}.
  $retention = Join-Path $platformRoot 'data\platform\release-retention.json'
  if (Test-Path -LiteralPath $retention) {
    try {
      $KeepReleases = [int](Get-Content -LiteralPath $retention -Raw | ConvertFrom-Json).keep
      if ($KeepReleases -lt 2) { throw 'keep must be at least 2' }
      Write-Host ('      Removing release copies beyond the newest ' + $KeepReleases + ' ...')
      Remove-OldReleases
    } catch { Write-Warning ('Old releases not cleaned up; the next install retries: ' + $_.Exception.Message) }
  }
  # Then what the build and its tests left behind, and the data backups beyond the newest two.
  Write-Host '      Removing build and test leftovers ...'
  try { & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'Clean-Leftovers.ps1') }
  catch { Write-Warning ('Leftovers not cleaned up; the nightly run retries: ' + $_.Exception.Message) }
  Stop-Transcript | Out-Null
  # Success needs no terminal: close this window (launch with -NoExit only to keep it for debugging).
  Start-Sleep -Seconds 3
  [Environment]::Exit(0)
} catch {
  Write-Host ('INSTALL FAILED: ' + $_.Exception.Message) -ForegroundColor Red
  if ($CheckOnly) { Stop-Transcript | Out-Null; exit 1 }
  try {
    if ($switched) {
      Close-Workbarn
      Invoke-Activation 'rollback'
      Write-Host 'Rolled back to the previous release; its data snapshot is restored on start.'
    }
  } catch {
    Write-Host ('Recovery step failed: ' + $_.Exception.Message) -ForegroundColor Red
  }
  # Also when the rollback itself failed: Workbarn is started from whatever release the pointer names.
  try { Restore-Workbarn } catch { Write-Host ('Workbarn could not be started again: ' + $_.Exception.Message) -ForegroundColor Red }
  Stop-Transcript | Out-Null
  if (-not $NoCliOnFailure) {
    $claude = if ($env:CLAUDE_CLI_PATH) { $env:CLAUDE_CLI_PATH } else { Join-Path $env:USERPROFILE '.local\bin\claude.exe' }
    Set-Location -LiteralPath $platformRoot
    & $claude ('Installing Workbarn candidate ' + $RunId + ' failed. Read ' + $log + ' and ' + $activationLog + ', find the cause, fix it in the active source workspace, then rebuild and reinstall following the standing rule in Explanation.md. Reply to the user in simple Chinese.')
  }
  exit 1
}
