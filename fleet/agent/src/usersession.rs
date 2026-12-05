//! v0.6 (rules.md §17): start programs in the signed-in employee's desktop
//! session with the employee's own token. The service runs as SYSTEM in
//! session 0, which has no desktop: a screenshot there is a blank 1024×768
//! surface and a window opened there is invisible. `WTSQueryUserToken` gives
//! the console user's normal (UAC-filtered, non-elevated) token, and
//! `CreateProcessAsUserW` starts the program on `winsta0\default` as them.
//!
//! Also the small process handle (`Proc`) shared with background jobs.

use std::ffi::c_void;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::IntoRawHandle;
use std::os::windows::process::CommandExt;
use std::path::Path;

use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;
use windows_sys::Win32::Storage::FileSystem::CreateFileW;
use windows_sys::Win32::System::Environment::{CreateEnvironmentBlock, DestroyEnvironmentBlock};
use windows_sys::Win32::System::RemoteDesktop::{WTSGetActiveConsoleSessionId, WTSQueryUserToken};
use windows_sys::Win32::System::Threading::{
    CreateProcessAsUserW, GetExitCodeProcess, TerminateProcess, WaitForSingleObject, PROCESS_INFORMATION, STARTUPINFOW,
};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const CREATE_UNICODE_ENVIRONMENT: u32 = 0x0000_0400;
const STARTF_USESHOWWINDOW: u32 = 0x0000_0001;
const STARTF_USESTDHANDLES: u32 = 0x0000_0100;
const GENERIC_READ: u32 = 0x8000_0000;
const GENERIC_WRITE: u32 = 0x4000_0000;
const FILE_SHARE_READ_WRITE: u32 = 0x1 | 0x2;
const CREATE_ALWAYS: u32 = 2;
const OPEN_EXISTING: u32 = 3;
const FILE_ATTRIBUTE_NORMAL: u32 = 0x80;
const WAIT_OBJECT_0: u32 = 0;
const SW_SHOWNORMAL: u16 = 1;
const SW_HIDE: u16 = 0;

pub fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn wide_path(p: &Path) -> Vec<u16> {
    p.as_os_str().encode_wide().chain(std::iter::once(0)).collect()
}

/// A started process: waitable, killable (with its children).
pub struct Proc {
    handle: HANDLE,
    pub pid: u32,
}

// The handle is a plain kernel handle; it may be used from any thread.
unsafe impl Send for Proc {}

impl Proc {
    /// From a std child (SYSTEM jobs); takes over its process handle.
    pub fn from_child(child: std::process::Child) -> Proc {
        let pid = child.id();
        let handle = child.into_raw_handle() as HANDLE;
        Proc { handle, pid }
    }

    /// Wait up to `ms`; `Some(exit code)` once it has ended.
    pub fn wait_ms(&self, ms: u32) -> Option<i32> {
        unsafe {
            if WaitForSingleObject(self.handle, ms) != WAIT_OBJECT_0 {
                return None;
            }
            let mut code = 0u32;
            GetExitCodeProcess(self.handle, &mut code);
            Some(code as i32)
        }
    }

    /// Kill the process and everything it started (`taskkill /T`), falling
    /// back to the process alone.
    pub fn kill_tree(&self) {
        let _ = std::process::Command::new("taskkill")
            .args(["/T", "/F", "/PID", &self.pid.to_string()])
            .creation_flags(CREATE_NO_WINDOW)
            .output();
        unsafe {
            TerminateProcess(self.handle, 1);
        }
    }
}

impl Drop for Proc {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.handle);
        }
    }
}

/// The console session's user token, or an error when nobody is signed in at
/// the console (or we are not SYSTEM).
struct UserToken(HANDLE);

impl Drop for UserToken {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.0);
        }
    }
}

fn console_user_token() -> Result<UserToken, String> {
    unsafe {
        let session = WTSGetActiveConsoleSessionId();
        if session == 0xFFFF_FFFF {
            return Err("no-console-user: nobody is signed in at this PC's screen".into());
        }
        let mut token: HANDLE = std::ptr::null_mut();
        if WTSQueryUserToken(session, &mut token) == 0 {
            let e = GetLastError();
            // 1008 ERROR_NO_TOKEN: the session has no signed-in user.
            return Err(if e == 1008 {
                "no-console-user: nobody is signed in at this PC's screen".into()
            } else {
                format!("cannot get the signed-in user's token (error {e})")
            });
        }
        Ok(UserToken(token))
    }
}

