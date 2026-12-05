//! The two secret masks applied to project config wherever it leaves the daemon or is archived, and the echo checks that stop a
//! masked read from being written back. The history write path, the boot purge of older rows and the project-read redaction all use
//! these, so a legacy row, a new row and a response converge on exactly one shape.
//!
//! The live project response masks `sessionEnv` only: the Settings UI must read the real `alertWebhook.url` to let a human edit it
//! (TS decision eccd874c). `redact_alert_webhook_in_config` is for the surfaces that echo config to an agent and for history.

use loom_contract::config::schema::js_key_order;
use loom_contract::number::{js_length, js_trim};
use serde_json::{Map, Value};

const SESSION_ENV_MASK: char = '•';
const WEBHOOK_MASK_HOST: &str = "***";

/// `String(value ?? "")` for a JSON value, as JavaScript prints it.
fn js_string(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Array(items) => items.iter().map(js_string).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
        Value::Number(n) => match n.as_f64() {
            Some(f) if f.fract() == 0.0 && f.abs() < 1e21 => format!("{}", f as i128),
            _ => n.to_string(),
        },
        other => other.to_string(),
    }
}

fn filler(value: &Value) -> Value {
    Value::String(SESSION_ENV_MASK.to_string().repeat(js_length(&js_string(value))))
}

/// Same-length bullet filler (length in UTF-16 units, as JavaScript counts), so a truncated paste stays visible. Total like TS
/// `maskSessionEnvRecord`: it masks whatever `Object.entries` would list (a string's characters, an array's items), and returns `None`
/// for a falsy value or one with no entries, which the caller leaves as it is.
pub fn mask_session_env(value: &Value) -> Option<Map<String, Value>> {
    let masked: Map<String, Value> = match value {
        Value::Object(env) => js_key_order(env.keys()).into_iter().map(|k| (k.clone(), filler(&env[k.as_str()]))).collect(),
        Value::Array(items) => items.iter().enumerate().map(|(i, v)| (i.to_string(), filler(v))).collect(),
        Value::String(s) => (0..s.encode_utf16().count()).map(|i| (i.to_string(), Value::String(SESSION_ENV_MASK.into()))).collect(),
        _ => Map::new(),
    };
    (!masked.is_empty()).then_some(masked)
}

/// The config with every `sessionEnv` value masked, every other key untouched. An absent or empty `sessionEnv` is left as it is, so a
/// stored `{}` round-trips as `{}`. Masking an already masked value gives the same value.
pub fn redact_session_env_in_config(config: &Value) -> Value {
    let mut out = config.clone();
    if let Some(masked) = config.get("sessionEnv").and_then(mask_session_env) {
        if let Some(map) = out.as_object_mut() {
            map.insert("sessionEnv".into(), Value::Object(masked));
        }
    }
    out
}

/// Is `value` the mask's own filler for what is stored under this key: every character the mask character and the length equal to the
/// stored value's. A new key, a different length, or a real rotation passes.
pub fn is_masked_session_env_echo(value: &str, prior: Option<&str>) -> bool {
    !value.is_empty() && prior.is_some_and(|p| js_length(p) == js_length(value)) && value.chars().all(|c| c == SESSION_ENV_MASK)
}

/// `<scheme>//***` for a URL the WHATWG parser accepts (what `new URL` does), `***` otherwise.
pub fn mask_alert_webhook_url(url: &str) -> String {
    match url::Url::parse(url) {
        Ok(parsed) => format!("{}://{WEBHOOK_MASK_HOST}", parsed.scheme()),
        Err(_) => WEBHOOK_MASK_HOST.into(),
    }
}

/// The masked form of a webhook `url` leaf, or `None` for a value that carries no secret (unset, empty, falsy).
pub fn masked_webhook_url_value(url: Option<&Value>) -> Option<String> {
    match url {
        None | Some(Value::Null | Value::Bool(false)) => None,
        Some(Value::String(s)) if s.is_empty() => None,
        Some(Value::String(s)) => Some(mask_alert_webhook_url(s)),
        Some(other) if other.as_f64() == Some(0.0) => None,
        Some(_) => Some(WEBHOOK_MASK_HOST.into()),
    }
}

/// The config with `orchestration.alertWebhook.url` masked, the sibling `events` and every other key untouched.
pub fn redact_alert_webhook_in_config(config: &Value) -> Value {
    let mut out = config.clone();
    let webhook = out.get_mut("orchestration").and_then(|o| o.get_mut("alertWebhook")).and_then(Value::as_object_mut);
    if let Some(webhook) = webhook {
        if let Some(masked) = masked_webhook_url_value(webhook.get("url")) {
            webhook.insert("url".into(), Value::String(masked));
        }
    }
    out
}

/// JS `u.host`: the hostname plus a non-default port.
fn parsed_host_with_port(parsed: &url::Url) -> String {
    let host = parsed.host_str().unwrap_or_default();
    parsed.port().map_or_else(|| host.to_owned(), |p| format!("{host}:{p}"))
}

/// Is `url` a masked placeholder echoed back as a write. An unchanged value is never flagged; past that the mask is matched by shape
/// (host `***`, or path `/***` with trailing slashes ignored), not by exact text, so a case or trailing-slash variant is caught and a
/// rotation to the placeholder's own text cannot lock the field.
pub fn is_masked_alert_webhook_url_echo(url: &str, prior: Option<&str>) -> bool {
    if prior.is_none_or(|p| p == url) {
        return false;
    }
    match url::Url::parse(url) {
        Ok(parsed) => parsed_host_with_port(&parsed) == WEBHOOK_MASK_HOST || parsed.path().trim_end_matches('/') == "/***",
        Err(_) => js_trim(url) == WEBHOOK_MASK_HOST,
    }
}

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}

