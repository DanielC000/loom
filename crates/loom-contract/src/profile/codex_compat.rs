//! What a profile can ask for that codex cannot honour. TS: `profiles/codex-compat.ts` (card 961da6c6), the save-time half only: the spawn-time
//! backstop reasons belong to the session layer. Pure: the profile layer rejects at save time, the spawn layer reads the same reasons.

/// The roles that get claude's blanket transcript-root read-deny, so none of them may run on codex (decision 7955458e). `worker` is excluded.
pub const TRANSCRIPT_ROOT_DENY_ROLES: [&str; 6] = ["assistant", "auditor", "workspace-auditor", "manager", "platform", "setup"];

pub fn is_transcript_root_deny_role(role: &str) -> bool {
    TRANSCRIPT_ROOT_DENY_ROLES.contains(&role)
}

pub const CODEX_RESTRICTED_TOOLS_REASON: &str = "restrictedTools is not supported on harness \"codex\" — codex has no per-native-tool disallow mechanism (only coarse sandbox_mode/approval_policy session-wide levers), so this combination cannot be honoured. Leave restrictedTools unset/false for a codex profile, or use harness \"claude\".";

pub fn codex_transcript_role_unsupported_reason(role: &str) -> String {
    format!(
        "harness \"codex\" is not supported for role \"{role}\" — this role gets claude's blanket cross-project transcript-root read-deny (card ac90ca8e: denies reading every OTHER project's and session's Claude Code transcript files, so this role can never read them), and codex has no equivalent enforcement lever. Running this role on harness \"codex\" would silently drop that isolation entirely. Use harness \"claude\" for this role (card 7955458e), or a role not in this set."
    )
}

/// The past-tense twin of the above, filed when the spawn-time backstop forces a resolved codex harness back to claude (TS
/// `codexTranscriptRoleForcedClaudeReason`, card 7955458e).
pub fn codex_transcript_role_forced_claude_reason(role: &str) -> String {
    format!(
        "resolved harness codex was FORCED to claude for role \"{role}\" — this role gets claude's blanket cross-project transcript-root read-deny (card ac90ca8e: denies reading every OTHER project's and session's Claude Code transcript files), and codex has no equivalent enforcement lever. Running this role on codex would silently drop that isolation, so the spawn was forced onto harness \"claude\" instead of refused (card 7955458e)."
    )
}

pub fn codex_permission_deny_reason(deny_count: usize) -> String {
    let plural = if deny_count == 1 { "" } else { "s" };
    format!(
        "this project has {deny_count} authored permission.deny rule{plural} that codex cannot honour — codex never enforces opts.permission (createCodexPty has no filesystem-deny lever compatible with its `-s workspace-write` sandbox mode; the lever that exists, codex's own config.toml `[permissions]` profile system, is beta and explicitly mutually exclusive with sandbox_mode/-s — see docs/decisions/7955458e), so these rules would be silently dropped. Leave this project's permission.deny empty, or keep this agent's profile on harness \"claude\"."
    )
}

/// `browserTesting`, `documentConversion` and `capabilities` all resolve to a stdio MCP server; codex mounts only http ones (decision 7fa73e2c).
pub fn codex_stdio_capability_reason(offending: &[&str]) -> String {
    let joined = offending.join(" and ");
    let (verb, these) = if offending.len() > 1 { ("are", "these all resolve") } else { ("is", "this resolves") };
    format!(
        "{joined} {verb} not supported on harness \"codex\" — {these} to a stdio MCP server (Playwright/markitdown/any registry capability), and codex can only mount {{type:\"http\"}} servers, so this combination cannot be honoured. Leave {joined} unset/false/empty for a codex profile, or use harness \"claude\"."
    )
}

/// The profile and project facts codex compatibility depends on. `capabilities` and `permission_deny` are counts: only emptiness matters.
#[derive(Debug, Clone, Copy, Default)]
pub struct CodexCompatInput {
    pub restricted_tools: bool,
    pub browser_testing: bool,
    pub document_conversion: bool,
    pub capabilities: usize,
    pub permission_deny: usize,
}

