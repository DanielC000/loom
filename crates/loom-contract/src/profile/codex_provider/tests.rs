use super::*;

fn custom(url: &str) -> CodexProvider {
    CodexProvider { id: "acme".into(), base_url: Some(url.into()), connection_id: Some("c1".into()) }
}

fn bare(id: &str) -> CodexProvider {
    CodexProvider { id: id.into(), base_url: None, connection_id: None }
}

fn conn(host: &str, scheme: &str) -> ConnectionFacts {
    ConnectionFacts { host: host.into(), auth_scheme: scheme.into() }
}

#[test]
fn the_id_must_match_the_provider_id_pattern() {
    let want = r#"codexProvider.id must match /^[a-z][a-z0-9_-]{0,31}$/ (lowercase letters, digits, "_" or "-")"#;
    let (long, longest) = ("a".repeat(33), "a".repeat(32));
    for id in ["", "A", "1a", "-a", "a b", "a.b", long.as_str(), "é"] {
        assert_eq!(codex_provider_shape_error(&bare(id)).as_deref(), Some(want), "{id:?}");
    }
    for id in ["a", "a_b-c9", longest.as_str()] {
        let provider = CodexProvider { id: id.into(), ..custom("https://api.acme.test/v1") };
        assert_eq!(codex_provider_shape_error(&provider), None, "{id}");
    }
}

#[test]
fn a_builtin_provider_takes_nothing_and_a_present_empty_value_still_counts() {
    assert_eq!(codex_provider_shape_error(&bare("ollama")), None);
    assert_eq!(codex_provider_shape_error(&bare("lmstudio")), None);
    let want = "codexProvider \"ollama\" is a codex built-in local provider: it takes no baseUrl and no connectionId";
    let with_url = CodexProvider { base_url: Some(String::new()), ..bare("ollama") };
    let with_conn = CodexProvider { connection_id: Some("c".into()), ..bare("ollama") };
    assert_eq!(codex_provider_shape_error(&with_url).as_deref(), Some(want));
    assert_eq!(codex_provider_shape_error(&with_conn).as_deref(), Some(want));
}

#[test]
fn openai_is_reserved_and_a_custom_provider_needs_both_fields() {
    assert_eq!(
        codex_provider_shape_error(&bare("openai")).as_deref(),
        Some("codexProvider.id \"openai\" is a reserved codex provider id and cannot be overridden — pick another id")
    );
    let need = "a custom codexProvider needs both baseUrl and connectionId (the stored Connection holding the API key)";
    assert_eq!(codex_provider_shape_error(&bare("acme")).as_deref(), Some(need));
    assert_eq!(codex_provider_shape_error(&CodexProvider { connection_id: None, ..custom("https://h.test") }).as_deref(), Some(need));
    assert_eq!(codex_provider_shape_error(&CodexProvider { base_url: None, ..custom("https://h.test") }).as_deref(), Some(need));
    assert_eq!(codex_provider_shape_error(&custom("")).as_deref(), Some(need), "an empty URL is falsy");
}

#[test]
fn the_url_rules_run_in_order() {
    let long = format!("https://h.test/{}", "a".repeat(512));
    let cases: [(&str, &str); 9] = [
        (&long, "codexProvider.baseUrl must be at most 512 characters"),
        ("https://h.test/%41", "codexProvider.baseUrl must not contain '%' or '^'"),
        ("https://h.test/a^b", "codexProvider.baseUrl must not contain '%' or '^'"),
        ("https://h.test/a b", "codexProvider.baseUrl must not contain whitespace, control characters, quotes or backslashes"),
        ("https://h.test/\"", "codexProvider.baseUrl must not contain whitespace, control characters, quotes or backslashes"),
        ("not a url", "codexProvider.baseUrl must not contain whitespace, control characters, quotes or backslashes"),
        ("/relative", "codexProvider.baseUrl is not a valid absolute URL"),
        ("https://user:pw@h.test/", "codexProvider.baseUrl must not embed credentials (user:pass@) — the key lives in the Connection"),
        ("https://h.test/?q=1", "codexProvider.baseUrl must not carry a query string or fragment"),
    ];
    for (url, want) in cases {
        let got = codex_provider_url_error(url).unwrap_or_default();
        assert!(got.starts_with(want), "{url}: {got}");
    }
    assert_eq!(
        codex_provider_url_error("https://h.test/#frag").as_deref(),
        Some("codexProvider.baseUrl must not carry a query string or fragment")
    );
    assert_eq!(
        codex_provider_url_error("https://user@h.test/").as_deref(),
        Some("codexProvider.baseUrl must not embed credentials (user:pass@) — the key lives in the Connection")
    );
}

