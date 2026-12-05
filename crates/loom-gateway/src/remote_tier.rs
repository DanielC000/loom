//! The remote trust tiers: what a caller on the remote or proxy listener may reach. A second table beside the loopback one in `tier.rs`: a route
//! is reachable remotely only when it is listed here. TS: gateway/trust-tier.ts `TIER_1_ROUTES` (42-181), `routeTier` (203).
//!
//! Tier 0 (everything not listed, fail closed) is refused to a remote caller, however it is tiered on loopback: the three config GETs are
//! `Tier::Public` there and Tier 0 here. Tier 1 needs a gateway token. The key is the EXACT method and the matched pattern, so a HEAD never
//! inherits its GET's tier (decision f7525818: only the two HEAD rows below are admitted; never fold HEAD into GET).
//! The webhook ingress (TS Tier 2, `POST /hooks/:endpointPath`) has no route here yet, so it stays Tier 0.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RemoteTier {
    Zero,
    One,
}

/// The complete Tier-1 allowlist. A route added to the gateway stays Tier 0 until someone lists it here.
const TIER_ONE: &[(&str, &str)] = &[
    // reads
    ("GET", "/api/projects"),
    ("GET", "/api/sessions"),
    ("GET", "/api/sessions/{id}/transcript"),
    ("GET", "/api/sessions/{id}/diff"),
    ("GET", "/api/projects/{id}/board"),
    ("GET", "/api/projects/{id}/tasks"),
    ("GET", "/api/tasks/{id}"),
    ("GET", "/api/tasks/{id}/policy"),
    ("GET", "/api/projects/{id}/card-policy-status"),
    ("GET", "/api/projects/{id}/agents"),
    ("GET", "/api/projects/{id}/memory"),
    ("GET", "/api/agents/{id}/sessions"),
    ("GET", "/api/sessions/{id}/queue"),
    ("GET", "/api/sessions/{id}/wakes"),
    ("GET", "/api/gates/active"),
    ("GET", "/api/gates/history"),
    ("GET", "/api/audit/session/{id}"),
    ("GET", "/api/audit/wave/{managerId}"),
    ("GET", "/api/audit/diff"),
    ("GET", "/api/usage/limits"),
    ("GET", "/api/usage/history"),
    ("GET", "/api/usage/sessions/history"),
    ("GET", "/api/projects/{id}/vault"),
    ("GET", "/api/projects/{id}/vault/file"),
    ("GET", "/api/projects/{id}/vault/raw"),
    ("HEAD", "/api/projects/{id}/vault/raw"),
    ("GET", "/api/questions"),
    ("GET", "/api/questions/{id}"),
    ("GET", "/api/questions/{id}/attachments/{attachmentId}"),
    ("HEAD", "/api/questions/{id}/attachments/{attachmentId}"),
    // answer and steer: first-person human actions on a running session
    ("POST", "/api/questions/{id}/answer"),
    ("POST", "/api/questions/{id}/dismiss"),
    ("POST", "/api/questions/{id}/clear-ssh-approval"),
    ("POST", "/api/questions/{id}/attachments/{attachmentId}/opened"),
    ("POST", "/api/sessions/{id}/input"),
    ("POST", "/api/sessions/{id}/end"),
    ("POST", "/api/sessions/{id}/stop"),
    ("POST", "/api/sessions/{id}/resume"),
    ("POST", "/api/sessions/{id}/rate-limit/clear"),
    // the three websockets
    ("GET", "/ws/term/{sessionId}"),
    ("GET", "/ws/companion/{sessionId}"),
    ("GET", "/ws/fleet"),
    // reads a remote read-only UI needs
    ("GET", "/api/version"),
    ("GET", "/api/update-status"),
    ("GET", "/api/web-bundle"),
    ("GET", "/api/orchestration/status"),
    ("GET", "/api/orchestration/events"),
    ("GET", "/api/schedules/history"),
    ("GET", "/api/projects/{id}/git/log"),
    ("GET", "/api/projects/{id}/git/branches"),
    ("GET", "/api/projects/{id}/mainline-trust"),
    ("GET", "/api/projects/{id}/git/reference-repos/{index}/log"),
    ("GET", "/api/projects/{id}/git/repos/{index}/log"),
    ("GET", "/api/profiles"),
    ("GET", "/api/profiles/{id}"),
    ("GET", "/api/skills"),
    ("GET", "/api/skills/{name}"),
    ("GET", "/api/archived-sessions"),
    ("GET", "/api/archived-sessions/{id}"),
    ("GET", "/api/projects/{id}/archive"),
    ("GET", "/api/projects/archived"),
    // companion reads
    ("GET", "/api/companion/{sessionId}/grants"),
    ("GET", "/api/companion/allowed-senders"),
    ("GET", "/api/companion/bindings"),
    ("GET", "/api/companion/config"),
    ("GET", "/api/companion/config/{sessionId}"),
    ("GET", "/api/companion/conversations/{sessionId}"),
    ("GET", "/api/companion/conversations/{sessionId}/{seq}"),
    ("GET", "/api/companion/home"),
    ("GET", "/api/companion/{sessionId}/lead-mode"),
    ("GET", "/api/companion/memory/{sessionId}"),
    ("GET", "/api/companion/memory/{sessionId}/{name}"),
    ("GET", "/api/companion/messages/{sessionId}"),
    ("GET", "/api/companion/prompt/{sessionId}"),
    ("GET", "/api/companion/reminders/{sessionId}"),
    ("GET", "/api/companion/restricted-tools/{sessionId}"),
    ("GET", "/api/companion/skills/{sessionId}"),
    ("GET", "/api/companion/status"),
    ("GET", "/api/companion/status/{sessionId}"),
    ("GET", "/api/companion/skills/{sessionId}/{name}"),
    ("GET", "/api/companion/voice-prefs/{sessionId}"),
];

