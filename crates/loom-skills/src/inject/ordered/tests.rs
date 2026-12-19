use serde_json::json;

use super::*;

#[test]
fn integer_like_keys_list_first_and_numerically_and_the_rest_keep_insertion_order() {
    let mut o = Ordered::default();
    for k in ["zeta", "42", "alpha", "7", "007", "0", "4294967295"] {
        o.insert(k, 1);
    }
    let keys: Vec<&str> = o.in_js_order().into_iter().map(|(k, _)| k).collect();
    assert_eq!(keys, ["0", "7", "42", "zeta", "alpha", "007", "4294967295"]);
}

#[test]
fn an_insert_of_an_existing_key_keeps_its_position_and_a_removed_key_goes_to_the_end_when_set_again() {
    let mut o = Ordered::default();
    o.insert("a", 1);
    o.insert("b", 2);
    o.insert("a", 3);
    assert_eq!(o.keys(), ["a", "b"]);
    assert_eq!(o.get("a"), Some(&3));
    o.remove("a");
    o.insert("a", 4);
    assert_eq!(o.keys(), ["b", "a"]);
}

#[test]
fn parsed_object_entries_follow_object_entries_order() {
    let v: Value = serde_json::from_str(r#"{"b":1,"2":2,"a":3,"1":4}"#).unwrap();
    let keys: Vec<&str> = js_entries(v.as_object().unwrap()).into_iter().map(|(k, _)| k.as_str()).collect();
    assert_eq!(keys, ["1", "2", "b", "a"]);
    let mut o = Ordered::default();
    o.insert("x", 1);
    o.insert("3", 2);
    assert_eq!(to_json_object(&o, |n| json!(n)).to_string(), r#"{"3":2,"x":1}"#);
}
