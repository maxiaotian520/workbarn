//! Workbarn Fleet Agent.
//!
//! An authorized, consent-gated IT-support endpoint for a LAN the operator
//! administers. It dials the operator's Workbarn host, keeps the link alive,
//! and carries out only the primitive actions in `protocol::Kind`. Every action
//! that changes pre-existing data, runs an arbitrary command, reads sensitive
//! content, or opens a browser requires a signed approval the operator minted
//! by clicking in the Workbarn UI. The agent performs no repair logic of its
//! own, keeps an audit trail, and shows employees a tray notice during activity.
//!
//! One executable, several modes (rules.md §13):
//!   (double-click)      installer: notice, migrate old install, one UAC prompt
//!   --install-system    the elevated half of the install
//!   --service           the Windows service (started at boot)
//!   --tray              the employee's tray icon (started at sign-in)
//!   --uninstall         remove service, tray auto-start and program files
//!   --run / --agent     foreground debug / legacy per-user background mode
//!   --version           print the version and exit (read by the host)
//!   --help              print the modes above
//!
//! The host side lives in the Workbarn platform; this binary is the endpoint
//! agent only. See ../protocol and ../docs for the contract and safety model.

// A windowed program, so the tray and service never flash a console; the
// installer and debug modes open their own console when they need one.
#![cfg_attr(not(test), windows_subsystem = "windows")]

mod backup;
mod browser;
mod cdp;
mod clock;
mod commands;
mod config;
mod connect;
mod crypto;
mod desk;
mod disk;
mod executor;
mod files;
mod jobs;
mod ledger;
mod notify;
mod policy;
mod protect;
mod protocol;
mod restore;
mod status;
mod stream;
mod sysinfo;
mod tailscale;
mod tiers;
mod tls;
mod tray;
mod update;
mod usersession;
mod winsvc;

use config::Config;
use connect::{ConnState, Connection};
use executor::Executor;
use ledger::Ledger;
use std::io::Write;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

/// Run a child process with no console window (Windows CREATE_NO_WINDOW).
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// `--install-system` exit codes read by the non-elevated installer.
const EXIT_ENROLLED: i32 = 0;
const EXIT_FAILED: i32 = 1;
const EXIT_NOT_CONFIRMED: i32 = 2;
/// Windows ERROR_CANCELLED: the UAC prompt was declined.
const EXIT_UAC_DECLINED: i32 = 1223;

/// Identity files in the data dir. `enrolled-code.sha256` records WHICH
/// installer's code produced the identity (a digest, never the code itself).
const DEVICE_ID_FILE: &str = "device-id.txt";
const DEVICE_SECRET_FILE: &str = "device-secret.txt";
const ENROLLED_CODE_FILE: &str = "enrolled-code.sha256";

/// Hex SHA-256 of an enrollment code.
fn code_digest(code: &str) -> String {
    use sha2::{Digest, Sha256};
    hex::encode(Sha256::digest(code.trim().as_bytes()))
}

/// True when `data` already holds an identity enrolled with this same `code`,
/// i.e. the installer being run again is the one already used on this PC.
fn keeps_identity(data: &Path, code: &str) -> bool {
    if code.trim().is_empty() {
        return false;
    }
    let id = std::fs::read_to_string(data.join(DEVICE_ID_FILE)).unwrap_or_default();
    let secret = std::fs::read_to_string(data.join(DEVICE_SECRET_FILE)).unwrap_or_default();
    let saved = std::fs::read_to_string(data.join(ENROLLED_CODE_FILE)).unwrap_or_default();
    !id.trim().is_empty() && !secret.trim().is_empty() && saved.trim() == code_digest(code)
}

#[link(name = "kernel32")]
extern "system" {
    /// Give a windowed program a console for installer/debug output.
    fn AllocConsole() -> i32;
    fn AttachConsole(process_id: u32) -> i32;
    fn GetStdHandle(std_handle: u32) -> isize;
}

fn open_console() {
    unsafe { AllocConsole() };
}

/// Command-line modes, printed by `--help`. The host only runs an agent exe
/// with `--version` when the exe's bytes contain the text `--version` (older
/// agents treat unknown arguments as "install"); the compiled `match` below
/// compares arguments as integers, so this string is what carries that text.
const USAGE: &str = "fleet-agent [--version | --help | --service | --tray | --desk | --install-system | --uninstall | --run | --agent]";

