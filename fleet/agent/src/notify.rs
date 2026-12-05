//! Service → tray channel (rules.md §13). The service runs in session 0 and
//! cannot see the employee's desktop, so it pushes status, notices and
//! clean-browser requests to the tray app over 127.0.0.1. The channel is
//! one-way: the service never reads commands from it, so a local process that
//! connects can at most watch the notices — it cannot make the service act.
//!
//! Notice wording follows docs/security.md §6.1; keep both in sync.

use serde::{Deserialize, Serialize};
use std::io::Write;
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex};

/// Loopback port the tray connects to.
pub const TRAY_PORT: u16 = 47811;

pub const NOTICE_TITLE: &str = "IT 修复助手";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum TrayMsg {
    /// Whether the service is connected to the host right now.
    Status { connected: bool },
    /// A small bottom-right notice for the employee.
    Notice { title: String, text: String },
    /// Open the clean browser on the employee's desktop (rules.md §8).
    BrowserOpen { op_id: String, port: u16, max_secs: u64 },
    /// Close it and delete its throwaway profile.
    BrowserClose,
}

impl TrayMsg {
    pub fn line(&self) -> String {
        serde_json::to_string(self).unwrap_or_default() + "\n"
    }
}

/// security.md §6.1 — while the AI is working on this computer.
pub fn working_notice() -> TrayMsg {
    TrayMsg::Notice {
        title: NOTICE_TITLE.into(),
        text: "IT 部门正在远程帮你检查和修复电脑问题。需要查看或操作你的屏幕时会另行提示，并且屏幕四周会出现红框；没有红框时不会截屏。修改或删除东西必须经 IT 管理员确认。".into(),
    }
}

/// rules.md §17 — a remote desktop session started (inform only; the red
/// frame stays on screen for the whole session).
pub fn desk_notice(minutes: u64) -> TrayMsg {
    TrayMsg::Notice {
        title: NOTICE_TITLE.into(),
        text: format!(
            "IT is now viewing and controlling this PC remotely (up to {minutes} min) while the red frame is shown. \
             IT 正在远程查看和操作这台电脑（最长 {minutes} 分钟），屏幕四周的红框消失即结束。"
        ),
    }
}

/// security.md §6.1 — an approved read of sensitive content (inform only).
pub fn sensitive_notice(what: &str) -> TrayMsg {
    let what: String = what.chars().take(120).collect();
    TrayMsg::Notice { title: NOTICE_TITLE.into(), text: format!("为修复问题，IT 管理员已批准读取：{what}。") }
}

/// security.md §6.1 — the clean browser is open.
pub fn browser_notice() -> TrayMsg {
    TrayMsg::Notice {
        title: NOTICE_TITLE.into(),
        text: "IT 正在用一个单独的浏览器窗口排查问题，30 分钟内自动关闭。请不要在这个窗口里输入你的个人信息。你自己的浏览器不受影响。".into(),
    }
}

/// Longest notice the tray balloon shows in full (szInfo is 256 UTF-16 units
/// including the terminating NUL).
pub const NOTICE_MAX_UNITS: usize = 255;

/// rules.md §15.4 — before a disk cleanup (inform only): English first,
/// Chinese second, the friendly category names, the estimated size from the
/// pre-walk (`complete == false` makes it a lower bound) and how many listed
/// files. Falls back to shorter wording so it always fits the balloon.
pub fn cleanup_notice(categories: &[String], estimate_bytes: u64, complete: bool, files: usize) -> TrayMsg {
    let size = crate::disk::human_size(estimate_bytes);
    let (size_en, size_zh) = if complete { (format!("about {size}"), format!("约 {size}")) } else { (format!("over {size}"), format!("超过 {size}")) };
    let names: Vec<(&str, &str)> = categories.iter().map(|c| crate::disk::friendly_name(c)).collect();
    let files_en = match files {
        0 => String::new(),
        1 => "1 listed file".to_string(),
        n => format!("{n} listed files"),
    };
    let files_zh = if files > 0 { format!("{files} 个指定文件") } else { String::new() };
    let join = |parts: Vec<String>, sep: &str| parts.into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(sep);
    let full_en = join(names.iter().map(|n| n.0.to_string()).chain([files_en.clone()]).collect(), ", ");
    let full_zh = join(names.iter().map(|n| n.1.to_string()).chain([files_zh.clone()]).collect(), "、");
    let short_en = join(vec![if names.is_empty() { String::new() } else { "temporary and cache files".into() }, files_en], ", ");
    let short_zh = join(vec![if names.is_empty() { String::new() } else { "临时和缓存文件".into() }, files_zh], "、");

    let long = |en: &str, zh: &str| {
        format!(
            "IT is freeing disk space on this PC: {en} ({size_en}). Your protected personal data (OneDrive, Outlook mail, browser passwords) will not be touched.\n\
             IT 正在清理本机磁盘空间：{zh}（{size_zh}）。受保护的个人数据（OneDrive、Outlook 邮件、浏览器密码）不会被动。"
        )
    };
    let short = |en: &str, zh: &str| {
        format!(
            "IT is freeing disk space: {en} ({size_en}). OneDrive, Outlook mail and browser passwords are protected and not touched.\n\
             IT 正在清理磁盘：{zh}（{size_zh}）。OneDrive、Outlook 邮件和浏览器密码受保护，不会被动。"
        )
    };
    let fits = |s: &String| s.encode_utf16().count() <= NOTICE_MAX_UNITS;
    let text = [long(&full_en, &full_zh), short(&full_en, &full_zh), long(&short_en, &short_zh)]
        .into_iter()
        .find(fits)
        .unwrap_or_else(|| short(&short_en, &short_zh));
    TrayMsg::Notice { title: NOTICE_TITLE.into(), text }
}

