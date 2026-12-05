# Installs the optional connectors from connectors\ into runtime\, where the app looks for them:
#   mail-guard     confirmation dialog and allow-list in front of mail connections (no dependencies)
#   gmail-mcp      Gmail connection (Gmail API, sign-in on this computer)
#   whatsapp-mcp   WhatsApp connection (linked device)
#   memory-engine  local embeddings for semantic memory search; -Model also downloads the model (about 135 MB)
# Nothing here is needed for a first build. Safe to run again: sources are copied again, dependencies are only
# installed when the dependency list changed, and model files that already match their checksum are kept.
param(
  [string[]]$Only=@('mail-guard','gmail-mcp','whatsapp-mcp','memory-engine'),
  [switch]$Model,
  [string]$DataRoot
)
$ErrorActionPreference='Stop'
$platformRoot=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$known=@('mail-guard','gmail-mcp','whatsapp-mcp','memory-engine')
foreach($name in $Only){if($known -notcontains $name){throw ('Unknown connector: '+$name+'. Known: '+($known -join ', '))}}

$managed=Join-Path $platformRoot 'resources\bundled-workbarncore\win32-x64\managed-resources'
$manifestPath=Join-Path $managed 'manifest.json'
if(-not(Test-Path -LiteralPath $manifestPath)){throw 'Run scripts\workbarn\Setup-Runtime.ps1 first: the Node.js runtime is not in place.'}
$nodeRoot=Join-Path $managed ((Get-Content -Raw -LiteralPath $manifestPath | ConvertFrom-Json).node.root -replace '/','\')
$nodeExe=Join-Path $nodeRoot 'node.exe'
$npm=Join-Path $nodeRoot 'node_modules\npm\bin\npm-cli.js'
if(-not(Test-Path -LiteralPath $nodeExe) -or -not(Test-Path -LiteralPath $npm)){throw 'Run scripts\workbarn\Setup-Runtime.ps1 first: node.exe or npm is missing.'}
$runtime=Join-Path $platformRoot 'runtime'
[IO.Directory]::CreateDirectory($runtime)|Out-Null

foreach($name in $Only){
  $source=Join-Path $platformRoot ('connectors\'+$name)
  $target=Join-Path $runtime $name
  [IO.Directory]::CreateDirectory($target)|Out-Null
  $packageSource=Join-Path $source 'package.json'
  $packageTarget=Join-Path $target 'package.json'
  $sameDependencies=(Test-Path -LiteralPath $packageSource) -and (Test-Path -LiteralPath $packageTarget) -and
    ((Get-Content -Raw -LiteralPath $packageSource) -eq (Get-Content -Raw -LiteralPath $packageTarget)) -and
    (Test-Path -LiteralPath (Join-Path $target 'node_modules'))
  Get-ChildItem -LiteralPath $source -File | Where-Object {$_.Extension -in '.mjs','.json'} | ForEach-Object {
    Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $target $_.Name) -Force
  }
  if((Test-Path -LiteralPath $packageSource) -and -not $sameDependencies){
    Write-Output ('Installing dependencies of '+$name)
    $oldPath=$env:PATH
    $env:PATH=$nodeRoot+[IO.Path]::PathSeparator+$env:PATH
    Push-Location -LiteralPath $target
    try{& $nodeExe $npm install --no-audit --no-fund --omit=dev;if($LASTEXITCODE -ne 0){throw ('Dependencies of '+$name+' failed: '+$LASTEXITCODE)}}
    finally{Pop-Location;$env:PATH=$oldPath}
  }
  Write-Output ('Connector ready: '+$target)
}

if($Model){
  # The model files are pinned by size and SHA-256 in connectors\memory-engine\model.json.
  $pin=Get-Content -Raw -LiteralPath (Join-Path $platformRoot 'connectors\memory-engine\model.json') | ConvertFrom-Json
  if(-not $DataRoot){$DataRoot=Join-Path $platformRoot 'data'}
  $DataRoot=[IO.Path]::GetFullPath($DataRoot)
  $modelRoot=Join-Path $DataRoot ('knowledge\models\'+($pin.model -replace '/','\'))
  [Net.ServicePointManager]::SecurityProtocol=[Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  $ProgressPreference='SilentlyContinue'
  foreach($file in $pin.files.PSObject.Properties){
    $path=Join-Path $modelRoot ($file.Name -replace '/','\')
    $expected=([string]$file.Value.sha256).ToLowerInvariant()
    if((Test-Path -LiteralPath $path) -and ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant() -eq $expected)){continue}
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($path))|Out-Null
    $url='https://huggingface.co/'+$pin.model+'/resolve/'+$pin.branch+'/'+$file.Name
    Write-Output ('Downloading '+$url)
    $partial=$path+'.partial'
    Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $partial
    $actual=(Get-FileHash -LiteralPath $partial -Algorithm SHA256).Hash.ToLowerInvariant()
    if($actual -ne $expected){
      Remove-Item -LiteralPath $partial -Force
      throw ('The download of '+$file.Name+' does not match its pinned checksum. The model may have changed upstream; update connectors\memory-engine\model.json after checking it.')
    }
    Move-Item -LiteralPath $partial -Destination $path -Force
  }
  Write-Output ('Embedding model ready: '+$modelRoot)
}
