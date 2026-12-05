//! v0.6 remote desktop session (rules.md §17, messages.md §9.1).
//!
//! The service cannot see the employee's screen (session 0). On an approved
//! `desk_start` it starts `fleet-agent.exe --desk <port> <token> <until>` in
//! the console session as the employee (`usersession::spawn_as_user`). That
//! helper dials back to the service on 127.0.0.1, proves itself with the
//! one-time token, draws a coloured frame around every monitor (click-through,
//! excluded from screenshots) and then answers `screen` / `input` requests
//! until the session ends. When the service drops the connection, or the time
//! is up, the helper exits and the frame disappears.

use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::path::Path;
use std::time::{Duration, Instant};

use crate::usersession::{self, Proc};

/// One live session, held by the executor (service side).
pub struct DeskSession {
    stream: TcpStream,
    reader: BufReader<TcpStream>,
    proc: Option<Proc>,
    pub until: u64,
}

impl DeskSession {
    /// Start the helper on the employee's desktop and wait for it to dial in.
    /// `as_user`: service mode (CreateProcessAsUser); otherwise a plain child
    /// in this session (foreground/debug runs).
    pub fn start(exe: &Path, until: u64, as_user: bool) -> Result<DeskSession, String> {
        let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| format!("desk: cannot listen: {e}"))?;
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();
        let token = usersession::random_hex(32);
        let proc = if as_user {
            let line = format!("\"{}\" --desk {port} {token} {until}", exe.display());
            Some(usersession::spawn_as_user(&line, None, true, None)?)
        } else {
            let child = std::process::Command::new(exe)
                .args(["--desk", &port.to_string(), &token, &until.to_string()])
                .spawn()
                .map_err(|e| format!("desk: cannot start helper: {e}"))?;
            Some(Proc::from_child(child))
        };
        listener.set_nonblocking(true).map_err(|e| e.to_string())?;
        let deadline = Instant::now() + Duration::from_secs(20);
        let stream = loop {
            match listener.accept() {
                Ok((s, _)) => {
                    let _ = s.set_nonblocking(false);
                    let _ = s.set_read_timeout(Some(Duration::from_secs(5)));
                    let mut r = BufReader::new(s.try_clone().map_err(|e| e.to_string())?);
                    let mut line = String::new();
                    if r.read_line(&mut line).is_ok() {
                        let hello: Value = serde_json::from_str(line.trim()).unwrap_or(Value::Null);
                        if hello.get("hello").and_then(|v| v.as_str()) == Some(token.as_str()) {
                            break s;
                        }
                    }
                    // Not our helper: ignore it and keep waiting.
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    if Instant::now() > deadline {
                        if let Some(p) = &proc {
                            p.kill_tree();
                        }
                        return Err("desk: the helper on the employee's desktop did not start in 20 s".into());
                    }
                    if let Some(p) = &proc {
                        if let Some(code) = p.wait_ms(0) {
                            return Err(format!("desk: the helper on the employee's desktop exited early (code {code})"));
                        }
                    }
                    std::thread::sleep(Duration::from_millis(100));
                }
                Err(e) => return Err(format!("desk: accept failed: {e}")),
            }
        };
        let reader = BufReader::new(stream.try_clone().map_err(|e| e.to_string())?);
        Ok(DeskSession { stream, reader, proc, until })
    }

    pub fn is_expired(&self, now_secs: u64) -> bool {
        now_secs >= self.until
    }

    /// Is the helper still running?
    pub fn alive(&self) -> bool {
        self.proc.as_ref().is_none_or(|p| p.wait_ms(0).is_none())
    }

    /// One request/response with the helper.
    pub fn call(&mut self, req: &Value, timeout: Duration) -> Result<Value, String> {
        let mut line = serde_json::to_string(req).map_err(|e| e.to_string())?;
        line.push('\n');
        self.stream.write_all(line.as_bytes()).map_err(|e| format!("desk: helper gone ({e})"))?;
        let _ = self.stream.set_read_timeout(Some(timeout));
        let mut resp = String::new();
        match self.reader.read_line(&mut resp) {
            Ok(0) => return Err("desk: helper gone".into()),
            Ok(_) => {}
            Err(e) => return Err(format!("desk: no answer from the helper ({e})")),
        }
        let v: Value = serde_json::from_str(resp.trim()).map_err(|e| format!("desk: bad answer: {e}"))?;
        if v.get("ok").and_then(|b| b.as_bool()) == Some(true) {
            Ok(v)
        } else {
            Err(v.get("error").and_then(|e| e.as_str()).unwrap_or("desk: helper error").to_string())
        }
    }

    /// End the session: ask the helper to quit, then make sure it did.
    pub fn stop(mut self) {
        let _ = self.stream.write_all(b"{\"cmd\":\"stop\"}\n");
        let _ = self.stream.shutdown(std::net::Shutdown::Both);
        if let Some(p) = self.proc.take() {
            if p.wait_ms(3000).is_none() {
                p.kill_tree();
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested): coordinates, key names, downscaling.

/// Where the latest screenshot came from, to map image pixels to the screen.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ScreenMap {
    pub img_w: u32,
    pub img_h: u32,
    pub sx: i32,
    pub sy: i32,
    pub sw: u32,
    pub sh: u32,
}

impl ScreenMap {
    /// Image pixel → physical screen pixel (clamped onto the captured area).
    pub fn to_screen(&self, x: f64, y: f64) -> (i32, i32) {
        let fx = if self.img_w > 0 { x * self.sw as f64 / self.img_w as f64 } else { x };
        let fy = if self.img_h > 0 { y * self.sh as f64 / self.img_h as f64 } else { y };
        let cx = fx.round().clamp(0.0, (self.sw.max(1) - 1) as f64) as i32;
        let cy = fy.round().clamp(0.0, (self.sh.max(1) - 1) as f64) as i32;
        (self.sx + cx, self.sy + cy)
    }
}

/// Destination size for a capture of `w`×`h` limited to `max_w` wide.
pub fn scaled_size(w: u32, h: u32, max_w: u32) -> (u32, u32) {
    if w <= max_w || w == 0 {
        return (w, h);
    }
    let nh = ((h as u64 * max_w as u64) / w as u64).max(1) as u32;
    (max_w, nh)
}

/// Area-average downscale of top-down BGRA pixels.
pub fn downscale_bgra(src: &[u8], w: u32, h: u32, dw: u32, dh: u32) -> Vec<u8> {
    if dw == w && dh == h {
        return src.to_vec();
    }
    let mut out = vec![0u8; (dw * dh * 4) as usize];
    for y in 0..dh {
        let y0 = (y as u64 * h as u64 / dh as u64) as u32;
        let y1 = (((y + 1) as u64 * h as u64 / dh as u64) as u32).max(y0 + 1).min(h);
        for x in 0..dw {
            let x0 = (x as u64 * w as u64 / dw as u64) as u32;
            let x1 = (((x + 1) as u64 * w as u64 / dw as u64) as u32).max(x0 + 1).min(w);
            let (mut b, mut g, mut r, mut n) = (0u32, 0u32, 0u32, 0u32);
            for sy in y0..y1 {
                let row = (sy * w * 4) as usize;
                for sx in x0..x1 {
                    let i = row + (sx * 4) as usize;
                    b += src[i] as u32;
                    g += src[i + 1] as u32;
                    r += src[i + 2] as u32;
                    n += 1;
                }
            }
            let o = ((y * dw + x) * 4) as usize;
            out[o] = (b / n) as u8;
            out[o + 1] = (g / n) as u8;
            out[o + 2] = (r / n) as u8;
            out[o + 3] = 255;
        }
    }
    out
}

/// Which physical rectangle a `screen` request captures:
/// - `region {x,y,width,height}` in the previous screenshot's image pixels
///   (zoom in; needs a previous screenshot),
/// - else `monitor: n` (0 = primary, in the `monitors` order),
/// - else the whole virtual screen.
pub fn capture_rect(
    req: &Value,
    monitors: &[(i32, i32, u32, u32)],
    virtual_screen: (i32, i32, u32, u32),
    last: Option<ScreenMap>,
) -> Result<(i32, i32, u32, u32), String> {
    if let Some(r) = req.get("region").filter(|r| r.is_object()) {
        let m = last.ok_or("region needs a previous screenshot to refer to")?;
        let f = |k: &str| r.get(k).and_then(|v| v.as_f64()).ok_or(format!("region needs {k}"));
        let (x, y, w, h) = (f("x")?, f("y")?, f("width")?, f("height")?);
        if w < 1.0 || h < 1.0 {
            return Err("region is empty".into());
        }
        let (x0, y0) = m.to_screen(x, y);
        let (x1, y1) = m.to_screen(x + w, y + h);
        return Ok((x0, y0, (x1 - x0).max(16) as u32, (y1 - y0).max(16) as u32));
    }
    if let Some(n) = req.get("monitor").and_then(|v| v.as_u64()) {
        return monitors.get(n as usize).copied().ok_or(format!("monitor {n} does not exist ({} monitors)", monitors.len()));
    }
    Ok(virtual_screen)
}

/// A virtual-key code and whether it is an "extended" key.
pub fn key_code(name: &str) -> Option<(u16, bool)> {
    let n = name.trim().to_ascii_lowercase();
    let k = match n.as_str() {
        "ctrl" | "control" => (0x11, false),
        "alt" => (0x12, false),
        "shift" => (0x10, false),
        "win" | "windows" | "meta" | "super" => (0x5B, true),
        "enter" | "return" => (0x0D, false),
        "tab" => (0x09, false),
        "esc" | "escape" => (0x1B, false),
        "backspace" => (0x08, false),
        "delete" | "del" => (0x2E, true),
        "insert" | "ins" => (0x2D, true),
        "home" => (0x24, true),
        "end" => (0x23, true),
        "pageup" | "pgup" => (0x21, true),
        "pagedown" | "pgdn" => (0x22, true),
        "up" => (0x26, true),
        "down" => (0x28, true),
        "left" => (0x25, true),
        "right" => (0x27, true),
        "space" => (0x20, false),
        "printscreen" => (0x2C, true),
        _ => {
            let b = n.as_bytes();
            if b.len() == 1 && (b[0].is_ascii_lowercase() || b[0].is_ascii_digit()) {
                (b[0].to_ascii_uppercase() as u16, false)
            } else if let Some(f) = n.strip_prefix('f').and_then(|d| d.parse::<u16>().ok()).filter(|f| (1..=12).contains(f)) {
                (0x70 + f - 1, false)
            } else {
                return None;
            }
        }
    };
    Some(k)
}

/// `"ctrl+shift+esc"` → key codes in press order.
pub fn parse_keys(spec: &str) -> Result<Vec<(u16, bool)>, String> {
    let parts: Vec<&str> = spec.split('+').map(str::trim).filter(|s| !s.is_empty()).collect();
    if parts.is_empty() || parts.len() > 4 {
        return Err(format!("bad key combination {spec:?}"));
    }
    parts.iter().map(|p| key_code(p).ok_or_else(|| format!("unknown key {p:?}"))).collect()
}

pub const MAX_ACTIONS: usize = 50;
pub const MAX_TYPE_CHARS: usize = 2000;

/// Check a `desk_input` action list before anything is pressed.
pub fn validate_actions(actions: &Value) -> Result<usize, String> {
    let list = actions.as_array().ok_or("actions must be a list")?;
    if list.is_empty() || list.len() > MAX_ACTIONS {
        return Err(format!("1..{MAX_ACTIONS} actions per request"));
    }
    for (i, a) in list.iter().enumerate() {
        let t = a.get("type").and_then(|v| v.as_str()).unwrap_or("");
        let has_xy = a.get("x").and_then(|v| v.as_f64()).is_some() && a.get("y").and_then(|v| v.as_f64()).is_some();
        let ok = match t {
            "move" | "click" | "scroll" => has_xy,
            "drag" => has_xy && a.get("toX").and_then(|v| v.as_f64()).is_some() && a.get("toY").and_then(|v| v.as_f64()).is_some(),
            "type" => a.get("text").and_then(|v| v.as_str()).is_some_and(|s| s.chars().count() <= MAX_TYPE_CHARS),
            "key" => a.get("keys").and_then(|v| v.as_str()).is_some_and(|k| parse_keys(k).is_ok()),
            "wait" => a.get("ms").and_then(|v| v.as_u64()).is_some_and(|m| m <= 5000),
            _ => false,
        };
        if !ok {
            return Err(format!("action {} ({t:?}) is malformed", i + 1));
        }
    }
    Ok(list.len())
}

// ---------------------------------------------------------------------------
// Helper process (`--desk`), runs on the employee's desktop as the employee.

#[cfg(windows)]
mod native {
    use super::*;
    use std::sync::atomic::{AtomicIsize, Ordering};
    use windows_sys::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, RECT, WPARAM};
    use windows_sys::Win32::Graphics::Gdi::*;
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::UI::HiDpi::{SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2};
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::*;
    use windows_sys::Win32::UI::WindowsAndMessaging::*;

    const SM_XVIRTUALSCREEN: i32 = 76;
    const SM_YVIRTUALSCREEN: i32 = 77;
    const SM_CXVIRTUALSCREEN: i32 = 78;
    const SM_CYVIRTUALSCREEN: i32 = 79;
    const KEY: COLORREF = 0x00FF_00FF; // magenta = transparent
    const FRAME: COLORREF = 0x0026_44EF; // BGR of #EF4426 (orange-red)
    const FRAME_PX: i32 = 6;
    const WDA_EXCLUDEFROMCAPTURE: u32 = 0x11;
    const TIMER_TOP: usize = 1;

    pub fn dpi_aware() {
        unsafe {
            SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        }
    }

    pub fn virtual_screen() -> (i32, i32, u32, u32) {
        unsafe {
            (
                GetSystemMetrics(SM_XVIRTUALSCREEN),
                GetSystemMetrics(SM_YVIRTUALSCREEN),
                GetSystemMetrics(SM_CXVIRTUALSCREEN).max(1) as u32,
                GetSystemMetrics(SM_CYVIRTUALSCREEN).max(1) as u32,
            )
        }
    }

    /// Monitor rectangles (physical pixels), primary first.
    pub fn monitor_rects() -> Vec<(i32, i32, u32, u32)> {
        let mut v: Vec<(i32, i32, u32, u32)> = monitors()
            .iter()
            .map(|r| (r.left, r.top, (r.right - r.left).max(1) as u32, (r.bottom - r.top).max(1) as u32))
            .collect();
        // The primary monitor holds (0, 0).
        v.sort_by_key(|&(x, y, w, h)| !(x <= 0 && y <= 0 && x + w as i32 > 0 && y + h as i32 > 0));
        v
    }

    /// One rectangle of the screen (physical pixels) as top-down BGRA.
    pub fn capture_bgra(rect: (i32, i32, u32, u32)) -> Result<(Vec<u8>, i32, i32, u32, u32), String> {
        let (vx, vy, vw, vh) = rect;
        unsafe {
            let screen = GetDC(std::ptr::null_mut());
            if screen.is_null() {
                return Err("cannot read the screen".into());
            }
            let mem = CreateCompatibleDC(screen);
            let bmp = CreateCompatibleBitmap(screen, vw as i32, vh as i32);
            let old = SelectObject(mem, bmp);
            // No CAPTUREBLT: the layered frame window is left out.
            let ok = BitBlt(mem, 0, 0, vw as i32, vh as i32, screen, vx, vy, SRCCOPY);
            SelectObject(mem, old);
            let mut bmi: BITMAPINFO = std::mem::zeroed();
            bmi.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
            bmi.bmiHeader.biWidth = vw as i32;
            bmi.bmiHeader.biHeight = -(vh as i32);
            bmi.bmiHeader.biPlanes = 1;
            bmi.bmiHeader.biBitCount = 32;
            bmi.bmiHeader.biCompression = BI_RGB;
            let mut buf = vec![0u8; (vw * vh * 4) as usize];
            let lines = GetDIBits(mem, bmp, 0, vh, buf.as_mut_ptr() as *mut _, &mut bmi, DIB_RGB_COLORS);
            DeleteObject(bmp);
            DeleteDC(mem);
            ReleaseDC(std::ptr::null_mut(), screen);
            if ok == 0 || lines == 0 {
                return Err("the screen could not be captured (it may be locked or showing a secure Windows prompt)".into());
            }
            Ok((buf, vx, vy, vw, vh))
        }
    }

    fn send(inputs: &[INPUT]) {
        unsafe {
            SendInput(inputs.len() as u32, inputs.as_ptr(), std::mem::size_of::<INPUT>() as i32);
        }
    }

    fn mouse(flags: u32, data: i32) -> INPUT {
        let mut i: INPUT = unsafe { std::mem::zeroed() };
        i.r#type = INPUT_MOUSE;
        i.Anonymous.mi = MOUSEINPUT { dx: 0, dy: 0, mouseData: data as _, dwFlags: flags, time: 0, dwExtraInfo: 0 };
        i
    }

    fn key(vk: u16, scan: u16, flags: u32) -> INPUT {
        let mut i: INPUT = unsafe { std::mem::zeroed() };
        i.r#type = INPUT_KEYBOARD;
        i.Anonymous.ki = KEYBDINPUT { wVk: vk, wScan: scan, dwFlags: flags, time: 0, dwExtraInfo: 0 };
        i
    }

    pub fn move_to(x: i32, y: i32) {
        unsafe {
            SetCursorPos(x, y);
        }
    }

    pub fn button(name: &str, down: bool) {
        let f = match (name, down) {
            ("right", true) => MOUSEEVENTF_RIGHTDOWN,
            ("right", false) => MOUSEEVENTF_RIGHTUP,
            ("middle", true) => MOUSEEVENTF_MIDDLEDOWN,
            ("middle", false) => MOUSEEVENTF_MIDDLEUP,
            (_, true) => MOUSEEVENTF_LEFTDOWN,
            (_, false) => MOUSEEVENTF_LEFTUP,
        };
        send(&[mouse(f, 0)]);
    }

    pub fn wheel(notches_down: i32) {
        send(&[mouse(MOUSEEVENTF_WHEEL, -notches_down * 120)]);
    }

    pub fn type_text(text: &str) {
        for ch in text.chars() {
            if ch == '\n' {
                send(&[key(0x0D, 0, 0), key(0x0D, 0, KEYEVENTF_KEYUP)]);
                continue;
            }
            if ch == '\r' {
                continue;
            }
            let mut units = [0u16; 2];
            for u in ch.encode_utf16(&mut units).iter() {
                send(&[key(0, *u, KEYEVENTF_UNICODE), key(0, *u, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP)]);
            }
            std::thread::sleep(Duration::from_millis(2));
        }
    }

    pub fn press_combo(keys: &[(u16, bool)]) {
        let ext = |e: bool| if e { KEYEVENTF_EXTENDEDKEY } else { 0 };
        let mut seq: Vec<INPUT> = keys.iter().map(|(vk, e)| key(*vk, 0, ext(*e))).collect();
        seq.extend(keys.iter().rev().map(|(vk, e)| key(*vk, 0, ext(*e) | KEYEVENTF_KEYUP)));
        send(&seq);
    }

    // --- the frame -------------------------------------------------------

    static FRAME_HWND: AtomicIsize = AtomicIsize::new(0);

    unsafe extern "system" fn collect_monitor(_m: HMONITOR, _dc: HDC, r: *mut RECT, data: LPARAM) -> i32 {
        let v = &mut *(data as *mut Vec<RECT>);
        v.push(*r);
        1
    }

    fn monitors() -> Vec<RECT> {
        let mut v: Vec<RECT> = Vec::new();
        unsafe {
            EnumDisplayMonitors(std::ptr::null_mut(), std::ptr::null(), Some(collect_monitor), &mut v as *mut _ as LPARAM);
        }
        v
    }

    unsafe extern "system" fn wndproc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
        match msg {
            WM_PAINT => {
                let mut ps: PAINTSTRUCT = std::mem::zeroed();
                let dc = BeginPaint(hwnd, &mut ps);
                let mut all: RECT = std::mem::zeroed();
                GetClientRect(hwnd, &mut all);
                let key = CreateSolidBrush(KEY);
                FillRect(dc, &all, key);
                DeleteObject(key);
                let (vx, vy, _, _) = virtual_screen();
                let red = CreateSolidBrush(FRAME);
                let mons = monitors();
                for (i, m) in mons.iter().enumerate() {
                    let r = RECT { left: m.left - vx, top: m.top - vy, right: m.right - vx, bottom: m.bottom - vy };
                    let edges = [
                        RECT { left: r.left, top: r.top, right: r.right, bottom: r.top + FRAME_PX },
                        RECT { left: r.left, top: r.bottom - FRAME_PX, right: r.right, bottom: r.bottom },
                        RECT { left: r.left, top: r.top, right: r.left + FRAME_PX, bottom: r.bottom },
                        RECT { left: r.right - FRAME_PX, top: r.top, right: r.right, bottom: r.bottom },
                    ];
                    for e in &edges {
                        FillRect(dc, e, red);
                    }
                    if i == 0 || m.left == 0 && m.top == 0 {
                        // A tab at the top centre with the reason for the frame.
                        let cx = (r.left + r.right) / 2;
                        let mut tab = RECT { left: cx - 230, top: r.top, right: cx + 230, bottom: r.top + 30 };
                        FillRect(dc, &tab, red);
                        SetBkMode(dc, TRANSPARENT as _);
                        SetTextColor(dc, 0x00FF_FFFF);
                        let text = crate::usersession::wide("IT remote support in progress \u{00b7} IT \u{6b63}\u{5728}\u{8fdc}\u{7a0b}\u{534f}\u{52a9}");
                        DrawTextW(dc, text.as_ptr(), -1, &mut tab, DT_CENTER | DT_VCENTER | DT_SINGLELINE);
                    }
                }
                DeleteObject(red);
                EndPaint(hwnd, &ps);
                0
            }
            WM_TIMER => {
                let (vx, vy, vw, vh) = virtual_screen();
                SetWindowPos(hwnd, HWND_TOPMOST, vx, vy, vw as i32, vh as i32, SWP_NOACTIVATE);
                InvalidateRect(hwnd, std::ptr::null(), 1);
                0
            }
            WM_NCHITTEST => HTTRANSPARENT as LRESULT,
            WM_DESTROY => {
                PostQuitMessage(0);
                0
            }
            _ => DefWindowProcW(hwnd, msg, wp, lp),
        }
    }

    /// Show the frame (blocks running its message loop; call on a thread).
    pub fn run_frame() {
        unsafe {
            let inst = GetModuleHandleW(std::ptr::null());
            let class = crate::usersession::wide("WorkbarnFleetDeskFrame");
            let wc = WNDCLASSW {
                style: CS_HREDRAW | CS_VREDRAW,
                lpfnWndProc: Some(wndproc),
                cbClsExtra: 0,
                cbWndExtra: 0,
                hInstance: inst,
                hIcon: std::ptr::null_mut(),
                hCursor: std::ptr::null_mut(),
                hbrBackground: std::ptr::null_mut(),
                lpszMenuName: std::ptr::null(),
                lpszClassName: class.as_ptr(),
            };
            RegisterClassW(&wc);
            let (vx, vy, vw, vh) = virtual_screen();
            let title = crate::usersession::wide("IT remote support");
            let hwnd = CreateWindowExW(
                WS_EX_TOPMOST | WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
                class.as_ptr(),
                title.as_ptr(),
                WS_POPUP,
                vx,
                vy,
                vw as i32,
                vh as i32,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                inst,
                std::ptr::null(),
            );
            if hwnd.is_null() {
                return;
            }
            FRAME_HWND.store(hwnd as isize, Ordering::SeqCst);
            SetLayeredWindowAttributes(hwnd, KEY, 255, LWA_COLORKEY);
            SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE);
            ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            SetTimer(hwnd, TIMER_TOP, 2000, None);
            let mut msg: MSG = std::mem::zeroed();
            while GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0 {
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }
    }
}

