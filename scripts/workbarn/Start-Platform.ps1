# -SkipPending: start the current release as it is (used by the installer itself).
param([int]$WaitForProcess=0,[switch]$SkipPending)
$ErrorActionPreference='Stop'
$platformRoot=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
. (Join-Path $PSScriptRoot 'BuildEnvironment.ps1')
if($WaitForProcess){$deadline=(Get-Date).AddSeconds(45);while((Get-Process -Id $WaitForProcess -ErrorAction SilentlyContinue) -and (Get-Date) -lt $deadline){Start-Sleep -Milliseconds 500};if(Get-Process -Id $WaitForProcess -ErrorAction SilentlyContinue){throw 'The previous desktop has not closed.'}}
$pointer=Join-Path $platformRoot 'current-release.json'
$release=if(Test-Path -LiteralPath $pointer){(Get-Content -Raw -LiteralPath $pointer | ConvertFrom-Json).path}else{Join-Path $platformRoot 'releases\initial'}
$release=[IO.Path]::GetFullPath($release)
$allowed=[IO.Path]::GetFullPath((Join-Path $platformRoot 'releases'))+[IO.Path]::DirectorySeparatorChar
if(-not $release.StartsWith($allowed,[StringComparison]::OrdinalIgnoreCase)){throw 'Release pointer is outside this platform.'}
# A prepared update waits for exactly this moment: the user opens Workbarn and none is running. The installer backs up,
# switches and starts the new release; when it cannot, it starts the present one. Not while a rollback is pending.
$pendingFile=Join-Path $platformRoot 'data\platform\pending-release.json'
if(-not $SkipPending -and $env:WORKBARN_E2E_TEST -ne '1' -and (Test-Path -LiteralPath $pendingFile)){
  $pending=$null;$now=$null
  try{$pending=Get-Content -Raw -LiteralPath $pendingFile | ConvertFrom-Json;$now=Get-Content -Raw -LiteralPath $pointer | ConvertFrom-Json}catch{}
  $target=if($pending -and $pending.release){[IO.Path]::GetFullPath([string]$pending.release)}else{''}
  $usable=$target.StartsWith($allowed,[StringComparison]::OrdinalIgnoreCase) -and (Test-Path -LiteralPath (Join-Path $target 'Workbarn.exe'))
  if(-not $usable -or $target -ieq $release){Remove-Item -LiteralPath $pendingFile -Force -ErrorAction SilentlyContinue}
  elseif(-not ($now -and $now.restoreFrom)){
    $open={@(Get-Process -Name Workbarn -ErrorAction SilentlyContinue | Where-Object {$_.Path -and $_.Path.StartsWith($allowed,[StringComparison]::OrdinalIgnoreCase)})}
    # Just quit: its last processes need a few seconds. With a window it is in use, and this start only brings it forward.
    $deadline=(Get-Date).AddSeconds(12)
    while(($left=& $open) -and -not ($left | Where-Object {$_.MainWindowHandle -ne 0}) -and (Get-Date) -lt $deadline){Start-Sleep -Milliseconds 500}
    if(-not (& $open)){
      Start-Process powershell.exe -WindowStyle Hidden -WorkingDirectory $platformRoot -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File',('"'+(Join-Path $PSScriptRoot 'Install-Candidate.ps1')+'"'),'-Finish')
      exit 0
    }
  }
}
$exe=Join-Path $release 'Workbarn.exe'
if(-not(Test-Path -LiteralPath $exe)){throw 'Workbarn build is missing.'}
$env:WORKBARN_PROJECT_ROOT=$platformRoot
$env:WORKBARN_APP_DATA_DIR=Join-Path $platformRoot 'data\desktop'
# CLI executables: an existing CLAUDE_CLI_PATH / WORKBARN_CODEX_CLI wins, then PATH, then the default install location.
# When nothing is found the variable stays unset and the app reports where it looked.
function Find-PlatformCli([string]$name,[string]$default){
  $own=[IO.Path]::GetFullPath((Join-Path $platformRoot 'runtime'))
  foreach($command in @(Get-Command ($name+'.exe') -CommandType Application -All -ErrorAction SilentlyContinue)){
    # The platform's own runtime folder holds a Codex launcher that starts this very executable.
    if(-not [IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($command.Source)).Equals($own,[StringComparison]::OrdinalIgnoreCase)){return $command.Source}
  }
  if($default -and (Test-Path -LiteralPath $default -PathType Leaf)){return $default}
  return $null
}
if(-not $env:CLAUDE_CLI_PATH){$found=Find-PlatformCli 'claude' (Join-Path $env:USERPROFILE '.local\bin\claude.exe');if($found){$env:CLAUDE_CLI_PATH=$found}}
if(-not $env:WORKBARN_CODEX_CLI){$found=Find-PlatformCli 'codex' (Join-Path $env:LOCALAPPDATA 'Programs\OpenAI\Codex\bin\codex.exe');if($found){$env:WORKBARN_CODEX_CLI=$found}}
$env:WORKBARN_DISABLE_AUTO_UPDATE='1'
# Keep the desktop's logs out of whatever terminal launched it (installer, .cmd, shell): it runs in the background.
$env:ELECTRON_NO_ATTACH_CONSOLE='1'
if(Test-Path Env:\ELECTRON_RUN_AS_NODE){Remove-Item Env:\ELECTRON_RUN_AS_NODE}
if(Test-Path Env:\CI){Remove-Item Env:\CI}
[IO.Directory]::CreateDirectory($env:WORKBARN_APP_DATA_DIR) | Out-Null
$taskPointer=if(Test-Path -LiteralPath $pointer){Get-Content -Raw -LiteralPath $pointer | ConvertFrom-Json}else{$null}
if($taskPointer -and $taskPointer.restoreFrom){
  $restore=[IO.Path]::GetFullPath($taskPointer.restoreFrom)
  $backupBase=[IO.Path]::GetFullPath((Join-Path $platformRoot 'data\backups'))+[IO.Path]::DirectorySeparatorChar
  if(-not $restore.StartsWith($backupBase,[StringComparison]::OrdinalIgnoreCase) -or -not(Test-Path -LiteralPath (Join-Path $restore 'backup.json'))){throw 'Invalid data restore snapshot.'}
  if(Get-Process -Name Workbarn -ErrorAction SilentlyContinue | Where-Object {$_.Path -and $_.Path.StartsWith($allowed,[StringComparison]::OrdinalIgnoreCase)}){throw 'Close Workbarn before restoring its data.'}
  $archive=Join-Path $platformRoot ('data\backups\before-rollback-'+(Get-Date -Format 'yyyyMMdd-HHmmss'))
  [IO.Directory]::CreateDirectory($archive) | Out-Null
  # The browser profile is in the snapshot only when that install changed the Electron major version.
  $profileRoot=Join-Path $restore 'profile'
  $profileItems=if(Test-Path -LiteralPath $profileRoot){@(Get-ChildItem -LiteralPath $profileRoot -Force | ForEach-Object Name)}else{@()}
  foreach($folder in @('workbarn','config','blob_storage')+$profileItems){
    $live=Join-Path $env:WORKBARN_APP_DATA_DIR $folder
    $saved=Join-Path $(if($profileItems -contains $folder){$profileRoot}else{$restore}) $folder
    if(Test-Path -LiteralPath $live){
      $resolvedLive=(Resolve-Path -LiteralPath $live).Path
      $archiveTarget=[IO.Path]::GetFullPath((Join-Path $archive $folder))
      if(-not $resolvedLive.StartsWith(([IO.Path]::GetFullPath($env:WORKBARN_APP_DATA_DIR)+[IO.Path]::DirectorySeparatorChar),[StringComparison]::OrdinalIgnoreCase) -or -not $archiveTarget.StartsWith($backupBase,[StringComparison]::OrdinalIgnoreCase) -or ((Get-Item -LiteralPath $live).Attributes -band [IO.FileAttributes]::ReparsePoint)){throw 'Data move failed its directory boundary check.'}
      Move-Item -LiteralPath $live -Destination $archiveTarget
    }
    if(Test-Path -LiteralPath $saved){Copy-Item -LiteralPath $saved -Destination $live -Recurse}
  }
  $taskPointer.PSObject.Properties.Remove('restoreFrom')
  [IO.File]::WriteAllText($pointer,($taskPointer | ConvertTo-Json -Depth 8),[Text.UTF8Encoding]::new($false))
}
if($env:WORKBARN_E2E_TEST -eq '1' -and $env:WORKBARN_DESKTOP_E2E_PORT -match '^\d+$'){
  Start-Process -FilePath $exe -WorkingDirectory $platformRoot -ArgumentList @('--remote-debugging-address=127.0.0.1',('--remote-debugging-port='+$env:WORKBARN_DESKTOP_E2E_PORT))
}else{Start-Process -FilePath $exe -WorkingDirectory $platformRoot}
