//! Rules 5 and 9 read each member's own `.rs` files. `#[path = ".."] mod` and `include!` can pull a file into a crate that those scans never attribute to it, so both are refused outright; no member needs either.

use std::path::Path;

use crate::metadata::Package;
use crate::source::{attributes, blank_comments_and_strings, is_ident_char, read, rust_files, words};

pub fn check(root: &Path, packages: &[Package]) -> Result<Vec<String>, String> {
    let mut found = Vec::new();
    for p in packages {
        for file in rust_files(root, &p.dir)? {
            let label = file.strip_prefix(root).unwrap_or(&file).display().to_string();
            found.extend(sites(&read(&file)?).into_iter().map(|(line, what)| {
                format!("{}: {label}:{line} uses {what}; the scans only read a crate's own files, so it is refused", p.name)
            }));
        }
    }
    Ok(found)
}

/// `(line, what)` for each `#[path = ..]` attribute (also as a direct argument of `cfg_attr`, nested ones included) and each `include` identifier (`include!`, `core::include!`, a macro argument). A `path = ..` deeper inside another attribute, such as `#[tracing::instrument(fields(path = ..))]`, names no module file and passes.
fn sites(text: &str) -> Vec<(usize, &'static str)> {
    let code: Vec<char> = blank_comments_and_strings(text).chars().collect();
    let mut out: Vec<(usize, &'static str)> = Vec::new();
    for (line, body) in attributes(&code) {
        for at in path_arguments(body, 1, body.len().saturating_sub(1)) {
            out.push((line + body[..at].iter().filter(|&&c| c == '\n').count(), "`#[path = ..]`"));
        }
    }
    out.extend(words(&code).into_iter().filter(|w| w.text == "include").map(|w| (w.line, "`include`")));
    out.sort_by_key(|s| s.0);
    out
}

/// Offsets of `path =` in `body[from..to]` when the text starts with `path` itself or with a `cfg_attr(<predicate>, <attr>, ..)` whose attributes do.
fn path_arguments(body: &[char], from: usize, to: usize) -> Vec<usize> {
    let skip = |mut k: usize| {
        while k < to && body[k].is_whitespace() {
            k += 1;
        }
        k
    };
    let start = skip(from);
    let raw = if body[start..to].starts_with(&['r', '#']) { 2 } else { 0 };
    let end = start + raw + body[start + raw..to].iter().take_while(|&&c| is_ident_char(c)).count();
    let name: String = body[start + raw..end].iter().collect();
    let next = skip(end);
    match name.as_str() {
        "path" if body.get(next) == Some(&'=') => vec![start],
        "cfg_attr" if body.get(next) == Some(&'(') => {
            let mut depth = 0;
            let mut segment_start = next + 1;
            let mut segments = Vec::new();
            for (k, c) in body.iter().enumerate().take(to).skip(next) {
                match c {
                    '(' | '[' | '{' => depth += 1,
                    ')' | ']' | '}' => {
                        depth -= 1;
                        if depth == 0 {
                            segments.push((segment_start, k));
                            break;
                        }
                    }
                    ',' if depth == 1 => {
                        segments.push((segment_start, k));
                        segment_start = k + 1;
                    }
                    _ => {}
                }
            }
            segments.into_iter().skip(1).flat_map(|(a, b)| path_arguments(body, a, b)).collect()
        }
        _ => Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn path_attributes_and_include_are_found_wherever_they_hide() {
        for src in [
            "#[path = \"../other/x.rs\"]\nmod x;",
            "#[cfg_attr(unix, path = \"x.rs\")] mod x;",
            "#[path\n=\n\"x.rs\"] mod x;",
            "#[cfg_attr(unix, cfg_attr(all(), path = \"x.rs\"))] mod x;",
            "#[cfg_attr(unix, derive(Debug), path = \"x.rs\")] mod x;",
            "#![cfg_attr(all(), path = \"x.rs\")]",
            "#[r#path = \"x.rs\"] mod x;",
            "#[cfg_attr(all(), r#path = \"x.rs\")] mod x;",
            "#[r#cfg_attr(all(), path = \"x.rs\")] mod x;",
            "include!(\"x.rs\");",
            "core::include!(\"x.rs\");",
            "macro_rules! m { ($i:ident) => { $i!(\"x\") } } m!(include);",
        ] {
            assert_eq!(sites(src).len(), 1, "{src}");
        }
    }

    #[test]
    fn lookalikes_comments_and_strings_pass() {
        assert!(sites("// include!(\"x\")\nlet s = \"#[path = x]\"; let include_str = 1; #[derive(Debug)] struct Path; let path = 1; #[doc(hidden)] fn f() {}").is_empty());
    }

    #[test]
    fn a_path_field_inside_another_attribute_passes() {
        for src in [
            "#[tracing::instrument(fields(path = %p))] fn f() {}",
            "#[cfg_attr(unix, tracing::instrument(fields(path = 1)))] fn f() {}",
            "#[cfg_attr(path = \"x\", derive(Debug))] struct S;",
            "#[serde(rename = \"path\")] struct S;",
        ] {
            assert!(sites(src).is_empty(), "{src}: {:?}", sites(src));
        }
    }

    #[test]
    fn a_path_attribute_names_its_own_line() {
        assert_eq!(sites("fn a() {}\n#[cfg_attr(\n  unix,\n  path = \"x.rs\")]\nmod x;"), [(4, "`#[path = ..]`")]);
    }
}