/// Is someone signed in at the console (and can we act as them)?
pub fn console_user_available() -> bool {
    console_user_token().is_ok()
}

/// An inheritable handle on `path` (created/truncated for output, or opened
/// for input), for a child's standard handles.
fn inheritable_file(path: &Path, write: bool) -> Result<HANDLE, String> {
    let sa = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: std::ptr::null_mut(),
        bInheritHandle: 1,
    };
    let name = wide_path(path);
    let h = unsafe {
        CreateFileW(
            name.as_ptr(),
            if write { GENERIC_WRITE } else { GENERIC_READ },
            FILE_SHARE_READ_WRITE,
            &sa,
            if write { CREATE_ALWAYS } else { OPEN_EXISTING },
            FILE_ATTRIBUTE_NORMAL,
            std::ptr::null_mut(),
        )
    };
    if h == INVALID_HANDLE_VALUE {
        return Err(format!("cannot open {} (error {})", path.display(), unsafe { GetLastError() }));
    }
    Ok(h)
}

/// Start `command_line` in the console user's session as that user, on their
/// desktop. With `output`, stdout and stderr go to that file (created fresh).
/// `show` controls the program's own console window.
pub fn spawn_as_user(command_line: &str, output: Option<&Path>, show: bool, cwd: Option<&str>) -> Result<Proc, String> {
    let token = console_user_token()?;
    let mut env: *mut c_void = std::ptr::null_mut();
    unsafe {
        if CreateEnvironmentBlock(&mut env, token.0, 0) == 0 {
            env = std::ptr::null_mut();
        }
    }
    let (out_h, in_h) = match output {
        Some(p) => {
            let out = inheritable_file(p, true)?;
            let nul = inheritable_file(Path::new("NUL"), false).unwrap_or(std::ptr::null_mut());
            (out, nul)
        }
        None => (std::ptr::null_mut(), std::ptr::null_mut()),
    };
    let mut desktop = wide("winsta0\\default");
    let mut si: STARTUPINFOW = unsafe { std::mem::zeroed() };
    si.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
    si.lpDesktop = desktop.as_mut_ptr();
    si.dwFlags = STARTF_USESHOWWINDOW;
    si.wShowWindow = if show { SW_SHOWNORMAL } else { SW_HIDE };
    if output.is_some() {
        si.dwFlags |= STARTF_USESTDHANDLES;
        si.hStdOutput = out_h;
        si.hStdError = out_h;
        si.hStdInput = in_h;
    }
    let mut pi: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
    let mut cmd = wide(command_line);
    let cwd_w = cwd.filter(|c| !c.trim().is_empty()).map(wide);
    let flags = CREATE_UNICODE_ENVIRONMENT | if show { 0 } else { CREATE_NO_WINDOW };
    let ok = unsafe {
        CreateProcessAsUserW(
            token.0,
            std::ptr::null(),
            cmd.as_mut_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            if output.is_some() { 1 } else { 0 },
            flags,
            env as *const c_void,
            cwd_w.as_ref().map(|w| w.as_ptr()).unwrap_or(std::ptr::null()),
            &si,
            &mut pi,
        )
    };
    let err = unsafe { GetLastError() };
    unsafe {
        if !env.is_null() {
            DestroyEnvironmentBlock(env);
        }
        if output.is_some() {
            CloseHandle(out_h);
            if !in_h.is_null() {
                CloseHandle(in_h);
            }
        }
    }
    if ok == 0 {
        return Err(format!("cannot start the program as the signed-in user (error {err})"));
    }
    unsafe {
        CloseHandle(pi.hThread);
    }
    Ok(Proc { handle: pi.hProcess, pid: pi.dwProcessId })
}

/// The PowerShell command line used for `user_run` and jobs. The script goes
/// in as `-EncodedCommand` (UTF-16LE, base64), so no quoting can break it;
/// output is UTF-8.
pub fn powershell_line(script: &str) -> String {
    format!("powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand {}", encoded(script))
}

