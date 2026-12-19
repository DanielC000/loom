use super::*;

fn keys(object: &Object) -> Vec<&str> {
    object.members.iter().map(|m| m.key.as_str()).collect()
}

#[test]
fn every_member_keeps_its_exact_value_text_including_what_serde_json_refuses() {
    let deep = format!("{}{}", "[".repeat(300), "]".repeat(300));
    let lone = format!("\"a{}b\"", "\\ud800");
    let text = format!("{{ \"n\" : 1e400 , \"s\":{lone},\"deep\":{deep}, \"o\":{{\"x\" : [ 1 , 2 ]}} }}");
    let object = scan_root(&text).unwrap();
    assert_eq!(keys(&object), ["n", "s", "deep", "o"]);
    let value = |key: &str| text[object.last(key).unwrap().value.clone()].to_owned();
    assert_eq!(value("n"), "1e400");
    assert_eq!(value("s"), lone);
    assert_eq!(value("deep"), deep);
    assert_eq!(value("o"), "{\"x\" : [ 1 , 2 ]}");
}

#[test]
fn the_last_of_a_duplicate_key_is_the_one_read() {
    let text = r#"{"a":1,"b":2,"a":3}"#;
    let object = scan_root(text).unwrap();
    assert_eq!(&text[object.last("a").unwrap().value.clone()], "3");
}

#[test]
fn a_key_is_decoded_so_an_escaped_spelling_finds_its_member() {
    let text = r#"{"pro\u006aects":1}"#;
    assert!(scan_root(text).unwrap().last("projects").is_some());
}

#[test]
fn a_malformed_or_truncated_text_is_refused() {
    for bad in [
        "",
        "{",
        "}",
        "[]",
        "null",
        "\u{feff}{}",
        "{\"a\"",
        "{\"a\":",
        "{\"a\":1",
        "{\"a\":1,",
        "{\"a\":1,}",
        "{\"a\" 1}",
        "{a:1}",
        "{\"a\":[1,]}",
        "{\"a\":[1}",
        "{\"a\":{]}",
        "{\"a\":\"x}",
        "{\"a\":\"\\q\"}",
        "{\"a\":01}",
        "{\"a\":tru}",
        "{\"a\":1}x",
        "{\"a\":1}{}",
        "{\"a\":\"\u{1}\"}",
        "{\"a\":[1 2]}",
        "{\"a\":{\"b\" 1}}",
    ] {
        assert!(scan_root(bad).is_err(), "{bad:?}");
    }
    for good in ["{}", " \n{ }\r\n", "{\"a\":[]}", "{\"a\":{}}", "{\"a\":[[],{}]}", "{\"a\":true,\"b\":false,\"c\":null,\"d\":-0.5e-3}"] {
        assert!(scan_root(good).is_ok(), "{good:?}");
    }
}

#[test]
fn a_non_ascii_byte_where_a_value_should_start_is_refused_not_a_panic() {
    assert!(scan_root("{\"a\":é}").is_err());
}

#[test]
fn setting_an_existing_member_replaces_only_its_value_text() {
    let text = "{ \"a\" : 1e400 ,\n  \"b\": [ 1 ],  \"c\":2 }";
    let object = scan_root(text).unwrap();
    assert_eq!(set_member(text, &object, 2, "b", "{\n  \"x\": 1\n}"), "{ \"a\" : 1e400 ,\n  \"b\": {\n    \"x\": 1\n  },  \"c\":2 }");
}

#[test]
fn setting_a_new_member_appends_it_after_the_last_and_changes_nothing_else() {
    let text = "{\n  \"a\": 1e400\n}";
    let object = scan_root(text).unwrap();
    assert_eq!(set_member(text, &object, 2, "p", "{}"), "{\n  \"a\": 1e400,\n  \"p\": {}\n}");
}

#[test]
fn setting_a_member_of_an_empty_object_lays_it_out_one_level_in() {
    for empty in ["{}", "{ }", "{\n}"] {
        let object = scan_root(empty).unwrap();
        assert_eq!(set_member(empty, &object, 2, "p", "{}"), "{\n  \"p\": {}\n}", "{empty:?}");
    }
    let nested = "{\"projects\":{}}";
    let root = scan_root(nested).unwrap();
    let projects = scan_object(nested, root.last("projects").unwrap().value.start).unwrap();
    assert_eq!(
        set_member(nested, &projects, 4, "k", "{\n  \"t\": true\n}"),
        "{\"projects\":{\n    \"k\": {\n      \"t\": true\n    }\n  }}"
    );
}

#[test]
fn a_key_with_a_quote_or_a_backslash_is_written_escaped() {
    let object = scan_root("{}").unwrap();
    let out = set_member("{}", &object, 2, "a\"b\\c", "1");
    assert!(scan_root(&out).unwrap().last("a\"b\\c").is_some(), "{out}");
}
