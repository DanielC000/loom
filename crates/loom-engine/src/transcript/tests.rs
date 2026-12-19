use serde_json::json;

use super::*;
use crate::testing::Tmp;

const TOOL_ID: &str = "toolu_0123456789abcdef";

fn lines(values: &[Value]) -> String {
    values.iter().map(Value::to_string).collect::<Vec<_>>().join("\n") + "\n"
}

fn user(content: Value) -> Value {
    json!({ "type": "user", "message": { "content": content } })
}

fn assistant(content: Value) -> Value {
    json!({ "type": "assistant", "message": { "content": content } })
}

fn result_user(blocks: Value) -> Value {
    user(blocks)
}

fn parse(text: &str) -> Vec<TranscriptTurn> {
    let tmp = Tmp::new();
    parse_transcript_file(&tmp.write("t.jsonl", text), false)
}

fn turn(role: TurnRole, text: &str) -> TranscriptTurn {
    TranscriptTurn { role, text: text.to_owned(), ts: None }
}

#[cfg(unix)]
#[test]
fn the_project_dir_replaces_every_non_alphanumeric_unit_with_a_dash_and_a_supplementary_character_counts_twice() {
    assert_eq!(encode_project_dir(Path::new("/home/me/.loom/w_1")), "-home-me--loom-w-1");
    assert_eq!(encode_project_dir(Path::new("/a/é/日")), "-a----", "one dash per BMP character, letters with accents included");
    assert_eq!(encode_project_dir(Path::new("/a/😀")), "-a---", "the slash, then two dashes for the surrogate pair");
    assert_eq!(encode_project_dir(Path::new("/a/b/../c")), "-a-c", "the path is resolved first");
}

#[cfg(windows)]
#[test]
fn the_project_dir_replaces_every_non_alphanumeric_unit_with_a_dash_and_a_supplementary_character_counts_twice() {
    assert_eq!(encode_project_dir(Path::new(r"C:\Users\me\x.y")), "C--Users-me-x-y");
    assert_eq!(encode_project_dir(Path::new(r"C:\a\😀")), "C--a---");
}

#[test]
fn the_computed_path_sits_under_the_config_dir_or_the_home_and_a_non_token_id_has_none() {
    let cwd = Path::new("/w");
    let enc = encode_project_dir(cwd);
    let set = ClaudeDirs::new(Some("/cfg"), PathBuf::from("/h"));
    assert_eq!(engine_transcript_path(&set, cwd, "abc-1").unwrap(), Path::new("/cfg/projects").join(&enc).join("abc-1.jsonl"));
    let unset = ClaudeDirs::new(None, PathBuf::from("/h"));
    assert_eq!(engine_transcript_path(&unset, cwd, "abc-1").unwrap(), Path::new("/h/.claude/projects").join(&enc).join("abc-1.jsonl"));
    for bad in ["", "../x", "a/b", "a\\b", ".hidden", "a b", "a\0b", "..", "é"] {
        assert_eq!(engine_transcript_path(&set, cwd, bad), None, "{bad:?}");
    }
}

struct Rig {
    tmp: Tmp,
    dirs: ClaudeDirs,
    resolver: TranscriptResolver,
}

impl Rig {
    fn new() -> Self {
        let tmp = Tmp::new();
        let dirs = ClaudeDirs::new(Some(tmp.join("cfg").to_str().unwrap()), tmp.join("home"));
        Rig { tmp, dirs, resolver: TranscriptResolver::new() }
    }

    fn cwd(&self) -> PathBuf {
        self.tmp.join("work")
    }

    fn file_in(&self, project_dir: &str, id: &str, text: &str) -> PathBuf {
        self.tmp.write(&format!("cfg/projects/{project_dir}/{id}.jsonl"), text)
    }

    fn direct(&self, id: &str, text: &str) -> PathBuf {
        self.file_in(&encode_project_dir(&self.cwd()), id, text)
    }
}