/// `-EncodedCommand` payload: UTF-8 output preamble + the script.
fn encoded(script: &str) -> String {
    use base64::Engine;
    let full = format!("[Console]::OutputEncoding=[Text.Encoding]::UTF8; $ProgressPreference='SilentlyContinue'; {script}");
    let bytes: Vec<u8> = full.encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

/// Run a PowerShell script as SYSTEM with output to a file (background jobs
/// without `asUser`).
pub fn spawn_system(script: &str, output: &Path, cwd: Option<&str>) -> Result<Proc, String> {
    let b64 = encoded(script);
    let out = std::fs::File::create(output).map_err(|e| format!("cannot create {}: {e}", output.display()))?;
    let err = out.try_clone().map_err(|e| e.to_string())?;
    let mut c = std::process::Command::new("powershell.exe");
    c.args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", &b64])
        .stdin(std::process::Stdio::null())
        .stdout(out)
        .stderr(err)
        .creation_flags(CREATE_NO_WINDOW);
    if let Some(d) = cwd.filter(|c| !c.trim().is_empty()) {
        c.current_dir(d);
    }
    c.spawn().map(Proc::from_child).map_err(|e| format!("cannot start PowerShell: {e}"))
}

/// Output cap shared with `cmd_run` (messages.md §8.7).
pub const OUTPUT_CAP: usize = 1024 * 1024;

/// Read a command's output file: lossy UTF-8, the last `OUTPUT_CAP` bytes.
pub fn read_output(path: &Path) -> String {
    let data = std::fs::read(path).unwrap_or_default();
    if data.len() > OUTPUT_CAP {
        format!("[output truncated to the last 1 MB]\n{}", String::from_utf8_lossy(&data[data.len() - OUTPUT_CAP..]))
    } else {
        String::from_utf8_lossy(&data).into_owned()
    }
}

/// `user_run`: run a script as the signed-in employee and wait (≤ timeout).
/// `scratch` is a folder of the agent's own for the output file.
pub fn run_as_user(script: &str, timeout_secs: u64, show: bool, scratch: &Path, tag: &str) -> Result<String, String> {
    std::fs::create_dir_all(scratch).map_err(|e| e.to_string())?;
    let out = scratch.join(format!("user-run-{}.log", sanitize(tag)));
    let proc = spawn_as_user(&powershell_line(script), Some(&out), show, None)?;
    let code = proc.wait_ms((timeout_secs.saturating_mul(1000)).min(u32::MAX as u64) as u32);
    let result = match code {
        Some(c) => Ok(format!("{}\n[exit {c}]", read_output(&out).trim_end())),
        None => {
            proc.kill_tree();
            Err("timeout".to_string())
        }
    };
    let _ = std::fs::remove_file(&out);
    result
}

/// File-name safe version of an id.
pub fn sanitize(id: &str) -> String {
    id.chars().map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' }).take(80).collect()
}

/// Cryptographically random bytes (BCryptGenRandom, system RNG).
pub fn random_hex(n: usize) -> String {
    use windows_sys::Win32::Security::Cryptography::{BCryptGenRandom, BCRYPT_USE_SYSTEM_PREFERRED_RNG};
    let mut buf = vec![0u8; n];
    unsafe {
        BCryptGenRandom(std::ptr::null_mut(), buf.as_mut_ptr(), n as u32, BCRYPT_USE_SYSTEM_PREFERRED_RNG);
    }
    hex::encode(buf)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encoded_command_round_trips_quotes_and_unicode() {
        use base64::Engine;
        let line = powershell_line("Write-Output 'a \"b\" 中'");
        let b64 = line.rsplit(' ').next().unwrap();
        let bytes = base64::engine::general_purpose::STANDARD.decode(b64).unwrap();
        let units: Vec<u16> = bytes.chunks(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
        let script = String::from_utf16(&units).unwrap();
        assert!(script.ends_with("Write-Output 'a \"b\" 中'"));
        assert!(line.starts_with("powershell.exe -NoProfile -NonInteractive"));
    }

    #[test]
    fn system_spawn_writes_output_and_exit_code() {
        let tmp = tempfile::tempdir().unwrap();
        let out = tmp.path().join("o.log");
        let p = spawn_system("Write-Output 'hello 中'; exit 3", &out, None).unwrap();
        assert_eq!(p.wait_ms(60_000), Some(3));
        drop(p);
        assert!(read_output(&out).contains("hello 中"));
    }

    #[test]
    fn kill_tree_stops_a_long_command() {
        let tmp = tempfile::tempdir().unwrap();
        let p = spawn_system("Start-Sleep -Seconds 120", &tmp.path().join("o.log"), None).unwrap();
        assert_eq!(p.wait_ms(200), None);
        p.kill_tree();
        assert!(p.wait_ms(10_000).is_some());
    }

    #[test]
    fn random_hex_is_random() {
        let a = random_hex(16);
        assert_eq!(a.len(), 32);
        assert_ne!(a, random_hex(16));
    }

    #[test]
    fn sanitize_keeps_ids_file_safe() {
        assert_eq!(sanitize("op_1/..\\x"), "op_1____x");
    }
}
