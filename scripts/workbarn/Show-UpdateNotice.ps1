# What the user sees of an update outside the Workbarn window (Install-Candidate.ps1 starts it in its own process).
#   -Kind ready     : one Windows notification: a new version is ready, quit and reopen when it suits.
#   -Kind finishing : a small window while the update is finished at the start of Workbarn, until the new window is there.
param([ValidateSet('ready', 'finishing')][string]$Kind = 'ready', [int]$ParentId = 0)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
# This file stays ASCII (Windows PowerShell reads scripts without a mark in the system code page), so the Chinese texts
# are written as character codes.
function Text([string]$escaped) { [Text.RegularExpressions.Regex]::Unescape($escaped) }
# Chinese also on an English Windows whose user types Chinese.
$chinese = (Get-UICulture).Name -like 'zh*'
if (-not $chinese) { try { $chinese = [bool](Get-WinUserLanguageList | Where-Object { $_.LanguageTag -like 'zh*' }) } catch {} }
if ($Kind -eq 'ready') {
  $title = if ($chinese) { Text 'Workbarn \u65b0\u7248\u5df2\u5907\u597d' } else { 'A new Workbarn version is ready' }
  $body = if ($chinese) { Text '\u4e0d\u5f71\u54cd\u73b0\u5728\u4f7f\u7528\u3002\u65b9\u4fbf\u65f6\u9000\u51fa Workbarn \u518d\u6253\u5f00\uff0c\u6216\u91cd\u542f\u7535\u8111\uff0c\u5c31\u4f1a\u6362\u6210\u65b0\u7248\u3002' }
  else { 'Nothing changes for now. Quit Workbarn and open it again when it suits you, or restart the computer.' }
  $icon = New-Object Windows.Forms.NotifyIcon
  $icon.Icon = [Drawing.SystemIcons]::Information
  $icon.Text = 'Workbarn'
  $icon.Visible = $true
  $icon.ShowBalloonTip(15000, $title, $body, [Windows.Forms.ToolTipIcon]::Info)
  $until = (Get-Date).AddSeconds(20)
  while ((Get-Date) -lt $until) { [Windows.Forms.Application]::DoEvents(); Start-Sleep -Milliseconds 100 }
  $icon.Dispose()
  exit 0
}
$form = New-Object Windows.Forms.Form
$form.Text = 'Workbarn'
$form.FormBorderStyle = 'FixedDialog'
$form.ControlBox = $false
$form.StartPosition = 'CenterScreen'
$form.ClientSize = New-Object Drawing.Size(420, 110)
$label = New-Object Windows.Forms.Label
$label.SetBounds(20, 18, 380, 40)
$label.Font = New-Object Drawing.Font('Microsoft YaHei UI', 10)
$label.Text = if ($chinese) { Text '\u6b63\u5728\u6362\u6210\u65b0\u7248\uff1a\u5907\u4efd\u6570\u636e\uff0c\u7136\u540e\u6253\u5f00 Workbarn\u3002\u8bf7\u7a0d\u7b49\u2026' } else { 'Updating Workbarn: backing up your data, then opening it. One moment...' }
$bar = New-Object Windows.Forms.ProgressBar
$bar.SetBounds(20, 68, 380, 16)
$bar.Style = 'Marquee'
$form.Controls.AddRange(@($label, $bar))
$form.Show()
# Until Workbarn shows its window, the installer is gone, or ten minutes have passed.
$until = (Get-Date).AddMinutes(10)
$tick = 0
while ((Get-Date) -lt $until) {
  [Windows.Forms.Application]::DoEvents()
  Start-Sleep -Milliseconds 50
  if (++$tick % 20) { continue }
  if ($ParentId -and -not (Get-Process -Id $ParentId -ErrorAction SilentlyContinue)) { break }
  if (Get-Process -Name Workbarn -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 }) { break }
}
$form.Close()
