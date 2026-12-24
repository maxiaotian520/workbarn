// Workbarn screen ask (截图问 AI): the Alt key watcher.
//
// Polls the keyboard. When the left or right Alt key is tapped twice in a row, ALONE (no other key or mouse button is
// pressed during the taps or between them), it prints `arm` when the first tap ends and `fire` when the second one
// ends. A press longer than a tap, or a pause that is too long, starts over. Each line is flushed at once.
//
// Commands on stdin, one per line:
//   focus <hwnd>    bring this window (decimal handle) to the foreground
// When stdin closes (Workbarn exited) the watcher exits.
//
// Windows only. Built with plain rustc, no crates:
//   rustc --edition=2024 -C opt-level=2 alt-tap.rs -o screen-ask-alt-tap.exe
#![windows_subsystem = "windows"]

use std::ffi::c_void;
use std::io::{self, BufRead, Write};
use std::sync::Arc;
use std::sync::atomic::{AtomicIsize, Ordering};
use std::thread;
use std::time::{Duration, Instant};

/// Time between two polls while nothing happens, and while a tap is being followed (a quick tap must not be missed).
const IDLE_POLL_MS: u64 = 20;
const ACTIVE_POLL_MS: u64 = 10;
/// A press up to this long is a tap.
const MAX_TAP_MS: u64 = 350;
/// The second tap starts at most this long after the first one ended.
const MAX_GAP_MS: u64 = 400;

const VK_MENU: i32 = 0x12;
const VK_LMENU: i32 = 0xA4;
const VK_RMENU: i32 = 0xA5;

/// What the watcher reports.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Signal {
    Arm,
    Fire,
}

/// The decision of when to report, kept free of Windows calls so it can be tested.
#[derive(Default)]
struct TapTracker {
    /// When the current press of Alt started (None while Alt is up).
    since: Option<u64>,
    /// Another key or button was pressed during this press: it is no tap.
    spoiled: bool,
    /// When the first tap ended, while the second one is awaited or under way.
    first_tap: Option<u64>,
}

impl TapTracker {
    /// Whether other keys matter now: Alt is down, or a second tap is awaited.
    fn following(&self) -> bool {
        self.since.is_some() || self.first_tap.is_some()
    }

    /// One poll: whether Alt is down, whether any other key or button is down, and the time in milliseconds.
    fn update(&mut self, alt_down: bool, other_down: bool, now_ms: u64) -> Option<Signal> {
        if other_down {
            self.spoiled = true;
            self.first_tap = None;
        }
        if self.since.is_none() && self.first_tap.is_some_and(|end| now_ms.saturating_sub(end) > MAX_GAP_MS) {
            self.first_tap = None;
        }
        if alt_down {
            self.since.get_or_insert(now_ms);
            return None;
        }
        let spoiled = std::mem::take(&mut self.spoiled);
        let since = self.since.take()?;
        let first_tap = self.first_tap.take();
        if spoiled || now_ms.saturating_sub(since) > MAX_TAP_MS {
            return None;
        }
        if first_tap.is_some() {
            return Some(Signal::Fire);
        }
        self.first_tap = Some(now_ms);
        Some(Signal::Arm)
    }
}

/// A command read from stdin.
#[derive(Debug, PartialEq, Eq)]
enum Command {
    Focus(isize),
}

fn parse_command(line: &str) -> Option<Command> {
    let mut parts = line.split_whitespace();
    let name = parts.next()?;
    let value = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    match name {
        "focus" => value.parse::<u64>().ok().filter(|handle| *handle != 0).map(|handle| Command::Focus(handle as isize)),
        _ => None,
    }
}

#[repr(C)]
struct Point {
    x: i32,
    y: i32,
}

#[repr(C)]
struct Msg {
    hwnd: *mut c_void,
    message: u32,
    w_param: usize,
    l_param: isize,
    time: u32,
    pt: Point,
    l_private: u32,
}