/// Print one line to stdout. The host reads it through a pipe; from a terminal
/// (no inherited stdout) borrow the parent console so it shows.
fn print_line(text: &str) {
    const STD_OUTPUT_HANDLE: u32 = -11i32 as u32;
    const ATTACH_PARENT_PROCESS: u32 = u32::MAX;
    unsafe {
        let h = GetStdHandle(STD_OUTPUT_HANDLE);
        if h == 0 || h == -1 {
            AttachConsole(ATTACH_PARENT_PROCESS);
        }
    }
    println!("{text}");
}

/// How often quarantine/backups are trimmed to 30 days / 5 GB (rules.md §15.7).
const RETENTION_EVERY_SECS: u64 = 6 * 3600;

/// Best-effort primary LAN IPv4 of this machine (no packets are sent; we just
/// read which local address would route outward).
fn local_ipv4() -> String {
    use std::net::UdpSocket;
    UdpSocket::bind("0.0.0.0:0")
        .ok()
        .and_then(|s| {
            s.connect("8.8.8.8:80").ok()?;
            s.local_addr().ok()
        })
        .map(|a| a.ip().to_string())
        .unwrap_or_default()
}

/// Directory the executable sits in (where config and the log live).
fn exe_dir() -> PathBuf {
    std::env::current_exe().ok().and_then(|e| e.parent().map(|p| p.to_path_buf())).unwrap_or_else(|| PathBuf::from("."))
}

/// Append a line to fleet-agent.log in `dir`, so problems are visible even
/// when no window is shown.
fn log(dir: &Path, msg: &str) {
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(dir.join("fleet-agent.log")) {
        let _ = writeln!(f, "{} {}", clock::now_iso8601_utc(), msg);
    }
}

/// Use the configured data dir if writable, else fall back to a folder next to
/// the exe — so a plain double-click (no admin) still works for a pilot.
fn ensure_writable_data_dir(dir: &Path, configured: &str) -> PathBuf {
    let p = PathBuf::from(configured);
    if std::fs::create_dir_all(&p).is_ok() {
        let probe = p.join(".write-test");
        if std::fs::write(&probe, b"x").is_ok() {
            let _ = std::fs::remove_file(&probe);
            return p;
        }
    }
    let fallback = dir.join("agent-data");
    let _ = std::fs::create_dir_all(&fallback);
    fallback
}

fn pause_then_exit(code: i32) -> ! {
    eprintln!("Press Enter to close...");
    let mut s = String::new();
    let _ = std::io::stdin().read_line(&mut s);
    std::process::exit(code);
}

fn main() {
    let mode = std::env::args().nth(1).unwrap_or_default();
    let dir = exe_dir();

    match mode.as_str() {
        "--version" | "-V" => print_line(env!("CARGO_PKG_VERSION")),
        "--help" | "-h" => print_line(USAGE),
        "--service" => {
            if let Err(e) = winsvc::run_as_service() {
                log(&dir, &format!("FATAL: {e}"));
            }
        }
        "--desk" => {
            // v0.6 remote desktop helper, started by the service on the
            // employee's desktop as the employee (desk.rs).
            let args: Vec<String> = std::env::args().skip(2).collect();
            if let Err(e) = desk::run_helper(&args) {
                log(&std::env::temp_dir(), &format!("desk: {e}"));
            }
        }
        "--tray" => {
            if let Err(e) = tray::run_tray() {
                log(&std::env::temp_dir(), &format!("tray: {e}"));
            }
        }
        "--install-system" => std::process::exit(install_system(&dir)),
        "--uninstall" => {
            open_console();
            match run_elevated(&std::env::current_exe().unwrap_or_default(), "--uninstall-system") {
                Ok(0) => println!("The IT helper was uninstalled (its data folder with audit log and backups is kept)."),
                Ok(EXIT_UAC_DECLINED) => println!("Administrator approval was not given. Nothing was uninstalled."),
                Ok(code) => println!("Uninstall did not finish (code {code}). Details: {}", dir.join("fleet-agent.log").display()),
                Err(e) => println!("Uninstall failed: {e}"),
            }
            std::thread::sleep(Duration::from_secs(4));
        }
        "--uninstall-system" => std::process::exit(uninstall_system(&dir)),
        "--setup-tailscale" => setup_tailscale(&dir), // kept for older installers
        "--agent" => {
            // Legacy per-user background mode (v0.1 installs).
            log(&dir, &format!("fleet-agent {} starting (--agent/background)", env!("CARGO_PKG_VERSION")));
            if let Err(e) = run(&dir, true, false, None) {
                log(&dir, &format!("FATAL: {e}"));
            }
        }
        "--run" => {
            open_console();
            log(&dir, &format!("fleet-agent {} starting (--run/foreground)", env!("CARGO_PKG_VERSION")));
            if let Err(e) = run(&dir, true, false, None) {
                log(&dir, &format!("FATAL: {e}"));
                eprintln!("fleet-agent fatal: {e}");
                pause_then_exit(1);
            }
        }
        _ => {
            // Double-click: install as a service, confirm, auto-close.
            open_console();
            match install(&dir) {
                Ok(msg) => {
                    println!("{msg}");
                    std::thread::sleep(Duration::from_secs(5)); // let the user read it, then close
                }
                Err(e) => {
                    eprintln!("Install failed: {e}");
                    pause_then_exit(1);
                }
            }
        }
    }
}

