use super::HostKind::{Http, Https, Ssh};
use super::*;

const RESERVED: [u16; 1] = [4317];

fn check(host: &str, kind: HostKind) -> Result<(), &'static str> {
    validate_connection_host(Some(host), kind, &RESERVED)
}

#[test]
fn a_valid_host_passes_in_each_form() {
    for host in
        ["api.example.com", "api.example.com:8443", "[fd00::1]:8443", "[::1]", "10.0.0.5", "  padded.example.com  ", "UPPER.example.com"]
    {
        assert_eq!(check(host, Https), Ok(()), "{host}");
    }
    assert_eq!(check("192.168.1.5:8080", Http), Ok(()));
    assert_eq!(check("fd00::1", Ssh), Ok(()));
    assert_eq!(check("[fd00::1]", Ssh), Ok(()));
    assert_eq!(check("box.example.com", Ssh), Ok(()));
}

#[test]
fn every_refusal_has_its_reference_text_in_the_reference_order() {
    let cases: [(&str, HostKind, &str); 19] = [
        ("   ", Https, "host must be a non-empty string of at most 300 characters"),
        ("a\u{1}b", Https, "host must not contain control characters"),
        ("a b", Https, "host must not contain whitespace"),
        ("a\u{a0}b", Https, "host must not contain whitespace"),
        ("https://x.com", Https, "host must be host[:port], not a URL — remove the scheme (e.g. 'https://'). Requests use HTTPS by default; tick 'Allow plain HTTP' on the connection to use http"),
        ("ssh://x.com", Ssh, "host must be a bare hostname or IP, not a URL — remove the scheme (e.g. 'ssh://') and any port; set the port in the port field"),
        ("x.com/path", Https, "host must not contain a path, query, fragment, user info or backslash (none of / ? # @ \\)"),
        ("u@x.com", Https, "host must not contain a path, query, fragment, user info or backslash (none of / ? # @ \\)"),
        ("fd00::1", Https, "an IPv6 host must be written in [brackets], e.g. [fd00::1]:8443"),
        ("zz::xyz", Ssh, "host is not a valid hostname or IP address"),
        ("x.com:22", Ssh, "host must be a bare hostname or IP with no port — set the port in the port field"),
        ("[::1]:22", Ssh, "host must be a bare hostname or IP with no port — set the port in the port field"),
        (":8080", Https, "host is missing a hostname before the port"),
        ("x.com:0", Https, "port must be a number between 1 and 65535 with no leading zero"),
        ("x.com:080", Https, "port must be a number between 1 and 65535 with no leading zero"),
        ("x.com:65536", Https, "port must be a number between 1 and 65535 with no leading zero"),
        ("x.com:443", Https, "drop ':443' — requests use https, whose default port is 443"),
        ("x.com:80", Http, "drop ':80' — plain http's default port is 80"),
        ("x.com:abc", Https, "port must be a number between 1 and 65535 with no leading zero"),
    ];
    for (host, kind, want) in cases {
        assert_eq!(check(host, kind), Err(want), "{host:?} as {kind:?}");
    }
}

#[test]
fn a_host_that_the_url_parser_would_rewrite_is_refused_as_non_canonical() {
    let canonical = "use the canonical host form (lowercase ASCII, compressed IPv6, dotted-decimal IPv4)";
    for host in ["0x7f.1", "[fd00:0:0:0:0:0:0:1]", "[1.2.3.4]", "1.2.3"] {
        assert_eq!(check(host, Https), Err(canonical), "{host}");
    }
    assert_eq!(check("bücher.example", Https), Err("host must be ASCII — write an internationalised name in its punycode (xn--) form"));
    assert_eq!(check("a%41.example", Https), Err("host must not contain percent-escapes"));
    assert_eq!(check("xn--bcher-kva.example", Https), Ok(()));
}

#[test]
fn the_plain_http_form_adds_the_lan_rules_and_the_https_form_does_not() {
    assert!(check("8.8.8.8", Http).unwrap_err().starts_with("plain http is only allowed"));
    assert_eq!(check("8.8.8.8", Https), Ok(()));
    assert_eq!(check("127.0.0.1:4317", Http), Err("refused: the host points at this daemon's own port"));
    assert_eq!(check("127.0.0.1:4317", Https), Ok(()));
}

#[test]
fn an_xn_label_that_decodes_to_ascii_is_refused_where_node_22_accepts_it_a_named_deviation() {
    let canonical = "use the canonical host form (lowercase ASCII, compressed IPv6, dotted-decimal IPv4)";
    for host in ["xn--abc-.example", "xn--ss-.example"] {
        assert_eq!(check(host, Https), Err(canonical), "{host}");
        assert_eq!(check(host, Http), Err(canonical), "{host}");
    }
    assert_eq!(check("xn--bcher-kva.example", Https), Ok(()), "a label that decodes to non-ASCII is still fine");
}

#[test]
fn a_missing_or_over_long_host_is_the_length_refusal_and_length_counts_utf16_units() {
    assert_eq!(validate_connection_host(None, Https, &[]), Err("host must be a non-empty string of at most 300 characters"));
    assert_eq!(check(&"a".repeat(301), Https), Err("host must be a non-empty string of at most 300 characters"));
    assert!(!is_non_blank(Some(&"\u{1f600}".repeat(151)), HOST_MAX), "an emoji is two units");
    assert!(is_non_blank(Some(&"\u{1f600}".repeat(150)), HOST_MAX));
    assert!(!is_non_blank(Some("\u{feff} "), 5), "the byte order mark trims as whitespace");
}
