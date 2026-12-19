//! The save-time half of plain-http support for a connection the owner opted in (`allowPlainHttp`). TS: `connections/lanHttp.ts`.
//!
//! A public IP literal is refused at save so the owner hears it then, and so is a loopback target on one of the daemon's own ports (the
//! request would hairpin into the daemon). Address classification is numeric, never a string prefix. The request-time resolve-and-pin
//! half belongs to the authenticated-request tool, not here.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::str::FromStr;

use url::Url;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AddressClass {
    Private,
    Loopback,
    LinkLocal,
    Other,
}

pub const DAEMON_SELF_TARGET_REFUSED: &str = "refused: the host points at this daemon's own port";

fn classify_v4(a: Ipv4Addr) -> AddressClass {
    match a.octets() {
        [10, ..] | [192, 168, ..] => AddressClass::Private,
        [172, b, ..] if (16..=31).contains(&b) => AddressClass::Private,
        [127, ..] => AddressClass::Loopback,
        [169, 254, ..] => AddressClass::LinkLocal,
        _ => AddressClass::Other,
    }
}

/// One IP literal. Anything unparseable, or outside the named ranges, is `Other`; an IPv4-mapped IPv6 address is the embedded IPv4.
pub fn classify_address(address: &str) -> AddressClass {
    let bare = address.strip_prefix('[').and_then(|a| a.strip_suffix(']')).unwrap_or(address);
    if let Ok(v4) = Ipv4Addr::from_str(bare) {
        return classify_v4(v4);
    }
    let without_zone = bare.split('%').next().unwrap_or(bare);
    let Ok(v6) = Ipv6Addr::from_str(without_zone) else { return AddressClass::Other };
    let b = v6.octets();
    if b[..15].iter().all(|x| *x == 0) && b[15] == 1 {
        return AddressClass::Loopback;
    }
    if b[..10].iter().all(|x| *x == 0) && b[10] == 0xff && b[11] == 0xff {
        return classify_v4(Ipv4Addr::new(b[12], b[13], b[14], b[15]));
    }
    if b[0] & 0xfe == 0xfc {
        return AddressClass::Private;
    }
    if b[0] == 0xfe && b[1] & 0xc0 == 0x80 {
        return AddressClass::LinkLocal;
    }
    AddressClass::Other
}

/// The hostname of a validated `host[:port]` without IPv6 brackets, and its port (80 when absent).
pub fn split_host_port(host: &str) -> Option<(String, u16)> {
    let url = Url::parse(&format!("http://{host}")).ok()?;
    let name = url.host_str()?;
    let name = name.strip_prefix('[').and_then(|n| n.strip_suffix(']')).unwrap_or(name);
    Some((name.to_owned(), url.port().unwrap_or(80)))
}

/// The save-time check of a plain-http host: not the daemon itself, and an IP literal must be private, loopback or link-local.
pub fn validate_plain_http_host(host: &str, reserved_ports: &[u16]) -> Result<(), &'static str> {
    let Some((hostname, port)) = split_host_port(host) else { return Err("host is not valid for plain http") };
    let loopback = hostname == "localhost" || classify_address(&hostname) == AddressClass::Loopback;
    if loopback && reserved_ports.contains(&port) {
        return Err(DAEMON_SELF_TARGET_REFUSED);
    }
    if IpAddr::from_str(&hostname).is_ok() && classify_address(&hostname) == AddressClass::Other {
        return Err(
            "plain http is only allowed for a private LAN address (10.x, 172.16-31.x, 192.168.x, loopback, link-local or fc00::/7)",
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests;
