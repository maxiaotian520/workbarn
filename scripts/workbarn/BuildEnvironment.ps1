$ErrorActionPreference = 'Stop'
# Build caches stay inside the platform folder (ignored by git). Set WORKBARN_BUILD_CACHE to keep them elsewhere.
$buildCache = if ($env:WORKBARN_BUILD_CACHE) { $env:WORKBARN_BUILD_CACHE } else { Join-Path $PSScriptRoot '..\..\.build-cache' }
$buildCache = [IO.Path]::GetFullPath($buildCache)
$env:TEMP = Join-Path $buildCache 'temp'
$env:TMP = $env:TEMP
$env:npm_config_cache = Join-Path $buildCache 'npm'
$env:BUN_INSTALL_CACHE_DIR = Join-Path $buildCache 'bun'
$env:ELECTRON_CACHE = Join-Path $buildCache 'electron'
$env:electron_config_cache = $env:ELECTRON_CACHE
$env:ELECTRON_BUILDER_CACHE = Join-Path $buildCache 'electron-builder'
$env:PLAYWRIGHT_BROWSERS_PATH = Join-Path $buildCache 'playwright'
[IO.Directory]::CreateDirectory($env:TEMP) | Out-Null
$env:HUSKY = '0'
$env:npm_config_audit = 'false'
$env:npm_config_fund = 'false'
