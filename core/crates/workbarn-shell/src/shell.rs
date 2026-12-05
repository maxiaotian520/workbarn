use std::path::Path;
use std::sync::Arc;

use workbarn_api_types::ToolType;

use crate::error::ShellError;
use crate::opener::ISystemOpener;

const ALLOWED_URL_SCHEMES: &[&str] = &["http", "https", "mailto"];

pub struct ShellService {
    opener: Arc<dyn ISystemOpener>,
}

impl ShellService {
    pub fn new(opener: Arc<dyn ISystemOpener>) -> Self {
        Self { opener }
    }

    pub async fn open_file(&self, file_path: &str) -> Result<(), ShellError> {
        let path = validate_file_exists(file_path)?;
        self.opener.open_detached(&path.to_string_lossy())
    }

    /// Write `text` to the OS clipboard (used by the copy-absolute-path endpoint,
    /// which resolves the path server-side and copies it here so the client never
    /// receives it).
    pub async fn copy_text_to_clipboard(&self, text: &str) -> Result<(), ShellError> {
        self.opener.copy_to_clipboard(text)
    }

    pub async fn show_item_in_folder(&self, file_path: &str) -> Result<(), ShellError> {
        let path = validate_path_exists(file_path)?;
        if cfg!(target_os = "macos") {
            self.opener.run_command("open", &["-R", &path.to_string_lossy()]).await
        } else if cfg!(target_os = "windows") {
            let parent = path.parent().unwrap_or(&path);
            self.opener.run_command("explorer", &[&parent.to_string_lossy()]).await
        } else {
            // Linux: prefer the freedesktop D-Bus FileManager1.ShowItems method,
            // which opens the file manager *and* highlights the target file. Fall
            // back to opening the parent directory with `xdg-open` when `gdbus` is
            // unavailable. Opening the file/dir directly via `xdg-open` is wrong
            // here: it resolves the path's MIME handler, which on some desktops is
            // a text editor rather than the file manager.
            let gdbus_available = self.opener.is_tool_available("gdbus");
            let (program, args) = linux_show_item_command(&path, gdbus_available);
            let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
            self.opener.run_command(&program, &arg_refs).await
        }
    }

    pub async fn open_external(&self, url: &str) -> Result<(), ShellError> {
        validate_url(url)?;
        self.opener.open_detached(url)
    }

    pub async fn check_tool_installed(&self, tool: ToolType) -> bool {
        match tool {
            ToolType::Terminal | ToolType::Explorer => true,
            ToolType::Vscode => self.detect_vscode(),
        }
    }

    pub async fn open_folder_with(&self, folder_path: &str, tool: ToolType) -> Result<(), ShellError> {
        let path = validate_directory_exists(folder_path)?;
        match tool {
            ToolType::Vscode => self.open_folder_vscode(&path).await,
            ToolType::Terminal => self.open_folder_terminal(&path).await,
            ToolType::Explorer => self.open_folder_explorer(&path).await,
        }
    }

    fn detect_vscode(&self) -> bool {
        if self.opener.is_tool_available("code") {
            return true;
        }
        if cfg!(target_os = "macos") {
            let app_path = "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code";
            return Path::new(app_path).exists();
        }
        false
    }

    async fn open_folder_vscode(&self, path: &Path) -> Result<(), ShellError> {
        if !self.detect_vscode() {
            return Err(ShellError::ToolNotInstalled("vscode".to_owned()));
        }
        self.opener.run_command("code", &[&path.to_string_lossy()]).await
    }

    async fn open_folder_terminal(&self, path: &Path) -> Result<(), ShellError> {
        let path_str = path.to_string_lossy();
        if cfg!(target_os = "macos") {
            self.opener.run_command("open", &["-a", "Terminal", &path_str]).await
        } else if cfg!(target_os = "windows") {
            // `start` opens the shell in its own window (or the user's default
            // terminal app, e.g. Windows Terminal) and inherits cmd's working
            // directory. The folder itself travels inside the UTF-16/base64
            // encoded bootstrap script, so no path is ever quoted into a cmd
            // command line (the old `cmd /K "pushd \"…\""` form was mangled by
            // argv escaping and left the terminal in workbarncore's own cwd).
            let folder = simplify_windows_path(&path_str);
            let shell = if self.opener.is_tool_available("pwsh") {
                "pwsh.exe"
            } else {
                "powershell.exe"
            };
            let args = build_windows_terminal_args(shell, &folder);
            let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
            self.opener.run_command_in("cmd", &arg_refs, Path::new(&folder)).await
        } else {
            self.try_linux_terminal(&path_str).await
        }
    }

