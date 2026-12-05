//! v0.6 background jobs (rules.md §17, messages.md §9.3): long commands
//! (builds, installs, long diagnostics) that run past the 5-minute `cmd_run`
//! limit without blocking the connection loop. The job id is the op id of
//! the approved `job_start`. Output goes to `<data>\jobs\<id>.log`.

use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::usersession::{self, Proc};

pub const MAX_RUNNING: usize = 4;
pub const LOG_CAP: u64 = 20 * 1024 * 1024;
pub const STATUS_MAX_BYTES: u64 = 1024 * 1024;
/// Finished job logs are deleted after this long.
pub const KEEP_SECS: u64 = 7 * 24 * 3600;

#[derive(Debug, Clone, PartialEq)]
pub struct JobState {
    /// running | exited | killed | timeout | failed
    pub state: String,
    pub exit_code: Option<i32>,
    pub started_at: u64,
    pub ended_at: Option<u64>,
    pub note: Option<String>,
}

struct Job {
    log: PathBuf,
    state: Arc<Mutex<JobState>>,
    pid: u32,
    cancel: Arc<Mutex<bool>>,
}

/// How to start a job's process (real PowerShell in the agent; a fake in tests).
pub type Spawner = Box<dyn Fn(&str, bool, &std::path::Path, Option<&str>) -> Result<Proc, String> + Send>;

pub struct Jobs {
    dir: PathBuf,
    jobs: HashMap<String, Job>,
    spawner: Spawner,
}

pub fn real_spawner() -> Spawner {
    Box::new(|script, as_user, log, cwd| {
        if as_user {
            usersession::spawn_as_user(&usersession::powershell_line(script), Some(log), false, cwd)
        } else {
            usersession::spawn_system(script, log, cwd)
        }
    })
}

impl Jobs {
    pub fn new(dir: PathBuf) -> Jobs {
        Jobs { dir, jobs: HashMap::new(), spawner: real_spawner() }
    }

    #[cfg(test)]
    pub fn with_spawner(dir: PathBuf, spawner: Spawner) -> Jobs {
        Jobs { dir, jobs: HashMap::new(), spawner }
    }

    fn running(&self) -> usize {
        self.jobs.values().filter(|j| j.state.lock().map(|s| s.state == "running").unwrap_or(false)).count()
    }

    /// Start a job; returns its id. `timeout_mins` is already clamped.
    pub fn start(&mut self, id: &str, script: &str, as_user: bool, timeout_mins: u64, cwd: Option<&str>, now: u64) -> Result<String, String> {
        if self.running() >= MAX_RUNNING {
            return Err(format!("{MAX_RUNNING} jobs are already running on this PC; wait for one or cancel it"));
        }
        if self.jobs.contains_key(id) {
            return Err("a job with this id already exists".into());
        }
        std::fs::create_dir_all(&self.dir).map_err(|e| e.to_string())?;
        let log = self.dir.join(format!("{}.log", usersession::sanitize(id)));
        let proc = (self.spawner)(script, as_user, &log, cwd)?;
        let pid = proc.pid;
        let state = Arc::new(Mutex::new(JobState { state: "running".into(), exit_code: None, started_at: now, ended_at: None, note: None }));
        let cancel = Arc::new(Mutex::new(false));
        let (st, cn, lg) = (state.clone(), cancel.clone(), log.clone());
        let deadline = std::time::Instant::now() + Duration::from_secs(timeout_mins.saturating_mul(60));
        std::thread::spawn(move || {
            let finish = |state: &str, code: Option<i32>, note: Option<String>| {
                if let Ok(mut s) = st.lock() {
                    s.state = state.into();
                    s.exit_code = code;
                    s.ended_at = Some(crate::clock::now_unix_secs());
                    s.note = note;
                }
            };
            loop {
                if let Some(code) = proc.wait_ms(500) {
                    finish("exited", Some(code), None);
                    return;
                }
                if cn.lock().map(|c| *c).unwrap_or(false) {
                    proc.kill_tree();
                    finish("killed", None, None);
                    return;
                }
                if std::time::Instant::now() >= deadline {
                    proc.kill_tree();
                    finish("timeout", None, Some(format!("stopped after {timeout_mins} min")));
                    return;
                }
                if std::fs::metadata(&lg).map(|m| m.len() > LOG_CAP).unwrap_or(false) {
                    proc.kill_tree();
                    finish("failed", None, Some("output passed 20 MB; job stopped".into()));
                    return;
                }
            }
        });
        self.jobs.insert(id.to_string(), Job { log, state, pid, cancel });
        Ok(id.to_string())
    }

