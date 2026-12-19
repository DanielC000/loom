use serde_json::json;

use super::*;

fn input<'a>(scheme: &'a ConnectionAuthScheme, allow_plain_http: Option<&'a Value>, api_key_header: Option<&'a Value>) -> NewInput<'a> {
    NewInput { name: "  gh ", host: " api.github.com ", auth_scheme: scheme, secret: " tok\n", allow_plain_http, api_key_header }
}

#[test]
fn a_valid_create_is_stored_trimmed() {
    let fields = validate_new(&input(&ConnectionAuthScheme::Bearer, None, None), &[]).unwrap();
    assert_eq!(
        fields,
        NewFields {
            name: "gh".into(),
            host: "api.github.com".into(),
            secret: Secret::from("tok"),
            allow_plain_http: false,
            api_key_header: None
        }
    );
}

#[test]
fn a_new_create_never_prints_its_secret() {
    let fields = validate_new(&input(&ConnectionAuthScheme::Bearer, None, None), &[]).unwrap();
    assert!(!format!("{fields:?}").contains("tok"), "{fields:?}");
}

#[test]
fn the_refusals_come_in_the_reference_order() {
    let scheme = ConnectionAuthScheme::ApiKey;
    let bad_header = json!("Authorization");
    let not_bool = json!("yes");
    let mut all_bad = input(&scheme, Some(&not_bool), Some(&bad_header));
    all_bad.name = "  ";
    all_bad.host = "https://x";
    all_bad.secret = " ";
    assert_eq!(validate_new(&all_bad, &[]), Err("name must be a non-empty string of at most 200 characters"));
    all_bad.name = "n";
    assert!(validate_new(&all_bad, &[]).unwrap_err().starts_with("apiKeyHeader may not be"));
    let ok_header = json!("X-Token");
    all_bad.api_key_header = Some(&ok_header);
    assert_eq!(validate_new(&all_bad, &[]), Err("allowPlainHttp, when given, must be a boolean"));
    all_bad.allow_plain_http = None;
    assert!(validate_new(&all_bad, &[]).unwrap_err().starts_with("host must be host[:port], not a URL"));
    all_bad.host = "x.example";
    assert_eq!(validate_new(&all_bad, &[]), Err("secret must be a non-empty string of at most 8192 characters"));
    let long = "s".repeat(8193);
    all_bad.secret = &long;
    assert_eq!(validate_new(&all_bad, &[]), Err("secret must be a non-empty string of at most 8192 characters"));
}

#[test]
fn a_null_or_blank_header_is_none_a_non_string_one_is_refused_and_only_api_key_may_carry_one() {
    let api_key = ConnectionAuthScheme::ApiKey;
    for blank in [json!(null), json!("   ")] {
        assert_eq!(validate_new(&input(&api_key, None, Some(&blank)), &[]).unwrap().api_key_header, None);
    }
    for odd in [json!(5), json!(false), json!(["a"])] {
        assert_eq!(validate_new(&input(&api_key, None, Some(&odd)), &[]), Err("apiKeyHeader, when given, must be a string"));
    }
    let name = json!(" X-Plex-Token ");
    assert_eq!(validate_new(&input(&api_key, None, Some(&name)), &[]).unwrap().api_key_header.as_deref(), Some("X-Plex-Token"));
    assert_eq!(
        validate_new(&input(&ConnectionAuthScheme::Bearer, None, Some(&name)), &[]),
        Err("apiKeyHeader applies to an api-key connection only")
    );
}

#[test]
fn allow_plain_http_must_be_a_boolean_even_null_and_it_selects_the_host_form() {
    let scheme = ConnectionAuthScheme::Bearer;
    let null = json!(null);
    assert_eq!(validate_new(&input(&scheme, Some(&null), None), &[]), Err("allowPlainHttp, when given, must be a boolean"));
    let on = json!(true);
    let mut lan = input(&scheme, Some(&on), None);
    lan.host = "8.8.8.8";
    assert!(validate_new(&lan, &[]).unwrap_err().starts_with("plain http is only allowed"));
    lan.host = "192.168.1.5:8080";
    assert!(validate_new(&lan, &[]).unwrap().allow_plain_http);
    lan.host = "127.0.0.1:4317";
    assert_eq!(validate_new(&lan, &[4317]), Err("refused: the host points at this daemon's own port"));
}
