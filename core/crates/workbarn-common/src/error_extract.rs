//! Picks one user-presentable line out of a subprocess's stderr.

/// Lines are only eligible when they contain one of these phrases. stderr is
/// untrusted and may hold secrets, so this list is a security boundary: every
/// added phrase lets another class of stderr content reach the user.
const ALLOWED_PHRASES: [&str; 15] = [
    "usage limit",
    "rate limit",
    "exceeded",
    "unauthorized",
    "forbidden",
    "network",
    "timeout",
    "connection refused",
    "connection reset",
    "tls",
    "dns",
    "credentials",
    "api key",
    "quota",
    "billing",
];

const MAX_MESSAGE_CHARS: usize = 240;
const ELLIPSIS: char = '\u{2026}';
const ESCAPE: char = '\u{1b}';

/// Returns the reason from the last suitable line of `stderr_tail`, or `None`
/// when no line is safe to show.
///
/// Lines that mention an error are preferred over other eligible lines. The
/// result is the text after the line's last `": "`, capped at 240 characters.
pub fn extract_error_message(stderr_tail: &str) -> Option<String> {
    let eligible: Vec<(String, bool)> = stderr_tail
        .lines()
        .filter_map(|raw| {
            let line = strip_ansi(raw).trim().to_owned();
            let lowered = line.to_lowercase();
            ALLOWED_PHRASES
                .iter()
                .any(|phrase| lowered.contains(phrase))
                .then(|| (line, lowered.contains("error")))
        })
        .collect();

    let (line, _) = eligible
        .iter()
        .rev()
        .find(|(_, mentions_error)| *mentions_error)
        .or_else(|| eligible.last())?;

    let message = match line.rfind(": ") {
        Some(at) => line[at + 2..].trim(),
        None => line.as_str(),
    };
    Some(cap_length(message))
}

/// Removes `ESC [ ... <letter>` sequences. A lone `ESC` is kept.
fn strip_ansi(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        if c == ESCAPE && chars.peek() == Some(&'[') {
            chars.next();
            for part in chars.by_ref() {
                if part.is_ascii_alphabetic() {
                    break;
                }
            }
        } else {
            out.push(c);
        }
    }
    out
}

fn cap_length(message: &str) -> String {
    if message.chars().count() <= MAX_MESSAGE_CHARS {
        return message.to_owned();
    }
    let mut capped: String = message.chars().take(MAX_MESSAGE_CHARS - 1).collect();
    capped.push(ELLIPSIS);
    capped
}
