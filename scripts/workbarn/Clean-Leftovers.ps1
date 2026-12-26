# Removes what builds, tests and installs leave behind, so the drive stays free. Runs by itself at three moments:
# before a build (Build-Platform.ps1), after a successful install (Install-Candidate.ps1) and every night
# (scheduled task Workbarn-PublishNightly). By hand:
#
#   powershell -ExecutionPolicy Bypass -File scripts\workbarn\Clean-Leftovers.ps1 [-DryRun] [-NeedFreeGB 8] [-Weekly Now]
#
# Removed, only when it is old enough that no running build can still need it and no process uses it:
#   1. release folders no registered run owns (failed or abandoned builds), older than a day;
#      registered releases are Install-Candidate.ps1's business (release-retention.json "keep")
#   2. data backups taken by installs, beyond the newest 2 (release-retention.json "keepBackups"), and rehearsals
#   3. folders the tests and the packaged-app validation create under reports\
#   4. finished build worktrees and build scripts under .tmp\ (a worktree with uncommitted or unmerged work stays)
#   5. one-off scheduled tasks (Workbarn-build-*, Workbarn-install-*) that will never run again
#   6. the backend's debug build output when it is large or the drive is short, and old build temp files
# Once a week (owner's rule, 2026-12-21) the first run from Monday on also does the deep part, so a Monday with the
# computer off is made up for later. -Weekly Now forces it, -Weekly Never leaves it out; a run before a build never does it.
#   7. release copies beyond release-retention.json "keep" (the active one and the ones before it), if an install left any
#   8. Workbarn's temporary folder: what tests and builds left there after a day, anything else after 7 days untouched.
#      Chat attachments (workbarn) and explanation pictures (explain-images) stay: old conversations show them
#   9. throwaway app profiles that window checks left under data\artifacts\platform, after 14 days
#  10. then weekly-scan.mjs writes the report: growth, source files nothing uses, and what only the owner can decide
# Every run also checks the map's tool catalogue against what is installed (tool-catalog.mjs).
# Never touched: conversations, memory, settings, sources, hand-made backups, anything this list does not name.
#
# Exit code 0: done. 3: done, but less than -NeedFreeGB is free. The outcome goes to data\platform\cleanup.log.
# ASCII only: Windows PowerShell 5.1 reads a file without BOM in the system code page.
param([switch]$DryRun, [double]$NeedFreeGB = 0, [string]$PlatformRoot, [switch]$SkipTasks,
  [ValidateSet('Auto', 'Now', 'Never')][string]$Weekly = 'Auto')
$ErrorActionPreference = 'Stop'

$DebugLimitGB = 10      # the debug output of core\target is dropped above this size ...
$ShortOfSpaceGB = 20    # ... or whenever less than this is free
$KeepBackups = 2

