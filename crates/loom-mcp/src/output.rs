//! What a tool call answers, and the helpers every tool shares to build it.

use serde_json::{json, Value};

/// Output above this many UTF-16 units would be spilled to a scratch file by the reference daemon.
pub(crate) const INLINE_BUDGET_UNITS: usize = 48_000;

/// What a tool call answers: the text of one content block, or a refusal that is a tool error.
#[derive(Debug, PartialEq)]
pub enum ToolOutput {
    Text(String),
    Error(String),
}

pub(crate) fn data(v: &Value) -> ToolOutput {
    ToolOutput::Text(v.to_string())
}

pub(crate) fn refusal(message: impl Into<String>) -> ToolOutput {
    data(&json!({ "error": message.into() }))
}

/// What a writer tells an agent when the store or its worker thread fails: the cause goes to the daemon log, never to the agent (the reference
/// handed over SQLite's own message).
pub const STORE_FAULT: &str = "the store could not complete this call (see the daemon log)";

pub(crate) fn unsupported(what: &str) -> ToolOutput {
    ToolOutput::Error(format!("not supported by this build yet: {what}"))
}

pub(crate) fn units(s: &str) -> usize {
    s.encode_utf16().count()
}
