#![windows_subsystem = "windows"]
use std::{env, fs, path::{Path, PathBuf}, process::{Command, ExitCode}};
use std::os::windows::process::CommandExt;
const CREATE_NO_WINDOW: u32 = 0x08000000;
const DEFAULT_ROOT: &str = env!("WORKBARN_PLATFORM_ROOT");
#[link(name = "user32")]
unsafe extern "system" { fn MessageBoxW(hwnd: *mut std::ffi::c_void, text: *const u16, caption: *const u16, kind: u32) -> i32; }
fn notify(message: &str, error: bool) {
    let text: Vec<u16> = message.encode_utf16().chain(Some(0)).collect();
    let title: Vec<u16> = "Workbarn Desktop".encode_utf16().chain(Some(0)).collect();
    unsafe { MessageBoxW(std::ptr::null_mut(),text.as_ptr(),title.as_ptr(),if error {0x10} else {0x40}); }
}
fn platform_root(executable: &Path) -> PathBuf {
    let parent=executable.parent().unwrap_or(Path::new(DEFAULT_ROOT));
    if parent.join("scripts/workbarn/Start-Platform.ps1").is_file() {parent.to_path_buf()} else {PathBuf::from(DEFAULT_ROOT)}
}
fn run() -> Result<(), String> {
    let executable=env::current_exe().map_err(|e|e.to_string())?;
    let root=platform_root(&executable);
    if !root.join("scripts/workbarn/Start-Platform.ps1").is_file() { return Err(format!("找不到 Workbarn 平台文件。请把这个启动器放回平台文件夹，或把平台保留在编译时的位置：{DEFAULT_ROOT}")); }
    let arguments: Vec<String>=env::args().skip(1).collect();
    let installer=executable.file_stem().unwrap_or_default().to_string_lossy().contains("Setup");
    let uninstall=arguments.iter().any(|v|v=="--uninstall");
    let setup=installer||arguments.iter().any(|v|v=="--setup");
    if arguments.iter().any(|v|!matches!(v.as_str(),"--setup"|"--uninstall"|"--quiet")) {return Err("启动参数无效。".into());}
    let script=if setup||uninstall {"packages/desktop/scripts/Install-Desktop.ps1"} else {"scripts/workbarn/Start-Platform.ps1"};
    let powershell=PathBuf::from(env::var_os("WINDIR").ok_or("找不到 Windows 目录。")?).join("System32/WindowsPowerShell/v1.0/powershell.exe");
    let mut command=Command::new(powershell);
    command.args(["-NoLogo","-NoProfile","-NonInteractive","-ExecutionPolicy","Bypass","-File"])
        .arg(root.join(script)).current_dir(&root).creation_flags(CREATE_NO_WINDOW);
    if setup||uninstall {command.arg("-PlatformRoot").arg(&root);}
    if uninstall {command.arg("-Uninstall");}
    if setup && arguments.iter().any(|v|v=="--quiet") {command.arg("-NoLaunch");}
    let output=command.output().map_err(|e|format!("无法启动 Workbarn：{e}"))?;
    if !output.status.success() {
        let detail=format!("{}\n{}",String::from_utf8_lossy(&output.stderr),String::from_utf8_lossy(&output.stdout));
        let _=fs::write(root.join("reports/desktop-launcher-error.log"),&detail);
        return Err(format!("Workbarn 启动失败。详细记录：{}\n{}",root.join("reports/desktop-launcher-error.log").display(),detail.chars().take(700).collect::<String>()));
    }
    if uninstall&&!arguments.iter().any(|v|v=="--quiet") {notify("已移除桌面和开始菜单入口。你的平台文件、项目和聊天记录已保留。",false);}
    Ok(())
}
fn main() -> ExitCode { match run() {Ok(())=>ExitCode::SUCCESS,Err(error)=>{notify(&error,true);ExitCode::FAILURE}} }
