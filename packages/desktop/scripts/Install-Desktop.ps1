param([Parameter(Mandatory=$true)][string]$PlatformRoot,[switch]$Uninstall,[switch]$NoLaunch)
$ErrorActionPreference='Stop'
$platformPath=[IO.Path]::GetFullPath($PlatformRoot)
# The installer only registers the platform folder this script itself belongs to.
$expectedRoot=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\..'))
if(-not $platformPath.Equals($expectedRoot,[StringComparison]::OrdinalIgnoreCase)){throw 'Unexpected platform directory.'}
$launcher=Join-Path $platformPath 'Workbarn.exe'
if(-not(Test-Path -LiteralPath $launcher)){throw 'The desktop launcher is missing.'}
$desktop=[Environment]::GetFolderPath('Desktop')
$programs=[Environment]::GetFolderPath('Programs')
$shortcuts=@((Join-Path $desktop 'Workbarn.lnk'),(Join-Path $programs 'Workbarn.lnk'))
$registry='HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Workbarn.Desktop'
$shell=New-Object -ComObject WScript.Shell
if($Uninstall){
  foreach($shortcutPath in $shortcuts){if(Test-Path -LiteralPath $shortcutPath){
    $existing=$shell.CreateShortcut($shortcutPath)
    if([IO.Path]::GetFullPath($existing.TargetPath).Equals($launcher,[StringComparison]::OrdinalIgnoreCase)){Remove-Item -LiteralPath $shortcutPath}
  }}
  if(Test-Path -LiteralPath $registry){
    $installed=Get-ItemProperty -LiteralPath $registry
    if($installed.InstallLocation -eq $platformPath){Remove-Item -LiteralPath $registry}
  }
  exit 0
}
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class WorkbarnShortcut {
  [StructLayout(LayoutKind.Sequential,Pack=4)] public struct Key {public Guid fmtid;public uint pid;}
  [StructLayout(LayoutKind.Explicit,Size=16)] public struct Value {
    [FieldOffset(0)] public ushort vt;
    [FieldOffset(8)] public IntPtr pointer;
  }
  [ComImport,Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface Store {
    [PreserveSig] int GetCount(out uint count);
    [PreserveSig] int GetAt(uint index,out Key key);
    [PreserveSig] int GetValue(ref Key key,out Value value);
    [PreserveSig] int SetValue(ref Key key,ref Value value);
    [PreserveSig] int Commit();
  }
  [DllImport("shell32.dll",CharSet=CharSet.Unicode,PreserveSig=true)]
  static extern int SHGetPropertyStoreFromParsingName(string path,IntPtr context,uint flags,ref Guid iid,[MarshalAs(UnmanagedType.Interface)]out Store store);
  public static void Stamp(string path,string id) {
    var iid=new Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"); Store store;
    Marshal.ThrowExceptionForHR(SHGetPropertyStoreFromParsingName(path,IntPtr.Zero,2,ref iid,out store));
    var key=new Key{fmtid=new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"),pid=5};
    var value=new Value{vt=31,pointer=Marshal.StringToCoTaskMemUni(id)};
    try {Marshal.ThrowExceptionForHR(store.SetValue(ref key,ref value));Marshal.ThrowExceptionForHR(store.Commit());}
    finally {Marshal.FreeCoTaskMem(value.pointer);Marshal.FinalReleaseComObject(store);}
  }
}
'@
foreach($shortcutPath in $shortcuts){
  if(Test-Path -LiteralPath $shortcutPath){
    $existing=$shell.CreateShortcut($shortcutPath)
    if(-not [IO.Path]::GetFullPath($existing.TargetPath).Equals($launcher,[StringComparison]::OrdinalIgnoreCase)){throw ('A different shortcut already uses this name: '+$shortcutPath)}
  }
  $shortcut=$shell.CreateShortcut($shortcutPath)
  $shortcut.TargetPath=$launcher
  $shortcut.WorkingDirectory=$platformPath
  $shortcut.IconLocation=$launcher+',0'
  $shortcut.Description='Workbarn Desktop'
  $shortcut.Save()
  [WorkbarnShortcut]::Stamp($shortcutPath,'com.workbarn.desktop')
}
New-Item -Path $registry -Force | Out-Null
$platformVersion=(Get-Content -LiteralPath (Join-Path $platformPath 'package.json') -Raw | ConvertFrom-Json).version
$values=@{DisplayName='Workbarn Desktop';DisplayVersion=$platformVersion;Publisher='Workbarn';InstallLocation=$platformPath;DisplayIcon=$launcher+',0';UninstallString='"'+$launcher+'" --uninstall';QuietUninstallString='"'+$launcher+'" --uninstall --quiet';NoModify=1;NoRepair=1}
foreach($key in $values.Keys){$type=if($values[$key] -is [int]){'DWord'}else{'String'};New-ItemProperty -LiteralPath $registry -Name $key -Value $values[$key] -PropertyType $type -Force | Out-Null}
$receipt=@{installedAt=(Get-Date).ToUniversalTime().ToString('o');platformRoot=$platformPath;launcher=$launcher;appUserModelId='com.workbarn.desktop';shortcuts=$shortcuts;registry=$registry;version=$platformVersion;mode='local-platform-desktop-install'}
[IO.File]::WriteAllText((Join-Path $platformPath 'reports\desktop-installation.json'),($receipt|ConvertTo-Json -Depth 4),[Text.UTF8Encoding]::new($false))
if(-not $NoLaunch){Start-Process -FilePath $launcher -WorkingDirectory $platformPath}