/// Helper-side state: the latest screenshot mapping.
struct Helper {
    map: Option<ScreenMap>,
}

impl Helper {
    fn screen(&mut self, req: &Value) -> Result<Value, String> {
        use base64::Engine;
        let max_w = req.get("maxWidth").and_then(|v| v.as_u64()).unwrap_or(1600).clamp(400, 3840) as u32;
        let quality = req.get("quality").and_then(|v| v.as_u64()).unwrap_or(70).clamp(30, 90) as u8;
        let monitors = native::monitor_rects();
        let rect = capture_rect(req, &monitors, native::virtual_screen(), self.map)?;
        let (bgra, sx, sy, sw, sh) = native::capture_bgra(rect)?;
        let (dw, dh) = scaled_size(sw, sh, max_w);
        let small = downscale_bgra(&bgra, sw, sh, dw, dh);
        let black = small.chunks(4).all(|p| p[0] < 8 && p[1] < 8 && p[2] < 8);
        let mut jpeg = Vec::new();
        jpeg_encoder::Encoder::new(&mut jpeg, quality)
            .encode(&small, dw as u16, dh as u16, jpeg_encoder::ColorType::Bgra)
            .map_err(|e| format!("jpeg: {e}"))?;
        self.map = Some(ScreenMap { img_w: dw, img_h: dh, sx, sy, sw, sh });
        let mut out = json!({
            "format": "jpeg", "width": dw, "height": dh,
            "screenX": sx, "screenY": sy, "screenWidth": sw, "screenHeight": sh,
            "data": base64::engine::general_purpose::STANDARD.encode(&jpeg),
            "monitors": monitors.iter().map(|&(x, y, w, h)| json!({ "x": x, "y": y, "width": w, "height": h })).collect::<Vec<_>>(),
        });
        if black {
            out["note"] = json!("the screen is black: it may be locked, asleep or showing a secure Windows prompt");
        }
        Ok(out)
    }