    async fn open_folder_explorer(&self, path: &Path) -> Result<(), ShellError> {
        let path_str = path.to_string_lossy();
        if cfg!(target_os = "macos") {
            self.opener.run_command("open", &[&path_str]).await
        } else if cfg!(target_os = "windows") {
            self.opener.run_command("explorer", &[&path_str]).await
        } else {
            self.opener.run_command("xdg-open", &[&path_str]).await
        }
    }

    async fn try_linux_terminal(&self, path: &str) -> Result<(), ShellError> {
        let terminals = [
            "gnome-terminal",
            "konsole",
            "xfce4-terminal",
            "x-terminal-emulator",
            "terminator",
        ];
        for term in &terminals {
            if self.opener.is_tool_available(term) {
                let args: Vec<&str> = match *term {
                    "gnome-terminal" => vec!["--working-directory", path],
                    "konsole" => vec!["--workdir", path],
                    _ => vec!["--working-directory", path],
                };
                return self.opener.run_command(term, &args).await;
            }
        }
        Err(ShellError::ToolNotInstalled("terminal emulator".to_owned()))
    }
}

fn validate_file_exists(file_path: &str) -> Result<std::path::PathBuf, ShellError> {
    let path = Path::new(file_path);
    let canonical = path
        .canonicalize()
        .map_err(|_| ShellError::FileNotFound(file_path.to_owned()))?;
    if !canonical.is_file() {
        return Err(ShellError::FileNotFound(file_path.to_owned()));
    }
    Ok(canonical)
}

fn validate_path_exists(file_path: &str) -> Result<std::path::PathBuf, ShellError> {
    let path = Path::new(file_path);
    let canonical = path
        .canonicalize()
        .map_err(|_| ShellError::FileNotFound(file_path.to_owned()))?;
    if !canonical.exists() {
        return Err(ShellError::FileNotFound(file_path.to_owned()));
    }
    Ok(canonical)
}

fn validate_directory_exists(dir_path: &str) -> Result<std::path::PathBuf, ShellError> {
    let path = Path::new(dir_path);
    let canonical = path
        .canonicalize()
        .map_err(|_| ShellError::DirectoryNotFound(dir_path.to_owned()))?;
    if !canonical.is_dir() {
        return Err(ShellError::DirectoryNotFound(dir_path.to_owned()));
    }
    Ok(canonical)
}

