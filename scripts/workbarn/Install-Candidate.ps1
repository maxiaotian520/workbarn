# Prepares a registered, validated Workbarn candidate; Workbarn itself is never closed by it.
#
#   powershell -ExecutionPolicy Bypass -File scripts\workbarn\Install-Candidate.ps1 -RunId <id> [-CheckOnly]
#
# Owner's rule (2026-12-29): an update must not disturb the Workbarn in use. Without a switch this script only gets the
# candidate READY: it verifies every file, writes data\platform\pending-release.json and tells the user. The change
# itself happens when the user has quit Workbarn (or restarted the computer) and opens it again: Start-Platform.ps1
# then runs this script with -Finish. There is no switch that closes a running Workbarn; do not add one.
#
# -CheckOnly : rehearse integrity verification and the data backup without preparing or switching anything.
# -Finish    : (Start-Platform.ps1 only) back up the data, switch, start the new release and confirm it is running.
#              Does nothing while Workbarn runs. On any failure it returns to the previous release, starts it and
#              leaves data\platform\pending-release.failed.json for the notice in the app.
# -PruneOnly : only remove release copies beyond the newest -KeepReleases (default 3); add -DryRun to list them.
#              A finished install does the same cleanup at the end when data\platform\release-retention.json
#              ({"keep": N}) exists.
#
# Activation runs IntegrationService bundled to CommonJS inside the candidate's own electron.exe
# (ELECTRON_RUN_AS_NODE): the data backup needs better-sqlite3, which comes with the candidate. The bundle is made
# while preparing and kept, so finishing does not depend on the state of the source folder.
# -NoCliOnFailure is accepted for older callers; a failure no longer opens a terminal.
param([string]$RunId, [switch]$CheckOnly, [switch]$Finish, [switch]$NoCliOnFailure,
  [switch]$PruneOnly, [switch]$DryRun, [int]$KeepReleases = 3)
