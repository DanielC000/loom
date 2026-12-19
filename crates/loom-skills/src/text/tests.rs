use super::*;

#[test]
fn a_name_is_a_lowercase_kebab_slug_of_at_most_64_characters() {
    for ok in ["a", "0", "loom-pickup", "a-", "9-9", &"a".repeat(64)] {
        assert!(is_valid_skill_name(ok), "{ok}");
    }
    for bad in ["", "-a", "A", "a_b", "a b", "a.b", "a/b", "..", ".", "a\\b", "é", &"a".repeat(65), "a\n", "constructor "] {
        assert!(!is_valid_skill_name(bad), "{bad:?}");
    }
    assert!(is_valid_skill_name("constructor"), "a name that shadows a JavaScript prototype member is an ordinary name");
}

#[test]
fn the_comparison_ignores_line_endings_trailing_blanks_and_final_newlines_only() {
    assert_eq!(normalize_for_compare("a \t\r\nb\r\n\r\n"), "a\nb");
    assert_eq!(normalize_for_compare("a\rb"), "a\nb");
    assert_eq!(normalize_for_compare("a\n\nb"), "a\n\nb");
    assert_eq!(normalize_for_compare("  a"), "  a");
    assert_ne!(normalize_for_compare("a b"), normalize_for_compare("a  b"));
    assert_eq!(normalize_for_compare(""), "");
}

#[test]
fn the_description_is_the_first_description_line_of_the_first_block_trimmed() {
    assert_eq!(description_of("---\nname: x\ndescription:   Hello there  \n---\nbody"), "Hello there");
    assert_eq!(description_of("---\r\ndescription: crlf\r\n---\r\n"), "crlf");
    assert_eq!(description_of("no frontmatter\ndescription: nope"), "");
    assert_eq!(description_of("---\nname: x\n---\ndescription: in the body"), "");
    assert_eq!(description_of("---\nname: x\n"), "", "an unclosed block has no description");
    assert_eq!(description_of("---\ndescription:\n---\n"), "", "an empty value");
}

#[test]
fn the_description_value_may_start_on_the_next_line_because_the_blank_run_may_cross_lines() {
    assert_eq!(description_of("---\ndescription:\nfoo\n---\n"), "foo");
    assert_eq!(description_of("---\ndescription: a\ndescription: b\n---\n"), "a");
    assert_eq!(description_of("---\n  description: indented\n---\n"), "");
}

#[test]
fn the_hash_is_the_first_sixteen_hex_digits_of_the_sha256_of_the_bytes() {
    assert_eq!(content_hash("abc"), "ba7816bf8f01cfea");
    assert_eq!(content_hash(""), "e3b0c44298fc1c14");
    assert_ne!(content_hash("a\n"), content_hash("a\r\n"), "the raw bytes count: a whitespace change must invalidate the token");
}

#[test]
fn the_template_is_the_reference_text() {
    assert_eq!(
        skill_template("my-skill"),
        "---\nname: my-skill\ndescription: \n---\n\n# my-skill\n\nDescribe when this skill triggers and the steps to follow.\n"
    );
}
