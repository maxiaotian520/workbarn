use std::env;
use std::io;
use std::path::PathBuf;
use std::process::{Command, Stdio};
#[cfg(windows)]
use std::os::windows::process::CommandExt;

// The real Codex CLI: WORKBARN_CODEX_CLI, then PATH (never this launcher's own folder, which would start
// the launcher again), then the default install locations.
fn original_codex() -> Option<PathBuf> {
    if let Some(path) = env::var_os("WORKBARN_CODEX_CLI").filter(|value| !value.is_empty()) {
        return Some(PathBuf::from(path));
    }
    let name = if cfg!(windows) { "codex.exe" } else { "codex" };
    let own = env::current_exe().ok().and_then(|exe| exe.parent().and_then(|folder| folder.canonicalize().ok()));
    let on_path: Vec<PathBuf> = env::var_os("PATH").map(|paths| env::split_paths(&paths).collect()).unwrap_or_default();
    let defaults = [
        env::var_os("LOCALAPPDATA").map(|folder| PathBuf::from(folder).join("Programs").join("OpenAI").join("Codex").join("bin")),
        env::var_os("USERPROFILE").or_else(|| env::var_os("HOME")).map(|folder| PathBuf::from(folder).join(".local").join("bin")),
    ];
    on_path
        .into_iter()
        .chain(defaults.into_iter().flatten())
        .filter(|folder| match (&own, folder.canonicalize()) {
            (Some(own), Ok(folder)) => *own != folder,
            _ => true,
        })
        .map(|folder| folder.join(name))
        .find(|candidate| candidate.is_file())
}

// Scope the startup model to this platform; credentials, MCP config and native protocol remain owned by Codex.
fn main() -> io::Result<()> {
    let Some(original) = original_codex() else {
        eprintln!("Codex CLI was not found. Install it, or set WORKBARN_CODEX_CLI to the full path of the codex executable.");
        std::process::exit(1);
    };
    let mut args: Vec<String> = env::args().skip(1).collect();
    if args.iter().any(|arg| arg == "app-server") {
        // Only Workbarn's app-server sessions use the portable project store.
        args.extend(["-c", "features.memories=false", "-c", "memories.use_memories=false", "-c", "memories.generate_memories=false"].iter().map(|value| value.to_string()));
        let model = env::var("WORKBARN_NATIVE_CODEX_MODEL").unwrap_or_else(|_| "gpt-6.3-astra".into());
        if !model.is_empty() && model.bytes().all(|ch| ch.is_ascii_alphanumeric() || b"._-".contains(&ch)) {
            args.push("-c".into());
            args.push(format!("model=\"{}\"", model));
        }
    }
    let mut child = Command::new(original);
    child.args(args).stdin(Stdio::inherit()).stdout(Stdio::inherit()).stderr(Stdio::inherit());
    #[cfg(windows)]
    child.creation_flags(0x08000000); // CREATE_NO_WINDOW; inherit the parent's process job and stdio.
    let status = child.status()?;
    std::process::exit(status.code().unwrap_or(1));
}
