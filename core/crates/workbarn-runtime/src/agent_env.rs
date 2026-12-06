use std::collections::{BTreeMap, HashMap, HashSet};
use std::ffi::{OsStr, OsString};
use std::path::Path;
use std::time::Duration;

use tokio::sync::OnceCell;

use crate::process_path::login_shell;
use crate::spawn::{Builder, STRIPPED_ENV};

const SHELL_ENV_TIMEOUT: Duration = Duration::from_secs(5);

/// Certificate overrides are dropped so agents use their own trust store;
/// `NODE_EXTRA_CA_CERTS` and proxy settings are deliberately left alone.
const CERTIFICATE_OVERRIDES: [&str; 2] = ["SSL_CERT_FILE", "SSL_CERT_DIR"];
const NPM_PREFIX: &str = "npm_";

static SHELL_ENV: OnceCell<Vec<(String, String)>> = OnceCell::const_new();

/// A complete environment for a long-running agent process: this process's
/// variables, overlaid with what the user's interactive login shell exports,
/// minus the variables that must not leak into agents. Meant to be combined
/// with `env_clear()`; this process's own environment is not modified.
pub async fn agent_process_env() -> Vec<(OsString, OsString)> {
    // The shell is consulted once per process; a failed probe stays empty.
    let shell_env = SHELL_ENV.get_or_init(probe_shell_environment).await;
    build_agent_env(std::env::vars_os(), shell_env, cfg!(windows))
}

async fn probe_shell_environment() -> Vec<(String, String)> {
    match login_shell() {
        Some(shell) => read_shell_environment(&shell, SHELL_ENV_TIMEOUT).await,
        None => Vec::new(),
    }
}

/// Asks an interactive login shell for its environment. Any failure (cannot
/// start, non-zero exit, timeout) yields an empty list.
async fn read_shell_environment(shell: &Path, limit: Duration) -> Vec<(String, String)> {
    let mut command = Builder::clean_cli(shell);
    command.args(["-i", "-l", "-c", "env"]);
    match tokio::time::timeout(limit, command.output()).await {
        Ok(Ok(output)) if output.status.success() => parse_env_output(&String::from_utf8_lossy(&output.stdout)),
        _ => Vec::new(),
    }
}