#[link(name = "user32")]
unsafe extern "system" {
    fn GetAsyncKeyState(key: i32) -> i16;
    fn GetForegroundWindow() -> *mut c_void;
    fn GetWindowThreadProcessId(hwnd: *mut c_void, process_id: *mut u32) -> u32;
    fn AttachThreadInput(attach: u32, attach_to: u32, do_attach: i32) -> i32;
    fn SetForegroundWindow(hwnd: *mut c_void) -> i32;
    fn BringWindowToTop(hwnd: *mut c_void) -> i32;
    fn IsWindow(hwnd: *mut c_void) -> i32;
    fn PeekMessageW(msg: *mut Msg, hwnd: *mut c_void, filter_min: u32, filter_max: u32, remove: u32) -> i32;
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetCurrentThreadId() -> u32;
}

const PM_REMOVE: u32 = 0x0001;

fn key_down(key: i32) -> bool {
    // The high bit: the key is down now.
    unsafe { GetAsyncKeyState(key) < 0 }
}

fn alt_down() -> bool {
    key_down(VK_LMENU) || key_down(VK_RMENU)
}

/// Whether any key or mouse button other than Alt is down. `fresh` also counts a key pressed (and maybe already
/// released) since the previous poll, so a quick Alt+Tab between two polls is not missed; it is off for the first
/// poll after an idle time, whose "since the last call" bit may be left over from before Alt went down.
fn other_down(fresh: bool) -> bool {
    let mask: i16 = if fresh { -0x7fff } else { i16::MIN }; // 0x8001 or 0x8000
    (0x01..=0xFE).filter(|key| *key != VK_MENU && *key != VK_LMENU && *key != VK_RMENU).fold(false, |found, key| {
        // Every key is read (not stopped at the first hit), so all "pressed since" bits are cleared together.
        let state = unsafe { GetAsyncKeyState(key) };
        found || (state & mask) != 0
    })
}

/// Empties this thread's message queue (it exists so `AttachThreadInput` works; nothing is handled).
fn drain_messages() {
    let mut msg = Msg { hwnd: std::ptr::null_mut(), message: 0, w_param: 0, l_param: 0, time: 0, pt: Point { x: 0, y: 0 }, l_private: 0 };
    unsafe { while PeekMessageW(&mut msg, std::ptr::null_mut(), 0, 0, PM_REMOVE) != 0 {} }
}

/// Brings a window to the foreground. Windows refuses that to a background process unless its input is attached
/// to the thread of the window that is in front now; it is attached just for these calls.
fn bring_to_front(handle: isize) {
    let target = handle as *mut c_void;
    unsafe {
        if IsWindow(target) == 0 {
            return;
        }
        drain_messages();
        let front = GetForegroundWindow();
        let front_thread = if front.is_null() { 0 } else { GetWindowThreadProcessId(front, std::ptr::null_mut()) };
        let me = GetCurrentThreadId();
        let attached = front_thread != 0 && front_thread != me && AttachThreadInput(me, front_thread, 1) != 0;
        SetForegroundWindow(target);
        BringWindowToTop(target);
        if attached {
            AttachThreadInput(me, front_thread, 0);
        }
    }
}

fn emit(signal: Signal) {
    let line = match signal {
        Signal::Arm => "arm",
        Signal::Fire => "fire",
    };
    let mut out = io::stdout().lock();
    if writeln!(out, "{line}").and_then(|_| out.flush()).is_err() {
        // Nobody reads any more.
        std::process::exit(0);
    }
}

