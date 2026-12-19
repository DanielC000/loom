//! Reading the workspace's Rust sources and TOML: file walking, a lexer-lite that blanks comments and string literals, and the token views the scans share.

use std::fs;
use std::path::{Path, PathBuf};

pub fn read(path: &Path) -> Result<String, String> {
    fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))
}

/// Directories that hold no member source, by full path under the workspace root: cargo's target directory, VCS data, JS tooling, and the tool crate's fixture crates, which are deliberately not members.
fn skipped_dirs(root: &Path, target_dir: Option<&Path>) -> Vec<PathBuf> {
    let mut skipped: Vec<PathBuf> = [".git", "node_modules", "target", "xtask/fixtures"].iter().map(|d| root.join(d)).collect();
    skipped.extend(target_dir.filter(|t| t.starts_with(root)).map(Path::to_path_buf));
    skipped
}

/// Every file under `dir`. Symlinks are an error and are never followed.
pub fn files(root: &Path, dir: &Path) -> Result<Vec<PathBuf>, String> {
    walk(dir, &env_skipped_dirs(root))
}

/// The skipped directories for the process's own `CARGO_TARGET_DIR`.
pub fn env_skipped_dirs(root: &Path) -> Vec<PathBuf> {
    let target_dir = std::env::var_os("CARGO_TARGET_DIR").map(PathBuf::from);
    skipped_dirs(root, target_dir.as_deref())
}

pub fn rust_files(root: &Path, dir: &Path) -> Result<Vec<PathBuf>, String> {
    Ok(files(root, dir)?.into_iter().filter(|p| p.extension().is_some_and(|e| e == "rs")).collect())
}

fn walk(dir: &Path, skipped: &[PathBuf]) -> Result<Vec<PathBuf>, String> {
    let read_err = |e: std::io::Error| format!("{}: {e}", dir.display());
    let mut out = Vec::new();
    for entry in fs::read_dir(dir).map_err(read_err)? {
        let entry = entry.map_err(read_err)?;
        let path = entry.path();
        let kind = entry.file_type().map_err(read_err)?;
        if kind.is_symlink() {
            return Err(format!("{}: a symlink inside a workspace member is refused; the scans never follow one", path.display()));
        } else if kind.is_dir() {
            if !skipped.contains(&path) {
                out.extend(walk(&path, skipped)?);
            }
        } else {
            out.push(path);
        }
    }
    Ok(out)
}

/// `dir` and each of its parents up to and including `root`, nearest first.
pub fn dirs_up_to(root: &Path, dir: &Path) -> Vec<PathBuf> {
    dir.ancestors().take_while(|a| a.starts_with(root)).map(Path::to_path_buf).collect()
}

/// The text with comments, string literals and character literals replaced by spaces; newlines survive so line numbers hold.
pub fn blank_comments_and_strings(src: &str) -> String {
    let c: Vec<char> = src.chars().collect();
    let mut out = String::with_capacity(src.len());
    let mut i = 0;
    let blank = |out: &mut String, ch: char| out.push(if ch == '\n' { '\n' } else { ' ' });
    while i < c.len() {
        let at = |k: usize| c.get(i + k).copied().unwrap_or('\0');
        if at(0) == '/' && at(1) == '/' {
            while i < c.len() && c[i] != '\n' {
                out.push(' ');
                i += 1;
            }
        } else if at(0) == '/' && at(1) == '*' {
            let mut depth = 0;
            while i < c.len() {
                if c[i] == '/' && c.get(i + 1) == Some(&'*') {
                    depth += 1;
                    out.push_str("  ");
                    i += 2;
                } else if c[i] == '*' && c.get(i + 1) == Some(&'/') {
                    depth -= 1;
                    out.push_str("  ");
                    i += 2;
                    if depth == 0 {
                        break;
                    }
                } else {
                    blank(&mut out, c[i]);
                    i += 1;
                }
            }
        } else if let Some((hashes, len)) = raw_string_open(&c, i) {
            for _ in 0..len {
                out.push(' ');
            }
            i += len;
            while i < c.len() {
                if c[i] == '"' && (0..hashes).all(|k| c.get(i + 1 + k) == Some(&'#')) {
                    for _ in 0..=hashes {
                        out.push(' ');
                    }
                    i += 1 + hashes;
                    break;
                }
                blank(&mut out, c[i]);
                i += 1;
            }
        } else if at(0) == '"' {
            out.push(' ');
            i += 1;
            while i < c.len() && c[i] != '"' {
                if c[i] == '\\' && i + 1 < c.len() {
                    blank(&mut out, c[i]);
                    i += 1;
                }
                blank(&mut out, c[i]);
                i += 1;
            }
            if i < c.len() {
                out.push(' ');
                i += 1;
            }
        } else if let Some(len) = char_literal_len(&c, i) {
            for _ in 0..len {
                out.push(' ');
            }
            i += len;
        } else {
            out.push(c[i]);
            i += 1;
        }
    }
    out
}

