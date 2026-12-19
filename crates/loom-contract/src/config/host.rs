//! Host, origin and path rules the config validators apply (TS `trust-tier.ts` canonical host forms, `paths.ts` `expandTilde`, Node's
//! `path.isAbsolute`, `isClaudeConfigDirEnvKey`). Pure: the user home comes in as an argument.

use std::net::{Ipv4Addr, Ipv6Addr};
use std::str::FromStr;

use url::Url;

use crate::number::{is_js_space, js_length};

/// The sibling directory `<dirname(home)>/<basename(home)><suffix>`; worktrees and project work dirs live beside the
/// home, never inside it, and a trailing separator on `home` does not change that.
pub fn sibling_of(home: &std::path::Path, suffix: &str) -> std::path::PathBuf {
    let base = home.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    home.parent().unwrap_or(std::path::Path::new("")).join(format!("{base}{suffix}"))
}

/// Node's `net.isIP`: 4, 6, or 0.
pub fn net_is_ip(s: &str) -> u8 {
    if Ipv4Addr::from_str(s).is_ok() {
        return 4;
    }
    let (addr, zone) = s.split_once('%').map_or((s, None), |(a, z)| (a, Some(z)));
    if zone.is_none_or(|z| !z.is_empty()) && Ipv6Addr::from_str(addr).is_ok() {
        6
    } else {
        0
    }
}

fn hostname_label_ok(label: &str) -> bool {
    (1..=63).contains(&label.len())
        && label.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        && !label.starts_with('-')
        && !label.ends_with('-')
}

/// An IPv4/IPv6 literal or a plain hostname (letters, digits, hyphens; labels of 1 to 63 characters).
pub fn is_valid_bind_host_shape(h: &str) -> bool {
    js_length(h) <= 253 && (net_is_ip(h) != 0 || h.split('.').all(hostname_label_ok))
}

fn strip_brackets(h: &str) -> &str {
    h.strip_prefix('[').and_then(|r| r.strip_suffix(']')).unwrap_or(h)
}

/// The host as the WHATWG URL parser prints it (IPv6 compressed, lower-case), or `None` when it cannot be read unambiguously, notably
/// a name the URL parser reinterprets as an IPv4 address (`0x7f.0.0.1`, `2130706433`, `192.168.001.050`).
pub fn canonical_host(host: &str) -> Option<String> {
    let h = strip_brackets(crate::number::js_trim(host));
    if h.is_empty() {
        return None;
    }
    let kind = net_is_ip(h);
    let url = Url::parse(&if kind == 6 { format!("http://[{h}]") } else { format!("http://{h}") }).ok()?;
    let parsed = strip_brackets(url.host_str()?).to_lowercase();
    (kind != 0 || net_is_ip(&parsed) == 0).then_some(parsed)
}

