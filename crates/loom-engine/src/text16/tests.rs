use super::*;

fn s(u: &[u16]) -> String {
    lossy(u)
}

#[test]
fn js_whitespace_has_the_bom_and_not_the_next_line_character() {
    // host.ts:1248 `\s`; ECMAScript WhiteSpace and LineTerminator
    assert!(is_js_space(0xFEFF));
    assert!(is_js_space(0xA0));
    assert!(is_js_space(0x2028));
    assert!(is_js_space(0x0B));
    assert!(!is_js_space(0x85));
    assert!(!is_js_space(0x200B));
    assert!(!is_js_space(0x180E));
}

#[test]
fn trim_uses_the_javascript_set_on_both_ends() {
    let u = units("\u{feff} \t body \r\n\u{0085}");
    assert_eq!(s(trim(&u)), "body \r\n\u{0085}");
    assert_eq!(s(trim_end(&units("a \n"))), "a");
    assert_eq!(s(trim_end(&units(" \n"))), "");
    assert_eq!(s(trim(&units("  "))), "");
}

#[test]
fn csi_strip_removes_complete_sequences_and_keeps_an_unterminated_one() {
    // host.ts:1244
    assert_eq!(s(&strip_csi(&units("\u{1b}[31mred\u{1b}[0m"))), "red");
    assert_eq!(s(&strip_csi(&units("\u{1b}[2;3Hx\u{1b}[?25l\u{1b}[1 q"))), "x");
    assert_eq!(s(&strip_csi(&units("x\u{1b}[12"))), "x\u{1b}[12");
    assert_eq!(s(&strip_csi(&units("x\u{1b}[1;\u{7}y"))), "x\u{1b}[1;\u{7}y");
    assert_eq!(s(&strip_csi(&units("x\u{1b}[ "))), "x\u{1b}[ ");
    // an intermediate then a letter IS complete: ESC [ space b
    assert_eq!(s(&strip_csi(&units("a\u{1b}[ broken\u{1b}[999 tail"))), "arokenail");
    assert_eq!(s(&strip_csi(&units("\u{1b}["))), "\u{1b}[");
}

#[test]
fn charset_and_keypad_escapes_are_stripped_by_the_other_pass_only() {
    // host.ts:1749
    assert_eq!(s(&strip_other(&units("a\u{1b}(Bb\u{1b})0c\u{1b}=d\u{1b}>e"))), "abcde");
    assert_eq!(s(&strip_other(&units("\u{1b}(!x\u{1b}z"))), "\u{1b}(!x\u{1b}z");
    assert_eq!(s(&strip_csi(&units("\u{1b}(B"))), "\u{1b}(B");
}

#[test]
fn index_helpers_count_code_units() {
    let u = units("😀ab😀");
    assert_eq!(u.len(), 6);
    assert_eq!(index_of(&u, &units("ab")), Some(2));
    assert_eq!(last_index_of(&u, &units("😀")), Some(4));
    assert_eq!(index_of(&u, &[]), Some(0));
    assert_eq!(index_of(&u, &units("zz")), None);
}