/// `r"`, `r#"`, `br"`, `cr#"` ...: the number of hashes and the length of the opener.
fn raw_string_open(c: &[char], i: usize) -> Option<(usize, usize)> {
    let mut k = i;
    if matches!(c.get(k), Some('b' | 'c')) {
        k += 1;
    }
    if c.get(k) != Some(&'r') || (i > 0 && (c[i - 1].is_alphanumeric() || c[i - 1] == '_')) {
        return None;
    }
    k += 1;
    let hashes = c[k..].iter().take_while(|&&x| x == '#').count();
    (c.get(k + hashes) == Some(&'"')).then_some((hashes, k + hashes + 1 - i))
}

/// The length of the character literal opening at `i`, `None` for a lifetime or any other quote: `'x'`, `'\''`, `'\x41'` and `'\u{27}'` are literals, `'a` is not.
fn char_literal_len(c: &[char], i: usize) -> Option<usize> {
    if c.get(i) != Some(&'\'') {
        return None;
    }
    let close = match c.get(i + 1)? {
        '\\' => match c.get(i + 2)? {
            'u' => i + 3 + c.get(i + 3..)?.iter().position(|&x| x == '}')? + 1,
            'x' => i + 5,
            _ => i + 3,
        },
        _ => i + 2,
    };
    (c.get(close) == Some(&'\'')).then_some(close + 1 - i)
}

pub fn parse_toml(text: &str, what: &str) -> Result<toml::Table, String> {
    text.parse::<toml::Table>().map_err(|e| format!("{what}: not valid TOML: {}", e.message()))
}

/// Every string anywhere in a TOML value, arrays and nested tables included.
pub fn strings_in(value: &toml::Value, out: &mut Vec<String>) {
    match value {
        toml::Value::String(s) => out.push(s.clone()),
        toml::Value::Array(items) => items.iter().for_each(|v| strings_in(v, out)),
        toml::Value::Table(t) => t.values().for_each(|v| strings_in(v, out)),
        _ => {}
    }
}

/// A maximal run of identifier characters, with the line it starts on.
pub struct Word {
    pub text: String,
    pub start: usize,
    pub end: usize,
    pub line: usize,
}

pub fn words(code: &[char]) -> Vec<Word> {
    let mut out = Vec::new();
    let mut line = 1;
    let mut i = 0;
    while i < code.len() {
        if code[i] == '\n' {
            line += 1;
        }
        if is_ident_char(code[i]) && (i == 0 || !is_ident_char(code[i - 1])) {
            let end = i + code[i..].iter().take_while(|&&x| is_ident_char(x)).count();
            out.push(Word { text: code[i..end].iter().collect(), start: i, end, line });
            i = end;
        } else {
            i += 1;
        }
    }
    out
}

