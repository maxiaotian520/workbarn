//! Windows service plumbing (rules.md §13): the agent runs as the
//! "Workbarn Fleet Agent" service — started at boot without anyone signing
//! in, restarted if it crashes, running as LocalSystem from Program Files with
//! its data in a ProgramData folder only SYSTEM and Administrators can open.

use std::ffi::{OsStr, OsString};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use windows_service::service::{
    ServiceAccess, ServiceAction, ServiceActionType, ServiceControl, ServiceControlAccept, ServiceErrorControl, ServiceExitCode,
    ServiceFailureActions, ServiceFailureResetPeriod, ServiceInfo, ServiceStartType, ServiceState, ServiceStatus, ServiceType,
};
use windows_service::service_control_handler::{self, ServiceControlHandlerResult};
use windows_service::service_manager::{ServiceManager, ServiceManagerAccess};
use windows_service::{define_windows_service, service_dispatcher};

pub const SERVICE_NAME: &str = "WorkbarnFleetAgent";
pub const DISPLAY_NAME: &str = "Workbarn Fleet Agent";
const DESCRIPTION: &str = "IT 修复助手：连接公司 IT 的 Workbarn，按 IT 管理员批准执行远程检查与修复。";
pub const INSTALL_DIR: &str = r"C:\Program Files\Workbarn Fleet Agent";
pub const DATA_DIR: &str = r"C:\ProgramData\Workbarn Fleet Agent";
const RUN_KEY: &str = r"SOFTWARE\Microsoft\Windows\CurrentVersion\Run";
const RUN_VALUE: &str = "Workbarn Fleet Tray";
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub fn installed_exe() -> PathBuf {
    Path::new(INSTALL_DIR).join("fleet-agent.exe")
}

// ---- running as a service -------------------------------------------------

define_windows_service!(ffi_service_main, service_main);

/// Hand the process to the Service Control Manager (`--service` mode).
pub fn run_as_service() -> Result<(), String> {
    service_dispatcher::start(SERVICE_NAME, ffi_service_main).map_err(|e| format!("service dispatcher: {e}"))
}

fn service_main(_args: Vec<OsString>) {
    let stop = Arc::new(AtomicBool::new(false));
    let flag = stop.clone();
    let handler = move |ctrl| match ctrl {
        ServiceControl::Stop | ServiceControl::Shutdown => {
            flag.store(true, Ordering::SeqCst);
            ServiceControlHandlerResult::NoError
        }
        ServiceControl::Interrogate => ServiceControlHandlerResult::NoError,
        _ => ServiceControlHandlerResult::NotImplemented,
    };
    let Ok(handle) = service_control_handler::register(SERVICE_NAME, handler) else { return };
    let status = |state, accept| ServiceStatus {
        service_type: ServiceType::OWN_PROCESS,
        current_state: state,
        controls_accepted: accept,
        exit_code: ServiceExitCode::Win32(0),
        checkpoint: 0,
        wait_hint: Duration::from_secs(10),
        process_id: None,
    };
    let _ = handle.set_service_status(status(ServiceState::Running, ServiceControlAccept::STOP | ServiceControlAccept::SHUTDOWN));
    crate::service_body(stop);
    let _ = handle.set_service_status(status(ServiceState::Stopped, ServiceControlAccept::empty()));
}

// ---- installing ------------------------------------------------------------

fn service_info(exe: &Path) -> ServiceInfo {
    ServiceInfo {
        name: OsString::from(SERVICE_NAME),
        display_name: OsString::from(DISPLAY_NAME),
        service_type: ServiceType::OWN_PROCESS,
        start_type: ServiceStartType::AutoStart,
        error_control: ServiceErrorControl::Normal,
        executable_path: exe.to_path_buf(),
        launch_arguments: vec![OsString::from("--service")],
        dependencies: vec![],
        account_name: None, // LocalSystem
        account_password: None,
    }
}

/// Stop the service if it exists, waiting up to `wait` for it to stop.
/// Returns whether it existed.
pub fn stop_service(wait: Duration) -> Result<bool, String> {
    let mgr = ServiceManager::local_computer(None::<&str>, ServiceManagerAccess::CONNECT).map_err(|e| format!("open SCM: {e}"))?;
    let Ok(svc) = mgr.open_service(SERVICE_NAME, ServiceAccess::QUERY_STATUS | ServiceAccess::STOP) else {
        return Ok(false);
    };
    if svc.query_status().map(|s| s.current_state != ServiceState::Stopped).unwrap_or(false) {
        let _ = svc.stop();
        let start = std::time::Instant::now();
        while start.elapsed() < wait {
            if svc.query_status().map(|s| s.current_state == ServiceState::Stopped).unwrap_or(true) {
                break;
            }
            std::thread::sleep(Duration::from_millis(300));
        }
    }
    Ok(true)
}

/// Create the service (or update its configuration), make it restart after a
/// crash, and start it.
pub fn install_and_start(exe: &Path) -> Result<(), String> {
    let mgr = ServiceManager::local_computer(None::<&str>, ServiceManagerAccess::CONNECT | ServiceManagerAccess::CREATE_SERVICE)
        .map_err(|e| format!("open SCM: {e}"))?;
    let info = service_info(exe);
    let access = ServiceAccess::QUERY_STATUS | ServiceAccess::START | ServiceAccess::STOP | ServiceAccess::CHANGE_CONFIG;
    let svc = match mgr.open_service(SERVICE_NAME, access) {
        Ok(svc) => {
            svc.change_config(&info).map_err(|e| format!("update service: {e}"))?;
            svc
        }
        Err(_) => mgr.create_service(&info, access).map_err(|e| format!("create service: {e}"))?,
    };
    let _ = svc.set_description(DESCRIPTION);
    let restart = |secs| ServiceAction { action_type: ServiceActionType::Restart, delay: Duration::from_secs(secs) };
    let _ = svc.update_failure_actions(ServiceFailureActions {
        reset_period: ServiceFailureResetPeriod::After(Duration::from_secs(24 * 3600)),
        reboot_msg: None,
        command: None,
        actions: Some(vec![restart(5), restart(30), restart(60)]),
    });
    // Self-update (messages.md §8.6) ends the process with a non-zero code
    // while the service reports Running, which the service manager treats as
    // a failure and answers with the restart above. Also restart when the
    // service ever reports Stopped with an error code.
    let _ = svc.set_failure_actions_on_non_crash_failures(true);
    svc.start(&[] as &[&OsStr]).map_err(|e| format!("start service: {e}"))?;
    Ok(())
}