if (-not $PlatformRoot) { $PlatformRoot = Join-Path $PSScriptRoot '..\..' }
$PlatformRoot = [IO.Path]::GetFullPath($PlatformRoot).TrimEnd('\')
$now = Get-Date
$script:freed = 0L
$script:lines = New-Object System.Collections.Generic.List[string]
function Say([string]$text) { Write-Host ('      ' + $text); $script:lines.Add($text) }
function Read-Json([string]$file) {
  if (-not (Test-Path -LiteralPath $file)) { return $null }
  try { return (Get-Content -LiteralPath $file -Raw -Encoding UTF8 | ConvertFrom-Json) } catch { return $null }
}
function Full([string]$path) { if ($path) { [IO.Path]::GetFullPath($path).TrimEnd('\').ToLowerInvariant() } }
function FreeGB { (New-Object IO.DriveInfo ([IO.Path]::GetPathRoot($PlatformRoot))).AvailableFreeSpace / 1GB }
function Older($item, [double]$hours) { $item.CreationTime -lt $now.AddHours(-$hours) -and $item.LastWriteTime -lt $now.AddHours(-$hours) }

$processes = @(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID } | Select-Object Name, ExecutablePath, CommandLine)
function InUse([string]$path) {
  $needle = $path.TrimEnd('\')
  foreach ($p in $processes) {
    if ($p.ExecutablePath -and $p.ExecutablePath.StartsWith($needle + '\', [StringComparison]::OrdinalIgnoreCase)) { return $true }
    if ($p.CommandLine -and $p.CommandLine.Replace('/', '\').IndexOf($needle, [StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true }
  }
  return $false
}
function Measure-Tree([string]$path) {
  # Does not walk through links, so shared dependency folders are not counted.
  $total = 0L
  $stack = New-Object System.Collections.Generic.Stack[string]
  $stack.Push($path)
  while ($stack.Count) {
    try {
      foreach ($e in (New-Object IO.DirectoryInfo ($stack.Pop())).EnumerateFileSystemInfos()) {
        if ($e.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
        if ($e -is [IO.DirectoryInfo]) { $stack.Push($e.FullName) } else { $total += $e.Length }
      }
    } catch { }
  }
  return $total
}
function Remove-Leftover([string]$path, [string]$why) {
  # One gate for every deletion: inside this platform, not the platform itself, not in use.
  $full = [IO.Path]::GetFullPath($path).TrimEnd('\')
  if (-not $full.StartsWith($PlatformRoot + '\', [StringComparison]::OrdinalIgnoreCase)) { throw ('Outside the platform: ' + $full) }
  if (-not (Test-Path -LiteralPath $full)) { return }
  if (InUse $full) { Say ('in use, left: ' + $full); return }
  $isFolder = Test-Path -LiteralPath $full -PathType Container
  $size = if ($isFolder) { Measure-Tree $full } else { (Get-Item -LiteralPath $full -Force).Length }
  if (-not $DryRun) {
    # The \\?\ form also removes paths over 260 characters; without it rd stalls on them.
    # rd removes a link inside the folder, never what the link points to (worktrees link to node_modules).
    if ($isFolder) { cmd /c "rd /s /q ""\\?\$full"" <nul >nul 2>&1" } else { Remove-Item -LiteralPath $full -Force -ErrorAction SilentlyContinue }
    if (Test-Path -LiteralPath $full) { Say ('locked, the next run retries: ' + $full); return }
  }
  $script:freed += $size
  Count-Leftover $why $size
}
function Test-Touched([string]$path, [datetime]$since) {
  $stack = New-Object System.Collections.Generic.Stack[string]
  $stack.Push($path)
  while ($stack.Count) {
    try {
      foreach ($e in (New-Object IO.DirectoryInfo ($stack.Pop())).EnumerateFileSystemInfos()) {
        if ($e.LastWriteTime -ge $since) { return $true }
        if (($e -is [IO.DirectoryInfo]) -and -not ($e.Attributes -band [IO.FileAttributes]::ReparsePoint)) { $stack.Push($e.FullName) }
      }
    } catch { return $true }   # cannot be read: somebody has it open
  }
  return $false
}
$script:counts = @{}
$script:sizes = @{}
function Count-Leftover([string]$why, [long]$size) {
  if (-not $script:counts.ContainsKey($why)) { $script:counts[$why] = 0; $script:sizes[$why] = 0L }
  $script:counts[$why] += 1
  $script:sizes[$why] += $size
}
function Step([string]$label, [scriptblock]$work) { try { & $work } catch { Say ($label + ' skipped: ' + $_.Exception.Message) } }

$platform = Join-Path $PlatformRoot 'data\platform'
$retention = Read-Json (Join-Path $platform 'release-retention.json')
if ($retention -and $retention.keepBackups) { $KeepBackups = [Math]::Max([int]$retention.keepBackups, 1) }
$pointer = Read-Json (Join-Path $PlatformRoot 'current-release.json')

# updates.json can hold keys Windows PowerShell refuses (same name in another case), so Node picks what is needed.
$runs = $null
$updates = Join-Path $platform 'updates.json'
$node = Join-Path $PlatformRoot 'runtime\node.exe'
if (-not (Test-Path -LiteralPath $node)) { $node = 'node' }
if (Test-Path -LiteralPath $updates) {
  $pick = 'const s=JSON.parse(require(''fs'').readFileSync(process.argv[1],''utf8''));process.stdout.write(JSON.stringify({pins:[s.currentRelease,s.previousRelease],runs:(s.runs||[]).map(r=>({id:r.id,release:r.release}))}))'
  try { $runs = (& $node -e $pick $updates) | ConvertFrom-Json } catch { $runs = $null }
}

# 1 + 2 need the list of runs: without it nothing can be told apart, so nothing is removed.
if ($runs -and $pointer -and $pointer.path) {
  Step 'releases' {
    $keep = @($runs.pins) + @($runs.runs | ForEach-Object { $_.release }) + @($pointer.path, $pointer.previous) | ForEach-Object { Full $_ } | Where-Object { $_ }
    $folder = Join-Path $PlatformRoot 'releases'
    if (Test-Path -LiteralPath $folder) {
      foreach ($d in Get-ChildItem -LiteralPath $folder -Directory) {
        if ($d.Name -eq 'installers' -or $keep -contains (Full $d.FullName) -or -not (Older $d 24)) { continue }
        Remove-Leftover $d.FullName 'unregistered release'
      }
    }
  }
  Step 'backups' {
    $pinned = @($pointer.backup, $pointer.restoreFrom) | ForEach-Object { Full $_ } | Where-Object { $_ }
    $ids = @($runs.runs | ForEach-Object { $_.id })
    $folder = Join-Path $PlatformRoot 'data\backups'
    if (Test-Path -LiteralPath $folder) {
      $all = @(Get-ChildItem -LiteralPath $folder -Directory)
      $taken = @($all | Where-Object { $ids -contains $_.Name -and (Test-Path -LiteralPath (Join-Path $_.FullName 'backup.json')) } | Sort-Object CreationTime -Descending)
      foreach ($d in ($taken | Select-Object -Skip $KeepBackups)) {
        if ($pinned -notcontains (Full $d.FullName)) { Remove-Leftover $d.FullName 'old install backup' }
      }
      foreach ($d in ($all | Where-Object { $_.Name -like 'install-check-*' })) {
        if (Older $d 24) { Remove-Leftover $d.FullName 'install rehearsal' }
      }
    }
  }
} else { Say 'list of runs not readable: releases and backups left alone' }

Step 'test folders' {
  $folder = Join-Path $PlatformRoot 'reports'
  if (Test-Path -LiteralPath $folder) {
    # Tests make their folders with mkdtemp: a name, a dash and six random characters. At least one of them must be a
    # capital or a digit, so a folder named with a six-letter word (weekly-report) is not mistaken for one.
    foreach ($d in Get-ChildItem -LiteralPath $folder -Directory) {
      if ($d.Name -cmatch '^[a-z0-9][a-z0-9-]*-(?=[a-z]*[A-Z0-9])[A-Za-z0-9]{6}$' -and $d.Name -notlike 'native-chat-*' -and (Older $d 3)) {
        Remove-Leftover $d.FullName 'test folder'
      }
    }
    foreach ($group in 'gui-profile', 'gui-state', 'project-controls') {
      $sub = Join-Path $folder $group
      if (-not (Test-Path -LiteralPath $sub)) { continue }
      foreach ($d in Get-ChildItem -LiteralPath $sub -Directory) { if (Older $d 24) { Remove-Leftover $d.FullName 'validation profile' } }
    }
    # A validation that was cut short also left CLI sessions; its own script knows how to find those.
    $chats = @(Get-ChildItem -LiteralPath $folder -Directory -Filter 'native-chat-auto-*')
    $traces = Join-Path $PSScriptRoot 'clean-test-traces.mjs'
    if ($chats.Count -and -not ($chats | Where-Object { -not (Older $_ 24) }) -and (Test-Path -LiteralPath $traces) -and -not $DryRun) {
      & $node $traces --all | Out-Null
    }
  }
}

Step 'build folders' {
  $folder = Join-Path $PlatformRoot '.tmp'
  if (Test-Path -LiteralPath $folder) {
    $registered = @(git -C $PlatformRoot worktree list --porcelain 2>$null | Where-Object { $_ -like 'worktree *' } | ForEach-Object { Full ($_.Substring(9)) })
    foreach ($d in Get-ChildItem -LiteralPath $folder -Directory) {
      if (-not (Older $d 48)) { continue }
      if ($registered -contains (Full $d.FullName)) {
        # Work that exists nowhere else stays: uncommitted files, or commits main does not have.
        $dirty = @(git -C $d.FullName status --porcelain 2>$null)
        $head = git -C $d.FullName rev-parse HEAD 2>$null
        if ($dirty.Count -or -not $head) { Say ('unfinished worktree, left: ' + $d.FullName); continue }
        git -C $PlatformRoot merge-base --is-ancestor $head main 2>$null
        if ($LASTEXITCODE -ne 0) { Say ('worktree with unmerged commits, left: ' + $d.FullName); continue }
        Remove-Leftover $d.FullName 'build worktree'
      } elseif ($d.Name -like 'buildscript*') { Remove-Leftover $d.FullName 'build scripts' }
    }
    foreach ($f in Get-ChildItem -LiteralPath $folder -File) {
      if ($f.Name -match '^build-.*\.(ps1|log|out)$' -and (Older $f 48)) { Remove-Leftover $f.FullName 'build scripts' }
    }
    if (-not $DryRun) { git -C $PlatformRoot worktree prune 2>$null }
  }
}

if (-not $SkipTasks) {
  Step 'scheduled tasks' {
    foreach ($t in @(Get-ScheduledTask -TaskName 'Workbarn-build-*', 'Workbarn-install-*' -ErrorAction SilentlyContinue)) {
      $info = $t | Get-ScheduledTaskInfo
      if ($t.State -eq 'Running' -or $info.NextRunTime -or $info.LastRunTime -gt $now.AddHours(-24)) { continue }
      # Never started yet (year 1999) and registered today: somebody is about to start it.
      if ($info.LastRunTime.Year -lt 2000 -and $t.Date -and [datetime]$t.Date -gt $now.AddHours(-24)) { continue }
      if (-not $DryRun) { $t | Unregister-ScheduledTask -Confirm:$false }
      Count-Leftover 'finished task' 0
    }
  }
}

Step 'compiler output' {
  $temp = Join-Path $PlatformRoot '.build-cache\temp'
  if (Test-Path -LiteralPath $temp) {
    foreach ($e in Get-ChildItem -LiteralPath $temp -Force) { if (Older $e 24) { Remove-Leftover $e.FullName 'build temp file' } }
  }
  $debug = Join-Path $PlatformRoot 'core\target\debug'
  if ((Test-Path -LiteralPath $debug) -and -not ($processes | Where-Object { $_.Name -in 'cargo.exe', 'rustc.exe' })) {
    if ((FreeGB) -lt $ShortOfSpaceGB -or (Measure-Tree $debug) -gt $DebugLimitGB * 1GB) { Remove-Leftover $debug 'backend debug output' }
  }
}

# The weekly part.
$weeklyFile = Join-Path $platform 'weekly-clean.json'
$monday = $now.Date.AddDays(-(([int]$now.DayOfWeek + 6) % 7))
$last = Read-Json $weeklyFile
$weeklyDue = $Weekly -eq 'Now' -or ($Weekly -eq 'Auto' -and $NeedFreeGB -le 0 -and -not ($last -and $last.lastRun -and [datetime]$last.lastRun -ge $monday))
if ($weeklyDue) {
  Step 'old releases' {
    # The installer owns this rule; it works on its own platform folder only.
    $installer = Join-Path $PSScriptRoot 'Install-Candidate.ps1'
    $own = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..')).TrimEnd('\')
    if ($retention -and [int]$retention.keep -ge 2 -and $own -eq $PlatformRoot -and (Test-Path -LiteralPath $installer)) {
      $arguments = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $installer, '-PruneOnly', '-KeepReleases', [int]$retention.keep)
      if ($DryRun) { $arguments += '-DryRun' }
      & powershell @arguments | Where-Object { $_ -match '^(Freed|Would free|Not removed)' } | ForEach-Object { Say ('releases: ' + $_) }
    }
  }
  Step 'temporary folder' {
    $folder = Join-Path $PlatformRoot 'data\desktop\temporary'
    if (Test-Path -LiteralPath $folder) {
      $keepNames = @('workbarn', 'explain-images')
      # Names that only tests, compilers and test tools make: mkdtemp endings, Rust's .tmpXXXXXX, the test runner's cache.
      $made = '^(workbarn|fleet|task-loop|clean-leftovers|blockout-engine-src|geometry-report-src|wt-dialog-watch|playwright-artifacts)[A-Za-z0-9-]*-[A-Za-z0-9]{6}$|^\.tmp[A-Za-z0-9]{6}$|^[A-Za-z0-9_-]{21}$'
      foreach ($e in Get-ChildItem -LiteralPath $folder -Force) {
        if ($keepNames -contains $e.Name -or ($e.Attributes -band [IO.FileAttributes]::ReparsePoint)) { continue }
        $hours = if ($e.PSIsContainer -and $e.Name -cmatch $made) { 24 } else { 24 * 7 }
        if (-not (Older $e $hours)) { continue }
        # A folder's own time does not change when a file deeper inside does.
        if ($e.PSIsContainer -and (Test-Touched $e.FullName $now.AddHours(-$hours))) { continue }
        Remove-Leftover $e.FullName 'temporary file'
      }
    }
  }
  Step 'test profiles' {
    $folder = Join-Path $PlatformRoot 'data\artifacts\platform'
    if (Test-Path -LiteralPath $folder) {
      $stack = New-Object System.Collections.Generic.Stack[string]
      $stack.Push($folder)
      while ($stack.Count) {
        foreach ($d in Get-ChildItem -LiteralPath $stack.Pop() -Directory -Force -ErrorAction SilentlyContinue) {
          if (($d.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $d.Name -eq 'node_modules') { continue }
          # A profile folder by name, and with the files every browser profile has.
          if ($d.Name -match '^(gui-)?profile(-[a-z0-9-]+)?$' -and (Test-Path -LiteralPath (Join-Path $d.FullName 'Local State')) -and (Test-Path -LiteralPath (Join-Path $d.FullName 'GPUCache'))) {
            if (Older $d (24 * 14)) { Remove-Leftover $d.FullName 'test profile' }
          } else { $stack.Push($d.FullName) }
        }
      }
    }
  }
}

foreach ($why in @($script:counts.Keys | Sort-Object)) {
  Say ('{0}: {1}, {2:N1} GB' -f $why, $script:counts[$why], ($script:sizes[$why] / 1GB))
}
$free = FreeGB
$verb = if ($DryRun) { 'would free' } else { 'freed' }
Say ('{0} up to {1:N1} GB; {2:N1} GB free now' -f $verb, ($script:freed / 1GB), $free)
if (-not $DryRun -and (Test-Path -LiteralPath $platform)) {
  Add-Content -LiteralPath (Join-Path $platform 'cleanup.log') -Encoding UTF8 -Value ($now.ToString('yyyy-MM-dd HH:mm') + '  ' + ($script:lines -join ' | '))
}
$catalog = Join-Path $PSScriptRoot 'tool-catalog.mjs'
if (-not $DryRun -and (Test-Path -LiteralPath $catalog)) { & $node --no-warnings $catalog $PlatformRoot }
$audit = Join-Path $PSScriptRoot 'supply-chain\audit.mjs'
if (-not $DryRun -and (Test-Path -LiteralPath $audit) -and (Test-Path -LiteralPath (Join-Path $platform 'supply-chain'))) {
  & $node --no-warnings (Join-Path $PSScriptRoot 'supply-chain\setup.mjs')
  & $node --no-warnings $audit $PlatformRoot
}
if ($weeklyDue -and -not $DryRun -and (Test-Path -LiteralPath $platform)) {
  $items = @($script:counts.Keys | Sort-Object | ForEach-Object { @{ what = $_; count = $script:counts[$_]; bytes = $script:sizes[$_] } })
  $state = @{ lastRun = $now.ToString('s'); freedBytes = $script:freed; freeGB = [Math]::Round($free, 1); items = $items; lines = @($script:lines) }
  [IO.File]::WriteAllText($weeklyFile, ($state | ConvertTo-Json -Depth 4), [Text.UTF8Encoding]::new($false))
  $scan = Join-Path $PSScriptRoot 'weekly-scan.mjs'
  if (Test-Path -LiteralPath $scan) { & $node $scan $PlatformRoot }
}
if ($NeedFreeGB -gt 0 -and $free -lt $NeedFreeGB) { exit 3 }
exit 0