/// Entry point used by `winsvc` once the Service Control Manager started us.
pub(crate) fn service_body(stop: Arc<AtomicBool>) {
    let dir = exe_dir();
    log(&dir, &format!("fleet-agent {} starting (--service)", env!("CARGO_PKG_VERSION")));
    if let Err(e) = run(&dir, false, true, Some(stop)) {
        log(&dir, &format!("FATAL: {e}"));
    }
    log(&dir, "service stopped");
}

/// PowerShell that stops running fleet-agent processes started from `target`
/// (and nothing else). The path is single-quoted with `'` doubled; the script
/// contains no double quotes, which Windows command-line parsing would strip.
fn stop_agent_script(target: &Path) -> String {
    let quoted = target.display().to_string().replace('\'', "''");
    format!(
        "Get-Process -Name fleet-agent -ErrorAction SilentlyContinue | \
         Where-Object {{ $_.Path -eq '{quoted}' -and $_.Id -ne {self_pid} }} | \
         Stop-Process -Force -ErrorAction SilentlyContinue; exit 0",
        self_pid = std::process::id()
    )
}

/// Stop agents/trays running from `target` (other users' too, when elevated).
fn stop_installed_agent(target: &Path) {
    let _ = Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-Command", &stop_agent_script(target)])
        .creation_flags(CREATE_NO_WINDOW)
        .output();
}

/// Copy, retrying briefly while a just-stopped process releases the file.
fn copy_with_retry(from: &Path, to: &Path) -> std::io::Result<()> {
    let mut last = None;
    for _ in 0..10 {
        match std::fs::copy(from, to) {
            Ok(_) => return Ok(()),
            Err(e) => {
                last = Some(e);
                std::thread::sleep(Duration::from_millis(500));
            }
        }
    }
    Err(last.unwrap_or_else(|| std::io::Error::other("copy failed")))
}

/// PowerShell that re-launches `exe` elevated (one UAC prompt), waits, and
/// exits with its exit code — or 1223 when the prompt was declined.
fn elevate_script(exe: &Path, arg: &str) -> String {
    let quoted = exe.display().to_string().replace('\'', "''");
    format!(
        "try {{ $p = Start-Process -FilePath '{quoted}' -ArgumentList '{arg}' -Verb RunAs -Wait -PassThru -ErrorAction Stop; exit $p.ExitCode }} \
         catch {{ exit {EXIT_UAC_DECLINED} }}"
    )
}

fn run_elevated(exe: &Path, arg: &str) -> Result<i32, String> {
    let status = Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-Command", &elevate_script(exe, arg)])
        .creation_flags(CREATE_NO_WINDOW)
        .status()
        .map_err(|e| format!("cannot start PowerShell: {e}"))?;
    Ok(status.code().unwrap_or(EXIT_FAILED))
}

/// Remove the v0.1 per-user install (LOCALAPPDATA copy + logon task). Its
/// agent-data folder (backups) is left in place.
fn migrate_per_user_install() {
    if let Ok(base) = std::env::var("LOCALAPPDATA") {
        let old_dir = Path::new(&base).join("Workbarn Fleet Agent");
        let old_exe = old_dir.join("fleet-agent.exe");
        if old_exe.exists() {
            println!("Removing the previous per-user version of the helper...");
            stop_installed_agent(&old_exe);
            std::thread::sleep(Duration::from_millis(500));
            let _ = std::fs::remove_file(&old_exe);
            let _ = std::fs::remove_file(old_dir.join("run-hidden.vbs"));
        }
    }
    let _ = Command::new("schtasks")
        .args(["/Delete", "/TN", "Workbarn Fleet Agent", "/F"])
        .creation_flags(CREATE_NO_WINDOW)
        .output();
}