/// First-run notice shown once per employee (security.md §6.1–6.2).
/// English console title for the installer window.
pub const NOTICE_TITLE_EN: &str = "IT Repair Helper";

/// English version of `first_run_text` for the installer console, which on
/// English Windows cannot display Chinese. Same promises, same order.
pub fn first_run_text_en(tailscale: bool) -> String {
    let mut s = String::from(
        "This computer is getting the company's \"IT Repair Helper\".\n\n\
         It lets the IT team check and fix computer problems remotely. Normally it only looks at how the computer is running \
         (disk space, software versions, system settings). It does not look at your personal files, chats or browsing history.\n\n\
         If IT needs to see or control your screen, an IT administrator must approve it, for at most 30 minutes at a time. \
         During that time a red frame surrounds your screen and a notice appears at the bottom-right. \
         It never takes screenshots without that frame, and it does not log keystrokes.\n\n\
         Any change or deletion must be approved by an IT administrator, and most can be undone. \
         While IT is working, a notice appears at the bottom-right of the screen.",
    );
    if tailscale {
        s.push_str(
            "\n\nThis computer also joins IT's secure private network (Tailscale), so IT can help it outside the office network. \
             It is used only to connect this computer with IT; it never makes this computer a network exit for others or relays their traffic.",
        );
    }
    s
}

pub fn first_run_text(tailscale: bool) -> String {
    let mut s = String::from(
        "这台电脑已安装公司的“IT 修复助手”。\n\n\
         它让 IT 部门可以远程检查和修复电脑问题：平时只查看电脑运行状态（磁盘空间、软件版本、系统设置），\
         不查看你的个人文件、聊天和浏览记录。\n\n\
         IT 需要远程查看或操作你的屏幕时，必须经 IT 管理员批准，每次最长 30 分钟；期间屏幕四周会出现红框，右下角会有提示。\
         没有红框时不会截屏或录屏，也不记录键盘。\n\n\
         需要修改或删除时，必须经 IT 管理员确认，并且大多可以恢复。IT 操作时，屏幕右下角会有提示。",
    );
    if tailscale {
        s.push_str(
            "\n\n本机已加入 IT 的安全专网 (Tailscale)，以便 IT 在公司网络之外也能远程协助本机。\
             它只用于让本机与 IT 连通，不会把本机变成别人的网络出口，也不转发他人流量。",
        );
    }
    s
}

/// Service side: accepts tray connections on loopback and broadcasts to all.
#[derive(Clone)]
pub struct TrayHub {
    clients: Arc<Mutex<Vec<TcpStream>>>,
    last_status: Arc<Mutex<Option<TrayMsg>>>,
}