fn is_variable_name(name: &str) -> bool {
    let mut chars = name.chars();
    chars
        .next()
        .is_some_and(|first| first.is_ascii_alphabetic() || first == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// Parses `env` output. A line that does not start a new `NAME=value` pair
/// continues the previous value (values may contain newlines); a later
/// definition of a name replaces the earlier one.
fn parse_env_output(output: &str) -> Vec<(String, String)> {
    let mut variables: Vec<(String, String)> = Vec::new();
    let mut index_by_name: HashMap<String, usize> = HashMap::new();
    let mut current: Option<usize> = None;

    for line in output.lines() {
        match line.split_once('=') {
            Some((name, value)) if is_variable_name(name) => {
                let index = match index_by_name.get(name) {
                    Some(&index) => {
                        variables[index].1 = value.to_owned();
                        index
                    }
                    None => {
                        variables.push((name.to_owned(), value.to_owned()));
                        index_by_name.insert(name.to_owned(), variables.len() - 1);
                        variables.len() - 1
                    }
                };
                current = Some(index);
            }
            _ => {
                if let Some(index) = current {
                    let value = &mut variables[index].1;
                    value.push('\n');
                    value.push_str(line);
                }
            }
        }
    }
    variables
}

/// Lookup key for a variable name: Windows treats names case-insensitively.
fn name_key(name: &OsStr, ignore_case: bool) -> OsString {
    if ignore_case {
        name.to_ascii_uppercase()
    } else {
        name.to_owned()
    }
}

fn is_blocked(key: &OsStr, ignore_case: bool) -> bool {
    if STRIPPED_ENV
        .iter()
        .chain(&CERTIFICATE_OVERRIDES)
        .any(|blocked| key == OsStr::new(blocked))
    {
        return true;
    }
    let key = key.to_string_lossy();
    if ignore_case {
        key.starts_with(&NPM_PREFIX.to_ascii_uppercase())
    } else {
        key.starts_with(NPM_PREFIX)
    }
}

/// Directories of this process's PATH first, then the shell's, without empty
/// entries or repeats.
fn merge_paths(current: Option<&OsStr>, shell: Option<&OsStr>) -> Option<OsString> {
    if current.is_none() && shell.is_none() {
        return None;
    }
    let mut seen = HashSet::new();
    let mut merged = Vec::new();
    for entry in [current, shell].into_iter().flatten().flat_map(std::env::split_paths) {
        if !entry.as_os_str().is_empty() && seen.insert(entry.as_os_str().to_owned()) {
            merged.push(entry);
        }
    }
    match std::env::join_paths(merged) {
        Ok(joined) => Some(joined),
        Err(_) => current.or(shell).map(OsStr::to_owned),
    }
}

fn build_agent_env(
    current: impl IntoIterator<Item = (OsString, OsString)>,
    shell: &[(String, String)],
    ignore_case: bool,
) -> Vec<(OsString, OsString)> {
    let path_key = OsString::from("PATH");
    // Keyed by the comparison form of the name, so each variable appears once.
    let mut merged: BTreeMap<OsString, (OsString, OsString)> = BTreeMap::new();

    for (name, value) in current {
        merged.insert(name_key(&name, ignore_case), (name, value));
    }
    let current_path = merged.remove(&path_key).map(|(_, value)| value);

    let mut shell_path = None;
    for (name, value) in shell {
        let key = name_key(OsStr::new(name), ignore_case);
        if key == path_key {
            shell_path = Some(OsString::from(value));
        } else {
            merged.insert(key, (OsString::from(name), OsString::from(value)));
        }
    }

    if let Some(path) = merge_paths(current_path.as_deref(), shell_path.as_deref()) {
        merged.insert(path_key.clone(), (path_key, path));
    }

    merged
        .into_iter()
        .filter(|(key, _)| !is_blocked(key, ignore_case))
        .map(|(_, pair)| pair)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn os_pairs(pairs: &[(&str, &str)]) -> Vec<(OsString, OsString)> {
        pairs
            .iter()
            .map(|(name, value)| (OsString::from(name), OsString::from(value)))
            .collect()
    }

    fn string_pairs(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        pairs
            .iter()
            .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
            .collect()
    }

    fn lookup(env: &[(OsString, OsString)], name: &str) -> Option<String> {
        let mut matches = env.iter().filter(|(key, _)| key == OsStr::new(name));
        let value = matches.next().map(|(_, value)| value.to_string_lossy().into_owned());
        assert!(matches.next().is_none(), "{name} appears more than once");
        value
    }

    fn path_list(dirs: &[&str]) -> String {
        std::env::join_paths(dirs).unwrap().into_string().unwrap()
    }

    #[test]
    fn shell_values_override_and_sensitive_variables_are_removed() {
        let current = os_pairs(&[
            ("PATH", "/current/bin"),
            ("ONLY_CURRENT", "current"),
            ("SHARED", "current"),
            ("NODE_OPTIONS", "--inspect"),
            ("CLAUDECODE", "1"),
            ("SSL_CERT_FILE", "/current/cert.pem"),
            ("SSL_CERT_DIR", "/current/certs"),
            ("NODE_EXTRA_CA_CERTS", "/current/extra.pem"),
            ("npm_config_cache", "/current/npm-cache"),
        ]);
        let shell_path = path_list(&["/shell/bin", "/current/bin"]);
        let shell = string_pairs(&[
            ("ONLY_SHELL", "shell"),
            ("SHARED", "shell"),
            ("PATH", &shell_path),
            ("NODE_OPTIONS", "--max-old-space-size=1"),
            ("CLAUDECODE", "1"),
            ("SSL_CERT_FILE", "/shell/cert.pem"),
            ("SSL_CERT_DIR", "/shell/certs"),
            ("NODE_EXTRA_CA_CERTS", "/shell/extra.pem"),
            ("npm_config_prefix", "/shell/npm-prefix"),
        ]);

        let env = build_agent_env(current, &shell, false);

        assert_eq!(lookup(&env, "ONLY_CURRENT").as_deref(), Some("current"));
        assert_eq!(lookup(&env, "ONLY_SHELL").as_deref(), Some("shell"));
        assert_eq!(lookup(&env, "SHARED").as_deref(), Some("shell"));
        assert_eq!(lookup(&env, "NODE_EXTRA_CA_CERTS").as_deref(), Some("/shell/extra.pem"));
        for removed in [
            "NODE_OPTIONS",
            "CLAUDECODE",
            "SSL_CERT_FILE",
            "SSL_CERT_DIR",
            "npm_config_cache",
            "npm_config_prefix",
        ] {
            assert_eq!(lookup(&env, removed), None, "{removed} should be removed");
        }
        assert_eq!(lookup(&env, "PATH"), Some(path_list(&["/current/bin", "/shell/bin"])));
    }

    #[test]
    fn without_a_shell_the_current_environment_is_only_filtered() {
        let current = os_pairs(&[
            ("PATH", "/current/bin"),
            ("KEEP", "1"),
            ("NODE_DEBUG", "http"),
            ("NODE_INSPECT", "1"),
            ("npm_lifecycle_event", "test"),
            ("HTTPS_PROXY", "http://proxy"),
        ]);

        let mut env = build_agent_env(current, &[], false);
        env.sort();

        assert_eq!(env, os_pairs(&[("HTTPS_PROXY", "http://proxy"), ("KEEP", "1"), ("PATH", "/current/bin")]));
    }

    #[test]
    fn path_is_omitted_when_neither_side_has_one() {
        let env = build_agent_env(os_pairs(&[("KEEP", "1")]), &string_pairs(&[("OTHER", "2")]), false);

        assert_eq!(lookup(&env, "PATH"), None);
        assert_eq!(env.len(), 2);
    }

    #[test]
    fn a_shell_path_is_used_when_the_process_has_none() {
        let env = build_agent_env(os_pairs(&[]), &string_pairs(&[("PATH", "/shell/bin")]), false);

        assert_eq!(lookup(&env, "PATH").as_deref(), Some("/shell/bin"));
    }

    #[test]
    fn names_compare_case_insensitively_on_windows_only() {
        let current = os_pairs(&[("Path", "/current/bin"), ("Node_Options", "x"), ("NPM_CONFIG_CACHE", "y")]);

        let windows = build_agent_env(current.clone(), &[], true);
        assert_eq!(windows, os_pairs(&[("PATH", "/current/bin")]));

        let mut other = build_agent_env(current, &[], false);
        other.sort();
        assert_eq!(
            other,
            os_pairs(&[("NPM_CONFIG_CACHE", "y"), ("Node_Options", "x"), ("Path", "/current/bin")])
        );
    }

    #[test]
    fn multi_line_values_keep_their_newlines() {
        let output = "ignored leading line\nFIRST=1\nCERT=-----BEGIN-----\nabc def\n\n-----END-----\nLAST=x=y\n";

        let parsed = parse_env_output(output);

        assert_eq!(
            parsed,
            string_pairs(&[("FIRST", "1"), ("CERT", "-----BEGIN-----\nabc def\n\n-----END-----"), ("LAST", "x=y")])
        );
    }

    #[test]
    fn continuation_lines_and_redefinitions_are_handled() {
        let parsed = parse_env_output("A=1\nB=line one\n  line two\n1BAD=still B\nA=2\nEMPTY=\n");

        assert_eq!(
            parsed,
            string_pairs(&[("A", "2"), ("B", "line one\n  line two\n1BAD=still B"), ("EMPTY", "")])
        );
    }

    #[tokio::test]
    async fn an_unusable_shell_yields_no_variables() {
        let missing = Path::new("workbarn-no-such-shell-5d0c1e");

        assert!(read_shell_environment(missing, Duration::from_secs(5)).await.is_empty());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_posix_shell_reports_its_environment() {
        // `clean_cli` runs the probe, so its markers show up in the result.
        let env = read_shell_environment(Path::new("/bin/sh"), Duration::from_secs(20)).await;

        assert!(env.iter().any(|(name, value)| name == "NO_COLOR" && value == "1"));
        assert!(env.iter().any(|(name, value)| name == "TERM" && value == "dumb"));
    }

    #[test]
    fn the_future_is_send() {
        fn assert_send<T: Send>(_: &T) {}
        assert_send(&agent_process_env());
    }
}
