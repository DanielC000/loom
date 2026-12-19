use super::{is_line_terminator, Glob, Piece};

/// The reference's 50-row semantics table (primary `project-memory-trigger-glob-linear.mjs`: 40 rows plus 10 U+2028/U+2029 rows), in its order, with
/// two `\r` rows of our own after the `\n` pair: `[glob, token, expected]`.
const TABLE: &[(&str, &str, bool)] = &[
    ("packages/web/src/App.tsx", "packages/web/src/App.tsx", true),
    ("packages/web/src/App.tsx", "packages/web/src/app.tsx", false),
    ("packages/web/src/App.tsx", "xpackages/web/src/App.tsx", false),
    ("packages/web/src/App.tsx", "packages/web/src/App.tsxx", false),
    ("packages/web/src/App.tsx", "packages/web/src/AppXtsx", false),
    ("packages/*/src", "packages/web/src", true),
    ("packages/*/src", "packages/a/b/src", false),
    ("packages/*", "packages/web/x", false),
    ("packages/*", "packages/", true),
    ("packages/**", "packages/a/b/c.ts", true),
    ("packages/**", "packages/", true),
    ("packages/**", "packages", false),
    ("**/db.ts", "db.ts", true),
    ("**/db.ts", "a/b/db.ts", true),
    ("**/db.ts", "a/b/xdb.ts", false),
    ("a/**/b", "a/b", true),
    ("a/**/b", "a/x/y/b", true),
    ("a/**/b", "a/xb", false),
    ("a**b", "a/x/b", true),
    ("a**b", "ab", true),
    ("a/**b", "a/x/yb", true),
    ("a**/b", "ax/y/b", true),
    ("*.ts", "src/db.ts", true),
    ("*.ts", "db.ts", true),
    ("*.ts", "src/db.tsx", false),
    ("*.ts", "a/b/c.ts", true),
    ("src/*.ts", "src/a/b.ts", false),
    ("a/?/c", "a/b/c", true),
    ("a/?/c", "a//c", false),
    ("a/?/c", "a/bb/c", false),
    ("a?c", "a/c", false),
    ("a.b+c", "a.b+c", true),
    ("a.b+c", "aXb+c", false),
    ("(a)|[b]{1}^$\\", "(a)|[b]{1}^$\\", true),
    ("a.b", "a.b/", false),
    ("", "", true),
    ("", "a", false),
    ("***", "a/b", true),
    ("a*", "a\nb", true),
    ("a**", "a\nb", false),
    ("a*", "a\r", true),
    ("a**", "a\r", false),
    ("a*", "a\u{2028}b", true),
    ("a*", "a\u{2029}b", true),
    ("a**", "a\u{2028}b", false),
    ("a**", "a\u{2029}b", false),
    ("a?b", "a\u{2028}b", true),
    ("a?b", "a\u{2029}b", true),
    ("a/**/b", "a/x\u{2028}y/b", false),
    ("a/**/b", "a/x\u{2029}y/b", false),
    ("**/b", "\u{2028}/b", false),
    ("**/b", "x\u{2028}/b", false),
];

#[test]
fn the_reference_semantics_table_holds_row_for_row() {
    for (glob, token, expected) in TABLE {
        assert_eq!(Glob::new(glob).matches(token), *expected, "glob {glob:?} over {token:?}");
    }
}

#[test]
fn a_surrogate_pair_is_two_code_units_as_in_the_reference() {
    let rows = [
        ("a?b", "a\u{1F600}b", false),
        ("a??b", "a\u{1F600}b", true),
        ("a?", "a\u{1F600}", false),
        ("a*b", "a\u{1F600}b", true),
        ("a\u{1F600}b", "a\u{1F600}b", true),
        ("a\u{1F600}b", "a\u{1F601}b", false),
        ("a**b", "a\u{1F600}b", true),
    ];
    for (glob, token, expected) in rows {
        assert_eq!(Glob::new(glob).matches(token), expected, "glob {glob:?} over {token:?}");
    }
}