/// Double-click install (not elevated): tell the employee what is installed,
/// remove the old per-user version, run the system half with ONE UAC prompt,
/// then start the tray for this user.
fn install(src_dir: &Path) -> Result<String, String> {
    let self_exe = std::env::current_exe().map_err(|e| format!("current_exe: {e}"))?;
    let (cfg, _) = Config::load_effective(src_dir).map_err(|e| {
        format!("This program carries no host settings ({e}). Use the fleet-agent.exe from the installer zip your IT team sent.")
    })?;
    let with_tailscale = !cfg.tailscale_authkey.trim().is_empty();

    // Console text is English: the target PCs run English Windows, whose console
    // font cannot draw Chinese (it showed as garbage). Tray notices keep their text.
    println!("==== {} ====\n", notify::NOTICE_TITLE_EN);
    println!("{}\n", notify::first_run_text_en(with_tailscale));
    println!(
        "Windows will ask once for administrator approval (User Account Control) to install the helper as a system service{}.\n",
        if with_tailscale { " and install Tailscale" } else { "" }
    );

    migrate_per_user_install();

    println!("Installing and connecting to IT, please wait (up to about 2 minutes)...");
    let code = run_elevated(&self_exe, "--install-system")?;
    if code == EXIT_UAC_DECLINED {
        return Err("Administrator approval was not given (\"No\" may have been clicked). Nothing was installed.".into());
    }
    if code != EXIT_ENROLLED && code != EXIT_NOT_CONFIRMED {
        return Err(format!("The system install step failed (code {code}). Details: {}", src_dir.join("fleet-agent.log").display()));
    }

    // The tray auto-starts at every sign-in; start it now for this session too.
    let _ = Command::new(winsvc::installed_exe()).arg("--tray").spawn();

    let net_note = if with_tailscale { "\nThe secure network component (Tailscale) is installed, so IT can also help this PC outside the office network." } else { "" };
    if code == EXIT_ENROLLED {
        Ok(format!("Done. Installed and registered with IT. The helper starts automatically with Windows; its icon is in the bottom-right tray.{net_note}\nThis window will close by itself. Do not run the installer again."))
    } else {
        Ok(format!(
            "The service is installed, but IT did not confirm the registration within 30 seconds (IT's computer may be off, or the network is not through yet). The service keeps retrying by itself; do not run the installer again.{net_note}\nLog: {}",
            Path::new(winsvc::INSTALL_DIR).join("fleet-agent.log").display()
        ))
    }
}

/// The elevated half of the install (`--install-system`). Returns an exit code
/// for the non-elevated installer. Logs next to the source exe.
fn install_system(src_dir: &Path) -> i32 {
    let step = |what: &str, r: Result<(), String>| -> bool {
        match r {
            Ok(()) => {
                log(src_dir, &format!("install: {what} ok"));
                true
            }
            Err(e) => {
                log(src_dir, &format!("install: {what} FAILED: {e}"));
                false
            }
        }
    };
    let Ok(self_exe) = std::env::current_exe() else { return EXIT_FAILED };
    let target = winsvc::installed_exe();
    let data = Path::new(winsvc::DATA_DIR);

    // 1. Stop the running service and any tray started from the old copy.
    if !step("stop old service", winsvc::stop_service(Duration::from_secs(20)).map(|_| ())) {
        return EXIT_FAILED;
    }
    stop_installed_agent(&target);

    // 2. Program files.
    if !step("copy program", std::fs::create_dir_all(winsvc::INSTALL_DIR).map_err(|e| e.to_string()).and_then(|_| {
        if self_exe == target { Ok(()) } else { copy_with_retry(&self_exe, &target).map_err(|e| e.to_string()) }
    })) {
        return EXIT_FAILED;
    }

    // 3. Data folder only SYSTEM and Administrators can open. A NEW installer
    //    carries a new one-time code, so start a fresh identity. Running the
    //    SAME installer again must keep the identity: its code is already spent,
    //    and wiping it left the agent re-enrolling with a used code forever.
    if !step("prepare data folder", winsvc::prepare_data_dir(data)) {
        return EXIT_FAILED;
    }
    let code = Config::load_effective(src_dir).map(|(c, _)| c.enrollment_code).unwrap_or_default();
    if keeps_identity(data, &code) {
        log(src_dir, "install: same installer as the existing registration; keeping it");
    } else {
        for f in [DEVICE_ID_FILE, DEVICE_SECRET_FILE, ENROLLED_CODE_FILE] {
            let _ = std::fs::remove_file(data.join(f));
        }
    }

    // 4. Service (boot start, restart on crash) and tray auto-start.
    if !step("install service", winsvc::install_and_start(&target)) {
        return EXIT_FAILED;
    }
    step("tray auto-start", winsvc::set_tray_autostart(&target));

    // 5. Wait for the host to confirm enrollment (over the LAN).
    let marker = data.join(DEVICE_ID_FILE);
    let mut code = EXIT_NOT_CONFIRMED;
    for _ in 0..30 {
        if marker.exists() {
            code = EXIT_ENROLLED;
            break;
        }
        std::thread::sleep(Duration::from_secs(1));
    }
    log(src_dir, if code == EXIT_ENROLLED { "install: enrolled with host" } else { "install: service running, enrollment not confirmed within 30s" });

    // 6. Tailscale last (only when the installer carries a key; best-effort,
    //    time-limited), so a Tailscale problem can never block the service
    //    install or LAN enrollment. The running service also dials the host's
    //    tailnet address, so an off-LAN endpoint connects once this joins.
    setup_tailscale(src_dir);
    code
}

