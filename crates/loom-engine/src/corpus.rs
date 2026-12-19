//! The spike's recorded corpus (`spikes/pty-host/corpus`), embedded for the tests. `expected.json` was written by the TS functions, so it is the
//! parity oracle for the readers and the echo display.

use serde_json::Value;

macro_rules! corpus {
    ($kind:ident, $name:literal) => {
        $kind!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../spikes/pty-host/corpus/", $name))
    };
}

macro_rules! fixture {
    ($kind:ident, $name:literal) => {
        $kind!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../packages/daemon/test/fixtures/", $name))
    };
}

/// A real claude 2.1.322 footer repaint (`plan`, `auto` or `default`), captured raw (card 13ab48c5).
pub(crate) fn real_footer(mode: &str) -> String {
    let fixture = json(fixture!(include_str, "13ab48c5-real-default-footer-claude-2.1.322.json"));
    fixture["repaints"][mode].as_str().unwrap_or_default().to_owned()
}

/// The real first-boot workspace-trust dialog of claude 2.1.323, raw pty bytes (card 85ecb523).
pub(crate) fn real_trust_dialog() -> String {
    let fixture = json(fixture!(include_str, "85ecb523-real-workspace-trust-dialog-claude-2.1.323.json"));
    fixture["dialogFrame"].as_str().unwrap_or_default().to_owned()
}

/// The assistant reply that quotes the workspace-trust question, raw pty bytes of claude 2.1.323 (card 1e837254).
pub(crate) fn real_quoted_trust_reply() -> String {
    let fixture = json(fixture!(include_str, "1e837254-real-assistant-quoted-trust-question-claude-2.1.323.json"));
    fixture["quotedReplyBytes"].as_str().unwrap_or_default().to_owned()
}

/// A string constant of the TS fixture module for the "Teach auto mode" consent modal (card 20ff76de), read from the `.mjs` itself: its string
/// literals are valid JSON, so the TS file stays the one copy.
pub(crate) fn teach_auto_mode_modal(name: &str) -> String {
    let source = fixture!(include_str, "../_fixture-teach-auto-mode-modal.mjs");
    let prefix = format!("export const {name} = ");
    let literal = source.lines().find_map(|line| line.strip_prefix(&prefix)?.trim_end().strip_suffix(';'));
    literal.and_then(|text| serde_json::from_str(text).ok()).unwrap_or_default()
}

pub(crate) const RECORDINGS: [(&str, &[u8]); 6] = [
    ("linux-acceptEdits.bin", corpus!(include_bytes, "linux-acceptEdits.bin")),
    ("linux-auto.bin", corpus!(include_bytes, "linux-auto.bin")),
    ("linux-plan.bin", corpus!(include_bytes, "linux-plan.bin")),
    ("windows-acceptEdits.bin", corpus!(include_bytes, "windows-acceptEdits.bin")),
    ("windows-auto.bin", corpus!(include_bytes, "windows-auto.bin")),
    ("windows-plan.bin", corpus!(include_bytes, "windows-plan.bin")),
];

fn json(text: &str) -> Value {
    serde_json::from_str(text).unwrap_or(Value::Null)
}

pub(crate) fn expected() -> Value {
    json(corpus!(include_str, "expected.json"))
}

pub(crate) fn echo_texts() -> Vec<String> {
    strings(&json(corpus!(include_str, "echo-texts.json")))
}

pub(crate) fn synthetic_screens() -> Vec<String> {
    strings(&json(corpus!(include_str, "synthetic-screens.json")))
}

fn strings(v: &Value) -> Vec<String> {
    v.as_array().map(|a| a.iter().filter_map(|s| s.as_str().map(str::to_owned)).collect()).unwrap_or_default()
}