#[test]
fn the_computed_path_wins_and_a_missing_session_is_none() {
    let rig = Rig::new();
    let direct = rig.direct("s1", "");
    rig.file_in("other-dir", "s1", "");
    assert_eq!(rig.resolver.resolve(&rig.dirs, &rig.cwd(), "s1"), Some(direct));
    assert_eq!(rig.resolver.resolve(&rig.dirs, &rig.cwd(), "nope"), None);
    assert!(!rig.resolver.exists(&rig.dirs, &rig.cwd(), "nope") && rig.resolver.exists(&rig.dirs, &rig.cwd(), "s1"));
    assert_eq!(rig.resolver.resolve(&rig.dirs, &rig.cwd(), "../s1"), None);
}

#[test]
fn a_transcript_in_another_project_dir_is_found_by_scan_and_a_vanished_one_is_not_served_from_the_cache() {
    let rig = Rig::new();
    let moved = rig.file_in("some-other-encoding", "s2", "");
    assert_eq!(rig.resolver.resolve(&rig.dirs, &rig.cwd(), "s2"), Some(moved.clone()));
    assert_eq!(rig.resolver.resolve(&rig.dirs, &rig.cwd(), "s2"), Some(moved.clone()), "again, from the cache");
    fs::remove_file(&moved).unwrap();
    assert_eq!(rig.resolver.resolve(&rig.dirs, &rig.cwd(), "s2"), None, "a stale cache entry is dropped, not returned");
    let rotated = rig.file_in("a-third-dir", "s2", "");
    assert_eq!(rig.resolver.resolve(&rig.dirs, &rig.cwd(), "s2"), Some(rotated), "the next scan finds the new location");
}

#[test]
fn the_cache_is_bounded_and_a_hit_refreshes_recency() {
    let rig = Rig::new();
    for i in 0..RESOLVED_PATH_CACHE_MAX {
        rig.file_in("elsewhere", &format!("id{i}"), "");
        rig.resolver.resolve(&rig.dirs, &rig.cwd(), &format!("id{i}")).unwrap();
    }
    assert_eq!(rig.resolver.hits().paths.len(), RESOLVED_PATH_CACHE_MAX);
    rig.resolver.resolve(&rig.dirs, &rig.cwd(), "id0").unwrap();
    rig.file_in("elsewhere", "newest", "");
    rig.resolver.resolve(&rig.dirs, &rig.cwd(), "newest").unwrap();
    let hits = rig.resolver.hits();
    assert_eq!(hits.paths.len(), RESOLVED_PATH_CACHE_MAX, "never grows past the bound");
    assert!(hits.paths.contains_key("id0"), "the id that was just used stays");
    assert!(!hits.paths.contains_key("id1"), "the least recently used goes first");
    assert!(hits.paths.contains_key("newest"));
}

#[test]
fn every_transcript_id_under_every_project_dir_is_listed_in_one_pass() {
    let rig = Rig::new();
    rig.file_in("p1", "a", "");
    rig.file_in("p1", "b", "");
    rig.file_in("p2", "c", "");
    rig.tmp.write("cfg/projects/p2/notes.txt", "");
    rig.tmp.write("cfg/projects/loose.jsonl", "");
    let ids = list_all_transcript_ids(&rig.dirs.projects_root());
    assert_eq!(ids, ["a", "b", "c"].map(str::to_owned).into_iter().collect::<HashSet<_>>());
    assert!(list_all_transcript_ids(&rig.tmp.join("nowhere")).is_empty());
}

#[test]
fn user_and_assistant_text_become_turns_and_everything_else_is_skipped() {
    let text = lines(&[
        user(json!("hi")),
        json!({ "type": "system", "message": { "content": "x" } }),
        json!({ "type": "summary", "summary": "s" }),
        assistant(json!([{ "type": "text", "text": "one" }, { "type": "thinking", "thinking": "hmm" }, { "type": "text", "text": "two" }])),
        assistant(json!([{ "type": "thinking", "thinking": "only thoughts" }])),
        user(json!("   ")),
        user(json!(7)),
        json!({ "type": "user" }),
        json!({ "type": "user", "message": "not an object" }),
    ]);
    assert_eq!(parse(&text), [turn(TurnRole::User, "hi"), turn(TurnRole::Assistant, "one\ntwo")]);
}

