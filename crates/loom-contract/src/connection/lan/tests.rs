use super::*;

#[test]
fn addresses_are_classified_numerically_and_a_mapped_v6_is_its_embedded_v4() {
    use AddressClass::*;
    let cases = [
        ("10.1.2.3", Private),
        ("172.16.0.1", Private),
        ("172.31.255.255", Private),
        ("172.32.0.1", Other),
        ("172.15.0.1", Other),
        ("192.168.1.1", Private),
        ("192.169.1.1", Other),
        ("127.0.0.1", Loopback),
        ("169.254.169.254", LinkLocal),
        ("8.8.8.8", Other),
        ("010.0.0.1", Other),
        ("::1", Loopback),
        ("[::1]", Loopback),
        ("::ffff:127.0.0.1", Loopback),
        ("::ffff:8.8.8.8", Other),
        ("::ffff:10.0.0.1", Private),
        ("fd00::1", Private),
        ("fc00::1", Private),
        ("fe80::1", LinkLocal),
        ("fe80::1%eth0", LinkLocal),
        ("2001:db8::1", Other),
        ("not-an-ip", Other),
    ];
    for (address, want) in cases {
        assert_eq!(classify_address(address), want, "{address}");
    }
}

#[test]
fn a_plain_http_host_is_refused_for_a_public_ip_or_the_daemons_own_port_only() {
    let reserved = [4317, 9000];
    assert_eq!(validate_plain_http_host("192.168.1.5:8080", &reserved), Ok(()));
    assert_eq!(validate_plain_http_host("nas.local", &reserved), Ok(()), "a name is judged when it resolves, at request time");
    assert_eq!(validate_plain_http_host("[fd00::1]:8443", &reserved), Ok(()));
    assert!(validate_plain_http_host("8.8.8.8", &reserved).unwrap_err().starts_with("plain http is only allowed"));
    assert!(validate_plain_http_host("[2001:db8::1]", &reserved).is_err());
    for own in ["127.0.0.1:4317", "localhost:9000", "[::1]:4317"] {
        assert_eq!(validate_plain_http_host(own, &reserved), Err(DAEMON_SELF_TARGET_REFUSED), "{own}");
    }
    assert_eq!(validate_plain_http_host("127.0.0.1:4318", &reserved), Ok(()));
    assert_eq!(validate_plain_http_host("192.168.1.5:4317", &reserved), Ok(()), "only a loopback target hairpins into the daemon");
    assert_eq!(validate_plain_http_host("127.0.0.1", &[80]), Err(DAEMON_SELF_TARGET_REFUSED), "no port means 80");
}

#[test]
fn a_host_the_url_parser_refuses_is_not_valid_for_plain_http() {
    assert_eq!(validate_plain_http_host("[1.2.3.4]", &[]), Err("host is not valid for plain http"));
}
