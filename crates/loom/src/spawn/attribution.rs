//! The `PreToolUse` hook matcher of a session's settings file. TS: `PRE_TOOL_USE_ATTRIBUTION_MATCHER` (claude-settings.ts:11), derived from
//! `WATCHED_TOOLS` (tool-attribution.ts:87-99) so the hook that records a call and the correlation that reads it name the same tools.

use loom_gateway::WATCHED_TOOLS;

/// `mcp__<server>__<tool>` for every watched tool, in table order, joined by `|`.
pub fn pre_tool_use_attribution_matcher() -> String {
    WATCHED_TOOLS.iter().map(|(server, tool)| format!("mcp__{server}__{tool}")).collect::<Vec<_>>().join("|")
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::path::Path;

    use super::*;

    const TOOL_ATTRIBUTION_TS: &str = "../../packages/daemon/src/pty/tool-attribution.ts";

    /// The matcher the reference builds, computed from its source text: `export const NAME = "value";` constants, then each
    /// `{ tool: "t", server: NAME }` row of `WATCHED_TOOLS` in file order.
    fn matcher_from_reference(source: &str) -> String {
        let servers: BTreeMap<&str, &str> = source
            .lines()
            .filter_map(|line| line.strip_prefix("export const ")?.split_once(" = \""))
            .filter_map(|(name, rest)| Some((name, rest.split_once("\";")?.0)))
            .collect();
        let rows: Vec<String> = source
            .lines()
            .filter_map(|line| line.trim().strip_prefix("{ tool: \""))
            .map(|rest| {
                let (tool, rest) = rest.split_once("\", server: ").expect("a WATCHED_TOOLS row");
                let name = rest.split_once(" }").expect("a WATCHED_TOOLS row end").0;
                format!("mcp__{}__{tool}", servers.get(name).expect("a known server constant"))
            })
            .collect();
        rows.join("|")
    }

    #[test]
    fn the_matcher_is_the_one_the_reference_builds_from_its_own_table() {
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join(TOOL_ATTRIBUTION_TS);
        let source = std::fs::read_to_string(&path).expect("the reference copy of tool-attribution.ts");
        let expected = matcher_from_reference(&source);
        assert_eq!(expected.split('|').count(), 11, "the oracle read every row of the reference table");
        assert_eq!(pre_tool_use_attribution_matcher(), expected);
    }

    #[test]
    fn the_matcher_is_byte_equal_to_the_literal_read_off_the_reference() {
        assert_eq!(
            pre_tool_use_attribution_matcher(),
            "mcp__loom-orchestration__worker_report|mcp__loom-orchestration__run_gate|mcp__loom-orchestration__gate_cancel|\
             mcp__loom-tasks__memory_write|mcp__loom-tasks__memory_forget|mcp__loom-tasks__tasks_create|mcp__loom-tasks__tasks_update|\
             mcp__loom-tasks__tasks_defer_item|mcp__loom-tasks__tasks_defer_item_ack|mcp__loom-tasks__wake_me|mcp__loom-tasks__wake_cancel"
        );
    }

    #[test]
    fn the_oracle_itself_reads_a_server_constant_and_a_row() {
        let sample =
            "export const A_SERVER_ID = \"srv-a\";\n  { tool: \"t1\", server: A_SERVER_ID },\n  { tool: \"t2\", server: A_SERVER_ID },\n";
        assert_eq!(matcher_from_reference(sample), "mcp__srv-a__t1|mcp__srv-a__t2");
    }
}
