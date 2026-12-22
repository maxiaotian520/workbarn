// Workbarn screen ask (截图问 AI): the Alt key watcher.
//
// Polls the keyboard every ~20 ms. When the left or right Alt key is held ALONE (no other key or mouse button is
// pressed at any moment of the hold) it prints `arm` after 150 ms and `hold` once the threshold is reached
// (`--hold-ms <n>`, default 1000); one `hold` per press. Escape pressed after `hold`, before Alt is let go, prints
// `cancel` (Windows takes Alt+Escape for itself, so no window gets that key). Each line is flushed at once.
//
// Commands on stdin, one per line:
//   hold-ms <n>     change the threshold
//   focus <hwnd>    bring this window (decimal handle) to the foreground
// When stdin closes (Workbarn exited) the watcher exits.
//
// Windows only. Built with plain rustc, no crates:
//   rustc --edition=2024 -C opt-level=2 alt-hold.rs -o screen-ask-alt-hold.exe
#![windows_subsystem = "windows"]

use std::ffi::c_void;
use std::io::{self, BufRead, Write};
use std::sync::Arc;
use std::sync::atomic::{AtomicIsize, AtomicU64, Ordering};
use std::thread;
use std::time::{Duration, Instant};

const POLL_MS: u64 = 20;
const ARM_MS: u64 = 150;
const DEFAULT_HOLD_MS: u64 = 1000;
const MIN_HOLD_MS: u64 = 100;
const MAX_HOLD_MS: u64 = 60_000;

const VK_ESCAPE: i32 = 0x1B;
const VK_MENU: i32 = 0x12;
const VK_LMENU: i32 = 0xA4;
const VK_RMENU: i32 = 0xA5;

/// What the watcher reports.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Signal {
    Arm,
    Hold,
    Cancel,
}

/// The decision of when to report, kept free of Windows calls so it can be tested.
struct HoldTracker {
    hold_ms: u64,
    /// When the current press of Alt started (None while Alt is up).
    since: Option<u64>,
    /// Another key or button was pressed during this press: nothing more is reported until Alt goes up.
    spoiled: bool,
    armed: bool,
    held: bool,
    cancelled: bool,
}

impl HoldTracker {
    fn new(hold_ms: u64) -> Self {
        HoldTracker { hold_ms: clamp_hold(hold_ms), since: None, spoiled: false, armed: false, held: false, cancelled: false }
    }

    fn set_hold_ms(&mut self, hold_ms: u64) {
        self.hold_ms = clamp_hold(hold_ms);
    }

    /// After `hold`, while Alt is still down: Escape takes it back, once per press.
    fn escape(&mut self) -> Option<Signal> {
        if !self.held || self.cancelled {
            return None;
        }
        self.cancelled = true;
        Some(Signal::Cancel)
    }

    /// One poll: whether Alt is down, whether any other key or button is down, and the time in milliseconds.
    fn update(&mut self, alt_down: bool, other_down: bool, now_ms: u64) -> Option<Signal> {
        if !alt_down {
            self.since = None;
            self.spoiled = false;
            self.armed = false;
            self.held = false;
            self.cancelled = false;
            return None;
        }
        let since = *self.since.get_or_insert(now_ms);
        if other_down {
            self.spoiled = true;
        }
        if self.spoiled || self.held {
            return None;
        }
        let elapsed = now_ms.saturating_sub(since);
        if elapsed >= self.hold_ms {
            // A late poll that jumps past both reports only `hold` (it implies `arm`).
            self.held = true;
            self.armed = true;
            return Some(Signal::Hold);
        }
        if elapsed >= ARM_MS && !self.armed {
            self.armed = true;
            return Some(Signal::Arm);
        }
        None
    }
}

fn clamp_hold(hold_ms: u64) -> u64 {
    hold_ms.clamp(MIN_HOLD_MS, MAX_HOLD_MS)
}

/// A command read from stdin.
#[derive(Debug, PartialEq, Eq)]
enum Command {
    HoldMs(u64),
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
        "hold-ms" => value.parse::<u64>().ok().map(Command::HoldMs),
        "focus" => value.parse::<u64>().ok().filter(|handle| *handle != 0).map(|handle| Command::Focus(handle as isize)),
        _ => None,
    }
}