fn main() {
    // A window to bring to the front (0: none); handled on the polling thread, which owns the message queue.
    let focus = Arc::new(AtomicIsize::new(0));

    {
        let focus = Arc::clone(&focus);
        thread::spawn(move || {
            for line in io::stdin().lock().lines() {
                let Ok(line) = line else { break };
                if let Some(Command::Focus(handle)) = parse_command(&line) {
                    focus.store(handle, Ordering::Relaxed);
                }
            }
            // Workbarn exited (or closed the pipe): so does the watcher.
            std::process::exit(0);
        });
    }

    // Creates this thread's message queue before any `AttachThreadInput`.
    drain_messages();
    let start = Instant::now();
    let mut tracker = TapTracker::default();
    loop {
        let handle = focus.swap(0, Ordering::Relaxed);
        if handle != 0 {
            bring_to_front(handle);
        }
        let down = alt_down();
        // Other keys are only read while a tap is followed: an idle watcher costs almost nothing.
        let followed = tracker.following();
        let other = (down || followed) && other_down(followed);
        if let Some(signal) = tracker.update(down, other, start.elapsed().as_millis() as u64) {
            emit(signal);
        }
        drain_messages();
        thread::sleep(Duration::from_millis(if tracker.following() { ACTIVE_POLL_MS } else { IDLE_POLL_MS }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Feeds polls every 10 ms from `from` up to (not including) `to` and collects the signals.
    fn run(tracker: &mut TapTracker, from: u64, to: u64, alt: bool, other: bool) -> Vec<Signal> {
        (from..to).step_by(10).filter_map(|now| tracker.update(alt, other, now)).collect()
    }

    #[test]
    fn two_taps_arm_then_fire_when_the_second_ends() {
        let mut tracker = TapTracker::default();
        assert!(run(&mut tracker, 0, 100, true, false).is_empty());
        assert_eq!(run(&mut tracker, 100, 250, false, false), vec![Signal::Arm]);
        assert!(run(&mut tracker, 250, 350, true, false).is_empty());
        assert_eq!(run(&mut tracker, 350, 1000, false, false), vec![Signal::Fire]);
        assert!(!tracker.following());
    }

    #[test]
    fn holding_alt_reports_nothing() {
        let mut tracker = TapTracker::default();
        assert!(run(&mut tracker, 0, 3000, true, false).is_empty());
        assert!(run(&mut tracker, 3000, 3100, false, false).is_empty());
        // A long press is not a first tap either.
        run(&mut tracker, 3100, 3200, true, false);
        assert_eq!(run(&mut tracker, 3200, 3300, false, false), vec![Signal::Arm]);
        // Nor a second one.
        run(&mut tracker, 3300, 4000, true, false);
        assert!(run(&mut tracker, 4000, 4100, false, false).is_empty());
    }

    #[test]
    fn taps_too_far_apart_do_not_fire() {
        let mut tracker = TapTracker::default();
        run(&mut tracker, 0, 100, true, false);
        run(&mut tracker, 100, 600, false, false);
        run(&mut tracker, 600, 700, true, false);
        // The late tap counts as a first one again.
        assert_eq!(run(&mut tracker, 700, 800, false, false), vec![Signal::Arm]);
        run(&mut tracker, 800, 900, true, false);
        assert_eq!(run(&mut tracker, 900, 1000, false, false), vec![Signal::Fire]);
    }

    #[test]
    fn alt_tab_twice_never_reports() {
        let mut tracker = TapTracker::default();
        for start in [0, 300] {
            assert!(run(&mut tracker, start, start + 50, true, false).is_empty());
            assert!(run(&mut tracker, start + 50, start + 100, true, true).is_empty());
            assert!(run(&mut tracker, start + 100, start + 150, true, false).is_empty());
            assert!(run(&mut tracker, start + 150, start + 300, false, false).is_empty());
        }
    }

    #[test]
    fn a_tap_followed_by_alt_tab_does_not_fire() {
        let mut tracker = TapTracker::default();
        run(&mut tracker, 0, 100, true, false);
        run(&mut tracker, 100, 200, false, false);
        run(&mut tracker, 200, 250, true, false);
        run(&mut tracker, 250, 260, true, true);
        assert!(run(&mut tracker, 260, 300, true, false).is_empty());
        assert!(run(&mut tracker, 300, 400, false, false).is_empty());
    }

    #[test]
    fn another_key_between_the_taps_starts_over() {
        let mut tracker = TapTracker::default();
        run(&mut tracker, 0, 100, true, false);
        run(&mut tracker, 100, 150, false, false);
        run(&mut tracker, 150, 170, false, true);
        run(&mut tracker, 170, 200, false, false);
        run(&mut tracker, 200, 300, true, false);
        assert_eq!(run(&mut tracker, 300, 400, false, false), vec![Signal::Arm]);
    }

    #[test]
    fn a_key_first_seen_when_alt_goes_up_spoils_the_tap() {
        let mut tracker = TapTracker::default();
        run(&mut tracker, 0, 100, true, false);
        assert_eq!(tracker.update(false, true, 100), None);
        assert!(!tracker.following());
    }

    #[test]
    fn commands_are_parsed() {
        assert_eq!(parse_command("  focus 132456 "), Some(Command::Focus(132456)));
        assert_eq!(parse_command("focus 0"), None);
        assert_eq!(parse_command("focus abc"), None);
        assert_eq!(parse_command("focus"), None);
        assert_eq!(parse_command("quit now please"), None);
    }
}
