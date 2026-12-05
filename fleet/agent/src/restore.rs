//! System restore points before tier-2 ops (rules.md §6.1). The agent never
//! changes the machine's System Protection settings (user decision
//! 2026-10-29): it only creates a point when protection is already on.
//!
//! Scripts here contain no double quotes: Windows command-line parsing strips
//! them on the way into `powershell -Command`.

use std::os::windows::process::CommandExt;
use std::process::Command;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Reads the volume list System Protection keeps per protected drive.
const SPP_READ: &str = "$k='HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\SPP\\Clients'; \
if (Test-Path $k) { ((Get-ItemProperty $k).PSObject.Properties | Where-Object { $_.Name -like '{*' } | \
ForEach-Object { $_.Value -join ' ' }) -join ' ' }; exit 0";

fn run_ps(script: &str) -> Result<String, String> {
    let out = Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-Command", script])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| format!("spawn powershell: {e}"))?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

/// True when System Protection's client list includes the C: volume, which
/// Windows records as `...:OS (C%3A)`.
pub fn spp_protects_c(values: &str) -> bool {
    values.to_lowercase().contains("(c%3a)")
}

/// Whether System Protection is on for C:. `None` if it could not be read.
pub fn system_protection_enabled() -> Option<bool> {
    run_ps(SPP_READ).ok().map(|out| spp_protects_c(&out))
}

/// Only safe characters reach the restore point description.
fn sanitize(op_id: &str) -> String {
    op_id.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-').take(48).collect()
}

/// Creates a point and prints `created`, `recent` (Windows allows one per 24 h,
/// so a point from the last day is reused), `none`, or `failed: …`.
pub fn checkpoint_script(op_id: &str) -> String {
    format!(
        "$before = @(Get-ComputerRestorePoint -ErrorAction SilentlyContinue | Select-Object -Last 1).SequenceNumber; \
         try {{ Checkpoint-Computer -Description 'Workbarn Fleet {id}' -RestorePointType MODIFY_SETTINGS -WarningAction SilentlyContinue -ErrorAction Stop }} \
         catch {{ 'failed: ' + $_.Exception.Message; exit 0 }}; \
         $last = Get-ComputerRestorePoint -ErrorAction SilentlyContinue | Select-Object -Last 1; \
         if ($last -and $last.SequenceNumber -ne $before) {{ 'created' }} \
         elseif ($last -and ([Management.ManagementDateTimeConverter]::ToDateTime($last.CreationTime) -gt (Get-Date).AddHours(-24))) {{ 'recent' }} \
         else {{ 'none' }}; exit 0",
        id = sanitize(op_id)
    )
}

/// Make (or reuse) a restore point before a tier-2 op. Returns `disabled` when
/// System Protection is off; the host already told the operator so.
pub fn checkpoint(op_id: &str) -> String {
    match system_protection_enabled() {
        Some(false) => return "disabled".into(),
        None => return "failed: cannot read System Protection state".into(),
        Some(true) => {}
    }
    match run_ps(&checkpoint_script(op_id)) {
        Ok(out) => out.lines().map(str::trim).rfind(|l| !l.is_empty()).unwrap_or("none").to_string(),
        Err(e) => format!("failed: {e}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_a_protected_c_volume() {
        assert!(spp_protects_c(r"\\?\Volume{f0c385c1-3d69-4de4-b594-3172ef2ac058}\:OS (C%3A)"));
        assert!(!spp_protects_c(r"\\?\Volume{abc}\:Data (D%3A)"));
        assert!(!spp_protects_c(""));
    }

    #[test]
    fn scripts_carry_no_double_quotes_and_a_safe_description() {
        assert!(!SPP_READ.contains('"'));
        let s = checkpoint_script("op_x'; Remove-Item C:\\ -Recurse; '");
        assert!(!s.contains('"'));
        assert!(s.contains("'Workbarn Fleet op_xRemove-ItemC-Recurse'"));
    }

    #[test]
    fn reading_system_protection_state_works_through_real_powershell() {
        // Read-only; just proves the script survives the trip into PowerShell.
        assert!(system_protection_enabled().is_some());
    }

    #[test]
    fn checkpoint_script_parses_in_real_powershell() {
        // Parse only (never run): write it to a file and ask PowerShell's
        // parser for errors.
        let tmp = tempfile::tempdir().unwrap();
        let f = tmp.path().join("cp.ps1");
        std::fs::write(&f, checkpoint_script("op_test_1")).unwrap();
        let wrapper = format!(
            "$e=$null; [void][System.Management.Automation.Language.Parser]::ParseFile('{}', [ref]$null, [ref]$e); exit $e.Count",
            f.display().to_string().replace('\'', "''")
        );
        let out = Command::new("powershell").args(["-NoProfile", "-NonInteractive", "-Command", &wrapper]).output().unwrap();
        assert!(out.status.success(), "parse errors: {}", String::from_utf8_lossy(&out.stdout));
    }
}