$ErrorActionPreference = 'Stop'
$platformRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
. (Join-Path $PSScriptRoot 'BuildEnvironment.ps1')
$releases = [IO.Path]::GetFullPath((Join-Path $platformRoot 'releases')) + [IO.Path]::DirectorySeparatorChar
$pendingFile = Join-Path $platformRoot 'data\platform\pending-release.json'
$failedFile = Join-Path $platformRoot 'data\platform\pending-release.failed.json'
$noticeScript = Join-Path $PSScriptRoot 'Show-UpdateNotice.ps1'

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
  # The release that is ready and waits for the next start.
  if (Test-Path -LiteralPath $pendingFile) { $pinned += (Get-Content -LiteralPath $pendingFile -Raw | ConvertFrom-Json).release }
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
if ($Finish) {
  if (-not (Test-Path -LiteralPath $pendingFile)) { exit 0 }
  $pending = Get-Content -LiteralPath $pendingFile -Raw | ConvertFrom-Json
  $RunId = [string]$pending.runId
}
if ($RunId -notmatch '^[A-Za-z0-9._-]+$') { throw 'Invalid run id.' }
$reports = Join-Path $platformRoot ('.updates\reports\' + $RunId)
[IO.Directory]::CreateDirectory($reports) | Out-Null
$log = Join-Path $reports 'install.log'
$activationLog = Join-Path $reports 'activation.log'
Start-Transcript -LiteralPath $log -Append | Out-Null
# Windows PowerShell's ConvertFrom-Json rejects keys that differ only by case, so read the run with Node.
$runJson = & (Join-Path $platformRoot 'runtime\node.exe') -e "const s=require(process.argv[1]);const r=(s.runs||[]).find(x=>x.id===process.argv[2]);const f=r&&(s.features||[]).find(x=>(r.featureIds||[]).includes(x.id));process.stdout.write(JSON.stringify(r?{workspace:r.workspace,release:r.release,title:f?f.title:''}:{}))" (Join-Path $platformRoot 'data\platform\updates.json') $RunId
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
  # Kept with the candidate's reports: -Finish uses it later, whatever happened to the source folder meanwhile.
  $work = Join-Path $reports 'activation'
  [IO.Directory]::CreateDirectory($work) | Out-Null
  $services = ([IO.Path]::GetFullPath($run.workspace) + '\packages\desktop\src\process\services\workbarn\').Replace('\', '/')
  $entry = @'
import fs from 'node:fs';
import path from 'node:path';
import { StateStore } from '__SERVICES__stateStore';
import { IntegrationService } from '__SERVICES__IntegrationService';
import { backupDesktop, releaseStamp, verifyRelease } from '__SERVICES__releaseSafety';
import { validateSelection } from '__SERVICES__updatePolicy';

const root = '__ROOT__';
const [command, runId, logFile, stamp] = process.argv.slice(2);
const log = (line: string) => fs.appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`);

async function main(): Promise<void> {
  const store = new StateStore(path.join(root, 'data', 'platform'));
  if (command === 'check' || command === 'verify') {
    const state = store.read();
    const run = state.runs.find((item: { id: string }) => item.id === runId);
    if (!run || run.status !== 'ready' || !run.release || !run.seal) throw new Error('Run is not a sealed ready candidate.');
    await verifyRelease(run.release, run.seal, validateSelection(state.features, run.featureIds));
    if (command === 'verify') {
      // What the files look like right after every one of them was checked; finishing compares only this.
      fs.writeFileSync(path.join(path.dirname(logFile), 'activation', 'stamp.txt'), await releaseStamp(run.release));
      log('verified: every file matches the build');
      return;
    }
    const backup = await backupDesktop(root, 'install-check-' + runId);
    fs.rmSync(backup, { recursive: true, force: true });
    log('check passed: integrity verified and data backup rehearsed');
    return;
  }
  const service = new IntegrationService(root, store);
  const next = command === 'activate' ? await service.activate(runId, stamp) : await service.rollback();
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
  $bundle = Join-Path $work 'activate.cjs'
  Push-Location -LiteralPath $run.workspace
  try {
    & bun x esbuild $entryFile --bundle --platform=node --format=cjs --target=node22 --external:better-sqlite3 --external:electron ('--outfile=' + $bundle) ('--tsconfig=' + (Join-Path $run.workspace 'tsconfig.json')) --log-level=warning
    if ($LASTEXITCODE -ne 0) { throw ('Bundling the activation tool failed: ' + $LASTEXITCODE) }
  } finally { Pop-Location }
  return $bundle
}
function Remove-ModuleLink([string]$link) {
  # Only ever the junction itself: a recursive delete would follow it into the release.
  if (Test-Path -LiteralPath $link) { [IO.Directory]::Delete($link) }
}
function Invoke-Activation([string]$command, [string]$stamp = '') {
  # releaseSafety loads better-sqlite3 through a dynamic import(), which ignores NODE_PATH, so the candidate's copy
  # is linked next to the bundle for as long as the tool runs.
  $modules = Join-Path (Split-Path $script:tool -Parent) 'node_modules'
  [IO.Directory]::CreateDirectory($modules) | Out-Null
  $link = Join-Path $modules 'better-sqlite3'
  Remove-ModuleLink $link
  New-Item -ItemType Junction -Path $link -Target (Join-Path $candidate '.runtime\node_modules\better-sqlite3') | Out-Null
  $electron = Join-Path $candidate 'electron.exe'
  $previousRunAsNode = $env:ELECTRON_RUN_AS_NODE
  $previousNodePath = $env:NODE_PATH
  $previousNoAsar = $env:ELECTRON_NO_ASAR
  $env:ELECTRON_RUN_AS_NODE = '1'
  # Hash .asar archives as plain files (like the build's manifest) instead of Electron's virtual directories.
  $env:ELECTRON_NO_ASAR = '1'
  $env:NODE_PATH = Join-Path $candidate '.runtime\node_modules'
  try {
    $process = Start-Process -FilePath $electron -ArgumentList @(('"' + $script:tool + '"'), $command, $RunId, ('"' + $activationLog + '"'), $(if ($stamp) { $stamp } else { '-' })) -WorkingDirectory $platformRoot -NoNewWindow -Wait -PassThru
  } finally {
    $env:ELECTRON_RUN_AS_NODE = $previousRunAsNode
    $env:NODE_PATH = $previousNodePath
    $env:ELECTRON_NO_ASAR = $previousNoAsar
    Remove-ModuleLink $link
  }
  if (Test-Path -LiteralPath $activationLog) { Get-Content -LiteralPath $activationLog -Tail 5 | ForEach-Object { Write-Host ('  ' + $_) } }
  if ($process.ExitCode -ne 0) { throw ('Activation step "' + $command + '" failed: ' + $process.ExitCode) }
}
function Stop-FailedRelease {
  # The new release did not come up: end what is left of it before going back. Only processes of the candidate itself,
  # which this script started a moment ago; never another Workbarn.
  $folder = $candidate.TrimEnd('\') + '\'
  foreach ($attempt in 1..3) {
    $left = @(Get-PlatformProcesses | Where-Object { $_.Path.StartsWith($folder, [StringComparison]::OrdinalIgnoreCase) })
    if (-not $left.Count) { return }
    $left | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 5
  }
  throw 'The new release could not be ended.'
}
function Test-WorkbarnOpen { [bool](Get-PlatformProcesses | Where-Object { $_.ProcessName -eq 'Workbarn' }) }
function Write-Json([string]$file, $value) {
  # Written aside and moved into place: the app may read it at any moment.
  [IO.File]::WriteAllText($file + '.tmp', ($value | ConvertTo-Json -Depth 5), [Text.UTF8Encoding]::new($false))
  Move-Item -LiteralPath ($file + '.tmp') -Destination $file -Force
}
function Assert-Newest {
  # Several conversations build releases. One built before the release in use, or before the one already waiting, would
  # take newer changes away again.
  $built = { param($release) $file = Join-Path $release 'validation.json'; if (Test-Path -LiteralPath $file) { (Get-Item -LiteralPath $file).LastWriteTimeUtc } }
  $mine = & $built $candidate
  foreach ($file in @($pendingFile, (Join-Path $platformRoot 'current-release.json'))) {
    if (-not (Test-Path -LiteralPath $file)) { continue }
    $entry = Get-Content -LiteralPath $file -Raw | ConvertFrom-Json
    $other = if ($entry.release) { [string]$entry.release } else { [string]$entry.path }
    if (-not $other -or [IO.Path]::GetFullPath($other) -ieq $candidate) { continue }
    $theirs = & $built $other
    if ($mine -and $theirs -and $mine -lt $theirs) { throw ('A newer release is already there: ' + (Split-Path $other -Leaf) + '. Build again from the present source.') }
  }
}
function Show-Notice([string]$kind) {
  # Its own hidden process: it shows itself and ends by itself. A missing notice never stops an install.
  try {
    Start-Process powershell.exe -WindowStyle Hidden -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"' + $noticeScript + '"'), '-Kind', $kind, '-ParentId', $PID)
  } catch { Write-Warning ('Notice not shown: ' + $_.Exception.Message) }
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
  # After a failed install Workbarn must be running again.
  foreach ($attempt in 1..2) {
    if (-not (Test-WorkbarnOpen)) {
      Write-Host ('Starting Workbarn again (attempt ' + $attempt + ') ...')
      & (Join-Path $PSScriptRoot 'Start-Platform.ps1') -SkipPending
    }
    # It must stay up, not only show up.
    Start-Sleep -Seconds 12
    if (Test-WorkbarnOpen) { Write-Host 'Workbarn is running.'; return }
  }
  Write-Host 'Workbarn is NOT running; start it from Workbarn.exe.' -ForegroundColor Red
}
function Sync-SharedWorkers([string]$from, [string]$saveTo) {
  # Helper programs all releases share (runtime\*.cjs, codex-memory.exe). A build leaves its copies inside the release;
  # they replace the shared ones only now, with Workbarn closed. The replaced ones are kept for a rollback.
  if (-not (Test-Path -LiteralPath $from)) { return }
  $shared = Join-Path $platformRoot 'runtime'
  if ($saveTo) { [IO.Directory]::CreateDirectory($saveTo) | Out-Null }
  foreach ($file in Get-ChildItem -LiteralPath $from -File) {
    $target = Join-Path $shared $file.Name
    if (Test-Path -LiteralPath $target) {
      if ($saveTo) { Copy-Item -LiteralPath $target -Destination $saveTo -Force }
      if ($file.Extension -eq '.exe') {
        Get-ChildItem -LiteralPath $shared -Filter ($file.Name + '.running*') | Remove-Item -Force -ErrorAction SilentlyContinue
        # Windows refuses to overwrite a program that still runs, but lets it be renamed.
        try { [IO.File]::Open($target, 'Open', 'ReadWrite', 'None').Dispose() } catch { Rename-Item -LiteralPath $target -NewName ($file.Name + '.running-' + [DateTime]::Now.Ticks) }
      }
    }
    Copy-Item -LiteralPath $file.FullName -Destination ($target + '.new') -Force
    Move-Item -LiteralPath ($target + '.new') -Destination $target -Force
  }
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
  # A new-release process that shows up and exits again is not a successful start: it has to stay up.
  $deadline = (Get-Date).AddSeconds(90)
  while ((Get-Date) -lt $deadline) {
    $mine = { @(Get-Process -Name Workbarn -ErrorAction SilentlyContinue | Where-Object { $_.Path -ieq $exe }).Count }
    if (& $mine) {
      Start-Sleep -Seconds 10
      if (& $mine) { return $true }
    }
    Start-Sleep -Seconds 1
  }
  return $false
}

if (-not $Finish) {
  try {
    Write-Host '[1/2] Preparing the activation tool ...'
    $script:tool = New-ActivationTool
    if ($CheckOnly) {
      Invoke-Activation 'check'
      Write-Host ('Check passed for ' + $RunId + ': integrity verified and data backup rehearsed. Nothing was switched.') -ForegroundColor Green
    } else {
      Assert-Newest
      # The data backup of the switch takes about 3 GB; say so now, not when the user opens Workbarn.
      & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'Clean-Leftovers.ps1') -NeedFreeGB 5
      if ($LASTEXITCODE -eq 3) { throw 'Less than 5 GB free on the drive, also after removing build leftovers. Nothing was changed.' }
      Write-Host '[2/2] Verifying every file of the candidate ...'
      Invoke-Activation 'verify'
      Write-Json $pendingFile ([ordered]@{ runId = $RunId; release = $candidate; title = [string]$run.title; readyAt = (Get-Date).ToUniversalTime().ToString('o') })
      Remove-Item -LiteralPath $failedFile -Force -ErrorAction SilentlyContinue
      Show-Notice 'ready'
      Write-Host ('READY ' + $RunId + '. Workbarn was not touched. The new release starts the next time the user quits Workbarn and opens it again, or after restarting the computer.') -ForegroundColor Green
    }
    Stop-Transcript | Out-Null
    exit 0
  } catch {
    Write-Host ('PREPARING FAILED: ' + $_.Exception.Message + ' The Workbarn in use was not changed.') -ForegroundColor Red
    Stop-Transcript | Out-Null
    exit 1
  }
}

# -Finish: the user opened Workbarn and a prepared release is waiting. One at a time: a second double-click ends here.
$single = New-Object Threading.Mutex($false, ('Local\WorkbarnFinish-' + [Math]::Abs($platformRoot.ToLowerInvariant().GetHashCode())))
$mine = $false
try { $mine = $single.WaitOne(0) } catch [Threading.AbandonedMutexException] { $mine = $true }
if (-not $mine) { Stop-Transcript -ErrorAction SilentlyContinue | Out-Null; exit 0 }
$switched = $false
$savedWorkers = Join-Path $platformRoot ('data\backups\' + $RunId + '\runtime')
try {
  # The last processes of a Workbarn that was just quit need a moment. One that stays open is in use: leave it alone.
  if (-not (Wait-PlatformExit 30) -and (Test-WorkbarnOpen)) {
    Write-Host 'Workbarn is open; the new release keeps waiting.'
    Stop-Transcript | Out-Null
    exit 0
  }
  Show-Notice 'finishing'
  # A backend without its window belongs to a Workbarn that is gone.
  Get-PlatformProcesses | Where-Object { $_.ProcessName -eq 'workbarncore' } | Stop-Process -Force -ErrorAction SilentlyContinue
  if (-not (Wait-PlatformExit 15)) { throw 'Workbarn is still closing.' }
  $script:tool = Join-Path $reports 'activation\activate.cjs'
  $stampFile = Join-Path $reports 'activation\stamp.txt'
  if (-not (Test-Path -LiteralPath $script:tool) -or -not (Test-Path -LiteralPath $stampFile)) { throw 'The prepared files are missing.' }
  Write-Host ('[1/3] Backing up the data and switching to ' + $RunId + ' ...')
  Save-BrowserProfile
  Invoke-Activation 'activate' ([IO.File]::ReadAllText($stampFile).Trim())
  $switched = $true
  Remove-Item -LiteralPath $pendingFile -Force
  Sync-SharedWorkers (Join-Path $candidate 'resources\workbarn\shared-runtime') $savedWorkers
  Write-Host '[2/3] Starting the new release ...'
  & (Join-Path $PSScriptRoot 'Start-Platform.ps1') -SkipPending
  if (-not (Wait-Release $expectedExe)) { throw 'The new release did not start within 90 seconds.' }
  Write-Host '      Waiting for the backend to answer ...'
  if (-not (Wait-Backend $expectedExe)) { throw 'The window opened, but the backend does not run. See data\desktop\logs.' }
  Write-Host ('[3/3] Installed ' + $RunId + '. Workbarn is running from ' + $expectedExe) -ForegroundColor Green
} catch {
  $reason = $_.Exception.Message
  Write-Host ('INSTALL FAILED: ' + $reason) -ForegroundColor Red
  # Never tried again by itself: every start would fail the same way.
  Remove-Item -LiteralPath $pendingFile -Force -ErrorAction SilentlyContinue
  try { Write-Json $failedFile ([ordered]@{ runId = $RunId; title = [string]$run.title; error = $reason; failedAt = (Get-Date).ToUniversalTime().ToString('o'); log = $log }) } catch {}
  try {
    if ($switched) {
      Stop-FailedRelease
      Invoke-Activation 'rollback'
      Sync-SharedWorkers $savedWorkers ''
      Write-Host 'Returned to the previous release; its data snapshot is restored on start.'
    }
  } catch { Write-Host ('Recovery step failed: ' + $_.Exception.Message) -ForegroundColor Red }
  # Also when the rollback itself failed: Workbarn is started from whatever release the pointer names.
  try { Restore-Workbarn } catch { Write-Host ('Workbarn could not be started again: ' + $_.Exception.Message) -ForegroundColor Red }
  Stop-Transcript | Out-Null
  exit 1
}
# The new release runs; the rest is housekeeping and never undoes the install.
(Get-Process -Id $PID).PriorityClass = 'BelowNormal'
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
exit 0