#[test]
fn only_the_four_line_terminators_stop_a_double_star() {
    for unit in 0u16..=0x2100 {
        let expected = matches!(unit, 0x0A | 0x0D | 0x2028 | 0x2029);
        assert_eq!(is_line_terminator(unit), expected, "unit {unit:#06x}");
    }
}

/// Plain backtracking over the same pieces: slow, obviously right, and only ever run on tiny inputs.
fn oracle(pieces: &[Piece], token: &[u16]) -> bool {
    let Some((first, rest)) = pieces.split_first() else { return token.is_empty() };
    let slash = u16::from(b'/');
    match *first {
        Piece::Literal(c) => token.first() == Some(&c) && oracle(rest, &token[1..]),
        Piece::AnyOne => token.first().is_some_and(|u| *u != slash) && oracle(rest, &token[1..]),
        Piece::AnyRun => (0..=token.iter().take_while(|u| **u != slash).count()).any(|n| oracle(rest, &token[n..])),
        Piece::AnyDepth => (0..=token.iter().take_while(|u| !is_line_terminator(**u)).count()).any(|n| oracle(rest, &token[n..])),
        Piece::OptionalDirs => {
            let mut reachable = token.iter().enumerate().take_while(|(_, u)| !is_line_terminator(**u));
            oracle(rest, token) || reachable.any(|(i, u)| *u == slash && oracle(rest, &token[i + 1..]))
        }
    }
}

fn every_string(alphabet: &[&str], max_len: usize) -> Vec<String> {
    let mut all = vec![String::new()];
    let mut layer = vec![String::new()];
    for _ in 0..max_len {
        layer = layer.iter().flat_map(|s| alphabet.iter().map(move |c| format!("{s}{c}"))).collect();
        all.extend(layer.iter().cloned());
    }
    all
}

#[test]
fn the_table_matcher_agrees_with_plain_backtracking_over_every_small_glob_and_token() {
    let globs = every_string(&["a", "b", "/", "*", "?", "."], 4);
    let tokens = every_string(&["a", "b", "/", ".", "\n"], 5);
    let units: Vec<Vec<u16>> = tokens.iter().map(|t| t.encode_utf16().collect()).collect();
    let mut compared = 0usize;
    for glob in &globs {
        let compiled = Glob::new(glob);
        for (token, token_units) in tokens.iter().zip(&units) {
            assert_eq!(compiled.matches(token), oracle(&compiled.0, token_units), "glob {glob:?} over {token:?}");
            compared += 1;
        }
    }
    assert_eq!(compared, globs.len() * tokens.len());
}

#[test]
fn many_stars_over_a_long_token_cost_exactly_pieces_times_length_plus_one() {
    let (stars, token_len) = (40, 400);
    let glob = Glob::new(&format!("x/{}b", "a*".repeat(stars)));
    let token = format!("x/{}", "a".repeat(token_len));
    let pieces = 2 + 2 * stars + 1;
    assert_eq!(glob.0.len(), pieces);
    let (matched, steps) = glob.matches_counting_steps(&token);
    assert!(!matched);
    assert_eq!(steps, pieces * (token.len() + 1));
}

/// A coarse production-path guard only: a reintroduced backtracker would hang this test, not fail an assertion.
#[test]
fn a_many_star_trigger_over_a_long_path_token_returns_false_through_the_production_entry() {
    let glob = format!("x/{}b", "a*".repeat(40));
    let kickoff = format!("see x/{} for details", "a".repeat(400));
    assert!(!crate::project_memory::trigger_matches_kickoff(&glob, &kickoff));
}

#[test]
fn the_cost_is_pieces_times_length_plus_one_for_every_shape_of_input() {
    for (glob, token) in [("**/*.ts", "a/b/c/d.ts"), ("a/**/b/**/c", "a/x/b/y/c"), ("", ""), ("a?c", "abc"), ("**", "\n\n\n")] {
        let glob = Glob::new(glob);
        let (_, steps) = glob.matches_counting_steps(token);
        assert_eq!(steps, glob.0.len() * (token.encode_utf16().count() + 1), "{token:?}");
    }
}
