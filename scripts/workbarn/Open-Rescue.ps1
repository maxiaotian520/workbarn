# Workbarn does not open, or opens with an error: this starts Claude Code in a plain terminal, in Workbarn's folder,
# with the task of finding out why and repairing it. It needs nothing of Workbarn itself (own sign-in in ~/.claude).
# The desktop shortcut "Workbarn rescue" runs it. ASCII only, see Clean-Leftovers.ps1.
$root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
Set-Location -LiteralPath $root
# Workbarn's own CLI folder may be what is broken: use the user's.
Remove-Item Env:\CLAUDE_CONFIG_DIR -ErrorAction SilentlyContinue
$claude = if ($env:CLAUDE_CLI_PATH) { $env:CLAUDE_CLI_PATH } else { Join-Path $env:USERPROFILE '.local\bin\claude.exe' }
if (-not (Test-Path -LiteralPath $claude)) { $found = Get-Command claude.exe -ErrorAction SilentlyContinue; $claude = if ($found) { $found.Source } else { '' } }
if (-not $claude) { Write-Host 'Claude Code is not installed on this computer.' -ForegroundColor Red; Read-Host 'Press Enter to close'; exit 1 }
$task = 'Workbarn does not work properly on this computer and the user opened the rescue terminal. Find the cause and repair it. ' +
  'Look first: is Workbarn.exe running, is workbarncore.exe running and listening; the newest logs under data\desktop\logs; ' +
  'current-release.json (path, previous, backup); .updates\reports\<run>\install.log; the last entries of Explanation.md. ' +
  'Back up before changing data, and never delete conversations or memory. ' +
  'Going back to the previous release is possible: current-release.json names it. ' +
  'Reply to the user in simple Chinese, and ask first what they see when they open Workbarn if the logs do not show it.'
& $claude $task