#[test]
fn a_blank_line_a_non_json_line_a_non_object_line_and_a_half_written_last_line_are_skipped() {
    let good = user(json!("kept")).to_string();
    let text = format!("\n  \n{good}\nnot json\n42\nnull\n[1]\n{{\"type\":\"user\",\"message\":{{\"content\":\"cut off");
    assert_eq!(parse(&text), [turn(TurnRole::User, "kept")]);
}

#[test]
fn crlf_line_endings_and_multibyte_text_read_the_same() {
    let text = format!("{}\r\n{}\r\n", user(json!("héllo 日本 😀")), assistant(json!("ok")));
    assert_eq!(parse(&text), [turn(TurnRole::User, "héllo 日本 😀"), turn(TurnRole::Assistant, "ok")]);
}

#[test]
fn an_invalid_utf8_byte_becomes_the_replacement_character_and_costs_only_its_own_line() {
    let tmp = Tmp::new();
    let mut bytes = lines(&[user(json!("a"))]).into_bytes();
    bytes.extend_from_slice(b"{\"type\":\"user\",\"message\":{\"content\":\"bad \xff byte\"}}\n");
    bytes.extend_from_slice(lines(&[user(json!("c"))]).as_bytes());
    let file = tmp.join("t.jsonl");
    fs::write(&file, bytes).unwrap();
    let turns = parse_transcript_file(&file, false);
    assert_eq!(turns.iter().map(|t| t.text.as_str()).collect::<Vec<_>>(), ["a", "bad \u{fffd} byte", "c"]);
}

#[test]
fn a_missing_or_unreadable_file_has_no_turns() {
    let tmp = Tmp::new();
    assert!(parse_transcript_file(&tmp.join("none.jsonl"), false).is_empty());
    assert!(parse_transcript_file(tmp.path(), false).is_empty(), "a directory is not a transcript");
}

#[test]
fn a_tool_call_renders_its_short_tag_name_and_compact_input_as_javascript_writes_it() {
    let text = lines(&[assistant(json!([
        { "type": "tool_use", "id": TOOL_ID, "name": "Read", "input": { "file_path": "/x y", "n": 1.0, "big": 1e21 } },
        { "type": "tool_use", "name": "NoId" },
        { "type": "tool_use", "id": "", "name": null, "input": null },
        { "type": "tool_use", "id": "short", "name": 5, "input": "s" },
    ]))]);
    assert_eq!(
        parse(&text),
        [turn(
            TurnRole::Assistant,
            "[tool] {89abcdef} Read({\"file_path\":\"/x y\",\"n\":1,\"big\":1e+21})\n[tool] NoId({})\n[tool] ({})\n[tool] {short} 5(\"s\")"
        )]
    );
}

#[test]
fn a_tool_result_user_line_is_a_tool_result_turn_with_its_body_and_error_flag() {
    let text = lines(&[
        result_user(json!([{ "type": "tool_result", "tool_use_id": TOOL_ID, "content": "  output\n" }])),
        result_user(json!([{ "type": "tool_result", "tool_use_id": TOOL_ID, "is_error": true, "content": "boom" }])),
        result_user(json!([{ "type": "tool_result", "tool_use_id": TOOL_ID, "content": "" }])),
        result_user(json!([{ "type": "tool_result", "tool_use_id": TOOL_ID, "is_error": true }])),
        result_user(json!([{ "type": "tool_result", "content": "no id" }])),
        result_user(
            json!([{ "type": "tool_result", "tool_use_id": TOOL_ID, "is_error": false, "content": [{ "type": "text", "text": "a" }, "b", { "type": "image" }, { "type": "other" }, 5] }]),
        ),
    ]);
    assert_eq!(
        parse(&text),
        [
            turn(TurnRole::ToolResult, "-> tool result {89abcdef}: output"),
            turn(TurnRole::ToolResult, "-> tool result {89abcdef} (error): boom"),
            turn(TurnRole::ToolResult, "-> tool result {89abcdef}"),
            turn(TurnRole::ToolResult, "-> tool result {89abcdef} (error)"),
            turn(TurnRole::ToolResult, "-> tool result: no id"),
            turn(TurnRole::ToolResult, "-> tool result {89abcdef}: a\nb\n[image]"),
        ]
    );
}