/// `method` is the request's method; `pattern` the matched route pattern, never the request path.
pub fn remote_tier(method: &str, pattern: &str) -> RemoteTier {
    if TIER_ONE.iter().any(|(m, p)| m.eq_ignore_ascii_case(method) && *p == pattern) {
        RemoteTier::One
    } else {
        RemoteTier::Zero
    }
}

/// The three routes whose upgrade cannot carry an `Authorization` header from a browser, so they also take the token by subprotocol or `?token=`.
pub fn is_ws_route(pattern: &str) -> bool {
    matches!(pattern, "/ws/term/{sessionId}" | "/ws/companion/{sessionId}" | "/ws/fleet")
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use loom_authz::Tier;

    use super::*;
    use crate::fixture::fixture;
    use crate::tier::{Gateway, Verb};

    fn method(verb: Verb) -> &'static str {
        match verb {
            Verb::Get | Verb::Any => "GET",
            Verb::Head => "HEAD",
            Verb::Post => "POST",
            Verb::Put => "PUT",
            Verb::Patch => "PATCH",
            Verb::Delete => "DELETE",
        }
    }

    /// The Tier-1 rows whose route the gateway registers today. Moving a row here from `UNPORTED` is the review point when a route lands.
    const PORTED: &[(&str, &str)] = &[
        ("GET", "/api/version"),
        ("GET", "/api/web-bundle"),
        ("GET", "/api/sessions"),
        ("GET", "/api/projects/{id}/board"),
        ("GET", "/ws/fleet"),
        ("GET", "/api/projects"),
        ("GET", "/api/projects/archived"),
        ("GET", "/api/projects/{id}/vault"),
        ("GET", "/api/projects/{id}/vault/file"),
        ("GET", "/api/projects/{id}/vault/raw"),
        ("HEAD", "/api/projects/{id}/vault/raw"),
    ];

    /// The Tier-1 rows whose route is not ported yet, written out so a typo in the table cannot pass as "not registered yet".
    const UNPORTED: &[(&str, &str)] = &[
        ("GET", "/api/sessions/{id}/transcript"),
        ("GET", "/api/sessions/{id}/diff"),
        ("GET", "/api/projects/{id}/tasks"),
        ("GET", "/api/tasks/{id}"),
        ("GET", "/api/tasks/{id}/policy"),
        ("GET", "/api/projects/{id}/card-policy-status"),
        ("GET", "/api/projects/{id}/agents"),
        ("GET", "/api/projects/{id}/memory"),
        ("GET", "/api/agents/{id}/sessions"),
        ("GET", "/api/sessions/{id}/queue"),
        ("GET", "/api/sessions/{id}/wakes"),
        ("GET", "/api/gates/active"),
        ("GET", "/api/gates/history"),
        ("GET", "/api/audit/session/{id}"),
        ("GET", "/api/audit/wave/{managerId}"),
        ("GET", "/api/audit/diff"),
        ("GET", "/api/usage/limits"),
        ("GET", "/api/usage/history"),
        ("GET", "/api/usage/sessions/history"),
        ("GET", "/api/questions"),
        ("GET", "/api/questions/{id}"),
        ("GET", "/api/questions/{id}/attachments/{attachmentId}"),
        ("HEAD", "/api/questions/{id}/attachments/{attachmentId}"),
        ("POST", "/api/questions/{id}/answer"),
        ("POST", "/api/questions/{id}/dismiss"),
        ("POST", "/api/questions/{id}/clear-ssh-approval"),
        ("POST", "/api/questions/{id}/attachments/{attachmentId}/opened"),
        ("POST", "/api/sessions/{id}/input"),
        ("POST", "/api/sessions/{id}/end"),
        ("POST", "/api/sessions/{id}/stop"),
        ("POST", "/api/sessions/{id}/resume"),
        ("POST", "/api/sessions/{id}/rate-limit/clear"),
        ("GET", "/ws/term/{sessionId}"),
        ("GET", "/ws/companion/{sessionId}"),
        ("GET", "/api/update-status"),
        ("GET", "/api/orchestration/status"),
        ("GET", "/api/orchestration/events"),
        ("GET", "/api/schedules/history"),
        ("GET", "/api/projects/{id}/git/log"),
        ("GET", "/api/projects/{id}/git/branches"),
        ("GET", "/api/projects/{id}/mainline-trust"),
        ("GET", "/api/projects/{id}/git/reference-repos/{index}/log"),
        ("GET", "/api/projects/{id}/git/repos/{index}/log"),
        ("GET", "/api/profiles"),
        ("GET", "/api/profiles/{id}"),
        ("GET", "/api/skills"),
        ("GET", "/api/skills/{name}"),
        ("GET", "/api/archived-sessions"),
        ("GET", "/api/archived-sessions/{id}"),
        ("GET", "/api/projects/{id}/archive"),
        ("GET", "/api/companion/{sessionId}/grants"),
        ("GET", "/api/companion/allowed-senders"),
        ("GET", "/api/companion/bindings"),
        ("GET", "/api/companion/config"),
        ("GET", "/api/companion/config/{sessionId}"),
        ("GET", "/api/companion/conversations/{sessionId}"),
        ("GET", "/api/companion/conversations/{sessionId}/{seq}"),
        ("GET", "/api/companion/home"),
        ("GET", "/api/companion/{sessionId}/lead-mode"),
        ("GET", "/api/companion/memory/{sessionId}"),
        ("GET", "/api/companion/memory/{sessionId}/{name}"),
        ("GET", "/api/companion/messages/{sessionId}"),
        ("GET", "/api/companion/prompt/{sessionId}"),
        ("GET", "/api/companion/reminders/{sessionId}"),
        ("GET", "/api/companion/restricted-tools/{sessionId}"),
        ("GET", "/api/companion/skills/{sessionId}"),
        ("GET", "/api/companion/status"),
        ("GET", "/api/companion/status/{sessionId}"),
        ("GET", "/api/companion/skills/{sessionId}/{name}"),
        ("GET", "/api/companion/voice-prefs/{sessionId}"),
    ];

    /// A pattern with every `{name}` replaced by `{}`: a route that gains a parameter under another name is still the same route.
    fn wildcarded(pattern: &str) -> String {
        let mut out = String::new();
        let mut in_param = false;
        for c in pattern.chars() {
            match c {
                '{' => {
                    in_param = true;
                    out.push_str("{}");
                }
                '}' => in_param = false,
                _ if !in_param => out.push(c),
                _ => {}
            }
        }
        out
    }

    /// The `unported` rows that a registered route already covers, comparing paths with parameter names wildcarded.
    fn unported_but_registered(
        unported: &[(&'static str, &'static str)],
        registered: &BTreeSet<(&str, &str)>,
    ) -> Vec<(&'static str, &'static str)> {
        let wild: BTreeSet<(&str, String)> = registered.iter().map(|(m, p)| (*m, wildcarded(p))).collect();
        unported.iter().copied().filter(|(m, p)| wild.contains(&(*m, wildcarded(p)))).collect()
    }

    fn gateway() -> Gateway {
        let f = fixture(None, true);
        crate::gateway(f.state.clone()).unwrap()
    }

    #[test]
    fn every_tier_one_row_is_a_registered_route_or_a_named_unported_one_and_never_both() {
        let table: BTreeSet<_> = TIER_ONE.iter().copied().collect();
        assert_eq!(table.len(), TIER_ONE.len(), "a row is in the table twice");
        let named: BTreeSet<_> = PORTED.iter().chain(UNPORTED).copied().collect();
        assert_eq!(named.len(), PORTED.len() + UNPORTED.len(), "a row is named twice");
        assert_eq!(table, named, "the table and the test's own list of its rows differ");
        let g = gateway();
        let registered: BTreeSet<_> = g.routes.iter().map(|r| (method(r.verb), r.pattern)).collect();
        for row in PORTED {
            assert!(registered.contains(row), "{row:?} is named ported but no such route is registered");
        }
        let registered_now = unported_but_registered(UNPORTED, &registered);
        assert!(registered_now.is_empty(), "{registered_now:?} is registered now (parameter names ignored): move it to PORTED");
    }

    #[test]
    fn a_registered_route_under_another_parameter_name_is_still_the_unported_row() {
        let registered: BTreeSet<(&str, &str)> = [("GET", "/api/tasks/{task_id}"), ("POST", "/api/sessions/{sid}/end")].into();
        assert_eq!(unported_but_registered(UNPORTED, &registered), [("GET", "/api/tasks/{id}"), ("POST", "/api/sessions/{id}/end")]);
        let other_method: BTreeSet<(&str, &str)> = [("PUT", "/api/tasks/{task_id}")].into();
        assert!(unported_but_registered(UNPORTED, &other_method).is_empty());
        assert_eq!(wildcarded("/api/companion/conversations/{sessionId}/{seq}"), "/api/companion/conversations/{}/{}");
    }

    #[test]
    fn every_registered_row_is_tier_zero_remotely_unless_listed_and_a_head_never_inherits_its_gets_tier() {
        let g = gateway();
        let mut one = 0;
        for r in &g.routes {
            let m = method(r.verb);
            let expected = if PORTED.contains(&(m, r.pattern)) { RemoteTier::One } else { RemoteTier::Zero };
            assert_eq!(remote_tier(m, r.pattern), expected, "{m} {}", r.pattern);
            one += usize::from(expected == RemoteTier::One);
        }
        assert_eq!(one, PORTED.len(), "every ported Tier-1 row is a registered row");
        for head in ["/api/version", "/api/web-bundle", "/api/sessions", "/api/projects/{id}/board", "/ws/fleet"] {
            assert_eq!(remote_tier("HEAD", head), RemoteTier::Zero, "HEAD {head}");
            assert_eq!(remote_tier("GET", head), RemoteTier::One, "GET {head}");
        }
    }

    #[test]
    fn the_config_gets_are_public_on_loopback_and_refused_remotely_and_only_two_heads_are_admitted() {
        let g = gateway();
        for pattern in ["/api/platform/config", "/api/platform/config/history", "/api/projects/{id}/config/history"] {
            let row = g.routes.iter().find(|r| r.verb == Verb::Get && r.pattern == pattern).expect(pattern);
            assert_eq!(row.tier, Tier::Public, "{pattern} on loopback");
            for m in ["GET", "HEAD"] {
                assert_eq!(remote_tier(m, pattern), RemoteTier::Zero, "{m} {pattern} remotely");
            }
        }
        let heads: Vec<_> = TIER_ONE.iter().filter(|(m, _)| *m == "HEAD").collect();
        assert_eq!(heads, [&("HEAD", "/api/projects/{id}/vault/raw"), &("HEAD", "/api/questions/{id}/attachments/{attachmentId}")]);
        assert_eq!(remote_tier("head", "/api/projects/{id}/vault/raw"), RemoteTier::One, "the method is compared without case");
        assert_eq!(remote_tier("POST", "/api/projects/{id}/vault/raw"), RemoteTier::Zero);
        assert_eq!(remote_tier("GET", "/api/deploy-status"), RemoteTier::Zero);
    }

    #[test]
    fn the_matched_pattern_decides_never_the_request_path_and_the_wall_routes_are_websockets() {
        assert_eq!(remote_tier("GET", "/api/version"), RemoteTier::One);
        assert_eq!(remote_tier("GET", "/api/sessions/abc/transcript"), RemoteTier::Zero, "a resolved path is not a pattern");
        assert_eq!(remote_tier("GET", "/mcp/{session_id}"), RemoteTier::Zero);
        assert_eq!(remote_tier("GET", "<fallback>"), RemoteTier::Zero);
        assert!(is_ws_route("/ws/fleet") && is_ws_route("/ws/term/{sessionId}") && is_ws_route("/ws/companion/{sessionId}"));
        assert!(!is_ws_route("/api/version") && !is_ws_route("/ws/other"));
    }
}
