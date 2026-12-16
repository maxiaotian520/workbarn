# What the uncommitted source of a workspace is right now: each changed or new file (git status, untracked files
# one by one) with its content hash, or 'deleted'. Dot-sourced by Build-Platform.ps1 (which records what a release
# was built from) and Publish-Source.ps1 (which commits only files that are still exactly that).
function Get-SourceSnapshot([string]$Root) {
  $snapshot = @{}
  $previous = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  try {
    $raw = (& git -C $Root status --porcelain=v1 -z -uall --no-renames 2>$null) -join ''
    if ($LASTEXITCODE -ne 0 -or -not $raw) { return $snapshot }
    $present = New-Object System.Collections.Generic.List[string]
    foreach ($entry in ($raw -split [char]0)) {
      if ($entry.Length -lt 4) { continue }
      $path = $entry.Substring(3)
      if (Test-Path -LiteralPath (Join-Path $Root $path) -PathType Leaf) { $present.Add($path) } else { $snapshot[$path] = 'deleted' }
    }
    if ($present.Count) {
      $hashes = @($present | & git -C $Root hash-object --stdin-paths 2>$null)
      for ($i = 0; $i -lt $present.Count -and $i -lt $hashes.Count; $i++) { $snapshot[$present[$i]] = "$($hashes[$i])".Trim() }
    }
  } finally { $ErrorActionPreference = $previous }
  return $snapshot
}

# Where the snapshot of a release is kept (outside the release folder, which is sealed).
function Get-SourceSnapshotPath([string]$PlatformRoot, [string]$RunId) {
  return Join-Path $PlatformRoot ('.updates\reports\' + $RunId + '\source-snapshot.json')
}
