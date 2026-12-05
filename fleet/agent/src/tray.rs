//! The employee-facing tray app (rules.md §13): `fleet-agent.exe --tray`,
//! started at every sign-in. It shows the agent's own icon (Tailscale stays
//! hidden), a "IT 修复助手 · 已连接/未连接" tooltip, bottom-right notices, the
//! first-run notice, and opens the clean browser on this desktop when asked.
//!
//! It only LISTENS to the service (127.0.0.1, `notify::TRAY_PORT`); it has no
//! way to make the service do anything, and no "exit"/"pause" menu (user
//! decision 2026-10-29: only the host can disconnect).

use crate::browser::BrowserSession;
use crate::notify::{self, TrayMsg, TRAY_PORT};
use std::collections::VecDeque;
use std::io::{BufRead, BufReader};
use std::net::TcpStream;
use std::sync::atomic::{AtomicIsize, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use windows_sys::Win32::Foundation::{GetLastError, ERROR_ALREADY_EXISTS, HWND, LPARAM, LRESULT, POINT, WPARAM};
use windows_sys::Win32::Graphics::Gdi::{CreateBitmap, DeleteObject};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::System::Threading::CreateMutexW;
use windows_sys::Win32::UI::Shell::{
    Shell_NotifyIconW, NIF_ICON, NIF_INFO, NIF_MESSAGE, NIF_TIP, NIIF_INFO, NIIF_NOSOUND, NIM_ADD, NIM_DELETE, NIM_MODIFY,
    NOTIFYICONDATAW,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    AppendMenuW, CreateIconIndirect, CreatePopupMenu, CreateWindowExW, DefWindowProcW, DestroyIcon, DestroyMenu, DispatchMessageW,
    GetCursorPos, GetMessageW, KillTimer, MessageBoxW, PostMessageW, PostQuitMessage, RegisterClassW, RegisterWindowMessageW,
    SetForegroundWindow, SetTimer, TrackPopupMenu, TranslateMessage, HICON, ICONINFO, MB_ICONINFORMATION, MB_OK, MF_STRING, MSG,
    TPM_RIGHTBUTTON, WM_APP, WM_COMMAND, WM_DESTROY, WM_LBUTTONDBLCLK, WM_RBUTTONUP, WM_TIMER, WNDCLASSW,
};

const WM_TRAY: u32 = WM_APP + 1; // icon callback (mouse)
const WM_EVENT: u32 = WM_APP + 2; // something arrived from the service
const MENU_ABOUT: usize = 1;
const TIMER_BROWSER: usize = 7;
const ICON_SIZE: usize = 32;

static HWND_VALUE: AtomicIsize = AtomicIsize::new(0);
static EVENTS: Mutex<VecDeque<TrayMsg>> = Mutex::new(VecDeque::new());
static UI: Mutex<Option<UiState>> = Mutex::new(None);
static TASKBAR_CREATED: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

struct UiState {
    connected: bool,
    icon_on: isize,
    icon_off: isize,
    browser: Option<BrowserSession>,
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn copy_wide(dst: &mut [u16], s: &str) {
    let mut i = 0;
    for u in s.encode_utf16() {
        if i + 1 >= dst.len() {
            break;
        }
        dst[i] = u;
        i += 1;
    }
    dst[i] = 0;
}

/// Tooltip text for the current connection state.
pub fn tooltip(connected: bool) -> String {
    if connected {
        format!("{} · 已连接", notify::NOTICE_TITLE)
    } else {
        format!("{} · 未连接", notify::NOTICE_TITLE)
    }
}

/// 32×32 BGRA pixels of the tray icon: a rounded square (blue when connected,
/// grey when not) carrying a white shield with a check mark. Drawn in code with
/// 4×4 supersampling, so no image file ships with the agent.
pub fn icon_pixels(connected: bool) -> Vec<u8> {
    let (br, bg, bb) = if connected { (0x25u8, 0x63u8, 0xEBu8) } else { (0x6Bu8, 0x72u8, 0x80u8) };
    let n = ICON_SIZE as f32;
    let in_rounded = |x: f32, y: f32| {
        let r = 7.0;
        let cx = x.clamp(r, n - r);
        let cy = y.clamp(r, n - r);
        (x - cx).powi(2) + (y - cy).powi(2) <= r * r && (0.5..n - 0.5).contains(&x) && (0.5..n - 0.5).contains(&y)
    };
    let in_shield = |x: f32, y: f32| {
        // Flat top 8..24 at y 6.5; straight sides to y 16; then narrowing to a
        // point at (16, 26.5).
        if !(6.5..=26.5).contains(&y) {
            return false;
        }
        if y <= 16.0 {
            (8.0..=24.0).contains(&x)
        } else {
            let half = 8.0 * (26.5 - y) / 10.5;
            (x - 16.0).abs() <= half
        }
    };
    let on_check = |x: f32, y: f32| {
        let seg = |ax: f32, ay: f32, bx: f32, by: f32| {
            let (dx, dy) = (bx - ax, by - ay);
            let t = (((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)).clamp(0.0, 1.0);
            ((x - ax - t * dx).powi(2) + (y - ay - t * dy).powi(2)).sqrt() <= 1.4
        };
        seg(11.5, 15.5, 14.5, 18.5) || seg(14.5, 18.5, 20.5, 11.5)
    };
    let mut px = vec![0u8; ICON_SIZE * ICON_SIZE * 4];
    for py in 0..ICON_SIZE {
        for pxi in 0..ICON_SIZE {
            let (mut a, mut r, mut g, mut b) = (0f32, 0f32, 0f32, 0f32);
            for sy in 0..4 {
                for sx in 0..4 {
                    let x = pxi as f32 + (sx as f32 + 0.5) / 4.0;
                    let y = py as f32 + (sy as f32 + 0.5) / 4.0;
                    if !in_rounded(x, y) {
                        continue;
                    }
                    let (cr, cg, cb) = if in_shield(x, y) && !on_check(x, y) { (255.0, 255.0, 255.0) } else { (br as f32, bg as f32, bb as f32) };
                    a += 1.0;
                    r += cr;
                    g += cg;
                    b += cb;
                }
            }
            let i = (py * ICON_SIZE + pxi) * 4;
            if a > 0.0 {
                // Premultiplied BGRA.
                let alpha = a / 16.0;
                px[i] = (b / a * alpha) as u8;
                px[i + 1] = (g / a * alpha) as u8;
                px[i + 2] = (r / a * alpha) as u8;
                px[i + 3] = (alpha * 255.0) as u8;
            }
        }
    }
    px
}

unsafe fn make_icon(connected: bool) -> HICON {
    let px = icon_pixels(connected);
    let color = CreateBitmap(ICON_SIZE as i32, ICON_SIZE as i32, 1, 32, px.as_ptr() as *const _);
    let mask_bits = vec![0u8; ICON_SIZE * ICON_SIZE / 8];
    let mask = CreateBitmap(ICON_SIZE as i32, ICON_SIZE as i32, 1, 1, mask_bits.as_ptr() as *const _);
    let info = ICONINFO { fIcon: 1, xHotspot: 0, yHotspot: 0, hbmMask: mask, hbmColor: color };
    let icon = CreateIconIndirect(&info);
    DeleteObject(color);
    DeleteObject(mask);
    icon
}

unsafe fn notify_data(hwnd: HWND) -> NOTIFYICONDATAW {
    let mut nid: NOTIFYICONDATAW = std::mem::zeroed();
    nid.cbSize = std::mem::size_of::<NOTIFYICONDATAW>() as u32;
    nid.hWnd = hwnd;
    nid.uID = 1;
    nid
}

unsafe fn add_icon(hwnd: HWND) {
    let guard = UI.lock().unwrap();
    let Some(ui) = guard.as_ref() else { return };
    let mut nid = notify_data(hwnd);
    nid.uFlags = NIF_ICON | NIF_MESSAGE | NIF_TIP;
    nid.uCallbackMessage = WM_TRAY;
    nid.hIcon = (if ui.connected { ui.icon_on } else { ui.icon_off }) as HICON;
    copy_wide(&mut nid.szTip, &tooltip(ui.connected));
    Shell_NotifyIconW(NIM_ADD, &nid);
}

unsafe fn set_connected(hwnd: HWND, connected: bool) {
    let mut guard = UI.lock().unwrap();
    let Some(ui) = guard.as_mut() else { return };
    ui.connected = connected;
    let mut nid = notify_data(hwnd);
    nid.uFlags = NIF_ICON | NIF_TIP;
    nid.hIcon = (if connected { ui.icon_on } else { ui.icon_off }) as HICON;
    copy_wide(&mut nid.szTip, &tooltip(connected));
    Shell_NotifyIconW(NIM_MODIFY, &nid);
}

unsafe fn show_balloon(hwnd: HWND, title: &str, text: &str) {
    let mut nid = notify_data(hwnd);
    nid.uFlags = NIF_INFO;
    nid.dwInfoFlags = NIIF_INFO | NIIF_NOSOUND;
    copy_wide(&mut nid.szInfoTitle, title);
    copy_wide(&mut nid.szInfo, text);
    Shell_NotifyIconW(NIM_MODIFY, &nid);
}

fn show_message(hwnd: HWND, text: &str) {
    let (t, c) = (wide(text), wide(notify::NOTICE_TITLE));
    unsafe { MessageBoxW(hwnd, t.as_ptr(), c.as_ptr(), MB_OK | MB_ICONINFORMATION) };
}

fn browser_parent() -> std::path::PathBuf {
    std::env::temp_dir().join("Workbarn Fleet Browser")
}

fn handle_event(hwnd: HWND, msg: TrayMsg) {
    match msg {
        TrayMsg::Status { connected } => unsafe { set_connected(hwnd, connected) },
        TrayMsg::Notice { title, text } => unsafe { show_balloon(hwnd, &title, &text) },
        TrayMsg::BrowserOpen { op_id, port, max_secs } => {
            let mut guard = UI.lock().unwrap();
            let Some(ui) = guard.as_mut() else { return };
            if let Some(mut old) = ui.browser.take() {
                let _ = old.close();
            }
            let now = crate::clock::now_unix_secs();
            if let Ok(mut s) = BrowserSession::prepare(&browser_parent(), &op_id, now, max_secs) {
                if s.launch(port).is_ok() {
                    ui.browser = Some(s);
                } else {
                    let _ = s.close();
                }
            }
        }
        TrayMsg::BrowserClose => {
            if let Some(mut s) = UI.lock().unwrap().as_mut().and_then(|ui| ui.browser.take()) {
                let _ = s.close();
            }
        }
    }
}

unsafe extern "system" fn wndproc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if msg != 0 && msg == TASKBAR_CREATED.load(Ordering::Relaxed) {
        // Explorer restarted: put the icon back.
        add_icon(hwnd);
        return 0;
    }
    match msg {
        WM_EVENT => {
            let drained: Vec<TrayMsg> = EVENTS.lock().map(|mut q| q.drain(..).collect()).unwrap_or_default();
            for m in drained {
                handle_event(hwnd, m);
            }
            0
        }
        WM_TRAY => {
            let mouse = (lparam & 0xFFFF) as u32;
            if mouse == WM_RBUTTONUP {
                let menu = CreatePopupMenu();
                let label = wide(&format!("关于{}", notify::NOTICE_TITLE));
                AppendMenuW(menu, MF_STRING, MENU_ABOUT, label.as_ptr());
                let mut pt = POINT { x: 0, y: 0 };
                GetCursorPos(&mut pt);
                SetForegroundWindow(hwnd);
                TrackPopupMenu(menu, TPM_RIGHTBUTTON, pt.x, pt.y, 0, hwnd, std::ptr::null());
                DestroyMenu(menu);
            } else if mouse == WM_LBUTTONDBLCLK {
                show_message(hwnd, &notify::first_run_text(crate::tailscale::is_installed()));
            }
            0
        }
        WM_COMMAND => {
            if (wparam & 0xFFFF) == MENU_ABOUT {
                show_message(hwnd, &notify::first_run_text(crate::tailscale::is_installed()));
            }
            0
        }
        WM_TIMER => {
            // Local safety net for the 30-minute browser cap.
            let now = crate::clock::now_unix_secs();
            if let Some(ui) = UI.lock().unwrap().as_mut() {
                if ui.browser.as_ref().is_some_and(|b| b.is_expired(now)) {
                    if let Some(mut b) = ui.browser.take() {
                        let _ = b.close();
                    }
                }
            }
            0
        }
        WM_DESTROY => {
            let nid = notify_data(hwnd);
            Shell_NotifyIconW(NIM_DELETE, &nid);
            KillTimer(hwnd, TIMER_BROWSER);
            PostQuitMessage(0);
            0
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

/// Background thread: keep a connection to the service and forward every
/// message to the UI thread. Losing the service shows "未连接".
fn listen_to_service() {
    loop {
        match TcpStream::connect(("127.0.0.1", TRAY_PORT)) {
            Ok(stream) => {
                for line in BufReader::new(stream).lines() {
                    let Ok(line) = line else { break };
                    if let Ok(msg) = serde_json::from_str::<TrayMsg>(line.trim()) {
                        post(msg);
                    }
                }
                post(TrayMsg::Status { connected: false });
            }
            Err(_) => post(TrayMsg::Status { connected: false }),
        }
        std::thread::sleep(Duration::from_secs(3));
    }
}

fn post(msg: TrayMsg) {
    if let Ok(mut q) = EVENTS.lock() {
        q.push_back(msg);
    }
    let hwnd = HWND_VALUE.load(Ordering::Relaxed);
    if hwnd != 0 {
        unsafe { PostMessageW(hwnd as HWND, WM_EVENT, 0, 0) };
    }
}

/// First-run notice, once per employee (flag under their LOCALAPPDATA).
fn first_run_notice(hwnd: HWND) {
    let Ok(base) = std::env::var("LOCALAPPDATA") else { return };
    let dir = std::path::Path::new(&base).join("Workbarn Fleet Agent");
    // v2: the notice changed with v0.6 (remote screen sessions), so everyone
    // sees the new wording once.
    let flag = dir.join("notice-shown-v2");
    if flag.exists() {
        return;
    }
    show_message(hwnd, &notify::first_run_text(crate::tailscale::is_installed()));
    let _ = std::fs::create_dir_all(&dir);
    let _ = std::fs::write(&flag, b"1");
}

/// Run the tray until the session ends. One instance per signed-in session.
pub fn run_tray() -> Result<(), String> {
    unsafe {
        let mutex_name = wide("Local\\WorkbarnFleetTray");
        CreateMutexW(std::ptr::null(), 0, mutex_name.as_ptr());
        if GetLastError() == ERROR_ALREADY_EXISTS {
            return Ok(()); // already running in this session
        }

        let class = wide("WorkbarnFleetTray");
        let hinst = GetModuleHandleW(std::ptr::null());
        let mut wc: WNDCLASSW = std::mem::zeroed();
        wc.lpfnWndProc = Some(wndproc);
        wc.hInstance = hinst;
        wc.lpszClassName = class.as_ptr();
        if RegisterClassW(&wc) == 0 {
            return Err("RegisterClassW failed".into());
        }
        // A hidden top-level window (not message-only) so it also receives the
        // TaskbarCreated broadcast after Explorer restarts.
        let title = wide(notify::NOTICE_TITLE);
        let hwnd = CreateWindowExW(0, class.as_ptr(), title.as_ptr(), 0, 0, 0, 0, 0, std::ptr::null_mut(), std::ptr::null_mut(), hinst, std::ptr::null());
        if hwnd.is_null() {
            return Err("CreateWindowExW failed".into());
        }
        let tb = wide("TaskbarCreated");
        TASKBAR_CREATED.store(RegisterWindowMessageW(tb.as_ptr()), Ordering::Relaxed);

        *UI.lock().unwrap() = Some(UiState {
            connected: false,
            icon_on: make_icon(true) as isize,
            icon_off: make_icon(false) as isize,
            browser: None,
        });
        add_icon(hwnd);
        HWND_VALUE.store(hwnd as isize, Ordering::Relaxed);
        SetTimer(hwnd, TIMER_BROWSER, 30_000, None);

        std::thread::spawn(listen_to_service);
        first_run_notice(hwnd);

        let mut msg: MSG = std::mem::zeroed();
        while GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0 {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        if let Some(ui) = UI.lock().unwrap().take() {
            DestroyIcon(ui.icon_on as HICON);
            DestroyIcon(ui.icon_off as HICON);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tooltip_names_the_assistant_and_its_state() {
        assert_eq!(tooltip(true), "IT 修复助手 · 已连接");
        assert_eq!(tooltip(false), "IT 修复助手 · 未连接");
        assert!(tooltip(true).encode_utf16().count() < 128); // szTip limit
    }

    #[test]
    fn icon_is_transparent_at_the_corners_with_a_white_shield_in_the_middle() {
        for connected in [true, false] {
            let px = icon_pixels(connected);
            assert_eq!(px.len(), 32 * 32 * 4);
            let at = |x: usize, y: usize| &px[(y * 32 + x) * 4..(y * 32 + x) * 4 + 4];
            assert_eq!(at(0, 0)[3], 0, "corner must be transparent");
            assert_eq!(at(31, 31)[3], 0);
            assert_eq!(at(16, 9), &[255, 255, 255, 255], "shield top is white");
            assert_eq!(at(3, 16)[3], 255, "background is opaque");
        }
        // Connected is blue, disconnected grey.
        let on = icon_pixels(true);
        let off = icon_pixels(false);
        let bg = |p: &[u8]| (p[(16 * 32 + 3) * 4], p[(16 * 32 + 3) * 4 + 2]);
        assert_eq!(bg(&on), (0xEB, 0x25));
        assert_eq!(bg(&off), (0x80, 0x6B));
    }
}
