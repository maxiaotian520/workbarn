use workbarn_common::error_extract::extract_error_message;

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

#[test]
fn blank_input_gives_nothing() {
    for input in ["", "   ", "\n\n", " \t \r\n  \n"] {
        assert_eq!(extract_error_message(input), None, "{input:?}");
    }
}

#[test]
fn error_lines_outside_the_allow_list_are_never_shown() {
    assert_eq!(
        extract_error_message("ERROR widget_loader: failed to load widget xyz"),
        None
    );
    assert_eq!(
        extract_error_message("panic: something broke\nerror: exit status 1"),
        None
    );
}

#[test]
fn ansi_colours_and_log_prefix_are_removed() {
    let line = "\u{1b}[2m2026-01-01T00:00:00Z\u{1b}[0m \u{1b}[31mERROR\u{1b}[0m \
                \u{1b}[2mfoo::bar\u{1b}[0m\u{1b}[2m:\u{1b}[0m ctx=abc: usage limit exceeded";
    assert_eq!(extract_error_message(line).as_deref(), Some("usage limit exceeded"));
}

#[test]
fn escape_without_bracket_is_kept() {
    let line = "\u{1b}Xrate limit hit";
    assert_eq!(extract_error_message(line).as_deref(), Some(line));

    let coloured = "  \u{1b}[1;33mquota used up\u{1b}[0m  ";
    assert_eq!(extract_error_message(coloured).as_deref(), Some("quota used up"));
}

#[test]
fn error_lines_win_over_later_warnings() {
    let stderr = "WARN client: usage limit is near\n\
                  ERROR transport: network connection refused\n\
                  WARN client: usage limit is near";
    let message = extract_error_message(stderr).unwrap();
    assert!(message.contains("network connection refused"), "{message}");
}

#[test]
fn falls_back_to_a_warning_when_no_error_line_qualifies() {
    let stderr = "ERROR widget_loader: failed to load widget xyz\n\
                  WARN client: rate limit exceeded for token xyz";
    assert_eq!(
        extract_error_message(stderr).as_deref(),
        Some("rate limit exceeded for token xyz")
    );
}

#[test]
fn the_last_qualifying_line_is_chosen() {
    let errors = "ERROR a: rate limit exceeded\nERROR b: connection reset by peer\n\nINFO done";
    assert_eq!(
        extract_error_message(errors).as_deref(),
        Some("connection reset by peer")
    );

    let warnings = "WARN a: quota is low\nWARN b: billing is overdue\n";
    assert_eq!(extract_error_message(warnings).as_deref(), Some("billing is overdue"));
}

#[test]
fn a_line_without_separator_is_returned_whole() {
    assert_eq!(
        extract_error_message("usage limit exceeded no colon here").as_deref(),
        Some("usage limit exceeded no colon here")
    );
    // A colon that is not followed by a space does not split the line.
    assert_eq!(
        extract_error_message("  dns lookup failed for host:443  ").as_deref(),
        Some("dns lookup failed for host:443")
    );
}

#[test]
fn only_the_text_after_the_last_separator_is_kept() {
    assert_eq!(
        extract_error_message("error: upstream: status 429:   rate limit exceeded  ").as_deref(),
        Some("rate limit exceeded")
    );
}

#[test]
fn long_messages_are_capped_at_240_characters() {
    let long = format!("rate limit exceeded {}", "a".repeat(600));
    let message = extract_error_message(&format!("ERROR upstream: {long}")).unwrap();
    assert_eq!(message.chars().count(), 240);
    assert!(message.ends_with('…'));
    assert_eq!(&message[..239], &long[..239]);

    let exact = format!("timeout {}", "b".repeat(232));
    assert_eq!(exact.chars().count(), 240);
    assert_eq!(
        extract_error_message(&format!("ERROR upstream: {exact}")).as_deref(),
        Some(exact.as_str())
    );

    let one_over = format!("timeout {}", "b".repeat(233));
    let message = extract_error_message(&one_over).unwrap();
    assert_eq!(message.chars().count(), 240);
    assert!(message.ends_with('…'));
}

#[test]
fn capping_counts_characters_not_bytes() {
    let wide = format!("quota {}", "界".repeat(300));
    let message = extract_error_message(&format!("ERROR upstream: {wide}")).unwrap();
    assert_eq!(message.chars().count(), 240);
    let expected: String = wide.chars().take(239).chain(['…']).collect();
    assert_eq!(message, expected);

    let fits = format!("quota {}", "界".repeat(234));
    assert_eq!(fits.chars().count(), 240);
    assert_eq!(extract_error_message(&fits).as_deref(), Some(fits.as_str()));
}

#[test]
fn secrets_on_other_lines_are_not_carried_along() {
    let stderr = "DEBUG bootstrap: loaded ANTHROPIC_API_KEY=sk-ant-0123456789 secret token\n\
                  ERROR upstream: rate limit exceeded, retry later";
    let message = extract_error_message(stderr).unwrap();
    assert!(message.contains("rate limit"), "{message}");
    assert!(!message.contains("sk-ant"), "{message}");
    assert!(!message.contains("ANTHROPIC_API_KEY"), "{message}");
}

#[test]
fn every_allowed_phrase_selects_its_line() {
    for phrase in ALLOWED_PHRASES {
        assert_eq!(extract_error_message(phrase).as_deref(), Some(phrase), "{phrase}");

        let surrounded = format!("starting up\nagent said {phrase} today\nshutting down");
        assert_eq!(
            extract_error_message(&surrounded),
            Some(format!("agent said {phrase} today")),
            "{phrase}"
        );
    }
}

#[test]
fn phrases_match_regardless_of_case() {
    assert_eq!(extract_error_message("Rate Limit").as_deref(), Some("Rate Limit"));
    assert_eq!(
        extract_error_message("Error: API Key rejected").as_deref(),
        Some("API Key rejected")
    );
    assert_eq!(
        extract_error_message("fatal Error: TLS handshake failed\nWARN: DNS slow").as_deref(),
        Some("TLS handshake failed")
    );
}
