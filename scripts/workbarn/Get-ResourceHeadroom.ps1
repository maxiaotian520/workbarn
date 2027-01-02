<#
.SYNOPSIS
  Resource headroom check for the global rule "resource headroom" (2026-11-30).

.DESCRIPTION
  Read-only. Reports memory, commit charge, CPU, GPU memory, GPU temperature and system-disk
  space against two lines:
    start line - below it, do not START or ADD heavy work (batch runs, builds, full tests,
                 training/inference, more parallel sub-agents);
    red line   - below it, shrink, pause or stop the heavy work YOU started.
  The numbers below are the single source for the rule. Change them here, nowhere else.

.PARAMETER NeedMemoryGB
  Estimated peak memory of the work you are about to start. It is subtracted before the check.

.PARAMETER NeedVramGB
  Estimated peak GPU memory of the work you are about to start.

.PARAMETER Json
  Print one JSON object instead of the text table.

.OUTPUTS
  Exit code 0 = ok to start, 1 = hold (do not add heavy work), 2 = red line (reduce your own work).
#>
param(
  [double]$NeedMemoryGB = 0,
  [double]$NeedVramGB = 0,
  [switch]$Json
)

$ErrorActionPreference = 'Stop'

# ---- Thresholds (the rule) -------------------------------------------------
$MemStartPct = 20     # keep this share of total RAM available before starting heavy work
$MemStartMinGB = 4    # ... and never less than this
$MemRedPct = 10       # available RAM below this share: reduce
$CommitStartPct = 90  # commit charge / highest possible commit limit above this: hold
$CommitRedPct = 95    # above this: reduce
$CpuReservePct = 15   # share of logical processors heavy work must leave alone (min 2)
$CpuStartPct = 85     # whole-machine CPU above this: hold
$CpuRedPct = 95       # sustained above this: reduce
$VramReservePct = 10  # share of GPU memory to keep free
$VramReserveMinGB = 1 # ... and never less than this
$VramRedGB = 0.5      # free GPU memory below this: reduce
$GpuTempRedMargin = 0 # red line = GPU target temperature minus this margin
$GpuTempFallbackC = 87
$SysDiskStartGB = 40  # free space on the system drive (the page file grows there)
$SysDiskRedGB = 20
# ----------------------------------------------------------------------------

function Get-Level([bool]$red, [bool]$hold) {
  if ($red) { return 'RED' }
  if ($hold) { return 'HOLD' }
  return 'OK'
}

$rows = New-Object System.Collections.ArrayList

# Memory and commit charge (CIM classes are locale independent, unlike Get-Counter paths).
$cs = Get-CimInstance Win32_ComputerSystem
$mem = Get-CimInstance Win32_PerfFormattedData_PerfOS_Memory
$totalGB = $cs.TotalPhysicalMemory / 1GB
$availGB = $mem.AvailableBytes / 1GB
$memStartGB = [Math]::Max($totalGB * $MemStartPct / 100, $MemStartMinGB)
$memRedGB = $totalGB * $MemRedPct / 100
$availAfterGB = $availGB - $NeedMemoryGB
[void]$rows.Add([pscustomobject]@{
    Resource = 'memory'
    Now = ('{0:N1} GB available of {1:N1}' -f $availGB, $totalGB)
    StartLine = ('>= {0:N1} GB available' -f $memStartGB)
    RedLine = ('< {0:N1} GB' -f $memRedGB)
    Room = ('{0:N1} GB' -f [Math]::Max(0.0,$availGB - $memStartGB))
    Level = (Get-Level ($availGB -lt $memRedGB) ($availAfterGB -lt $memStartGB))
  })