/// A masked read echoed back in `next` would overwrite the real secret in `before` with filler; the reason to refuse it, naming the keys.
pub fn masked_echo_error(next: &Value, before: &Value) -> Option<String> {
    let prior = before.get("sessionEnv").and_then(Value::as_object);
    let echoed: Vec<&str> = next
        .get("sessionEnv")
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
        .filter(|(key, value)| is_masked_session_env_echo(&js_string(value), prior.and_then(|p| p.get(*key)).map(js_string).as_deref()))
        .map(|(key, _)| key.as_str())
        .collect();
    if !echoed.is_empty() {
        return Some(format!(
            "sessionEnv write rejected: {} look like a masked read-response echoed back (all filler characters, same length as the stored value) rather than a real value — re-read the ACTUAL secret before writing it, or leave the key out of the payload to keep it unchanged",
            echoed.join(", ")
        ));
    }
    let url = next.pointer("/orchestration/alertWebhook/url").map(text).filter(|u| !u.is_empty())?;
    let prior_url = before.pointer("/orchestration/alertWebhook/url").map(text);
    is_masked_alert_webhook_url_echo(url, prior_url).then(|| {
        "orchestration.alertWebhook.url write rejected: looks like a masked read-response echoed back (matches the masked-placeholder shape for the stored value) rather than a real URL — re-read the ACTUAL URL before writing it, or leave alertWebhook out of the payload to keep it unchanged".to_owned()
    })
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn session_env_values_are_masked_to_their_own_length_and_the_rest_is_untouched() {
        let cfg = json!({"docLint": true, "sessionEnv": {"A": "secret", "B": "é€", "C": 12345}});
        let out = redact_session_env_in_config(&cfg);
        assert_eq!(out["sessionEnv"], json!({"A": "••••••", "B": "••", "C": "•••••"}));
        assert_eq!(out["docLint"], json!(true));
        assert_eq!(redact_session_env_in_config(&out), out, "masking is idempotent");
        for same in [json!({}), json!({"sessionEnv": {}}), json!({"sessionEnv": null})] {
            assert_eq!(redact_session_env_in_config(&same), same);
        }
    }

    #[test]
    fn masking_is_total_over_any_session_env_shape() {
        let masked = |v: Value| redact_session_env_in_config(&json!({ "sessionEnv": v }))["sessionEnv"].clone();
        assert_eq!(masked(json!("SECRET")), json!({"0": "•", "1": "•", "2": "•", "3": "•", "4": "•", "5": "•"}));
        assert_eq!(masked(json!(["TOK=abc"])), json!({"0": "•••••••"}));
        assert_eq!(
            masked(json!({"A": null, "B": [1, null, 2], "C": {"x": 1}, "D": true, "E": 1.0})),
            json!({"A": "", "B": "••••", "C": "•".repeat(15), "D": "••••", "E": "•"})
        );
        for same in [json!(5), json!(true), json!(""), json!([]), json!(0)] {
            assert_eq!(masked(same.clone()), same);
        }
        // serde_json's own float text is already JS-shaped at and above 1e21; this pins that.
        assert_eq!(js_string(&json!(1e21)), "1e+21");
        assert_eq!(js_string(&json!(-1.5e300)), "-1.5e+300");
        assert_eq!(js_string(&json!(1e20)), "100000000000000000000");
        let ordered = masked(json!({"b": "x", "1": "yy"}));
        assert_eq!(serde_json::to_string(&ordered).unwrap(), r#"{"1":"••","b":"•"}"#);
    }

    #[test]
    fn a_masked_session_env_echo_is_all_filler_of_the_stored_length() {
        assert!(is_masked_session_env_echo("••••", Some("abcd")));
        assert!(!is_masked_session_env_echo("•••", Some("abcd")), "a different length is a real value");
        assert!(!is_masked_session_env_echo("••••", None), "a new key has nothing to be an echo of");
        assert!(!is_masked_session_env_echo("•••x", Some("abcd")));
        assert!(!is_masked_session_env_echo("", Some("")));
    }

    #[test]
    fn the_webhook_url_keeps_only_its_scheme() {
        let cfg =
            json!({"orchestration": {"alertWebhook": {"url": "https://tok.hooks.example/x?y=1", "events": ["a"]}, "gateCommand": "g"}});
        let out = redact_alert_webhook_in_config(&cfg);
        assert_eq!(out["orchestration"]["alertWebhook"], json!({"url": "https://***", "events": ["a"]}));
        assert_eq!(out["orchestration"]["gateCommand"], json!("g"));
        assert_eq!(redact_alert_webhook_in_config(&out), out);
        assert_eq!(mask_alert_webhook_url("not a url"), "***");
        let none = json!({"orchestration": {"alertWebhook": {"events": []}}});
        assert_eq!(redact_alert_webhook_in_config(&none), none);
    }

    #[test]
    fn a_masked_webhook_echo_is_matched_by_shape_and_never_for_an_unchanged_value() {
        let prior = Some("https://tok.example/hook");
        for echo in ["https://***", "https://***/", "HTTPS://***", "https://x.example/***", "https://x.example/***//", "***", " *** "] {
            assert!(is_masked_alert_webhook_url_echo(echo, prior), "{echo}");
        }
        for real in ["https://other.example/hook", "https://x.example/a***", "https://***:8443"] {
            assert!(!is_masked_alert_webhook_url_echo(real, prior), "{real}");
        }
        assert!(!is_masked_alert_webhook_url_echo("https://***", None));
        assert!(!is_masked_alert_webhook_url_echo("https://***", Some("https://***")), "an unchanged value is never a clobber");
    }
}