/// `--uninstall-system` (elevated): remove the service, tray auto-start and
/// program files. The data folder (audit log, backups) is kept.
fn uninstall_system(dir: &Path) -> i32 {
    let mut ok = true;
    if let Err(e) = winsvc::delete_service() {
        log(dir, &format!("uninstall: {e}"));
        ok = false;
    }
    winsvc::remove_tray_autostart();
    stop_installed_agent(&winsvc::installed_exe());
    std::thread::sleep(Duration::from_millis(500));
    let self_exe = std::env::current_exe().unwrap_or_default();
    if self_exe != winsvc::installed_exe() {
        let _ = std::fs::remove_dir_all(winsvc::INSTALL_DIR);
    }
    if ok { 0 } else { EXIT_FAILED }
}

/// Elevated helper: ensure Tailscale is installed and this endpoint has joined
/// the operator's tailnet as a plain node. Reads the auth key from the embedded
/// config; a no-op (logged) when no key is configured. Best-effort: failures are
/// logged but never abort the install — LAN connectivity still works without it.
fn setup_tailscale(dir: &Path) {
    let authkey = match Config::load_effective(dir) {
        Ok((cfg, _)) => cfg.tailscale_authkey,
        Err(e) => {
            log(dir, &format!("tailscale: cannot read config ({e}); skipping"));
            return;
        }
    };
    if authkey.trim().is_empty() {
        log(dir, "tailscale: no auth key configured; skipping (LAN-only)");
        return;
    }

    if !tailscale::is_installed() {
        let msi = tailscale::msi_path(dir);
        match tailscale::run_msi_install(&msi) {
            Ok(()) => log(dir, "tailscale: MSI installed"),
            Err(e) => {
                log(dir, &format!("tailscale: MSI install failed: {e}"));
                return;
            }
        }
    } else {
        log(dir, "tailscale: already installed");
    }

    if !tailscale::wait_for_daemon(30) {
        log(dir, "tailscale: service did not answer within 30s; trying to join anyway");
    }
    let hostname = std::env::var("COMPUTERNAME").unwrap_or_default();
    let kind = if tailscale::is_oauth_secret(&authkey) { "OAuth client secret, tag:fleet" } else { "auth key" };
    match tailscale::run_up(&authkey, &hostname) {
        Ok(()) => log(dir, &format!("tailscale: joined tailnet as a plain node ({kind}); ip={}", tailscale::ipv4().unwrap_or_else(|| "?".into()))),
        Err(e) => log(dir, &format!("tailscale: join failed ({kind}): {e}")),
    }
}

/// The signed-in console user and their SID. A service runs as SYSTEM, so the
/// AI needs this to target the employee's own settings (HKEY_USERS\<SID>).
const CONSOLE_USER_SCRIPT: &str = "$u=(Get-CimInstance Win32_ComputerSystem).UserName; \
if ($u) { $s=(New-Object System.Security.Principal.NTAccount($u)).Translate([System.Security.Principal.SecurityIdentifier]).Value; \
Write-Output $u; Write-Output $s }; exit 0";

/// Read by the background monitor every few minutes (never the main loop).
fn console_user() -> Option<(String, String)> {
    let out = Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-Command", CONSOLE_USER_SCRIPT])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    let mut lines = text.lines().map(str::trim).filter(|l| !l.is_empty());
    Some((lines.next()?.to_string(), lines.next()?.to_string()))
}