    /// `job_status`: state plus a slice of the log (tail when no offset).
    pub fn status(&self, id: &str, offset: Option<u64>, max_bytes: u64) -> Result<Value, String> {
        let job = self.jobs.get(id).ok_or_else(|| format!("unknown job {id} (jobs end when the agent restarts)"))?;
        let s = job.state.lock().map_err(|_| "job state unavailable")?.clone();
        let max = max_bytes.clamp(1, STATUS_MAX_BYTES);
        let size = std::fs::metadata(&job.log).map(|m| m.len()).unwrap_or(0);
        let start = match offset {
            Some(o) => o.min(size),
            None => size.saturating_sub(max),
        };
        let len = (size - start).min(max);
        let mut buf = vec![0u8; len as usize];
        if len > 0 {
            let mut f = std::fs::File::open(&job.log).map_err(|e| e.to_string())?;
            f.seek(SeekFrom::Start(start)).map_err(|e| e.to_string())?;
            f.read_exact(&mut buf).map_err(|e| e.to_string())?;
        }
        let mut out = json!({
            "jobId": id, "state": s.state, "exitCode": s.exit_code, "startedAt": s.started_at, "endedAt": s.ended_at,
            "size": size, "offset": start, "nextOffset": start + len, "data": String::from_utf8_lossy(&buf), "pid": job.pid,
        });
        if let Some(n) = s.note {
            out["note"] = json!(n);
        }
        Ok(out)
    }

    pub fn cancel(&self, id: &str) -> Result<String, String> {
        let job = self.jobs.get(id).ok_or_else(|| format!("unknown job {id}"))?;
        let running = job.state.lock().map(|s| s.state == "running").unwrap_or(false);
        if !running {
            return Ok("not running".into());
        }
        if let Ok(mut c) = job.cancel.lock() {
            *c = true;
        }
        // The watcher thread kills within ~0.5 s; wait for it briefly.
        for _ in 0..20 {
            if job.state.lock().map(|s| s.state != "running").unwrap_or(true) {
                break;
            }
            std::thread::sleep(Duration::from_millis(250));
        }
        Ok("killed".into())
    }

    /// Forget finished jobs older than `KEEP_SECS` and delete their logs.
    pub fn prune(&mut self, now: u64) {
        let old: Vec<String> = self
            .jobs
            .iter()
            .filter(|(_, j)| j.state.lock().map(|s| s.ended_at.is_some_and(|e| now.saturating_sub(e) > KEEP_SECS)).unwrap_or(false))
            .map(|(k, _)| k.clone())
            .collect();
        for k in old {
            if let Some(j) = self.jobs.remove(&k) {
                let _ = std::fs::remove_file(&j.log);
            }
        }
        // Logs left from a previous run of the agent.
        if let Ok(rd) = std::fs::read_dir(&self.dir) {
            for e in rd.flatten() {
                let stale = e.metadata().ok().and_then(|m| m.modified().ok()).and_then(|t| t.elapsed().ok()).is_some_and(|d| d.as_secs() > KEEP_SECS);
                let known = self.jobs.values().any(|j| j.log == e.path());
                if stale && !known {
                    let _ = std::fs::remove_file(e.path());
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn jobs(dir: &std::path::Path) -> Jobs {
        Jobs::with_spawner(dir.to_path_buf(), Box::new(|script, _as_user, log, cwd| usersession::spawn_system(script, log, cwd)))
    }

    fn wait_state(j: &Jobs, id: &str) -> Value {
        for _ in 0..240 {
            let v = j.status(id, Some(0), 65536).unwrap();
            if v["state"] != "running" {
                return v;
            }
            std::thread::sleep(Duration::from_millis(250));
        }
        panic!("job did not finish");
    }

    #[test]
    fn a_job_runs_in_the_background_and_reports_output() {
        let tmp = tempfile::tempdir().unwrap();
        let mut j = jobs(tmp.path());
        j.start("op_a", "Write-Output 'line1'; Start-Sleep -Milliseconds 300; Write-Output 'line2'; exit 2", false, 5, None, 100).unwrap();
        let v = wait_state(&j, "op_a");
        assert_eq!(v["state"], "exited");
        assert_eq!(v["exitCode"], 2);
        let data = v["data"].as_str().unwrap();
        assert!(data.contains("line1") && data.contains("line2"), "{data}");
        // Paging: from an offset, and the tail when no offset.
        let tail = j.status("op_a", None, 7).unwrap();
        assert_eq!(tail["data"].as_str().unwrap().len(), 7);
        assert_eq!(tail["nextOffset"], tail["size"]);
    }

    #[test]
    fn cancel_kills_a_running_job_and_limits_apply() {
        let tmp = tempfile::tempdir().unwrap();
        let mut j = jobs(tmp.path());
        for i in 0..MAX_RUNNING {
            j.start(&format!("op_{i}"), "Start-Sleep -Seconds 120", false, 5, None, 1).unwrap();
        }
        assert!(j.start("op_x", "Write-Output 1", false, 5, None, 1).unwrap_err().contains("already running"));
        assert_eq!(j.cancel("op_0").unwrap(), "killed");
        assert_eq!(j.status("op_0", None, 10).unwrap()["state"], "killed");
        for i in 1..MAX_RUNNING {
            j.cancel(&format!("op_{i}")).unwrap();
        }
        assert_eq!(j.cancel("op_1").unwrap(), "not running");
        assert!(j.status("nope", None, 10).is_err());
    }

    #[test]
    fn prune_forgets_old_finished_jobs() {
        let tmp = tempfile::tempdir().unwrap();
        let mut j = jobs(tmp.path());
        j.start("op_p", "exit 0", false, 5, None, 1).unwrap();
        wait_state(&j, "op_p");
        j.prune(crate::clock::now_unix_secs() + KEEP_SECS + 10);
        assert!(j.status("op_p", None, 10).is_err());
    }
}