fn parse_hold_arg(args: &[String]) -> u64 {
    args.windows(2)
        .find(|pair| pair[0] == "--hold-ms")
        .and_then(|pair| pair[1].parse::<u64>().ok())
        .unwrap_or(DEFAULT_HOLD_MS)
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
/// poll of a press, whose "since the last call" bit may be left over from before Alt went down.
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
        Signal::Hold => "hold",
        Signal::Cancel => "cancel",
    };
    let mut out = io::stdout().lock();
    if writeln!(out, "{line}").and_then(|_| out.flush()).is_err() {
        // Nobody reads any more.
        std::process::exit(0);
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let hold_ms = Arc::new(AtomicU64::new(clamp_hold(parse_hold_arg(&args))));
    // A window to bring to the front (0: none); handled on the polling thread, which owns the message queue.
    let focus = Arc::new(AtomicIsize::new(0));

    {
        let hold_ms = Arc::clone(&hold_ms);
        let focus = Arc::clone(&focus);
        thread::spawn(move || {
            for line in io::stdin().lock().lines() {
                let Ok(line) = line else { break };
                match parse_command(&line) {
                    Some(Command::HoldMs(value)) => hold_ms.store(clamp_hold(value), Ordering::Relaxed),
                    Some(Command::Focus(handle)) => focus.store(handle, Ordering::Relaxed),
                    None => {}
                }
            }
            // Workbarn exited (or closed the pipe): so does the watcher.
            std::process::exit(0);
        });
    }

    // Creates this thread's message queue before any `AttachThreadInput`.
    drain_messages();
    let start = Instant::now();
    let mut tracker = HoldTracker::new(hold_ms.load(Ordering::Relaxed));
    let mut was_down = false;
    loop {
        tracker.set_hold_ms(hold_ms.load(Ordering::Relaxed));
        let handle = focus.swap(0, Ordering::Relaxed);
        if handle != 0 {
            bring_to_front(handle);
        }
        let down = alt_down();
        // Other keys are only read while Alt is down: an idle watcher costs almost nothing.
        // Escape is read first and on its own: reading a key clears its "pressed since" bit.
        let escape = down && (unsafe { GetAsyncKeyState(VK_ESCAPE) } & if was_down { -0x7fff } else { i16::MIN }) != 0;
        let other = down && (other_down(was_down) || escape);
        was_down = down;
        let now = start.elapsed().as_millis() as u64;
        if let Some(signal) = tracker.update(down, other, now) {
            emit(signal);
        } else if escape && let Some(signal) = tracker.escape() {
            emit(signal);
        }
        drain_messages();
        thread::sleep(Duration::from_millis(POLL_MS));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Feeds polls every 20 ms from `from` to `to` (inclusive) and collects the signals.
    fn run(tracker: &mut HoldTracker, from: u64, to: u64, alt: bool, other: bool) -> Vec<(u64, Signal)> {
        let mut signals = Vec::new();
        let mut now = from;
        while now <= to {
            if let Some(signal) = tracker.update(alt, other, now) {
                signals.push((now, signal));
            }
            now += POLL_MS;
        }
        signals
    }

    #[test]
    fn alt_alone_arms_then_holds_once() {
        let mut tracker = HoldTracker::new(1000);
        let signals = run(&mut tracker, 0, 3000, true, false);
        assert_eq!(signals, vec![(160, Signal::Arm), (1000, Signal::Hold)]);
    }

    #[test]
    fn alt_tab_never_fires() {
        let mut tracker = HoldTracker::new(1000);
        // Tab goes down together with Alt and stays down.
        assert!(run(&mut tracker, 0, 2000, true, true).is_empty());
    }

    #[test]
    fn another_key_during_the_hold_spoils_it() {
        let mut tracker = HoldTracker::new(1000);
        assert_eq!(run(&mut tracker, 0, 300, true, false), vec![(160, Signal::Arm)]);
        // Shift is tapped once, then released while Alt stays down.
        assert_eq!(tracker.update(true, true, 320), None);
        assert!(run(&mut tracker, 340, 3000, true, false).is_empty());
    }

    #[test]
    fn releasing_alt_starts_over() {
        let mut tracker = HoldTracker::new(1000);
        assert_eq!(tracker.update(true, true, 0), None);
        assert!(run(&mut tracker, 20, 1500, true, false).is_empty());
        // Alt up clears the spoiled press; a clean press fires again, counted from its own start.
        assert_eq!(tracker.update(false, false, 1520), None);
        assert_eq!(run(&mut tracker, 2000, 3500, true, false), vec![(2160, Signal::Arm), (3000, Signal::Hold)]);
        // A short press after that fires nothing beyond `arm`.
        assert_eq!(tracker.update(false, false, 3520), None);
        assert_eq!(run(&mut tracker, 4000, 4400, true, false), vec![(4160, Signal::Arm)]);
    }

    #[test]
    fn escape_takes_back_a_hold_once_per_press() {
        let mut tracker = HoldTracker::new(500);
        run(&mut tracker, 0, 400, true, false);
        // Before `hold` there is nothing to take back.
        assert_eq!(tracker.escape(), None);
        run(&mut tracker, 420, 600, true, false);
        assert_eq!(tracker.escape(), Some(Signal::Cancel));
        assert_eq!(tracker.escape(), None);
        // Still held: it does not start again until Alt was let go.
        assert!(run(&mut tracker, 620, 3000, true, false).is_empty());
        tracker.update(false, false, 3020);
        assert_eq!(tracker.escape(), None);
        assert_eq!(run(&mut tracker, 4000, 4600, true, false), vec![(4160, Signal::Arm), (4500, Signal::Hold)]);
    }

    #[test]
    fn a_short_tap_reports_nothing() {
        let mut tracker = HoldTracker::new(1000);
        assert!(run(&mut tracker, 0, 140, true, false).is_empty());
        assert_eq!(tracker.update(false, false, 160), None);
    }

    #[test]
    fn the_threshold_can_change() {
        let mut tracker = HoldTracker::new(1000);
        tracker.set_hold_ms(2000);
        assert_eq!(run(&mut tracker, 0, 3000, true, false), vec![(160, Signal::Arm), (2000, Signal::Hold)]);
        tracker.update(false, false, 3020);
        tracker.set_hold_ms(500);
        assert_eq!(run(&mut tracker, 4000, 5000, true, false), vec![(4160, Signal::Arm), (4500, Signal::Hold)]);
        // Out of range values are kept within limits.
        tracker.set_hold_ms(5);
        assert_eq!(tracker.hold_ms, MIN_HOLD_MS);
    }

    #[test]
    fn a_late_poll_reports_hold_only() {
        let mut tracker = HoldTracker::new(1000);
        assert_eq!(tracker.update(true, false, 0), None);
        assert_eq!(tracker.update(true, false, 1500), Some(Signal::Hold));
        assert_eq!(tracker.update(true, false, 1520), None);
    }

    #[test]
    fn commands_and_arguments_are_parsed() {
        assert_eq!(parse_command("hold-ms 1500"), Some(Command::HoldMs(1500)));
        assert_eq!(parse_command("  focus 132456 "), Some(Command::Focus(132456)));
        assert_eq!(parse_command("focus 0"), None);
        assert_eq!(parse_command("focus abc"), None);
        assert_eq!(parse_command("hold-ms"), None);
        assert_eq!(parse_command("quit now please"), None);
        let args = |list: &[&str]| list.iter().map(|value| value.to_string()).collect::<Vec<_>>();
        assert_eq!(parse_hold_arg(&args(&["exe", "--hold-ms", "1200"])), 1200);
        assert_eq!(parse_hold_arg(&args(&["exe"])), DEFAULT_HOLD_MS);
        assert_eq!(parse_hold_arg(&args(&["exe", "--hold-ms", "x"])), DEFAULT_HOLD_MS);
    }
}