$commitGB = $mem.CommittedBytes / 1GB
# Windows shrinks and grows a page file between its two set sizes, so the limit of the moment says little: count what
# the page files may still grow to, but only as far as the system drive keeps its own start line free. A page file
# without a set maximum (system-managed) counts as it is now.
$commitNowGB = $mem.CommitLimit / 1GB
$sysDrive = $env:SystemDrive
$diskFreeGB = (Get-CimInstance Win32_LogicalDisk -Filter ("DeviceID='{0}'" -f $sysDrive)).FreeSpace / 1GB
$growGB = 0.0
if (-not $cs.AutomaticManagedPagefile) {
  $pageFiles = @(Get-CimInstance Win32_PageFileUsage)
  foreach ($set in @(Get-CimInstance Win32_PageFileSetting | Where-Object { $_.Name -like "$sysDrive*" })) {
    $file = $pageFiles | Where-Object { $_.Name -eq $set.Name } | Select-Object -First 1
    if ($file -and $set.MaximumSize -gt $file.AllocatedBaseSize) { $growGB += ($set.MaximumSize - $file.AllocatedBaseSize) / 1024 }
  }
}
$growGB = [Math]::Min($growGB, [Math]::Max(0.0, $diskFreeGB - $SysDiskStartGB))
$commitLimitGB = $commitNowGB + $growGB
$commitAfterPct = ($commitGB + $NeedMemoryGB) / $commitLimitGB * 100
$commitPct = $commitGB / $commitLimitGB * 100
[void]$rows.Add([pscustomobject]@{
    Resource = 'commit'
    Now = ('{0:N1} GB of {1:N1} ({2:N0}%), limit now {3:N1}' -f $commitGB, $commitLimitGB, $commitPct, $commitNowGB)
    StartLine = ('<= {0}%' -f $CommitStartPct)
    RedLine = ('> {0}%' -f $CommitRedPct)
    Room = ('{0:N1} GB' -f [Math]::Max(0.0,$commitLimitGB * $CommitStartPct / 100 - $commitGB))
    Level = (Get-Level ($commitPct -gt $CommitRedPct) ($commitAfterPct -gt $CommitStartPct))
  })

# CPU: three samples one second apart.
$logical = [int]$cs.NumberOfLogicalProcessors
$cpuReserve = [Math]::Max(2, [int][Math]::Ceiling($logical * $CpuReservePct / 100))
$cpuMaxHeavy = [Math]::Max(1, $logical - $cpuReserve)
$samples = @()
for ($i = 0; $i -lt 3; $i++) {
  $p = Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor -Filter "Name='_Total'"
  $samples += [double]$p.PercentProcessorTime
  if ($i -lt 2) { Start-Sleep -Seconds 1 }
}
$cpuPct = ($samples | Measure-Object -Average).Average
[void]$rows.Add([pscustomobject]@{
    Resource = 'cpu'
    Now = ('{0:N0}% busy, {1} logical processors' -f $cpuPct, $logical)
    StartLine = ('<= {0}% busy' -f $CpuStartPct)
    RedLine = ('> {0}% sustained' -f $CpuRedPct)
    Room = ('heavy work: at most {0} threads in total, below-normal priority' -f $cpuMaxHeavy)
    Level = (Get-Level ($cpuPct -gt $CpuRedPct) ($cpuPct -gt $CpuStartPct))
  })

# GPU (NVIDIA only; other machines simply skip this part).
$gpus = @()
$smi = Get-Command nvidia-smi -ErrorAction SilentlyContinue
if ($smi) {
  $lines = & $smi.Source --query-gpu=index,name,memory.total,memory.used,utilization.gpu,temperature.gpu --format=csv,noheader,nounits 2>$null
  $target = $GpuTempFallbackC
  $q = & $smi.Source -q 2>$null | Select-String -Pattern 'GPU Target Temperature\s*:\s*(\d+)' | Select-Object -First 1
  if ($q) { $target = [int]$q.Matches[0].Groups[1].Value }
  foreach ($line in $lines) {
    $f = $line -split ',\s*'
    if ($f.Count -lt 6) { continue }
    $vTotal = [double]$f[2] / 1024
    $vUsed = [double]$f[3] / 1024
    $vFree = $vTotal - $vUsed
    $vReserve = [Math]::Max($vTotal * $VramReservePct / 100, $VramReserveMinGB)
    $temp = [double]$f[5]
    $tempRed = $target - $GpuTempRedMargin
    $gpus += [pscustomobject]@{ index = [int]$f[0]; name = $f[1]; vramTotalGB = $vTotal; vramFreeGB = $vFree; vramReserveGB = $vReserve; utilPct = [double]$f[4]; tempC = $temp; tempRedC = $tempRed }
    [void]$rows.Add([pscustomobject]@{
        Resource = ('vram{0}' -f $f[0])
        Now = ('{0:N1} GB free of {1:N1}' -f $vFree, $vTotal)
        StartLine = ('>= {0:N1} GB free' -f $vReserve)
        RedLine = ('< {0:N1} GB' -f $VramRedGB)
        Room = ('{0:N1} GB, one GPU job at a time' -f [Math]::Max(0.0,$vFree - $vReserve))
        Level = (Get-Level ($vFree -lt $VramRedGB) (($vFree - $NeedVramGB) -lt $vReserve))
      })
    [void]$rows.Add([pscustomobject]@{
        Resource = ('gputemp{0}' -f $f[0])
        Now = ('{0:N0} C, {1:N0}% busy' -f $temp, [double]$f[4])
        StartLine = ('< {0} C' -f ($tempRed - 5))
        RedLine = ('>= {0} C sustained' -f $tempRed)
        Room = '-'
        Level = (Get-Level ($temp -ge $tempRed) ($temp -ge ($tempRed - 5)))
      })
  }
}