/// The stdio-capability field names set in `input`, in the fixed order browserTesting, documentConversion, capabilities.
pub fn codex_stdio_offenders(input: &CodexCompatInput) -> Vec<&'static str> {
    [(input.browser_testing, "browserTesting"), (input.document_conversion, "documentConversion"), (input.capabilities > 0, "capabilities")]
        .into_iter()
        .filter_map(|(set, name)| set.then_some(name))
        .collect()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodexIncompatibility {
    pub id: &'static str,
    pub reason: String,
}

/// Every reason `input` cannot run on codex, one item per field; empty means codex-compatible.
pub fn codex_incompatibilities(input: &CodexCompatInput) -> Vec<CodexIncompatibility> {
    let mut items = Vec::new();
    if input.restricted_tools {
        items.push(CodexIncompatibility { id: "restrictedTools", reason: CODEX_RESTRICTED_TOOLS_REASON.to_owned() });
    }
    for field in codex_stdio_offenders(input) {
        items.push(CodexIncompatibility { id: field, reason: codex_stdio_capability_reason(&[field]) });
    }
    if input.permission_deny > 0 {
        items.push(CodexIncompatibility { id: "permissionDeny", reason: codex_permission_deny_reason(input.permission_deny) });
    }
    items
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_transcript_role_set_is_exactly_the_six_roles_and_excludes_worker() {
        for role in ["assistant", "auditor", "workspace-auditor", "manager", "platform", "setup"] {
            assert!(is_transcript_root_deny_role(role), "{role}");
        }
        assert!(!is_transcript_root_deny_role("worker"));
        assert!(!is_transcript_root_deny_role("run"));
    }

    #[test]
    fn the_forced_reason_names_the_role_and_says_the_spawn_was_forced_not_refused() {
        let reason = codex_transcript_role_forced_claude_reason("manager");
        assert!(reason.starts_with("resolved harness codex was FORCED to claude for role \"manager\" — "));
        assert!(reason.ends_with("instead of refused (card 7955458e)."));
    }

    #[test]
    fn the_stdio_reason_is_singular_or_plural_by_the_offender_count() {
        assert_eq!(
            codex_stdio_capability_reason(&["browserTesting"]),
            "browserTesting is not supported on harness \"codex\" — this resolves to a stdio MCP server (Playwright/markitdown/any registry capability), and codex can only mount {type:\"http\"} servers, so this combination cannot be honoured. Leave browserTesting unset/false/empty for a codex profile, or use harness \"claude\"."
        );
        let both = codex_stdio_capability_reason(&["browserTesting", "documentConversion"]);
        assert!(both.starts_with("browserTesting and documentConversion are not supported"), "{both}");
        assert!(both.contains("these all resolve") && both.contains("Leave browserTesting and documentConversion unset"), "{both}");
    }

    #[test]
    fn incompatibilities_come_one_per_field_in_the_fixed_order() {
        let input = CodexCompatInput {
            restricted_tools: true,
            browser_testing: true,
            document_conversion: true,
            capabilities: 2,
            permission_deny: 1,
        };
        let ids: Vec<_> = codex_incompatibilities(&input).iter().map(|i| i.id).collect();
        assert_eq!(ids, ["restrictedTools", "browserTesting", "documentConversion", "capabilities", "permissionDeny"]);
        assert!(codex_incompatibilities(&CodexCompatInput::default()).is_empty());
    }

    #[test]
    fn the_permission_deny_reason_pluralises_by_count() {
        assert!(codex_permission_deny_reason(1).starts_with("this project has 1 authored permission.deny rule that codex"));
        assert!(codex_permission_deny_reason(3).starts_with("this project has 3 authored permission.deny rules that codex"));
    }
}