#[test]
fn a_line_with_an_unpaired_surrogate_escape_or_an_overflowing_number_is_rendered_not_dropped() {
    let text = [
        r#"{"type":"user","message":{"content":[{"type":"tool_result","content":"out\ud83d"}]}}"#,
        r#"{"type":"assistant","message":{"content":[{"type":"text","text":"a \udc00 b"},{"type":"tool_use","name":"T","input":{"big":1e400}}]}}"#,
    ]
    .join("\n");
    assert_eq!(
        parse(&text),
        [turn(TurnRole::ToolResult, "-> tool result: out\u{fffd}"), turn(TurnRole::Assistant, "a \u{fffd} b\n[tool] T({\"big\":null})")]
    );
}

#[test]
fn a_tool_input_is_written_with_integer_like_keys_first_at_every_depth_as_serialized_bytes() {
    let text = r#"{"type":"assistant","message":{"content":[{"type":"tool_use","name":"T","input":{"b":1,"2":{"z":1,"10":2,"1":3,"a":{"y":1,"0":2}},"1":0}}]}}"#;
    assert_eq!(
        parse(text),
        [turn(TurnRole::Assistant, "[tool] T({\"1\":0,\"2\":{\"1\":3,\"10\":2,\"z\":1,\"a\":{\"0\":2,\"y\":1}},\"b\":1})")]
    );
}

#[test]
fn a_user_line_mixing_text_and_tool_results_is_a_user_turn_and_an_image_alone_is_a_turn() {
    let text = lines(&[
        user(json!([{ "type": "tool_result", "tool_use_id": TOOL_ID, "content": "x" }, { "type": "text", "text": "and a note" }])),
        user(json!([{ "type": "image", "source": {} }])),
        user(json!([])),
    ]);
    assert_eq!(parse(&text), [turn(TurnRole::User, "-> tool result {89abcdef}: x\nand a note"), turn(TurnRole::User, "[image]")]);
}

#[test]
fn a_long_result_body_is_cut_at_2048_utf16_units_and_says_how_many_were_dropped() {
    let body = "x".repeat(3000);
    let turns = parse(&lines(&[result_user(json!([{ "type": "tool_result", "tool_use_id": TOOL_ID, "content": body }]))]));
    assert_eq!(turns[0].text, format!("-> tool result {{89abcdef}}: {}... [+952 chars truncated]", "x".repeat(2048)));
    let exact = "y".repeat(2048);
    let turns = parse(&lines(&[result_user(json!([{ "type": "tool_result", "tool_use_id": TOOL_ID, "content": exact.clone() }]))]));
    assert_eq!(turns[0].text, format!("-> tool result {{89abcdef}}: {exact}"), "2048 units is not truncated");
}

#[test]
fn the_cap_counts_utf16_units_and_never_leaves_half_a_surrogate_pair() {
    let body = format!("{}😀{}", "a".repeat(2047), "b".repeat(10));
    let turns = parse(&lines(&[result_user(json!([{ "type": "tool_result", "tool_use_id": TOOL_ID, "content": body }]))]));
    assert_eq!(turns[0].text, format!("-> tool result {{89abcdef}}: {}... [+11 chars truncated]", "a".repeat(2047)));
    let bmp = "日".repeat(2049);
    let turns = parse(&lines(&[result_user(json!([{ "type": "tool_result", "tool_use_id": TOOL_ID, "content": bmp }]))]));
    assert!(turns[0].text.ends_with("... [+1 chars truncated]"), "{}", turns[0].text);
}

#[test]
fn engine_mangled_comment_markers_in_a_result_body_are_repaired_only_at_the_start_of_a_line() {
    let body = "\\ top\n  \\* indented\n12:\\ numbered\n7\t\\* tabbed\na \\ mid\n\\path\nC:\\ x\n12\\ no separator\n3-\\ dash";
    let turns = parse(&lines(&[result_user(json!([{ "type": "tool_result", "tool_use_id": TOOL_ID, "content": body }]))]));
    let expected = "// top\n  /* indented\n12:// numbered\n7\t/* tabbed\na \\ mid\n\\path\nC:\\ x\n12\\ no separator\n3-// dash";
    assert_eq!(turns[0].text, format!("-> tool result {{89abcdef}}: {expected}"));
}