fn is_hex_run(s: &str, len: std::ops::RangeInclusive<usize>) -> bool {
    len.contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// `7f` followed by two hex digits, then `:` and one to four hex digits: an IPv4-mapped or -compatible 127.x address's tail.
fn is_loopback_tail(tail: &str) -> bool {
    tail.split_once(':')
        .is_some_and(|(hi, lo)| hi.len() == 4 && hi.starts_with("7f") && is_hex_run(&hi[2..], 2..=2) && is_hex_run(lo, 1..=4))
}

/// A host that may never appear in `remoteAccess.allowedHosts`: not unambiguously canonical, an all-interfaces literal, or any
/// loopback spelling. Decided on the canonical form.
pub fn is_forbidden_allowed_host(host: &str) -> bool {
    let Some(c) = canonical_host(host) else { return true };
    if c == "localhost" || c.ends_with(".localhost") || matches!(c.as_str(), "0.0.0.0" | "::" | "::1") {
        return true;
    }
    if c.starts_with("127.") || c.starts_with("0.") {
        return true;
    }
    c.strip_prefix("::ffff:").is_some_and(|t| t == "0:0" || is_loopback_tail(t)) || c.strip_prefix("::").is_some_and(is_loopback_tail)
}

/// Loopback hostnames a human may set `remoteAccess.bindHost` to (meaning: not actually remote). TS `trust-tier.ts` `isLoopbackBindHost`.
pub fn is_loopback_bind_host(host: &str) -> bool {
    matches!(host, "127.0.0.1" | "::1" | "localhost")
}

pub fn is_tailnet_host(host: &str) -> bool {
    host.to_lowercase().ends_with(".ts.net")
}

fn trusted_origin_label_ok(label: &str) -> bool {
    let b = label.as_bytes();
    let alnum = |c: u8| c.is_ascii_lowercase() || c.is_ascii_digit();
    !b.is_empty()
        && b.iter().all(|c| alnum(*c) || *c == b'-')
        && b.first().is_some_and(|c| alnum(*c))
        && b.last().is_some_and(|c| alnum(*c))
}

/// The canonical form of a `remoteAccess.trustedProxyOrigins` entry: exactly `scheme://host[:port]` (no path, query, userinfo,
/// wildcard or trailing dot), https unless the host is a `.ts.net` name, and a host that is not loopback or ambiguous.
pub fn canonical_trusted_proxy_origin(raw: &str) -> Option<String> {
    if raw != crate::number::js_trim(raw) || raw.contains('*') {
        return None;
    }
    let lower = raw.to_ascii_lowercase();
    let rest = lower.strip_prefix("https://").or_else(|| lower.strip_prefix("http://"))?;
    if rest.is_empty() || rest.chars().any(|c| matches!(c, '/' | '?' | '#' | '@') || is_js_space(c)) {
        return None;
    }
    let url = Url::parse(raw).ok()?;
    let host = strip_brackets(url.host_str()?);
    if host.is_empty() || host.ends_with('.') {
        return None;
    }
    if net_is_ip(host) == 0 && !host.split('.').all(trusted_origin_label_ok) {
        return None;
    }
    if is_forbidden_allowed_host(host) || (url.scheme() == "http" && !is_tailnet_host(host)) {
        return None;
    }
    Some(url.origin().ascii_serialization())
}

/// Node's `path.isAbsolute` for the host platform.
pub fn node_is_absolute(p: &str, windows: bool) -> bool {
    let b = p.as_bytes();
    let sep = |c: u8| c == b'/' || (windows && c == b'\\');
    if b.first().is_some_and(|c| sep(*c)) {
        return true;
    }
    windows && b.len() > 2 && b[0].is_ascii_alphabetic() && b[1] == b':' && sep(b[2])
}

/// `~` and `~/rest` (or `~\rest`) become the user home; another user's `~name/…` and anything else stay as typed.
pub fn expand_tilde(p: &str, home: &str, windows: bool) -> String {
    if p == "~" {
        return home.to_owned();
    }
    match p.strip_prefix("~/").or_else(|| p.strip_prefix("~\\")) {
        Some(rest) => join(home, rest, windows),
        None => p.to_owned(),
    }
}

/// Node's `path.join(home, rest)` (an empty part is skipped): normalised, `.` dropped, `..` resolved lexically and dropped at an
/// absolute root, a trailing separator kept. On Windows the drive or UNC root is kept apart from the rest. Parity with Node is claimed
/// for an ABSOLUTE `home` only (`os.homedir()` always is): a relative home with a trailing separator, or a drive-relative `c:` tail,
/// is not mirrored.
fn join(home: &str, rest: &str, windows: bool) -> String {
    let sep = if windows { '\\' } else { '/' };
    let is_sep = |c: char| c == '/' || (windows && c == '\\');
    let joined = match (home.is_empty(), rest.is_empty()) {
        (true, _) => rest.to_owned(),
        (false, true) => home.to_owned(),
        _ => format!("{home}{sep}{rest}"),
    };
    if joined.is_empty() {
        return ".".to_owned();
    }
    let (device, absolute, body) = split_root(&joined, windows);
    let mut segments: Vec<&str> = Vec::new();
    for seg in body.split(is_sep) {
        match seg {
            "" | "." => {}
            ".." if segments.last().is_some_and(|s| *s != "..") => {
                segments.pop();
            }
            ".." if absolute => {}
            _ => segments.push(seg),
        }
    }
    let mut tail = segments.join(&sep.to_string());
    let trailing = joined.ends_with(is_sep);
    if tail.is_empty() && !absolute {
        tail = if windows || !trailing { ".".to_owned() } else { "./".to_owned() };
    } else if !tail.is_empty() && trailing {
        tail.push(sep);
    }
    format!("{device}{}{tail}", if absolute { sep.to_string() } else { String::new() })
}

/// The root of a joined path: its device (a drive or UNC prefix, Windows only), whether it is absolute, and the rest.
fn split_root(path: &str, windows: bool) -> (String, bool, &str) {
    if !windows {
        return (String::new(), path.starts_with('/'), path.strip_prefix('/').unwrap_or(path));
    }
    let is_sep = |c: char| c == '/' || c == '\\';
    if let Some(unc) = path.strip_prefix(['/', '\\']).and_then(|p| p.strip_prefix(['/', '\\'])) {
        let mut parts = unc.splitn(3, is_sep);
        if let (Some(server), Some(share)) = (parts.next().filter(|s| !s.is_empty()), parts.next().filter(|s| !s.is_empty())) {
            return (format!("\\\\{server}\\{share}"), true, parts.next().unwrap_or(""));
        }
    }
    if let Some(rest) = path.strip_prefix(is_sep) {
        return (String::new(), true, rest);
    }
    let mut chars = path.chars();
    if let (Some(drive), Some(':')) = (chars.next().filter(char::is_ascii_alphabetic), chars.next()) {
        let after = &path[2..];
        return match after.strip_prefix(is_sep) {
            Some(rest) => (format!("{drive}:"), true, rest),
            None => (format!("{drive}:"), false, after),
        };
    }
    (String::new(), false, path)
}

/// Windows env var names are case-insensitive, POSIX ones are not.
pub fn is_claude_config_dir_env_key(key: &str, windows: bool) -> bool {
    if windows {
        key.to_uppercase() == "CLAUDE_CONFIG_DIR"
    } else {
        key == "CLAUDE_CONFIG_DIR"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ip_kinds_follow_node() {
        assert_eq!(net_is_ip("127.0.0.1"), 4);
        assert_eq!(net_is_ip("2001:db8::1"), 6);
        assert_eq!(net_is_ip("fe80::1%eth0"), 6);
        assert_eq!(net_is_ip("fe80::1%"), 0);
        assert_eq!(net_is_ip("0x7f.0.0.1"), 0);
    }

    #[test]
    fn canonical_host_reads_ambiguous_names_as_none() {
        assert_eq!(canonical_host(" [2001:DB8:0:0:0:0:0:1] ").as_deref(), Some("2001:db8::1"));
        assert_eq!(canonical_host("Example.COM").as_deref(), Some("example.com"));
        for ambiguous in ["0x7f.0.0.1", "2130706433", "192.168.001.050", "", "[]"] {
            assert_eq!(canonical_host(ambiguous), None, "{ambiguous}");
        }
    }

    #[test]
    fn forbidden_allowed_hosts_cover_every_loopback_spelling() {
        for h in [
            "localhost",
            "a.localhost",
            "127.0.0.1",
            "127.9.9.9",
            "0.0.0.0",
            "::",
            "::1",
            "0:0:0:0:0:0:0:1",
            "::ffff:7f00:1",
            "::7f00:1",
            "0x7f.0.0.1",
            "0.example",
        ] {
            assert!(is_forbidden_allowed_host(h), "{h}");
        }
        for h in ["ok.example", "10.0.0.5", "2001:db8::1", "::ffff:a00:1"] {
            assert!(!is_forbidden_allowed_host(h), "{h}");
        }
    }

    #[test]
    fn trusted_proxy_origins_are_canonical_exact_origins() {
        assert_eq!(canonical_trusted_proxy_origin("HTTPS://A.ts.net:443").as_deref(), Some("https://a.ts.net"));
        assert_eq!(canonical_trusted_proxy_origin("http://a.ts.net:8080").as_deref(), Some("http://a.ts.net:8080"));
        for bad in [
            "http://a.example",
            "https://x/y",
            "https://*.a",
            "https://localhost",
            " https://a.example",
            "https://a.example/",
            "https://u@a.example",
        ] {
            assert_eq!(canonical_trusted_proxy_origin(bad), None, "{bad}");
        }
    }

    #[test]
    fn bind_host_shapes() {
        for ok in ["0.0.0.0", "::", "example.com", "a-b.c", "2001:db8::1", "192.168.001.050"] {
            assert!(is_valid_bind_host_shape(ok), "{ok}");
        }
        for bad in ["-bad", "a..b", "bad-", "", "a b", "a_b"] {
            assert!(!is_valid_bind_host_shape(bad), "{bad}");
        }
    }

    #[test]
    fn absolute_paths_follow_the_host_platform() {
        assert!(node_is_absolute("/y", false) && node_is_absolute("/y", true));
        assert!(node_is_absolute("C:\\x", true) && node_is_absolute("C:/x", true) && !node_is_absolute("C:\\x", false));
        assert!(!node_is_absolute("C:x", true) && !node_is_absolute("rel", true) && !node_is_absolute("rel", false));
    }

    #[test]
    fn tilde_expands_only_for_the_current_user() {
        assert_eq!(expand_tilde("~", "/home/u", false), "/home/u");
        assert_eq!(expand_tilde("~/a/./b", "/home/u", false), "/home/u/a/b");
        assert_eq!(expand_tilde("~\\a\\..\\b", "C:\\Users\\u", true), "C:\\Users\\u\\b");
        assert_eq!(expand_tilde("~/../x", "/home/u/", false), "/home/x");
        assert_eq!(expand_tilde("~other/x", "/home/u", false), "~other/x");
    }

    #[test]
    fn tilde_join_matches_node_path_join() {
        assert_eq!(expand_tilde("~/a/", "/home/u", false), "/home/u/a/", "a trailing separator is kept");
        assert_eq!(expand_tilde("~/", "/home/u", false), "/home/u", "an empty part is skipped by path.join");
        assert_eq!(expand_tilde("~/..", "/home", false), "/");
        assert_eq!(expand_tilde("~/../..", "/home", false), "/", "an absolute root is never left");
        assert_eq!(expand_tilde("~/../../x", "/", false), "/x");
        assert_eq!(expand_tilde("~/a", "rel", false), "rel/a");
        assert_eq!(expand_tilde("~/..", "rel", false), ".");
        assert_eq!(expand_tilde("~/../..", "rel", false), "..");
        assert_eq!(expand_tilde("~\\a\\", "C:\\Users\\u", true), "C:\\Users\\u\\a\\");
        assert_eq!(expand_tilde("~\\..\\..\\..", "C:\\Users\\u", true), "C:\\");
        assert_eq!(expand_tilde("~/x", "\\\\srv\\share\\home", true), "\\\\srv\\share\\home\\x");
        assert_eq!(expand_tilde("~/..", "\\\\srv\\share\\home", true), "\\\\srv\\share\\");
        assert_eq!(expand_tilde("~/../..", "\\\\srv\\share\\home", true), "\\\\srv\\share\\");
        assert_eq!(expand_tilde("~/x", "C:", true), "C:\\x");
    }

    #[test]
    fn claude_config_dir_key_case_follows_the_platform() {
        assert!(is_claude_config_dir_env_key("claude_config_dir", true));
        assert!(!is_claude_config_dir_env_key("claude_config_dir", false));
        assert!(is_claude_config_dir_env_key("CLAUDE_CONFIG_DIR", false));
    }
}