/// Each attribute's `[...]` body (after `#` or `#!`) with the line it starts on.
pub fn attributes(code: &[char]) -> Vec<(usize, &[char])> {
    let mut out = Vec::new();
    let mut line = 1;
    let mut i = 0;
    while i < code.len() {
        if code[i] == '\n' {
            line += 1;
        }
        if code[i] == '#' {
            let open = code[i + 1..].iter().position(|c| !c.is_whitespace() && *c != '!').map(|p| i + 1 + p);
            if let Some(open) = open.filter(|&o| code[o] == '[') {
                let end = matching_bracket(code, open);
                out.push((line, &code[open..end]));
                line += code[i..end].iter().filter(|&&c| c == '\n').count();
                i = end;
                continue;
            }
        }
        i += 1;
    }
    out
}

fn matching_bracket(code: &[char], open: usize) -> usize {
    let mut depth = 0;
    for (k, c) in code.iter().enumerate().skip(open) {
        match c {
            '[' => depth += 1,
            ']' => {
                depth -= 1;
                if depth == 0 {
                    return k + 1;
                }
            }
            _ => {}
        }
    }
    code.len()
}

pub fn is_ident_char(ch: char) -> bool {
    ch.is_alphanumeric() || ch == '_'
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tree(tag: &str, files: &[&str]) -> PathBuf {
        let root = std::env::temp_dir().join(format!("xtask-walk-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        for f in files {
            let path = root.join(f);
            assert!(path.parent().is_some_and(|d| fs::create_dir_all(d).is_ok()) && fs::write(&path, "").is_ok(), "{f}");
        }
        root
    }

    fn listed(root: &Path, dir: &str, target_dir: Option<&Path>) -> Vec<String> {
        let mut files: Vec<String> = walk(&root.join(dir), &skipped_dirs(root, target_dir))
            .unwrap_or_default()
            .iter()
            .map(|p| p.strip_prefix(root).unwrap_or(p).to_string_lossy().replace(std::path::MAIN_SEPARATOR, "/"))
            .collect();
        files.sort();
        files
    }

    #[test]
    fn only_the_roots_own_target_and_the_tool_fixtures_are_skipped() {
        let root = tree(
            "skip",
            &[
                "target/debug/gen.rs",
                "crates/a/src/target/mod.rs",
                "crates/a/target/x.rs",
                "crates/a/src/lib.rs",
                "crates/a/src/xtask/fixtures/y.rs",
                "xtask/fixtures/m/src/lib.rs",
                "xtask/src/main.rs",
                "node_modules/n.rs",
            ],
        );
        let all = listed(&root, "", None);
        let own_target = root.join("outside-name");
        let custom = listed(&root, "", Some(&own_target));
        let _ = fs::remove_dir_all(&root);
        assert_eq!(
            all,
            [
                "crates/a/src/lib.rs",
                "crates/a/src/target/mod.rs",
                "crates/a/src/xtask/fixtures/y.rs",
                "crates/a/target/x.rs",
                "xtask/src/main.rs"
            ]
        );
        assert_eq!(all, custom);
    }

    #[test]
    fn a_target_dir_inside_the_root_is_skipped_and_one_outside_is_ignored() {
        let root = tree("cargo-target", &["build-out/x.rs", "crates/a/lib.rs"]);
        let inside = root.join("build-out");
        let elsewhere = std::env::temp_dir().join("xtask-elsewhere");
        let with = listed(&root, "", Some(&inside));
        let without = listed(&root, "", Some(&elsewhere));
        let _ = fs::remove_dir_all(&root);
        assert_eq!(with, ["crates/a/lib.rs"]);
        assert_eq!(without, ["build-out/x.rs", "crates/a/lib.rs"]);
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_is_refused_not_followed_even_when_it_loops() {
        let root = tree("link", &["crates/a/src/lib.rs"]);
        let loop_link = root.join("crates").join("a").join("src").join("loop");
        assert!(std::os::unix::fs::symlink(root.join("crates"), &loop_link).is_ok());
        let found = walk(&root.join("crates"), &[]);
        let _ = fs::remove_dir_all(&root);
        assert!(found.is_err_and(|e| e.contains("symlink")));
    }

    #[test]
    fn the_chain_from_a_member_to_the_root_includes_both_ends() {
        let root = Path::new("/w");
        let dirs = dirs_up_to(root, &root.join("crates").join("a"));
        assert_eq!(dirs, [root.join("crates").join("a"), root.join("crates"), root.to_path_buf()]);
        assert_eq!(dirs_up_to(root, Path::new("/elsewhere/x")), Vec::<PathBuf>::new());
    }

    #[test]
    fn comments_and_strings_are_blanked_and_code_stays() {
        let src = "let a = 1; // allow(unsafe_code)\n/* allow(unsafe_code) */ let b = \"allow(unsafe_code)\"; let c = r#\"x\"y\"#; let d = '\"'; let e: &'a str;";
        let out = blank_comments_and_strings(src);
        assert!(!out.contains("unsafe_code"));
        assert!(out.contains("let a = 1;") && out.contains("let b") && out.contains("let e: &'a str;"));
        assert_eq!(out.lines().count(), src.lines().count());
    }

    #[test]
    fn an_escaped_quote_char_does_not_open_a_string() {
        let src = "fn q() -> (char, char) { ('\\'', '\"') }\nfn u() { unsafe {} }\nfn c() -> &'static str { \"\" }";
        let out = blank_comments_and_strings(src);
        assert!(out.contains("fn u() { unsafe {} }") && out.contains("fn c() -> &'static str"), "{out}");
        assert_eq!(out.lines().count(), src.lines().count());
    }

    #[test]
    fn every_char_literal_spelling_is_blanked_whole() {
        for lit in ["'\\''", "'\\\\'", "'\"'", "'\\u{27}'", "'\\u{1F600}'", "'\\x41'", "'\\n'", "'x'"] {
            let out = blank_comments_and_strings(&format!("a {lit} b"));
            assert_eq!(out, format!("a {} b", " ".repeat(lit.chars().count())), "{lit}");
        }
        assert_eq!(blank_comments_and_strings("a b'\\'' b"), format!("a b{} b", " ".repeat(4)));
    }

    #[test]
    fn lifetimes_next_to_char_literals_stay() {
        let out = blank_comments_and_strings("fn f<'a>(x: &'a str, c: char) -> &'static str { if c == 'x' { x } else { \"\" } }");
        assert!(out.contains("<'a>") && out.contains("&'a str") && out.contains("&'static str"), "{out}");
        assert!(!out.contains("'x'"));
    }

    #[test]
    fn raw_strings_of_every_prefix_are_blanked() {
        for lit in ["r\"unsafe\"", "r#\"un\"safe\"#", "br#\"unsafe\"#", "cr#\"unsafe\"#", "cr\"unsafe\"", "r##\"un\"#safe\"##"] {
            let out = blank_comments_and_strings(&format!("let a = {lit}; let b = 1;"));
            assert!(!out.contains("safe") && out.contains("; let b = 1;"), "{lit}: {out}");
        }
    }

    #[test]
    fn a_multi_line_string_cannot_fake_a_manifest_section() {
        let t = parse_toml("[package]\ndescription = \"\"\"\n[lints]\nworkspace = true\n\"\"\"\n", "m");
        assert!(t.is_ok_and(|t| !t.contains_key("lints")));
        assert!(parse_toml("[lints\n", "m").is_err());
    }

    #[test]
    fn words_and_attributes_carry_their_lines() {
        let code: Vec<char> = "a\n#[path = \"x\"]\nmod b;".chars().collect();
        let w = words(&code);
        assert_eq!(
            w.iter().map(|w| (w.text.as_str(), w.line)).collect::<Vec<_>>(),
            [("a", 1), ("path", 2), ("x", 2), ("mod", 3), ("b", 3)]
        );
        assert_eq!(attributes(&code).len(), 1);
        assert_eq!(attributes(&code)[0].0, 2);
    }
}