#[test]
fn the_line_timestamp_is_carried_only_when_asked_for_and_readable() {
    let tmp = Tmp::new();
    let mut stamped = user(json!("a"));
    stamped["timestamp"] = json!("2026-12-07T04:55:20.133Z");
    let mut garbled = user(json!("b"));
    garbled["timestamp"] = json!("yesterday");
    let mut numeric = user(json!("c"));
    numeric["timestamp"] = json!(1_700_000_000_000_i64);
    let file = tmp.write("t.jsonl", &lines(&[stamped, garbled, numeric]));
    let without: Vec<_> = parse_transcript_file(&file, false).into_iter().map(|t| t.ts).collect();
    assert_eq!(without, [None, None, None]);
    let with: Vec<_> = parse_transcript_file(&file, true).into_iter().map(|t| t.ts).collect();
    assert_eq!(with, [Some("2026-12-07T04:55:20.133Z".to_owned()), None, None]);
}

#[test]
fn reading_by_session_resolves_the_file_and_returns_its_turns() {
    let rig = Rig::new();
    rig.direct("s1", &lines(&[user(json!("hi")), assistant(json!("yo"))]));
    let turns = read_transcript(&rig.resolver, &rig.dirs, &rig.cwd(), "s1", false);
    assert_eq!(turns, [turn(TurnRole::User, "hi"), turn(TurnRole::Assistant, "yo")]);
    assert!(read_transcript(&rig.resolver, &rig.dirs, &rig.cwd(), "missing", false).is_empty());
    assert_eq!(TurnRole::ToolResult.as_str(), "tool_result");
}

#[test]
fn an_engine_session_id_is_a_short_plain_token_that_cannot_read_as_a_flag() {
    let longest = "a".repeat(128);
    for good in ["eng-1", "0f8fad5b-d9cb-469f-a165-70867728950e", "a.b_c", "bogus-id-no-transcript-12345", longest.as_str()] {
        assert!(is_engine_session_id(good), "{good}");
    }
    for bad in ["", "-", "--resume", "-x", ".hidden", "_x", "a b", "a\nb", "a/b", "a\\b", "é", &"a".repeat(129)] {
        assert!(!is_engine_session_id(bad), "{bad:?}");
    }
}

/// The TS port's rule (card 165c2ee4) written as its regex, `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`: both ports must agree on every id.
#[test]
fn the_engine_session_id_rule_is_the_ts_regex() {
    let regex = |id: &str| {
        let mut chars = id.chars();
        chars.next().is_some_and(|c| c.is_ascii_alphanumeric())
            && id.chars().count() <= 128
            && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
    };
    let (max, over) = ("a".repeat(128), "a".repeat(129));
    for id in ["0f8fad5b-d9cb-469f-a165-70867728950e", "eng-1", "--x", "a/b", ".x", "_x", "-", "", "a.b_c-d", "é", "a\nb", &max, &over] {
        assert_eq!(is_engine_session_id(id), regex(id), "{id:?}");
    }
    assert!(is_engine_session_id(&max) && !is_engine_session_id(&over));
}

/// The TS verdicts of card 165c2ee4, one per id.
#[test]
fn the_engine_session_id_verdicts_match_the_ts_port() {
    let (max, over) = ("a".repeat(128), "a".repeat(129));
    let megabyte = "a".repeat(1024 * 1024);
    let verdicts: [(&str, bool); 14] = [
        ("a\r\n", false),
        ("--add-dir=/", false),
        ("..", false),
        (&megabyte, false),
        ("0f8fad5b-d9cb-469f-a165-70867728950e", true),
        ("eng-1", true),
        ("--x", false),
        ("-x", false),
        ("_x", false),
        (".x", false),
        ("a/b", false),
        ("a b", false),
        (&max, true),
        (&over, false),
    ];
    for (id, ok) in verdicts {
        assert_eq!(is_engine_session_id(id), ok, "{id:?}");
    }
}
