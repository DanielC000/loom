use super::*;

#[test]
fn a_header_name_is_trimmed_and_a_forbidden_one_is_refused_whatever_its_case() {
    assert_eq!(validate_api_key_header_name(Some("  X-Plex-Token ")), Ok("X-Plex-Token".to_owned()));
    for bad in [
        "Authorization",
        "COOKIE",
        "content-type",
        "Host",
        "origin",
        "Proxy-Authorization",
        "X-Forwarded-For",
        "Accept-Language",
        "If-Match",
    ] {
        assert!(validate_api_key_header_name(Some(bad)).unwrap_err().starts_with("apiKeyHeader may not be"), "{bad}");
    }
    assert_eq!(validate_api_key_header_name(Some("Accepted")), Ok("Accepted".to_owned()), "only the dash-terminated prefix is refused");
}

#[test]
fn the_refusals_come_in_the_reference_order_and_never_echo_the_name() {
    assert_eq!(validate_api_key_header_name(None), Err("apiKeyHeader, when given, must be a string"));
    assert_eq!(validate_api_key_header_name(Some("  ")), Err("apiKeyHeader must be a header name of 1 to 64 characters"));
    assert_eq!(validate_api_key_header_name(Some(&"a".repeat(65))), Err("apiKeyHeader must be a header name of 1 to 64 characters"));
    assert!(validate_api_key_header_name(Some(&"a".repeat(64))).is_ok());
    let shape = validate_api_key_header_name(Some("bad header")).unwrap_err();
    assert!(shape.starts_with("apiKeyHeader must be a valid HTTP header name"), "{shape}");
    assert!(!shape.contains("bad header"));
}
