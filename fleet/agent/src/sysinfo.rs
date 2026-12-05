//! Small, read-only facts about this PC for `info`, `disk_scan` and the
//! heartbeat (messages.md §8.1, §8.3, §8.4). Thin windows-sys wrappers plus
//! pure helpers that are unit-tested.

use serde::Serialize;
use std::path::Path;

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// One fixed drive as reported in `volumes` (messages.md §8.1).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Volume {
    pub drive: String,
    #[serde(rename = "sizeBytes")]
    pub size_bytes: u64,
    #[serde(rename = "freeBytes")]
    pub free_bytes: u64,
}

/// (total, free) bytes of the volume holding `path` (any existing folder).
pub fn disk_space(path: &Path) -> Option<(u64, u64)> {
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let mut p = path.to_string_lossy().into_owned();
    if !p.ends_with('\\') {
        p.push('\\');
    }
    let w = wide(&p);
    let (mut avail, mut total, mut free) = (0u64, 0u64, 0u64);
    let ok = unsafe { GetDiskFreeSpaceExW(w.as_ptr(), &mut avail, &mut total, &mut free) };
    (ok != 0).then_some((total, free))
}

/// Drive letters set in a `GetLogicalDrives` bit mask.
pub fn drive_letters(mask: u32) -> Vec<char> {
    (0..26u8).filter(|i| mask & (1 << i) != 0).map(|i| (b'A' + i) as char).collect()
}

/// Every fixed (non-removable, non-network) drive with its size and free space.
pub fn volumes() -> Vec<Volume> {
    use windows_sys::Win32::Storage::FileSystem::{GetDriveTypeW, GetLogicalDrives};
    const DRIVE_FIXED: u32 = 3;
    let mask = unsafe { GetLogicalDrives() };
    drive_letters(mask)
        .into_iter()
        .filter_map(|l| {
            let root = format!("{l}:\\");
            if unsafe { GetDriveTypeW(wide(&root).as_ptr()) } != DRIVE_FIXED {
                return None;
            }
            let (size_bytes, free_bytes) = disk_space(Path::new(&root))?;
            Some(Volume { drive: format!("{l}:"), size_bytes, free_bytes })
        })
        .collect()
}

/// (total, available) physical memory in bytes.
pub fn memory() -> Option<(u64, u64)> {
    use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    let mut m: MEMORYSTATUSEX = unsafe { std::mem::zeroed() };
    m.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
    let ok = unsafe { GlobalMemoryStatusEx(&mut m) };
    (ok != 0).then_some((m.ullTotalPhys, m.ullAvailPhys))
}

pub fn uptime_secs() -> u64 {
    unsafe { windows_sys::Win32::System::SystemInformation::GetTickCount64() / 1000 }
}

/// A REG_SZ or REG_DWORD (as text) under HKLM.
fn reg_value(subkey: &str, name: &str) -> Option<String> {
    use windows_sys::Win32::System::Registry::{RegGetValueW, HKEY_LOCAL_MACHINE, RRF_RT_REG_DWORD, RRF_RT_REG_SZ};
    let (k, n) = (wide(subkey), wide(name));
    unsafe {
        let mut buf = [0u16; 256];
        let mut len = (buf.len() * 2) as u32;
        if RegGetValueW(HKEY_LOCAL_MACHINE, k.as_ptr(), n.as_ptr(), RRF_RT_REG_SZ, std::ptr::null_mut(), buf.as_mut_ptr().cast(), &mut len) == 0 {
            let chars = (len as usize / 2).saturating_sub(1);
            return Some(String::from_utf16_lossy(&buf[..chars.min(buf.len())]));
        }
        let mut dw = 0u32;
        let mut len = 4u32;
        if RegGetValueW(HKEY_LOCAL_MACHINE, k.as_ptr(), n.as_ptr(), RRF_RT_REG_DWORD, std::ptr::null_mut(), (&mut dw as *mut u32).cast(), &mut len) == 0 {
            return Some(dw.to_string());
        }
    }
    None
}

/// Windows 11 still reports "Windows 10 ..." as ProductName; build 22000+ is 11.
pub fn os_display_name(product: &str, build: u32) -> String {
    if build >= 22000 && product.contains("Windows 10") {
        product.replacen("Windows 10", "Windows 11", 1)
    } else {
        product.to_string()
    }
}

/// ("Windows 11 Pro", "26200.1234").
pub fn os_name_build() -> (String, String) {
    const KEY: &str = r"SOFTWARE\Microsoft\Windows NT\CurrentVersion";
    let product = reg_value(KEY, "ProductName").unwrap_or_else(|| "Windows".into());
    let build = reg_value(KEY, "CurrentBuildNumber").unwrap_or_default();
    let ubr = reg_value(KEY, "UBR");
    let name = os_display_name(&product, build.parse().unwrap_or(0));
    let full = match ubr {
        Some(u) if !build.is_empty() => format!("{build}.{u}"),
        _ => build,
    };
    (name, full)
}

/// Round to one decimal (heartbeat numbers).
pub fn round1(x: f64) -> f64 {
    (x * 10.0).round() / 10.0
}

/// Used percent 0-100 of a (total, free) pair.
pub fn used_percent(total: u64, free: u64) -> f64 {
    if total == 0 {
        return 0.0;
    }
    round1(total.saturating_sub(free) as f64 * 100.0 / total as f64)
}

/// Heartbeat `metrics` (messages.md §8.4): numbers only. `diskFreeGB` uses
/// 1024^3, matching what Explorer shows as "GB".
pub fn metrics_json(disk: Option<(u64, u64)>, mem: Option<(u64, u64)>) -> serde_json::Value {
    let mut m = serde_json::Map::new();
    if let Some((total, free)) = disk {
        m.insert("disk".into(), serde_json::json!(used_percent(total, free)));
        m.insert("diskFreeGB".into(), serde_json::json!(round1(free as f64 / (1u64 << 30) as f64)));
    }
    if let Some((total, avail)) = mem {
        m.insert("mem".into(), serde_json::json!(used_percent(total, avail)));
    }
    serde_json::Value::Object(m)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drive_mask_lists_letters() {
        assert_eq!(drive_letters(0b1100), vec!['C', 'D']);
        assert!(drive_letters(0).is_empty());
    }

    #[test]
    fn windows_11_is_named_by_its_build() {
        assert_eq!(os_display_name("Windows 10 Pro", 26200), "Windows 11 Pro");
        assert_eq!(os_display_name("Windows 10 Pro", 19045), "Windows 10 Pro");
    }

    #[test]
    fn metrics_are_numbers_only() {
        let m = metrics_json(Some((100 << 30, 25 << 30)), Some((16, 4)));
        assert_eq!(m["disk"], 75.0);
        assert_eq!(m["diskFreeGB"], 25.0);
        assert_eq!(m["mem"], 75.0);
        assert!(metrics_json(None, None).as_object().unwrap().is_empty());
    }

    #[test]
    fn this_machine_answers_basic_queries() {
        let (total, free) = disk_space(&std::env::temp_dir()).expect("temp dir volume");
        assert!(total > 0 && free <= total);
        assert!(volumes().iter().any(|v| v.drive == "C:"));
        let (mt, ma) = memory().unwrap();
        assert!(mt > 0 && ma <= mt);
        assert!(!os_name_build().0.is_empty());
    }
}