# System drive: the page file lives there, so it backs the commit limit.
[void]$rows.Add([pscustomobject]@{
    Resource = 'sysdisk'
    Now = ('{0:N0} GB free on {1}' -f $diskFreeGB, $sysDrive)
    StartLine = ('>= {0} GB' -f $SysDiskStartGB)
    RedLine = ('< {0} GB' -f $SysDiskRedGB)
    Room = ('{0:N0} GB' -f [Math]::Max(0.0,$diskFreeGB - $SysDiskStartGB))
    Level = (Get-Level ($diskFreeGB -lt $SysDiskRedGB) ($diskFreeGB -lt $SysDiskStartGB))
  })

$levels = $rows | ForEach-Object { $_.Level }
$verdict = 'OK'
$code = 0
if ($levels -contains 'RED') { $verdict = 'RED'; $code = 2 }
elseif ($levels -contains 'HOLD') { $verdict = 'HOLD'; $code = 1 }

if ($Json) {
  [pscustomobject]@{
    verdict = $verdict
    needMemoryGB = $NeedMemoryGB
    needVramGB = $NeedVramGB
    memory = [pscustomobject]@{ totalGB = $totalGB; availableGB = $availGB; startLineGB = $memStartGB; redLineGB = $memRedGB; roomGB = [Math]::Max(0.0,$availGB - $memStartGB) }
    commit = [pscustomobject]@{ usedGB = $commitGB; limitGB = $commitLimitGB; limitNowGB = $commitNowGB; usedPct = $commitPct; startLinePct = $CommitStartPct; redLinePct = $CommitRedPct }
    cpu = [pscustomobject]@{ busyPct = $cpuPct; logicalProcessors = $logical; reserveThreads = $cpuReserve; maxHeavyThreads = $cpuMaxHeavy }
    gpus = $gpus
    systemDisk = [pscustomobject]@{ drive = $sysDrive; freeGB = $diskFreeGB; startLineGB = $SysDiskStartGB; redLineGB = $SysDiskRedGB }
    rows = $rows
  } | ConvertTo-Json -Depth 5
}
else {
  $rows | Format-Table Resource, Level, Now, StartLine, RedLine, Room -AutoSize | Out-String -Width 220 | Write-Output
  $hint = 'ok to start heavy work within the Room column'
  if ($verdict -eq 'HOLD') { $hint = 'do not start or add heavy work; wait or make it smaller' }
  if ($verdict -eq 'RED') { $hint = 'shrink, pause or stop heavy work you started; never kill what is not yours' }
  Write-Output ('VERDICT: {0} - {1}' -f $verdict, $hint)
  # Not enough here: computing that can run as a script may borrow a cloud machine instead (user rule 2027-01-01).
  $colab = Join-Path $PSScriptRoot '..\..\runtime\colab\colab_job.py'
  if ($verdict -ne 'OK' -and (Test-Path -LiteralPath $colab)) {
    Write-Output 'OPTION: script-like computing can borrow a Google Colab machine (GPU, or CPU with more memory) and give it back afterwards - skill colab-gpu'
  }
}
exit $code