/// PowerShell bootstrap run when a project terminal opens on Windows, so it
/// behaves like an IDE's integrated terminal: anchored at the project folder,
/// with a fresh user PATH and the project's own toolchain (Python venv,
/// `node_modules\.bin`) already on it. `__PAI_FOLDER__` is replaced by the
/// folder as a single-quoted PowerShell literal.
const WINDOWS_TERMINAL_BOOTSTRAP: &str = r#"Set-Location -LiteralPath __PAI_FOLDER__
& {
  # Variables workbarncore sets for its own non-interactive children; a user shell wants colors.
  foreach ($name in 'NO_COLOR', 'CLAUDECODE', 'NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE') {
    Remove-Item -LiteralPath "Env:$name" -ErrorAction SilentlyContinue
  }
  if ($env:TERM -eq 'dumb') { Remove-Item -LiteralPath 'Env:TERM' -ErrorAction SilentlyContinue }
  # Keep the PATH order the shell already has (inherited + user profile, e.g.
  # conda), then append machine/user registry entries that are missing, so tools
  # installed after Workbarn started are found too. Duplicates are dropped.
  $seen = @{}
  $parts = New-Object 'System.Collections.Generic.List[string]'
  $chunks = @($env:Path, [Environment]::GetEnvironmentVariable('Path', 'Machine'), [Environment]::GetEnvironmentVariable('Path', 'User'))
  foreach ($chunk in $chunks) {
    if (-not $chunk) { continue }
    foreach ($item in $chunk.Split(';')) {
      $entry = [Environment]::ExpandEnvironmentVariables($item.Trim())
      if (-not $entry) { continue }
      $key = $entry.TrimEnd('\').ToLowerInvariant()
      if ($seen.ContainsKey($key)) { continue }
      $seen[$key] = $true
      $parts.Add($entry)
    }
  }
  $env:Path = $parts -join ';'
}
$__paiRoot = (Get-Location).ProviderPath
$__paiLoaded = @()
$__paiNodeBin = Join-Path $__paiRoot 'node_modules\.bin'
if (Test-Path -LiteralPath $__paiNodeBin -PathType Container) {
  $env:Path = $__paiNodeBin + ';' + $env:Path
  $__paiLoaded += 'node_modules\.bin'
}
foreach ($__paiVenv in '.venv', 'venv', 'env') {
  $__paiActivate = Join-Path $__paiRoot (Join-Path $__paiVenv 'Scripts\Activate.ps1')
  if (Test-Path -LiteralPath $__paiActivate -PathType Leaf) {
    . $__paiActivate
    $__paiLoaded += ('Python ' + $__paiVenv)
    break
  }
}
$Host.UI.RawUI.WindowTitle = (Split-Path -Leaf $__paiRoot) + ' - Workbarn'
Write-Host ('Workbarn terminal: ' + $__paiRoot) -ForegroundColor Cyan
if ($__paiLoaded.Count -gt 0) { Write-Host ('Environment: ' + ($__paiLoaded -join ', ')) -ForegroundColor DarkGray }
Remove-Variable -Name __paiRoot, __paiLoaded, __paiNodeBin, __paiVenv, __paiActivate -ErrorAction SilentlyContinue
"#;

/// Quote `value` as a PowerShell single-quoted literal. PowerShell also treats
/// the typographic single quotes as delimiters, so every one of them is doubled.
fn powershell_single_quote(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('\'');
    for ch in value.chars() {
        if matches!(ch, '\'' | '\u{2018}' | '\u{2019}' | '\u{201A}' | '\u{201B}') {
            out.push(ch);
        }
        out.push(ch);
    }
    out.push('\'');
    out
}

/// Build the PowerShell bootstrap script for `folder`.
fn build_windows_terminal_script(folder: &str) -> String {
    WINDOWS_TERMINAL_BOOTSTRAP.replace("__PAI_FOLDER__", &powershell_single_quote(folder))
}

/// Encode a script for `powershell -EncodedCommand` (base64 of UTF-16LE).
fn encode_powershell_command(script: &str) -> String {
    use base64::Engine as _;
    let bytes: Vec<u8> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

/// Arguments for `cmd` that open `shell` in a new window running the bootstrap.
/// Only `""` (the window title) and base64 reach cmd's parser, so there is
/// nothing for cmd or argv escaping to mangle.
fn build_windows_terminal_args(shell: &str, folder: &str) -> Vec<String> {
    let encoded = encode_powershell_command(&build_windows_terminal_script(folder));
    let fixed = [
        "/c",
        "start",
        "",
        shell,
        "-NoLogo",
        "-NoExit",
        "-ExecutionPolicy",
        "Bypass",
        "-EncodedCommand",
    ];
    fixed
        .iter()
        .map(|s| (*s).to_owned())
        .chain(std::iter::once(encoded))
        .collect()
}

/// Strip the `\\?\` verbatim prefix that `canonicalize` adds on Windows; shells
/// and `cmd` do not accept it as a working directory.
fn simplify_windows_path(path: &str) -> String {
    if let Some(rest) = path.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{rest}");
    }
    if let Some(rest) = path.strip_prefix(r"\\?\")
        && rest.as_bytes().get(1) == Some(&b':')
    {
        return rest.to_owned();
    }
    path.to_owned()
}

/// Build the `(program, args)` used to reveal `path` in the Linux file manager.
///
/// When `gdbus` is available we call `org.freedesktop.FileManager1.ShowItems`,
/// which opens the file manager and highlights the file — mirroring Electron's
/// native `shell.showItemInFolder` behavior. The parameters are passed as raw
/// argv items (no shell), so GVariant literals like `['file:///x']` and the
/// empty startup-id `''` reach `gdbus` verbatim.
///
/// Without `gdbus`, fall back to opening the parent directory with `xdg-open`
/// (no highlight, but still the file manager rather than the file's handler).
fn linux_show_item_command(path: &Path, gdbus_available: bool) -> (String, Vec<String>) {
    if gdbus_available {
        // `from_file_path` percent-encodes spaces and other reserved characters;
        // fall back to a raw `file://` URI only if it rejects the path (it
        // requires an absolute path — always true here since `path` is canonical).
        let uri = reqwest::Url::from_file_path(path)
            .map(|u| u.to_string())
            .unwrap_or_else(|_| format!("file://{}", path.to_string_lossy()));
        (
            "gdbus".to_owned(),
            vec![
                "call".to_owned(),
                "--session".to_owned(),
                "--dest".to_owned(),
                "org.freedesktop.FileManager1".to_owned(),
                "--object-path".to_owned(),
                "/org/freedesktop/FileManager1".to_owned(),
                "--method".to_owned(),
                "org.freedesktop.FileManager1.ShowItems".to_owned(),
                format!("['{uri}']"),
                String::new(),
            ],
        )
    } else {
        let parent = path.parent().unwrap_or(path);
        ("xdg-open".to_owned(), vec![parent.to_string_lossy().into_owned()])
    }
}

fn validate_url(url: &str) -> Result<(), ShellError> {
    let parsed = reqwest::Url::parse(url).map_err(|_| ShellError::InvalidUrl(url.to_owned()))?;
    if !ALLOWED_URL_SCHEMES.contains(&parsed.scheme()) {
        return Err(ShellError::InvalidUrl(format!(
            "scheme '{}' is not allowed",
            parsed.scheme()
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;
    use crate::opener::NoopSystemOpener;
    use std::fs;

    #[test]
    fn validate_file_exists_succeeds_for_real_file() {
        let dir = tempfile::tempdir().unwrap();
        let file_path = dir.path().join("test.txt");
        fs::write(&file_path, "hello").unwrap();
        let result = validate_file_exists(file_path.to_str().unwrap());
        assert!(result.is_ok());
    }

    #[test]
    fn validate_file_exists_fails_for_missing_file() {
        let result = validate_file_exists("/nonexistent/file.txt");
        assert!(matches!(result, Err(ShellError::FileNotFound(_))));
    }

    #[test]
    fn validate_file_exists_fails_for_directory() {
        let dir = tempfile::tempdir().unwrap();
        let result = validate_file_exists(dir.path().to_str().unwrap());
        assert!(matches!(result, Err(ShellError::FileNotFound(_))));
    }

    #[test]
    fn validate_path_exists_succeeds_for_file() {
        let dir = tempfile::tempdir().unwrap();
        let file_path = dir.path().join("test.txt");
        fs::write(&file_path, "hello").unwrap();
        let result = validate_path_exists(file_path.to_str().unwrap());
        assert!(result.is_ok());
    }

    #[test]
    fn validate_path_exists_succeeds_for_directory() {
        let dir = tempfile::tempdir().unwrap();
        let result = validate_path_exists(dir.path().to_str().unwrap());
        assert!(result.is_ok());
    }

    #[test]
    fn validate_path_exists_fails_for_nonexistent() {
        let result = validate_path_exists("/nonexistent/path");
        assert!(matches!(result, Err(ShellError::FileNotFound(_))));
    }

    #[test]
    fn validate_directory_exists_succeeds() {
        let dir = tempfile::tempdir().unwrap();
        let result = validate_directory_exists(dir.path().to_str().unwrap());
        assert!(result.is_ok());
    }

    #[test]
    fn validate_directory_exists_fails_for_file() {
        let dir = tempfile::tempdir().unwrap();
        let file_path = dir.path().join("test.txt");
        fs::write(&file_path, "hello").unwrap();
        let result = validate_directory_exists(file_path.to_str().unwrap());
        assert!(matches!(result, Err(ShellError::DirectoryNotFound(_))));
    }

    #[test]
    fn validate_directory_exists_fails_for_nonexistent() {
        let result = validate_directory_exists("/nonexistent/dir");
        assert!(matches!(result, Err(ShellError::DirectoryNotFound(_))));
    }

    #[test]
    fn validate_url_accepts_http() {
        assert!(validate_url("http://example.com").is_ok());
    }

    #[test]
    fn validate_url_accepts_https() {
        assert!(validate_url("https://example.com/path?q=1").is_ok());
    }

    #[test]
    fn validate_url_accepts_mailto() {
        assert!(validate_url("mailto:user@example.com").is_ok());
    }

    #[test]
    fn validate_url_rejects_file_scheme() {
        let result = validate_url("file:///etc/passwd");
        assert!(matches!(result, Err(ShellError::InvalidUrl(msg)) if msg.contains("scheme")));
    }

    #[test]
    fn validate_url_rejects_ftp_scheme() {
        let result = validate_url("ftp://example.com");
        assert!(matches!(result, Err(ShellError::InvalidUrl(msg)) if msg.contains("scheme")));
    }

    #[test]
    fn validate_url_rejects_javascript_scheme() {
        let result = validate_url("javascript:alert(1)");
        assert!(matches!(result, Err(ShellError::InvalidUrl(msg)) if msg.contains("scheme")));
    }

    #[test]
    fn validate_url_rejects_invalid_url() {
        let result = validate_url("; rm -rf /");
        assert!(matches!(result, Err(ShellError::InvalidUrl(_))));
    }

    #[test]
    fn validate_url_rejects_empty_string() {
        let result = validate_url("");
        assert!(matches!(result, Err(ShellError::InvalidUrl(_))));
    }

    #[tokio::test]
    async fn check_tool_terminal_always_true() {
        let svc = ShellService::new(Arc::new(NoopSystemOpener));
        assert!(svc.check_tool_installed(ToolType::Terminal).await);
    }

    #[tokio::test]
    async fn check_tool_explorer_always_true() {
        let svc = ShellService::new(Arc::new(NoopSystemOpener));
        assert!(svc.check_tool_installed(ToolType::Explorer).await);
    }

    #[tokio::test]
    async fn open_file_fails_for_missing_file() {
        let svc = ShellService::new(Arc::new(NoopSystemOpener));
        let result = svc.open_file("/nonexistent/file.txt").await;
        assert!(matches!(result, Err(ShellError::FileNotFound(_))));
    }

    #[tokio::test]
    async fn show_item_in_folder_fails_for_missing_path() {
        let svc = ShellService::new(Arc::new(NoopSystemOpener));
        let result = svc.show_item_in_folder("/nonexistent/path").await;
        assert!(matches!(result, Err(ShellError::FileNotFound(_))));
    }

    #[test]
    fn linux_show_item_uses_filemanager1_when_gdbus_available() {
        let path = Path::new("/home/user/Downloads/Workbarn.deb");
        let (program, args) = linux_show_item_command(path, true);
        assert_eq!(program, "gdbus");
        assert_eq!(args[0], "call");
        assert!(args.iter().any(|a| a == "org.freedesktop.FileManager1"));
        assert!(args.iter().any(|a| a == "org.freedesktop.FileManager1.ShowItems"));
        // The file URI must target the file itself (so it gets highlighted),
        // not the parent directory, wrapped as a GVariant array literal.
        assert!(args.contains(&"['file:///home/user/Downloads/Workbarn.deb']".to_owned()));
        // Trailing empty startup-id GVariant string.
        assert_eq!(args.last().unwrap(), "");
    }

    #[test]
    fn linux_show_item_percent_encodes_spaces_in_uri() {
        let path = Path::new("/home/user/My Downloads/Workbarn.deb");
        let (program, args) = linux_show_item_command(path, true);
        assert_eq!(program, "gdbus");
        assert!(
            args.contains(&"['file:///home/user/My%20Downloads/Workbarn.deb']".to_owned()),
            "space must be percent-encoded, got: {args:?}"
        );
    }

    #[test]
    fn linux_show_item_falls_back_to_parent_dir_without_gdbus() {
        let path = Path::new("/home/user/Downloads/Workbarn.deb");
        let (program, args) = linux_show_item_command(path, false);
        assert_eq!(program, "xdg-open");
        // Fallback opens the parent directory, never the file (whose MIME
        // handler may be a text editor) — that was the original bug.
        assert_eq!(args, vec!["/home/user/Downloads".to_owned()]);
    }

    #[tokio::test]
    async fn open_external_fails_for_invalid_url() {
        let svc = ShellService::new(Arc::new(NoopSystemOpener));
        let result = svc.open_external("; rm -rf /").await;
        assert!(matches!(result, Err(ShellError::InvalidUrl(_))));
    }

    #[tokio::test]
    async fn open_external_fails_for_file_scheme() {
        let svc = ShellService::new(Arc::new(NoopSystemOpener));
        let result = svc.open_external("file:///etc/passwd").await;
        assert!(matches!(result, Err(ShellError::InvalidUrl(_))));
    }

    #[tokio::test]
    async fn open_folder_with_fails_for_missing_dir() {
        let svc = ShellService::new(Arc::new(NoopSystemOpener));
        let result = svc.open_folder_with("/nonexistent/dir", ToolType::Explorer).await;
        assert!(matches!(result, Err(ShellError::DirectoryNotFound(_))));
    }

    #[tokio::test]
    async fn open_folder_with_fails_for_file_path() {
        let dir = tempfile::tempdir().unwrap();
        let file_path = dir.path().join("test.txt");
        std::fs::write(&file_path, "data").unwrap();
        let svc = ShellService::new(Arc::new(NoopSystemOpener));
        let result = svc
            .open_folder_with(file_path.to_str().unwrap(), ToolType::Explorer)
            .await;
        assert!(matches!(result, Err(ShellError::DirectoryNotFound(_))));
    }

    fn decode_powershell_command(encoded: &str) -> String {
        use base64::Engine as _;
        let bytes = base64::engine::general_purpose::STANDARD.decode(encoded).unwrap();
        let units: Vec<u16> = bytes.chunks(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
        String::from_utf16(&units).unwrap()
    }

    #[test]
    fn windows_terminal_args_keep_paths_out_of_cmd_line() {
        let folder = "C:\\Users\\tester\\My Project & \u{9879}\u{76ee}";
        let args = build_windows_terminal_args("powershell.exe", folder);
        assert_eq!(&args[..4], ["/c", "start", "", "powershell.exe"]);
        assert!(args.iter().all(|a| !a.contains("My Project")));
        let encoded = args.last().unwrap();
        assert!(encoded.chars().all(|c| c.is_ascii_alphanumeric() || "+/=".contains(c)));
        let script = decode_powershell_command(encoded);
        let expected = format!("Set-Location -LiteralPath '{folder}'\n");
        assert!(script.starts_with(&expected));
    }

    #[test]
    fn windows_terminal_script_loads_project_environment() {
        let script = build_windows_terminal_script(r"D:\Workbarn\Demo");
        assert!(script.contains(r"node_modules\.bin"));
        assert!(script.contains(r"Scripts\Activate.ps1"));
        assert!(script.contains("'.venv', 'venv', 'env'"));
        assert!(script.contains("GetEnvironmentVariable('Path', 'User')"));
        assert!(!script.contains("__PAI_FOLDER__"));
    }

    #[test]
    fn powershell_single_quote_escapes_all_quote_forms() {
        assert_eq!(powershell_single_quote(r"C:\a'b"), r"'C:\a''b'");
        assert_eq!(powershell_single_quote("x\u{2019}y"), "'x\u{2019}\u{2019}y'");
    }

    #[test]
    fn simplify_windows_path_strips_verbatim_prefixes() {
        assert_eq!(simplify_windows_path(r"\\?\D:\Workbarn\Demo"), r"D:\Workbarn\Demo");
        assert_eq!(simplify_windows_path(r"\\?\UNC\server\share\x"), r"\\server\share\x");
        assert_eq!(simplify_windows_path(r"\\server\share\x"), r"\\server\share\x");
        assert_eq!(simplify_windows_path(r"D:\x"), r"D:\x");
    }
}