/// The connection loop. `service` turns on the tray hub, tray-delegated
/// browser and console-user reporting; `stop` ends the loop (service stop).
fn run(dir: &Path, data_beside_exe: bool, service: bool, stop: Option<Arc<AtomicBool>>) -> Result<(), String> {
    let (mut cfg, source) = Config::load_effective(dir).map_err(|e| format!("no usable config ({e}); this binary is configured by the host's \"generate installer\" step — run the single fleet-agent.exe the host produced, or keep fleet-config.json next to it"))?;
    log(dir, &format!("config loaded ({source}); hosts={:?}", cfg.hosts));

    let data_dir = if data_beside_exe { dir.join("agent-data") } else { ensure_writable_data_dir(dir, &cfg.data_dir) };
    std::fs::create_dir_all(&data_dir).map_err(|e| format!("create data dir {}: {e}", data_dir.display()))?;
    cfg.data_dir = data_dir.to_string_lossy().into_owned();
    log(dir, &format!("data dir: {}", cfg.data_dir));

    // The exe an update replaced is no longer running (messages.md §8.6).
    if update::cleanup_old(dir) {
        log(dir, &format!("removed {} left by the previous update", update::OLD_NAME));
    }

    let ledger = Ledger::load_from(&cfg.ledger_path()).unwrap_or_default();
    let backup = backup::BackupStore::new(cfg.backup_dir()).map_err(|e| format!("cannot open backup store at {}: {e}", cfg.backup_dir().display()))?;

    let hub = if service { notify::TrayHub::start(notify::TRAY_PORT) } else { None };
    if service && hub.is_none() {
        log(dir, &format!("tray channel: port {} unavailable; employee notices disabled", notify::TRAY_PORT));
    }

    // Slow facts (metrics, Tailscale, console user) are refreshed off the
    // connection loop; the Tailscale retry runs in service mode only.
    let hostname = std::env::var("COMPUTERNAME").unwrap_or_else(|_| "unknown".into());
    let shared = status::new_shared();
    status::spawn_monitor(shared.clone(), cfg.tailscale_authkey.clone(), service);
    if service {
        status::spawn_tailscale_retry(
            shared.clone(),
            cfg.tailscale_authkey.clone(),
            hostname.clone(),
            vec![dir.to_path_buf(), data_dir.clone()],
            dir.to_path_buf(),
        );
    }
    let self_update = if service {
        std::env::current_exe().ok().map(|exe| update::UpdateCtx { exe, config: cfg.clone() })
    } else {
        None
    };

    let mut exec = Executor {
        device_id: cfg.device_id.clone(),
        agent_root: cfg.install_dir.clone(),
        host_pubkey_hex: cfg.host_pubkey.clone(),
        ledger,
        backup,
        browser_parent: cfg.browser_dir(),
        browser: None,
        restore_points: true,
        tray: Vec::new(),
        browser_via_tray: service,
        tray_available: false,
        tray_browser_until: None,
        last_working_notice: 0,
        tray_hub: hub.clone(),
        status: shared.clone(),
        layout: disk::Layout::system(),
        self_update,
        v06: executor::V06::under(&data_dir, service),
    };

    // A device id assigned on a previous run survives here, so a restart skips
    // re-enrollment (the one-time code is already spent).
    let device_id_path = Path::new(&cfg.data_dir).join(DEVICE_ID_FILE);
    let saved_device_id = std::fs::read_to_string(&device_id_path).unwrap_or_default().trim().to_string();
    let start_device_id = if !saved_device_id.is_empty() { saved_device_id } else { cfg.device_id.clone() };
    // The per-device secret the host issued at enrollment (rules.md §12). In
    // service mode the data dir is readable by SYSTEM and Administrators only.
    let device_secret_path = Path::new(&cfg.data_dir).join(DEVICE_SECRET_FILE);
    let enrolled_code_path = Path::new(&cfg.data_dir).join(ENROLLED_CODE_FILE);
    let saved_secret = std::fs::read_to_string(&device_secret_path).unwrap_or_default().trim().to_string();

    let account = if service { String::new() } else { std::env::var("USERNAME").unwrap_or_default() };
    let ip = local_ipv4();
    let transport = tls::TlsTransport::new(cfg.pinned_fingerprint.clone());
    let mut conn = Connection::new(transport, cfg.hosts.clone(), start_device_id.clone(), cfg.heartbeat_secs);
    conn.set_enrollment(cfg.enrollment_code.clone(), hostname.clone(), hostname.clone(), "Windows".to_string(), account, ip);
    conn.set_device_secret(saved_secret);
    // Lets the host tell the operator, before a two-step approval, whether a
    // restore point can be made (rules.md §6.1).
    let protection = match restore::system_protection_enabled() {
        Some(true) => "enabled",
        Some(false) => "disabled",
        None => "unknown",
    };
    conn.set_status("restorePoint", serde_json::json!(protection));
    log(dir, &format!("entering connection loop (dialing host) as '{hostname}', device_id='{start_device_id}'"));
    println!("Workbarn Fleet Agent running. Connecting to host... (keep this window open)");

    // Poll loop: dial/heartbeat/dispatch every second, persisting the ledger
    // periodically so spent nonces and ownership survive a restart.
    let ledger_path = cfg.ledger_path();
    let mut last_persist = 0u64;
    let mut last_retention = 0u64;
    let mut last_state = ConnState::Disconnected;
    let mut known_device_id = start_device_id;
    while !stop.as_ref().is_some_and(|s| s.load(Ordering::SeqCst)) {
        let now_secs = clock::now_unix_secs();
        let now_utc = clock::now_iso8601_utc();

        // Quarantine/backup retention: at start, then every 6 hours.
        if now_secs.saturating_sub(last_retention) >= RETENTION_EVERY_SECS {
            last_retention = now_secs;
            match exec.backup.enforce_retention(now_secs) {
                Ok(0) => {}
                Ok(n) => log(dir, &format!("backup retention: removed {n} old entries")),
                Err(e) => log(dir, &format!("backup retention failed: {e}")),
            }
            exec.v06.jobs.prune(now_secs);
            exec.v06.staging.prune();
        }
        // v0.6: the host shows whether a remote session / clean browser is live.
        conn.set_status("deskUntil", serde_json::json!(exec.desk_until()));
        conn.set_status("browserUntil", serde_json::json!(exec.browser_until()));
        if let Ok(s) = shared.lock() {
            if !s.metrics.is_null() {
                conn.set_metrics(s.metrics.clone());
            }
            if !s.tailscale.is_empty() {
                conn.set_status("tailscale", serde_json::json!(s.tailscale));
            }
            if service && !s.account.is_empty() {
                conn.set_status("account", serde_json::json!(s.account));
                conn.set_status("accountSid", serde_json::json!(s.account_sid));
            }
        }
        if let Some(h) = &hub {
            exec.tray_available = h.client_count() > 0;
        }

        conn.tick(now_secs, &now_utc, &mut exec);

        // A self-update was installed and acknowledged: give the reply a
        // moment, then exit non-zero so the service manager restarts us on
        // the new binary (messages.md §8.6).
        if conn.restart_requested() {
            log(dir, "self-update installed; exiting so the service restarts on the new version");
            let _ = exec.ledger.save_to(&cfg.ledger_path());
            std::thread::sleep(Duration::from_secs(2));
            std::process::exit(update::EXIT_UPDATED);
        }

        let state = conn.state();
        if state != last_state {
            log(dir, &format!("connection state -> {state:?}"));
            if state == ConnState::Connected {
                println!("Connected to host.");
            }
            if let Some(h) = &hub {
                h.broadcast(&notify::TrayMsg::Status { connected: state == ConnState::Connected });
            }
            last_state = state;
        }
        if let Some(h) = &hub {
            for msg in exec.tray.drain(..) {
                h.broadcast(&msg);
            }
        } else {
            exec.tray.clear();
        }

        // Newly assigned device id: persist it and report.
        let did = conn.device_id().to_string();
        if !did.is_empty() && did != known_device_id {
            known_device_id = did.clone();
            let _ = std::fs::write(&device_id_path, &did);
            let _ = std::fs::write(&device_secret_path, conn.device_secret());
            if !cfg.enrollment_code.trim().is_empty() {
                let _ = std::fs::write(&enrolled_code_path, code_digest(&cfg.enrollment_code));
            }
            log(dir, &format!("enrolled; device_id='{did}'"));
            println!("Registered with host (device id {did}). This computer now appears in the fleet.");
        }
        if let Some(err) = conn.take_auth_error() {
            log(dir, &format!("host rejected this agent's identity: {err}; retrying in {}s", connect::AUTH_REJECT_HOLD_SECS));
        }
        if let Some(err) = conn.take_enroll_error() {
            log(dir, &format!("enrollment rejected: {err}"));
            println!("Enrollment rejected: {err}. The code may be used or expired; generate a new installer.");
        }

        if now_secs.saturating_sub(last_persist) >= 10 {
            let _ = exec.ledger.save_to(&ledger_path);
            last_persist = now_secs;
        }
        std::thread::sleep(Duration::from_secs(1));
    }
    let _ = exec.ledger.save_to(&ledger_path);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn usage_carries_the_version_flag_the_host_looks_for() {
        // agentUpdate.ts readAgentVersion only runs `--version` when the exe
        // contains this text; the release build is also checked with grep.
        assert!(USAGE.contains("--version"));
    }

    #[test]
    fn rerunning_the_same_installer_keeps_the_registration() {
        let d = tempfile::tempdir().unwrap();
        let data = d.path();
        // Nothing saved yet: a fresh identity is needed.
        assert!(!keeps_identity(data, "CODE-A"));
        std::fs::write(data.join(DEVICE_ID_FILE), "dev_6_x").unwrap();
        std::fs::write(data.join(DEVICE_SECRET_FILE), "s3cr3t").unwrap();
        // Enrolled by an older agent (no digest saved): start fresh as before.
        assert!(!keeps_identity(data, "CODE-A"));
        std::fs::write(data.join(ENROLLED_CODE_FILE), code_digest("CODE-A")).unwrap();
        // Same installer again: keep. A different (new) installer: start fresh.
        assert!(keeps_identity(data, "CODE-A"));
        assert!(!keeps_identity(data, "CODE-B"));
        assert!(!keeps_identity(data, ""));
        // A half-written identity is never kept.
        std::fs::write(data.join(DEVICE_SECRET_FILE), "").unwrap();
        assert!(!keeps_identity(data, "CODE-A"));
    }

    #[test]
    fn the_code_digest_never_contains_the_code() {
        let d = code_digest("0123456789abcdef01234567");
        assert_eq!(d.len(), 64);
        assert!(!d.contains("0123456789abcdef01234567"));
        assert_eq!(d, code_digest("  0123456789abcdef01234567 "));
    }

    #[test]
    fn installer_console_text_is_plain_english() {
        for ts in [false, true] {
            let t = notify::first_run_text_en(ts);
            assert!(t.chars().all(|c| c.is_ascii()), "console text must render on English Windows");
            assert!(t.contains("does not look at your personal files"));
        }
        assert!(notify::NOTICE_TITLE_EN.is_ascii());
    }

    #[test]
    fn stop_script_targets_only_the_installed_exe_and_never_itself() {
        let s = stop_agent_script(Path::new(r"C:\Users\O'Brien\AppData\Local\Workbarn Fleet Agent\fleet-agent.exe"));
        // Matches by full executable path, with the apostrophe escaped for PowerShell.
        assert!(s.contains(r"$_.Path -eq 'C:\Users\O''Brien\AppData\Local\Workbarn Fleet Agent\fleet-agent.exe'"));
        // Excludes the installer's own process; no double quotes to be stripped.
        assert!(s.contains(&format!("-ne {}", std::process::id())));
        assert!(!s.contains('"'));
    }

    #[test]
    fn stop_script_runs_cleanly_through_a_real_powershell() {
        // Same invocation as stop_installed_agent, against a path nothing runs
        // from: PowerShell must parse it and exit 0 (catches quoting breakage).
        let out = Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command", &stop_agent_script(Path::new(r"C:\Nope\O'Brien\fleet-agent.exe"))])
            .output()
            .expect("run powershell");
        assert!(out.status.success(), "stderr: {}", String::from_utf8_lossy(&out.stderr));
        assert!(out.stderr.is_empty(), "stderr: {}", String::from_utf8_lossy(&out.stderr));
    }

    #[test]
    fn copy_with_retry_copies_a_file() {
        let tmp = tempfile::tempdir().unwrap();
        let from = tmp.path().join("a.bin");
        let to = tmp.path().join("b.bin");
        std::fs::write(&from, b"agent").unwrap();
        copy_with_retry(&from, &to).unwrap();
        assert_eq!(std::fs::read(&to).unwrap(), b"agent");
    }

    #[test]
    fn elevation_script_has_no_double_quotes_and_reports_a_declined_prompt() {
        let s = elevate_script(Path::new(r"C:\Users\O'Brien\Downloads\fleet-agent.exe"), "--install-system");
        assert!(!s.contains('"'));
        assert!(s.contains(r"-FilePath 'C:\Users\O''Brien\Downloads\fleet-agent.exe'"));
        assert!(s.contains("-Verb RunAs -Wait -PassThru"));
        assert!(s.contains("exit 1223"));
    }

    #[test]
    fn elevation_script_parses_in_real_powershell() {
        // Parse only; running it would raise a UAC prompt.
        let tmp = tempfile::tempdir().unwrap();
        let f = tmp.path().join("elevate.ps1");
        std::fs::write(&f, elevate_script(Path::new(r"C:\x\fleet-agent.exe"), "--install-system")).unwrap();
        let wrapper = format!(
            "$e=$null; [void][System.Management.Automation.Language.Parser]::ParseFile('{}', [ref]$null, [ref]$e); exit $e.Count",
            f.display().to_string().replace('\'', "''")
        );
        let out = Command::new("powershell").args(["-NoProfile", "-NonInteractive", "-Command", &wrapper]).output().unwrap();
        assert!(out.status.success());
    }

    #[test]
    fn console_user_script_has_no_double_quotes_and_runs() {
        assert!(!CONSOLE_USER_SCRIPT.contains('"'));
        // Read-only. A signed-in developer machine reports a user and an S-1-5 SID.
        if let Some((user, sid)) = console_user() {
            assert!(!user.is_empty());
            assert!(sid.starts_with("S-1-5-"), "{sid}");
        }
    }
}