    fn point(&self, a: &Value, kx: &str, ky: &str) -> (i32, i32) {
        let x = a.get(kx).and_then(|v| v.as_f64()).unwrap_or(0.0);
        let y = a.get(ky).and_then(|v| v.as_f64()).unwrap_or(0.0);
        match self.map {
            Some(m) => m.to_screen(x, y),
            None => (x.round() as i32, y.round() as i32),
        }
    }

    fn input(&mut self, req: &Value) -> Result<Value, String> {
        let actions = req.get("actions").cloned().unwrap_or(Value::Null);
        validate_actions(&actions)?;
        let mut done = 0;
        for a in actions.as_array().into_iter().flatten() {
            let t = a.get("type").and_then(|v| v.as_str()).unwrap_or("");
            match t {
                "move" => {
                    let (x, y) = self.point(a, "x", "y");
                    native::move_to(x, y);
                }
                "click" => {
                    let (x, y) = self.point(a, "x", "y");
                    let b = a.get("button").and_then(|v| v.as_str()).unwrap_or("left");
                    let times = if a.get("double").and_then(|v| v.as_bool()).unwrap_or(false) { 2 } else { 1 };
                    native::move_to(x, y);
                    std::thread::sleep(Duration::from_millis(40));
                    for _ in 0..times {
                        native::button(b, true);
                        native::button(b, false);
                        std::thread::sleep(Duration::from_millis(60));
                    }
                }
                "drag" => {
                    let (x, y) = self.point(a, "x", "y");
                    let (tx, ty) = self.point(a, "toX", "toY");
                    native::move_to(x, y);
                    native::button("left", true);
                    for s in 1..=12 {
                        native::move_to(x + (tx - x) * s / 12, y + (ty - y) * s / 12);
                        std::thread::sleep(Duration::from_millis(20));
                    }
                    native::button("left", false);
                }
                "scroll" => {
                    let (x, y) = self.point(a, "x", "y");
                    native::move_to(x, y);
                    let dy = a.get("dy").and_then(|v| v.as_i64()).unwrap_or(3).clamp(-50, 50) as i32;
                    native::wheel(dy);
                }
                "type" => native::type_text(a.get("text").and_then(|v| v.as_str()).unwrap_or("")),
                "key" => native::press_combo(&parse_keys(a.get("keys").and_then(|v| v.as_str()).unwrap_or(""))?),
                "wait" => std::thread::sleep(Duration::from_millis(a.get("ms").and_then(|v| v.as_u64()).unwrap_or(0))),
                _ => {}
            }
            done += 1;
            std::thread::sleep(Duration::from_millis(30));
        }
        let mut out = json!({ "done": done });
        if req.get("screenshot").and_then(|v| v.as_bool()).unwrap_or(false) {
            std::thread::sleep(Duration::from_millis(400));
            let shot = self.screen(req)?;
            if let (Some(o), Some(s)) = (out.as_object_mut(), shot.as_object()) {
                for (k, v) in s {
                    o.insert(k.clone(), v.clone());
                }
            }
        }
        Ok(out)
    }
}

