use std::fs;

use serde_json::json;

use super::*;
use crate::testing::Tmp;

fn read_text(content: &str, sid: &str) -> Manifest {
    let t = Tmp::new();
    let p = t.path().join("m.json");
    fs::write(&p, content).unwrap();
    read_manifest(&p, sid)
}

#[test]
fn a_manifest_is_read_per_session_with_every_entry_validated() {
    let m = read_text(r#"{"s1":["a","../x","","B","a/b","ok-2"],"s2":"nope","s3":[1,null,"c"]}"#, "me");
    assert_eq!(m.get("s1"), Some(&vec!["a".to_owned(), "ok-2".to_owned()]));
    assert_eq!(m.get("s2"), Some(&Vec::new()));
    assert_eq!(m.get("s3"), Some(&vec!["c".to_owned()]));
}

#[test]
fn a_legacy_array_becomes_the_current_sessions_record_and_anything_else_reads_as_empty() {
    assert_eq!(read_text(r#"["a","../b"]"#, "me").get("me"), Some(&vec!["a".to_owned()]));
    for bad in ["{not json", "5", "null", "\"s\"", ""] {
        assert!(read_text(bad, "me").is_empty(), "{bad:?}");
    }
    let t = Tmp::new();
    assert!(read_manifest(&t.path().join("absent.json"), "me").is_empty());
}

#[test]
fn a_manifest_is_written_in_the_order_a_javascript_object_lists_its_keys() {
    let mut m = Manifest::default();
    m.insert("zeta", vec!["a".into()]);
    m.insert("10", vec![]);
    m.insert("9", vec!["b".into()]);
    assert_eq!(manifest_json(&m).to_string(), r#"{"9":["b"],"10":[],"zeta":["a"]}"#);
    assert_eq!(manifest_json(&Manifest::default()), json!({}));
}

#[test]
fn only_a_valid_kebab_slug_is_a_safe_entry() {
    for ok in ["a", "a-b", "0", "x".repeat(64).as_str()] {
        assert!(is_safe_entry(ok), "{ok}");
    }
    for bad in ["", "-a", "A", "a_b", "a.b", "..", ".", "a/b", "a\\b", "x".repeat(65).as_str()] {
        assert!(!is_safe_entry(bad), "{bad}");
    }
}
