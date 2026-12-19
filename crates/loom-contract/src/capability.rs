//! Capability slugs a human-written grant may never name. TS: `capabilities/registry.ts` 129 (`RESERVED_CAPABILITY_SLUGS`) and
//! `pty/tool-attribution.ts` 58 to 80 (`LOOM_FIRST_PARTY_SERVER_IDS`).
//!
//! The two legacy slugs stay on the profile's own booleans; the rest are the real MCP mount keys, which an owner-added capability must never
//! shadow (it would inherit that server's baseline approval, decision 42e9caf9 and card a6598c1e).

pub const TASKS_SERVER_ID: &str = "loom-tasks";
pub const ORCHESTRATION_SERVER_ID: &str = "loom-orchestration";
pub const PLATFORM_SERVER_ID: &str = "loom-platform";
pub const AUDIT_SERVER_ID: &str = "loom-audit";
pub const USER_AUDIT_SERVER_ID: &str = "loom-user-audit";
pub const SETUP_SERVER_ID: &str = "loom-setup";
pub const RUN_SERVER_ID: &str = "loom-run";

/// Every MCP server id Loom itself mounts. Widen here, never in [`RESERVED_CAPABILITY_SLUGS`].
pub const FIRST_PARTY_SERVER_IDS: [&str; 7] =
    [TASKS_SERVER_ID, ORCHESTRATION_SERVER_ID, PLATFORM_SERVER_ID, AUDIT_SERVER_ID, USER_AUDIT_SERVER_ID, SETUP_SERVER_ID, RUN_SERVER_ID];

const PASS_ENV_RESERVED_PREFIXES: [&str; 2] = ["CLAUDE_CODE_", "LOOM_"];
const PASS_ENV_RESERVED_EXACT: [&str; 1] = ["LOOM_MCP_TOKEN"];

/// Why a capability's `passEnv` name may never be passed to its server: Loom's own credential and claude's control variables, matched without
/// regard to case (`passEnvReservedReason`, registry.ts:152-166). One rule for the spawn chokepoint and for the catalog validator that will reuse it.
pub fn pass_env_reserved_reason(name: &str) -> Option<String> {
    let upper = name.to_uppercase();
    if PASS_ENV_RESERVED_EXACT.contains(&upper.as_str()) {
        return Some(format!("'{name}' is a reserved Loom credential name"));
    }
    PASS_ENV_RESERVED_PREFIXES
        .iter()
        .find(|prefix| upper.starts_with(**prefix))
        .map(|prefix| format!("'{name}' matches the reserved '{prefix}*' prefix"))
}

/// The slugs an agent's `capabilities` array may not name, in the order the refusal lists them.
pub const RESERVED_CAPABILITY_SLUGS: [&str; 12] = [
    "browser-testing",
    "document-conversion",
    "playwright",
    "markitdown",
    "codescape",
    FIRST_PARTY_SERVER_IDS[0],
    FIRST_PARTY_SERVER_IDS[1],
    FIRST_PARTY_SERVER_IDS[2],
    FIRST_PARTY_SERVER_IDS[3],
    FIRST_PARTY_SERVER_IDS[4],
    FIRST_PARTY_SERVER_IDS[5],
    FIRST_PARTY_SERVER_IDS[6],
];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_pass_env_name_of_loom_or_claude_is_reserved_in_any_case_and_any_other_is_not() {
        for name in ["LOOM_MCP_TOKEN", "loom_mcp_token", "LOOM_ANYTHING", "Loom_x", "CLAUDE_CODE_X", "claude_code_oauth"] {
            assert!(pass_env_reserved_reason(name).is_some_and(|reason| reason.contains(name)), "{name}");
        }
        for name in ["HTTPS_PROXY", "NO_PROXY", "GH_TOKEN", "LOOMX", "CLAUDE", "MY_LOOM_X"] {
            assert_eq!(pass_env_reserved_reason(name), None, "{name}");
        }
        assert!(pass_env_reserved_reason("LOOM_MCP_TOKEN").is_some_and(|reason| reason.contains("credential")));
    }

    #[test]
    fn the_reserved_slugs_are_the_five_registry_names_then_every_first_party_server() {
        assert_eq!(RESERVED_CAPABILITY_SLUGS[..5], ["browser-testing", "document-conversion", "playwright", "markitdown", "codescape"]);
        assert_eq!(RESERVED_CAPABILITY_SLUGS[5..], FIRST_PARTY_SERVER_IDS);
    }
}
