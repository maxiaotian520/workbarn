# Prepares the pieces a fresh checkout needs before the first build:
#   1. the Node.js runtime that ships with the backend (resources\bundled-workbarncore\...\managed-resources)
#   2. runtime\node.exe and the native modules the background workers load
# Safe to run again: anything already in place is left alone.
param([string]$NodeVersion='24.11.0',[string]$NodeDir)
$ErrorActionPreference='Stop'
$platformRoot=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
. (Join-Path $PSScriptRoot 'BuildEnvironment.ps1')
$utf8=[Text.UTF8Encoding]::new($false)
$bundle=Join-Path $platformRoot 'resources\bundled-workbarncore\win32-x64'
$managed=Join-Path $bundle 'managed-resources'
$nodeName='node-v'+$NodeVersion+'-win-x64'
$nodeRoot=Join-Path $managed ('node\'+$nodeName)
$nodeExe=Join-Path $nodeRoot 'node.exe'

if(-not(Test-Path -LiteralPath $nodeExe)){
  [IO.Directory]::CreateDirectory((Join-Path $managed 'node'))|Out-Null
  if($NodeDir){
    # A Node.js folder that is already on this computer (same version).
    $NodeDir=[IO.Path]::GetFullPath($NodeDir)
    if(-not(Test-Path -LiteralPath (Join-Path $NodeDir 'node.exe'))){throw ('No node.exe in '+$NodeDir)}
    Copy-Item -LiteralPath $NodeDir -Destination $nodeRoot -Recurse
  }else{
    $base='https://nodejs.org/dist/v'+$NodeVersion+'/'
    $zip=Join-Path $env:TEMP ($nodeName+'.zip')
    Write-Output ('Downloading '+$base+$nodeName+'.zip')
    $ProgressPreference='SilentlyContinue'
    Invoke-WebRequest -UseBasicParsing -Uri ($base+$nodeName+'.zip') -OutFile $zip
    $sums=(Invoke-WebRequest -UseBasicParsing -Uri ($base+'SHASUMS256.txt')).Content
    $expected=($sums -split "`n" | Where-Object {$_ -match ([regex]::Escape($nodeName+'.zip')+'\s*$')} | Select-Object -First 1)
    if(-not $expected){throw 'The Node.js checksum list does not name this download.'}
    $expected=($expected -split '\s+')[0].ToLowerInvariant()
    $actual=(Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant()
    if($actual -ne $expected){Remove-Item -LiteralPath $zip -Force;throw 'The Node.js download failed its checksum.'}
    Expand-Archive -LiteralPath $zip -DestinationPath (Join-Path $managed 'node') -Force
    Remove-Item -LiteralPath $zip -Force
  }
  if(-not(Test-Path -LiteralPath $nodeExe)){throw 'Node.js was not unpacked where expected.'}
}
$found=(& $nodeExe --version).Trim()
if($found -ne ('v'+$NodeVersion)){throw ('Expected Node.js v'+$NodeVersion+' but found '+$found)}

[IO.File]::WriteAllText((Join-Path $managed 'manifest.json'),(@{schemaVersion=2;runtimeKey='win32-x64';node=@{version=$NodeVersion;root=('node/'+$nodeName);executable='node.exe'};clis=@()} | ConvertTo-Json -Depth 5),$utf8)

$runtime=Join-Path $platformRoot 'runtime'
[IO.Directory]::CreateDirectory($runtime)|Out-Null
Copy-Item -LiteralPath $nodeExe -Destination (Join-Path $runtime 'node.exe') -Force

# The workers are bundled with esbuild except for native modules (better-sqlite3 brings one file that fits every Node.js and Electron).
$manifest=Get-Content -Raw -LiteralPath (Join-Path $platformRoot 'package.json') | ConvertFrom-Json
$sqlite=$manifest.dependencies.'better-sqlite3' -replace '^[\^~]',''
$runtimeManifest=Join-Path $runtime 'package.json'
$wanted=(@{name='workbarn-runtime';private=$true;dependencies=@{'better-sqlite3'=$sqlite}} | ConvertTo-Json -Depth 5)
if(-not(Test-Path -LiteralPath $runtimeManifest) -or (Get-Content -Raw -LiteralPath $runtimeManifest) -ne $wanted -or -not(Test-Path -LiteralPath (Join-Path $runtime 'node_modules\better-sqlite3\prebuilds\win32-x64.node'))){
  [IO.File]::WriteAllText($runtimeManifest,$wanted,$utf8)
  $npm=Join-Path $nodeRoot 'node_modules\npm\bin\npm-cli.js'
  $env:PATH=$nodeRoot+[IO.Path]::PathSeparator+$env:PATH
  Push-Location -LiteralPath $runtime
  try{& $nodeExe $npm install --no-audit --no-fund --omit=dev;if($LASTEXITCODE -ne 0){throw ('Worker dependencies failed: '+$LASTEXITCODE)}}finally{Pop-Location}
}
Push-Location -LiteralPath $runtime
try{& (Join-Path $runtime 'node.exe') -e "require('better-sqlite3')(':memory:').close()";if($LASTEXITCODE -ne 0){throw 'The database module does not load in the worker runtime.'}}finally{Pop-Location}
# npm, bun, uv, pip and cargo started by an agent go through the install check first.
& (Join-Path $runtime 'node.exe') --no-warnings (Join-Path $PSScriptRoot 'supply-chain\setup.mjs');if($LASTEXITCODE -ne 0){throw 'The install check could not be set up.'}
Write-Output ('Runtime ready: '+$runtime)