impl TrayHub {
    /// Bind 127.0.0.1:`port` and accept in a background thread. Returns None if
    /// the port is taken (the agent still works; there are just no notices).
    pub fn start(port: u16) -> Option<TrayHub> {
        let listener = TcpListener::bind(("127.0.0.1", port)).ok()?;
        let hub = TrayHub { clients: Arc::new(Mutex::new(Vec::new())), last_status: Arc::new(Mutex::new(None)) };
        let h = hub.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let _ = stream.set_nodelay(true);
                let mut s = stream;
                // A fresh tray immediately learns the current status.
                if let Some(st) = h.last_status.lock().ok().and_then(|g| g.clone()) {
                    let _ = s.write_all(st.line().as_bytes());
                }
                if let Ok(mut c) = h.clients.lock() {
                    c.push(s);
                }
            }
        });
        Some(hub)
    }

    /// Send to every connected tray, dropping the ones that went away.
    pub fn broadcast(&self, msg: &TrayMsg) {
        if let TrayMsg::Status { .. } = msg {
            if let Ok(mut s) = self.last_status.lock() {
                *s = Some(msg.clone());
            }
        }
        let line = msg.line();
        if let Ok(mut c) = self.clients.lock() {
            c.retain_mut(|s| s.write_all(line.as_bytes()).is_ok());
        }
    }

    pub fn client_count(&self) -> usize {
        self.clients.lock().map(|c| c.len()).unwrap_or(0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader};

    #[test]
    fn messages_round_trip_as_tagged_json_lines() {
        let m = TrayMsg::BrowserOpen { op_id: "op_1".into(), port: 9333, max_secs: 1800 };
        let line = m.line();
        assert!(line.ends_with('\n'));
        assert!(line.contains("\"type\":\"browser_open\""));
        let back: TrayMsg = serde_json::from_str(line.trim()).unwrap();
        assert_eq!(back, m);
    }

    #[test]
    fn notices_fit_the_windows_balloon_limit() {
        // NOTIFYICONDATAW.szInfo holds 256 UTF-16 units including the NUL.
        for m in [working_notice(), browser_notice(), sensitive_notice(&"x".repeat(500))] {
            if let TrayMsg::Notice { text, .. } = m {
                assert!(text.encode_utf16().count() < 256, "too long: {text}");
            }
        }
        let all: Vec<String> = crate::disk::CATEGORIES.iter().map(|c| c.to_string()).collect();
        for (cats, files) in [(all.clone(), 200usize), (all.clone(), 0), (vec!["user_temp".to_string()], 0), (vec![], 3)] {
            if let TrayMsg::Notice { text, .. } = cleanup_notice(&cats, u64::MAX / 4, false, files) {
                assert!(text.encode_utf16().count() < 256, "too long: {text}");
            }
        }
        assert!(first_run_text(true).contains("Tailscale"));
        assert!(!first_run_text(false).contains("Tailscale"));
    }

    #[test]
    fn cleanup_notice_is_english_then_chinese_and_names_what_is_cleaned() {
        let cats = vec!["user_temp".to_string(), "wu_download".to_string()];
        let TrayMsg::Notice { text, .. } = cleanup_notice(&cats, 12 * (1 << 30), true, 2) else { panic!() };
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines.len(), 2);
        assert!(lines[0].starts_with("IT is freeing disk space"));
        assert!(lines[0].contains("temporary files, Windows Update cache, 2 listed files (about 12.0 GB)"));
        for w in ["OneDrive", "Outlook mail", "browser passwords", "not touched"] {
            assert!(lines[0].contains(w), "{w}: {}", lines[0]);
        }
        // With one category the full rules.md §15.4 wording fits the balloon.
        let TrayMsg::Notice { text, .. } = cleanup_notice(&cats[..1], 3 << 30, true, 0) else { panic!() };
        assert!(text.starts_with("IT is freeing disk space on this PC: temporary files (about 3.0 GB). Your protected personal data"));
        assert!(lines[1].contains("临时文件、Windows 更新缓存、2 个指定文件（约 12.0 GB）"));
        assert!(lines[1].contains("不会被动"));
    }

    #[test]
    fn hub_broadcasts_and_greets_new_trays_with_the_last_status() {
        // Use a free test port near (not on) the real one.
        let (hub, port) = (47900..47950).find_map(|p| TrayHub::start(p).map(|h| (h, p))).expect("a free port");
        hub.broadcast(&TrayMsg::Status { connected: true });
        let s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        s.set_read_timeout(Some(std::time::Duration::from_secs(5))).unwrap();
        let mut r = BufReader::new(s);
        let mut first = String::new();
        r.read_line(&mut first).unwrap();
        assert_eq!(serde_json::from_str::<TrayMsg>(first.trim()).unwrap(), TrayMsg::Status { connected: true });
        // Wait until the hub registered the client, then broadcast a notice.
        for _ in 0..50 {
            if hub.client_count() > 0 {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        hub.broadcast(&working_notice());
        let mut second = String::new();
        r.read_line(&mut second).unwrap();
        assert!(matches!(serde_json::from_str::<TrayMsg>(second.trim()).unwrap(), TrayMsg::Notice { .. }));
    }
}