/// `fleet-agent.exe --desk <port> <token> <untilUnixSecs>`.
pub fn run_helper(args: &[String]) -> Result<(), String> {
    let port: u16 = args.first().and_then(|p| p.parse().ok()).ok_or("desk: missing port")?;
    let token = args.get(1).cloned().ok_or("desk: missing token")?;
    let until: u64 = args.get(2).and_then(|u| u.parse().ok()).ok_or("desk: missing end time")?;
    native::dpi_aware();
    let stream = TcpStream::connect(("127.0.0.1", port)).map_err(|e| format!("desk: cannot reach the service: {e}"))?;
    let mut writer = stream.try_clone().map_err(|e| e.to_string())?;
    writer.write_all(format!("{}\n", json!({ "hello": token })).as_bytes()).map_err(|e| e.to_string())?;

    std::thread::spawn(native::run_frame);
    // Hard stop at the end time, whatever the service does.
    std::thread::spawn(move || loop {
        if crate::clock::now_unix_secs() >= until {
            std::process::exit(0);
        }
        std::thread::sleep(Duration::from_secs(1));
    });

    let mut helper = Helper { map: None };
    let reader = BufReader::new(stream);
    for line in reader.lines() {
        let Ok(line) = line else { break };
        let req: Value = serde_json::from_str(line.trim()).unwrap_or(Value::Null);
        let res = match req.get("cmd").and_then(|c| c.as_str()) {
            Some("stop") => break,
            Some("ping") => Ok(json!({})),
            Some("screen") => helper.screen(&req),
            Some("input") => helper.input(&req),
            _ => Err("unknown request".to_string()),
        };
        let mut out = match res {
            Ok(v) => v,
            Err(e) => json!({ "ok": false, "error": e }),
        };
        if out.get("ok").is_none() {
            out["ok"] = json!(true);
        }
        if writer.write_all(format!("{out}\n").as_bytes()).is_err() {
            break;
        }
    }
    std::process::exit(0);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn image_points_map_back_to_the_screen() {
        let m = ScreenMap { img_w: 1600, img_h: 900, sx: -1920, sy: 0, sw: 3840, sh: 1080 };
        assert_eq!(m.to_screen(0.0, 0.0), (-1920, 0));
        assert_eq!(m.to_screen(800.0, 450.0), (0, 540));
        // Off the image is clamped onto the captured area.
        assert_eq!(m.to_screen(5000.0, -5.0), (-1920 + 3839, 0));
    }

    #[test]
    fn capture_rect_picks_monitor_or_zoom_region() {
        let mons = [(0, 0, 3440, 1440), (3440, 400, 1920, 1080)];
        let all = (0, 0, 5360, 1480);
        assert_eq!(capture_rect(&json!({}), &mons, all, None), Ok(all));
        assert_eq!(capture_rect(&json!({ "monitor": 1 }), &mons, all, None), Ok(mons[1]));
        assert!(capture_rect(&json!({ "monitor": 2 }), &mons, all, None).is_err());
        assert!(capture_rect(&json!({ "region": { "x": 0, "y": 0, "width": 10, "height": 10 } }), &mons, all, None).is_err());
        // Zoom into the top-left quarter of a half-size screenshot of monitor 0.
        let last = ScreenMap { img_w: 1720, img_h: 720, sx: 0, sy: 0, sw: 3440, sh: 1440 };
        let r = capture_rect(&json!({ "region": { "x": 0, "y": 0, "width": 860, "height": 360 } }), &mons, all, Some(last)).unwrap();
        assert_eq!(r, (0, 0, 1720, 720));
    }

    #[test]
    fn capture_size_keeps_aspect_and_never_upscales() {
        assert_eq!(scaled_size(2560, 1440, 1600), (1600, 900));
        assert_eq!(scaled_size(1280, 720, 1600), (1280, 720));
    }

    #[test]
    fn downscale_averages_pixels() {
        // 2x1 → 1x1: average of a black and a white pixel.
        let src = [0, 0, 0, 255, 254, 254, 254, 255];
        assert_eq!(downscale_bgra(&src, 2, 1, 1, 1), vec![127, 127, 127, 255]);
    }

    #[test]
    fn key_names_and_combos() {
        assert_eq!(parse_keys("ctrl+l").unwrap(), vec![(0x11, false), (b'L' as u16, false)]);
        assert_eq!(parse_keys("Ctrl+Shift+Esc").unwrap(), vec![(0x11, false), (0x10, false), (0x1B, false)]);
        assert_eq!(parse_keys("f5").unwrap(), vec![(0x74, false)]);
        assert_eq!(parse_keys("left").unwrap(), vec![(0x25, true)]);
        assert!(parse_keys("ctrl+banana").is_err());
        assert!(parse_keys("").is_err());
    }

    #[test]
    fn action_lists_are_checked_before_anything_is_pressed() {
        assert_eq!(validate_actions(&json!([{ "type": "click", "x": 1, "y": 2 }, { "type": "key", "keys": "enter" }])), Ok(2));
        assert!(validate_actions(&json!([])).is_err());
        assert!(validate_actions(&json!([{ "type": "click", "x": 1 }])).is_err());
        assert!(validate_actions(&json!([{ "type": "wait", "ms": 60000 }])).is_err());
        assert!(validate_actions(&json!([{ "type": "key", "keys": "ctrl+nope" }])).is_err());
        assert!(validate_actions(&json!([{ "type": "launch_missiles" }])).is_err());
        let many: Vec<Value> = (0..51).map(|_| json!({ "type": "wait", "ms": 1 })).collect();
        assert!(validate_actions(&Value::Array(many)).is_err());
    }

    /// Live: `FLEET_AGENT_EXE=<built fleet-agent.exe> cargo test -- --ignored live_desk`.
    /// Starts the helper on this desktop (red frame for a few seconds), takes
    /// a screenshot through it, checks the frame window, stops it. No input.
    #[test]
    #[ignore]
    fn live_desk_session_on_this_desktop() {
        use windows_sys::Win32::UI::WindowsAndMessaging::{FindWindowW, IsWindowVisible};
        let exe = std::env::var("FLEET_AGENT_EXE").expect("set FLEET_AGENT_EXE");
        let until = crate::clock::now_unix_secs() + 60;
        let mut s = DeskSession::start(Path::new(&exe), until, false).expect("helper starts");
        std::thread::sleep(Duration::from_millis(800));
        let class = crate::usersession::wide("WorkbarnFleetDeskFrame");
        let hwnd = unsafe { FindWindowW(class.as_ptr(), std::ptr::null()) };
        assert!(!hwnd.is_null(), "frame window exists");
        assert!(unsafe { IsWindowVisible(hwnd) } != 0, "frame is visible");
        let all = s.call(&json!({ "cmd": "screen", "maxWidth": 1200 }), Duration::from_secs(30)).expect("screenshot");
        assert!(!all["monitors"].as_array().unwrap().is_empty());
        let _ = s.call(&json!({ "cmd": "screen", "monitor": 0, "maxWidth": 1600 }), Duration::from_secs(30)).expect("one monitor");
        let shot = s
            .call(&json!({ "cmd": "screen", "maxWidth": 1600, "region": { "x": 0, "y": 0, "width": 800, "height": 450 } }), Duration::from_secs(30))
            .expect("zoomed region");
        assert_eq!(shot["format"], "jpeg");
        assert!(shot["width"].as_u64().unwrap() <= 1600);
        let bytes = { use base64::Engine; base64::engine::general_purpose::STANDARD.decode(shot["data"].as_str().unwrap()).unwrap() };
        assert_eq!(&bytes[..2], &[0xFF, 0xD8], "a JPEG");
        if let Ok(dir) = std::env::var("FLEET_SHOT_DIR") {
            std::fs::write(Path::new(&dir).join("live-desk.jpg"), &bytes).unwrap();
        }
        // Bad input is refused by the helper too, before anything is pressed.
        assert!(s.call(&json!({ "cmd": "input", "actions": [{ "type": "nope" }] }), Duration::from_secs(10)).is_err());
        let ok = s.call(&json!({ "cmd": "input", "actions": [{ "type": "wait", "ms": 10 }] }), Duration::from_secs(10)).unwrap();
        assert_eq!(ok["done"], 1);
        assert!(s.alive());
        s.stop();
        std::thread::sleep(Duration::from_millis(800));
        let gone = unsafe { FindWindowW(class.as_ptr(), std::ptr::null()) };
        assert!(gone.is_null(), "frame removed when the session ends");
    }

    #[test]
    fn a_real_capture_of_this_desktop_encodes_to_jpeg() {
        // Runs on a developer desktop; on a headless runner the capture errors.
        native::dpi_aware();
        let mut h = Helper { map: None };
        if let Ok(v) = h.screen(&json!({ "maxWidth": 800 })) {
            assert_eq!(v["format"], "jpeg");
            assert!(v["width"].as_u64().unwrap() <= 800);
            assert!(v["data"].as_str().unwrap().len() > 100);
            assert!(h.map.is_some());
        }
    }
}