/// Stop and delete the service (uninstall).
pub fn delete_service() -> Result<(), String> {
    stop_service(Duration::from_secs(20))?;
    let mgr = ServiceManager::local_computer(None::<&str>, ServiceManagerAccess::CONNECT).map_err(|e| format!("open SCM: {e}"))?;
    if let Ok(svc) = mgr.open_service(SERVICE_NAME, ServiceAccess::DELETE) {
        svc.delete().map_err(|e| format!("delete service: {e}"))?;
    }
    Ok(())
}

/// icacls arguments that limit `dir` to SYSTEM (S-1-5-18) and Administrators
/// (S-1-5-32-544), by SID so it works on every Windows language.
pub fn lockdown_args(dir: &Path) -> Vec<String> {
    vec![
        dir.display().to_string(),
        "/inheritance:r".into(),
        "/grant:r".into(),
        "*S-1-5-18:(OI)(CI)F".into(),
        "*S-1-5-32-544:(OI)(CI)F".into(),
        "/T".into(),
        "/Q".into(),
    ]
}

/// Create the data folder and restrict it to SYSTEM + Administrators.
pub fn prepare_data_dir(dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("create {}: {e}", dir.display()))?;
    let out = Command::new("icacls")
        .args(lockdown_args(dir))
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| format!("icacls: {e}"))?;
    if !out.status.success() {
        return Err(format!("icacls failed: {}", String::from_utf8_lossy(&out.stdout).trim()));
    }
    Ok(())
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// The HKLM Run entry that starts the tray at every sign-in.
pub fn tray_command(exe: &Path) -> String {
    format!("\"{}\" --tray", exe.display())
}

/// Start the tray for every user at sign-in (HKLM Run). Needs elevation.
pub fn set_tray_autostart(exe: &Path) -> Result<(), String> {
    use windows_sys::Win32::System::Registry::{RegCloseKey, RegCreateKeyExW, RegSetValueExW, HKEY, HKEY_LOCAL_MACHINE, KEY_SET_VALUE, REG_OPTION_NON_VOLATILE, REG_SZ};
    let value = wide(&tray_command(exe));
    unsafe {
        let mut key: HKEY = std::ptr::null_mut();
        let sub = wide(RUN_KEY);
        let rc = RegCreateKeyExW(HKEY_LOCAL_MACHINE, sub.as_ptr(), 0, std::ptr::null(), REG_OPTION_NON_VOLATILE, KEY_SET_VALUE, std::ptr::null(), &mut key, std::ptr::null_mut());
        if rc != 0 {
            return Err(format!("open Run key: error {rc}"));
        }
        let name = wide(RUN_VALUE);
        let rc = RegSetValueExW(key, name.as_ptr(), 0, REG_SZ, value.as_ptr() as *const u8, (value.len() * 2) as u32);
        RegCloseKey(key);
        if rc != 0 {
            return Err(format!("set Run value: error {rc}"));
        }
    }
    Ok(())
}

pub fn remove_tray_autostart() {
    use windows_sys::Win32::System::Registry::{RegDeleteKeyValueW, HKEY_LOCAL_MACHINE};
    let (sub, name) = (wide(RUN_KEY), wide(RUN_VALUE));
    unsafe {
        RegDeleteKeyValueW(HKEY_LOCAL_MACHINE, sub.as_ptr(), name.as_ptr());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn service_runs_the_installed_exe_in_service_mode_as_local_system() {
        let info = service_info(&installed_exe());
        assert_eq!(info.launch_arguments, vec![OsString::from("--service")]);
        assert!(info.account_name.is_none());
        assert_eq!(info.start_type, ServiceStartType::AutoStart);
        assert!(info.executable_path.ends_with("Workbarn Fleet Agent\\fleet-agent.exe"));
    }

    #[test]
    fn data_folder_is_limited_to_system_and_administrators_by_sid() {
        let args = lockdown_args(Path::new(DATA_DIR));
        assert_eq!(args[0], DATA_DIR);
        assert!(args.contains(&"/inheritance:r".to_string()));
        assert!(args.contains(&"*S-1-5-18:(OI)(CI)F".to_string()));
        assert!(args.contains(&"*S-1-5-32-544:(OI)(CI)F".to_string()));
        assert!(!args.iter().any(|a| a.contains("S-1-5-32-545")), "no Users group");
    }

    #[test]
    fn tray_autostart_command_quotes_the_path() {
        assert_eq!(tray_command(&installed_exe()), "\"C:\\Program Files\\Workbarn Fleet Agent\\fleet-agent.exe\" --tray");
    }

    #[test]
    fn display_name_is_covered_by_the_forbidden_self_rule() {
        // Any command naming the service is tier 3 (rules.md §10).
        let p = serde_json::json!({ "command": format!("Stop-Service -DisplayName '{DISPLAY_NAME}'") });
        assert_eq!(crate::tiers::classify(&crate::protocol::Kind::CmdRun, &p).tier, 3);
    }
}
