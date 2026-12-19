use std::fs;

use super::*;
use crate::testing::{fixture, read, write};

fn map_file(s: &SkillStore) -> std::path::PathBuf {
    s.provenance_file()
}

fn corrupt_backups(s: &SkillStore) -> Vec<String> {
    fs::read_dir(s.home())
        .unwrap()
        .flatten()
        .filter_map(|e| e.file_name().to_str().map(str::to_owned))
        .filter(|n| n.starts_with("skill-provenance.json.corrupt-"))
        .collect()
}

#[test]
fn an_unstamped_name_is_unknown_and_a_stamp_round_trips_in_insertion_order() {
    let (_t, s) = fixture();
    assert_eq!(s.skill_provenance("a"), None);
    assert!(s.stamp_skill_provenance_human("b"));
    assert!(s.stamp_skill_provenance_agent("a"));
    assert!(s.stamp_skill_provenance_human("a"));
    assert_eq!(read(&map_file(&s)), r#"{"b":"human","a":"human"}"#);
    assert_eq!(s.skill_provenance("a"), Some(Provenance::Human));
    assert!(s.clear_skill_provenance("b"));
    assert!(s.clear_skill_provenance("never-stamped"), "clearing an absent stamp is a success with no write");
    assert_eq!(read(&map_file(&s)), r#"{"a":"human"}"#);
}

#[test]
fn a_name_shaped_like_a_prototype_member_reads_unknown_until_it_is_stamped() {
    let (_t, s) = fixture();
    for n in ["constructor", "tostring", "hasownproperty"] {
        assert_eq!(s.skill_provenance(n), None);
    }
    assert!(s.stamp_skill_provenance_agent("constructor"));
    assert_eq!(s.skill_provenance("constructor"), Some(Provenance::Agent));
}

#[test]
fn an_entry_that_is_neither_stamp_is_dropped_on_read() {
    let (_t, s) = fixture();
    write(&map_file(&s), r#"{"a":"agent","b":"root","c":5,"d":"human"}"#);
    let map = s.read_provenance_map();
    assert_eq!(map.names().collect::<Vec<_>>(), ["a", "d"]);
}

#[test]
fn a_corrupt_file_is_moved_aside_and_only_unambiguous_agent_stamps_survive() {
    let (_t, s) = fixture();
    write(&map_file(&s), r#"{"keeps-agent":"agent","dup":"agent","dup":"human", "human-only": "human", "spaced"  :  "agent" BROKEN"#);
    let map = s.read_provenance_map();
    assert_eq!(map.names().collect::<Vec<_>>(), ["keeps-agent", "spaced"]);
    assert_eq!(map.get("dup"), None, "a name the bytes also bind to human is skipped");
    assert_eq!(map.get("human-only"), None, "a human stamp is never salvaged");
    assert_eq!(corrupt_backups(&s).len(), 1, "the corrupt bytes were not kept");
    assert_eq!(read(&map_file(&s)), r#"{"keeps-agent":"agent","spaced":"agent"}"#, "the salvage is persisted into the fresh file");
}

#[test]
fn a_file_that_is_valid_json_but_not_an_object_is_corrupt_too() {
    let (_t, s) = fixture();
    for text in ["[]", "5", "null", "\"x\""] {
        write(&map_file(&s), text);
        assert_eq!(s.read_provenance_map(), ProvenanceMap::default(), "{text}");
        assert!(!map_file(&s).exists() || read(&map_file(&s)) != text, "{text} was left in place");
    }
}

#[test]
fn a_write_never_overwrites_a_file_that_is_still_corrupt() {
    let (_t, s) = fixture();
    write(&map_file(&s), "{not json");
    let mut map = ProvenanceMap::default();
    map.set("x", Provenance::Human);
    assert!(!s.write_provenance_map(&map));
    assert_eq!(read(&map_file(&s)), "{not json");
}

#[test]
fn the_salvage_scan_matches_the_quoted_name_colon_quoted_stamp_shape_with_javascript_whitespace() {
    let hits = |t: &str, stamp: &str| names_stamped(t, stamp);
    assert_eq!(hits("\"a\":\"agent\" \"b\"\u{a0}:\u{feff}\"agent\"", "agent"), ["a", "b"]);
    assert!(hits("\"A\":\"agent\"", "agent").is_empty(), "uppercase is not a skill name");
    assert!(hits("\"-a\":\"agent\"", "agent").is_empty(), "a name cannot start with a hyphen");
    assert!(hits(&format!("\"{}\":\"agent\"", "a".repeat(65)), "agent").is_empty());
    assert_eq!(hits(&format!("\"{}\":\"agent\"", "a".repeat(64)), "agent").len(), 1);
    assert!(hits("\"a\":\"agents\"", "agent").is_empty());
    assert_eq!(hits("\"é\" \"b\":\"human\"", "human"), ["b"], "a multi-byte character before a match does not break the scan");
}