#[test]
fn a_bare_question_mark_or_hash_is_not_a_query_or_fragment() {
    assert_eq!(codex_provider_url_error("https://h.test/?"), None);
    assert_eq!(codex_provider_url_error("https://h.test/#"), None);
}

#[test]
fn plain_http_is_allowed_only_to_a_loopback_host() {
    let https_only = "codexProvider.baseUrl must be https:// (plain http:// is allowed only to a loopback host)";
    assert_eq!(codex_provider_url_error("https://api.acme.test/v1"), None);
    for ok in ["http://localhost:11434/v1", "http://127.0.0.1/v1", "http://[::1]:8080/v1"] {
        assert_eq!(codex_provider_url_error(ok), None, "{ok}");
    }
    for bad in ["http://api.acme.test/v1", "http://127.0.0.2/v1", "ftp://h.test/", "ws://localhost/"] {
        assert_eq!(codex_provider_url_error(bad).as_deref(), Some(https_only), "{bad}");
    }
}

#[test]
fn the_endpoint_hostname_is_lowercased_dot_stripped_and_ignores_the_port() {
    assert_eq!(endpoint_hostname("API.Acme.TEST").as_deref(), Some("api.acme.test"));
    assert_eq!(endpoint_hostname("  api.acme.test:8443  ").as_deref(), Some("api.acme.test"));
    assert_eq!(endpoint_hostname("https://api.acme.test./v1").as_deref(), Some("api.acme.test"));
    assert_eq!(endpoint_hostname("HTTP://[::1]:80/x").as_deref(), Some("[::1]"));
    assert_eq!(endpoint_hostname("   "), None);
    assert_eq!(endpoint_hostname("http://"), None);
}

#[test]
fn the_binding_names_a_connection_only_when_both_fields_are_set() {
    assert_eq!(codex_provider_binding_connection(&custom("https://h.test")), Some("c1"));
    assert_eq!(codex_provider_binding_connection(&bare("ollama")), None);
    assert_eq!(codex_provider_binding_connection(&CodexProvider { base_url: None, ..custom("x") }), None);
    assert_eq!(codex_provider_binding_error(&bare("ollama"), None), None, "nothing to bind");
}

#[test]
fn the_binding_refuses_a_missing_wrong_scheme_or_other_host_connection() {
    let p = custom("https://api.acme.test/v1");
    assert_eq!(codex_provider_binding_error(&p, None).as_deref(), Some("codexProvider.connectionId \"c1\" names no stored Connection"));
    for scheme in ["oauth2", "ssh"] {
        assert_eq!(
            codex_provider_binding_error(&p, Some(&conn("api.acme.test", scheme))),
            Some(format!("codexProvider.connectionId must name an api-key or bearer Connection (this one is \"{scheme}\")"))
        );
    }
    assert_eq!(
        codex_provider_binding_error(&p, Some(&conn("other.test", "api-key"))).as_deref(),
        Some("codexProvider.baseUrl host (api.acme.test) must equal the Connection's host (other.test) — the key may only be sent to the host it was stored for")
    );
    assert_eq!(
        codex_provider_binding_error(&p, Some(&conn("", "bearer"))).as_deref(),
        Some("codexProvider.baseUrl host (api.acme.test) must equal the Connection's host (unparseable) — the key may only be sent to the host it was stored for")
    );
}

#[test]
fn the_binding_accepts_the_same_host_in_any_spelling() {
    let p = custom("https://API.acme.test:8443/v1");
    for host in ["api.acme.test", "https://api.acme.test/other", "Api.Acme.Test.", "api.acme.test:1"] {
        assert_eq!(codex_provider_binding_error(&p, Some(&conn(host, "api-key"))), None, "{host}");
    }
    assert_eq!(codex_provider_binding_error(&p, Some(&conn("api.acme.test", "bearer"))), None);
}
