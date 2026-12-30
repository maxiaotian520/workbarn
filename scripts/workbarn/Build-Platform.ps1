param([string]$SourceRoot,[string]$ReleaseRoot,[switch]$RunValidation,[string]$CoreSourceRoot,[string[]]$CoreTestPackages,[switch]$SkipLiveValidation,[ValidateRange(1,8)][int]$TestWorkers=2)
$ErrorActionPreference='Stop'
$platformRoot=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
if(-not $SourceRoot){$SourceRoot=$platformRoot}
if(-not $ReleaseRoot){$ReleaseRoot=Join-Path $platformRoot 'releases\initial'}
# The backend is built from the core folder of this repository unless another source is named.
$ownCore=Join-Path $platformRoot 'core'
if(-not $CoreSourceRoot -and (Test-Path -LiteralPath (Join-Path $ownCore 'Cargo.toml'))){$CoreSourceRoot=$ownCore}
if($CoreSourceRoot -and -not $CoreTestPackages){$CoreTestPackages=@('workbarn-session','workbarn-mcp')}
$SourceRoot=[IO.Path]::GetFullPath($SourceRoot)
$ReleaseRoot=[IO.Path]::GetFullPath($ReleaseRoot)
$releaseBase=[IO.Path]::GetFullPath((Join-Path $platformRoot 'releases'))+[IO.Path]::DirectorySeparatorChar
if(-not $ReleaseRoot.StartsWith($releaseBase,[StringComparison]::OrdinalIgnoreCase)){throw 'Invalid release output.'}
$running=Get-Process -Name Workbarn -ErrorAction SilentlyContinue | Where-Object {$_.Path -eq (Join-Path $ReleaseRoot 'Workbarn.exe')}
if($running){throw 'This release is running; use a new candidate directory.'}
. (Join-Path $PSScriptRoot 'BuildEnvironment.ps1')
# A build needs about 8 GB for tests, compiler output and the release; first clear what earlier builds left behind.
$cleaner=Join-Path $PSScriptRoot 'Clean-Leftovers.ps1'
if(Test-Path -LiteralPath $cleaner){
  powershell -NoProfile -ExecutionPolicy Bypass -File $cleaner -PlatformRoot $platformRoot -NeedFreeGB 8
  if($LASTEXITCODE -eq 3){throw 'Less than 8 GB free on the drive, also after removing build leftovers. Free some space, then build again.'}
}
$env:CI='true'
function Confirm-Step([string]$label){if($LASTEXITCODE -ne 0){throw ($label+' failed: '+$LASTEXITCODE)}}
$bundle=Join-Path $platformRoot 'resources\bundled-workbarncore\win32-x64'
# First build on this computer: fetch the bundled Node.js and prepare the worker runtime.
if(-not(Test-Path -LiteralPath (Join-Path $bundle 'managed-resources\manifest.json')) -or -not(Test-Path -LiteralPath (Join-Path $platformRoot 'runtime\node.exe'))){& (Join-Path $PSScriptRoot 'Setup-Runtime.ps1')}
Set-Location -LiteralPath $SourceRoot
# What this build is made of: the uncommitted files as they are now, with their content hash. Publishing the release
# later commits only files that still have this content; edits made after this point (another conversation's work in
# progress) are left for their own build.
$snapshotDir=Join-Path $platformRoot ('.updates\reports\'+(Split-Path -Leaf $ReleaseRoot))
[IO.Directory]::CreateDirectory($snapshotDir)|Out-Null
$snapshot=[ordered]@{head=(git -C $SourceRoot rev-parse HEAD);takenAt=(Get-Date).ToUniversalTime().ToString('o');files=[ordered]@{}}
foreach($entry in ((git -C $SourceRoot status --porcelain=v1 -z -uall --no-renames) -split "`0")){
  if($entry.Length -lt 4){continue}
  $file=$entry.Substring(3)
  $full=Join-Path $SourceRoot $file
  $snapshot.files[$file]=if(Test-Path -LiteralPath $full -PathType Leaf){(git -C $SourceRoot hash-object -- $file)}else{'deleted'}
}
[IO.File]::WriteAllText((Join-Path $snapshotDir 'source-snapshot.json'),($snapshot|ConvertTo-Json -Depth 4),[Text.UTF8Encoding]::new($false))
# Nothing is installed or compiled before every package in the lock files was checked for known malware.
node --no-warnings (Join-Path $SourceRoot 'scripts\workbarn\supply-chain\audit.mjs') $SourceRoot --lock;Confirm-Step 'Install check'
if(-not (Test-Path -LiteralPath (Join-Path $SourceRoot 'node_modules'))){bun install --frozen-lockfile;Confirm-Step 'Dependencies'}
# The Electron package brings no program of its own: this downloads it (checked against the package's checksums)
# and does nothing when the right version is already there.
node (Join-Path $SourceRoot 'node_modules\electron\install.js');Confirm-Step 'Electron'
bun run i18n:types;Confirm-Step 'Translation types'
node scripts/check-i18n.js;Confirm-Step 'Translations'
bun x tsc --noEmit;Confirm-Step 'Typecheck'
if($RunValidation){bun run test --maxWorkers $TestWorkers --testTimeout 90000 --retry 1;Confirm-Step 'Regression tests'}else{bun x vitest run tests/unit/workbarn;Confirm-Step 'Platform policy tests'}
bun run package;Confirm-Step 'Desktop compile'
node scripts/build-mcp-servers.js;Confirm-Step 'MCP bundle'
if($CoreSourceRoot){
  # Static C runtime, so the backend runs on computers without the Visual C++ redistributable.
  $env:CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUSTFLAGS='-C target-feature=+crt-static'
  # Some backend unit tests assume Linux or macOS paths and shells; -CoreTestPackages names the crates that gate a Windows build.
  $coreScope=$CoreTestPackages|ForEach-Object{'-p';$_}
  cargo test --manifest-path (Join-Path $CoreSourceRoot 'Cargo.toml') @coreScope --lib;Confirm-Step 'Core regression tests'
  cargo build --manifest-path (Join-Path $CoreSourceRoot 'Cargo.toml') --release -p workbarn-app;Confirm-Step 'Core release build'
  $coreExe=Join-Path $CoreSourceRoot 'target\release\workbarncore.exe'
  if(-not(Test-Path -LiteralPath $coreExe)){throw 'Core build produced no workbarncore.exe'}
  Copy-Item -LiteralPath $coreExe -Destination (Join-Path $bundle 'workbarncore.exe') -Force
  $coreVersion=(Get-Content -Raw -LiteralPath (Join-Path $SourceRoot 'package.json') | ConvertFrom-Json).workbarncoreVersion
  [IO.File]::WriteAllText((Join-Path $bundle 'manifest.json'),(@{platform='win32';arch='x64';version=$coreVersion;generatedAt=(Get-Date).ToUniversalTime().ToString('o');sourceType='source';source=@{path='core'};files=@('workbarncore.exe','managed-resources/')} | ConvertTo-Json -Depth 5),[Text.UTF8Encoding]::new($false))
}
if(-not(Test-Path -LiteralPath (Join-Path $bundle 'workbarncore.exe'))){throw 'No backend binary. Build it from the core folder (needs Rust) or put workbarncore.exe into resources\bundled-workbarncore\win32-x64.'}
node (Join-Path $PSScriptRoot 'package-platform.cjs') $SourceRoot $ReleaseRoot;Confirm-Step 'Windows package'
node (Join-Path $platformRoot 'packages\desktop\scripts\Build-Desktop.cjs') $ReleaseRoot;Confirm-Step 'Native desktop integration'
# runtime\knowledge-worker.cjs dispatches every memory MCP / archive worker to the ACTIVE release's copy.
$releaseWorkers=Join-Path $ReleaseRoot 'resources\workbarn'
[IO.Directory]::CreateDirectory($releaseWorkers)|Out-Null
bun x esbuild packages/desktop/src/process/services/workbarn/memory/worker.ts --bundle --platform=node --format=cjs --target=node24 --external:better-sqlite3 ('--outfile='+(Join-Path $releaseWorkers 'knowledge-worker.cjs')) --tsconfig=tsconfig.json --log-level=warning;Confirm-Step 'Release memory worker'
# Screen ask: the Alt key watcher (one Rust file, no crates); the main process starts it from resources\workbarn.
$altTap=Join-Path $releaseWorkers 'screen-ask-alt-tap.exe'
rustc --edition=2024 -C opt-level=2 (Join-Path $SourceRoot 'packages\desktop\native\screen-ask\alt-tap.rs') -o $altTap;Confirm-Step 'Screen ask Alt key watcher'
Remove-Item -LiteralPath ([IO.Path]::ChangeExtension($altTap,'.pdb')) -Force -ErrorAction SilentlyContinue
if($SourceRoot -eq $platformRoot){
  # Helper programs all releases share (runtime\). The Workbarn in use runs them, so a build only puts its copies into
  # the release; the installer moves them over when the release starts (Install-Candidate.ps1 Sync-SharedWorkers).
  $sharedOut=Join-Path $releaseWorkers 'shared-runtime'
  [IO.Directory]::CreateDirectory($sharedOut)|Out-Null
  bun x esbuild packages/desktop/src/process/services/workbarn/updates/updateWorker.ts --bundle --platform=node --format=cjs --external:better-sqlite3 ('--outfile='+(Join-Path $sharedOut 'update-worker.cjs')) --tsconfig=tsconfig.json
  Confirm-Step 'Weekly worker'
  node packages/desktop/scripts/build-knowledge.cjs $sharedOut
  Confirm-Step 'Project memory and improvement workers'
  $launcher=Join-Path $sharedOut 'codex-memory.exe'
  rustc --edition=2024 -C opt-level=2 (Join-Path $PSScriptRoot 'native-codex.rs') -o $launcher
  Confirm-Step 'Native Codex compatibility launcher'
  Remove-Item -LiteralPath ([IO.Path]::ChangeExtension($launcher,'.pdb')) -Force -ErrorAction SilentlyContinue
  bun x esbuild scripts/workbarn/integrity-worker.ts --bundle --platform=node --format=cjs --external:better-sqlite3 ('--outfile='+(Join-Path $sharedOut 'integrity-worker.cjs')) --tsconfig=tsconfig.json
  Confirm-Step 'Integrity worker'
  # First build on this computer: nothing is in use yet and nothing is there.
  foreach($file in Get-ChildItem -LiteralPath $sharedOut -File){
    $target=Join-Path (Join-Path $platformRoot 'runtime') $file.Name
    if(-not(Test-Path -LiteralPath $target)){Copy-Item -LiteralPath $file.FullName -Destination $target}
  }
}
node (Join-Path $PSScriptRoot 'validate-gui.mjs') $ReleaseRoot
Confirm-Step 'Packaged desktop validation'
# Sends one real message through the signed-in Claude Code / Codex CLI; -SkipLiveValidation leaves it out.
if(-not $SkipLiveValidation){
  node (Join-Path $PSScriptRoot 'validate-native-chat.mjs') $ReleaseRoot
  Confirm-Step 'Native model response validation'
}
if($RunValidation){[IO.File]::WriteAllText((Join-Path $ReleaseRoot 'validation.json'),'{"passed":true,"checks":["full-regression-tests","typecheck","i18n","native-desktop-pages"]}',[Text.UTF8Encoding]::new($false))}
Write-Output ('Built and validated: '+(Join-Path $ReleaseRoot 'Workbarn.exe'))
