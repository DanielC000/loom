use super::*;
use crate::fixture::{link_dir, link_file, scratch};

/// `<scratch>/vault` holding `note.md` and `sub/deep.md`, beside `<scratch>/secret.txt` and `<scratch>/vault-x/secret.txt`.
fn world(tag: &str) -> (crate::fixture::Scratch, PathBuf) {
    let s = scratch(tag);
    let vault = s.0.join("vault");
    std::fs::create_dir_all(vault.join("sub")).unwrap();
    std::fs::write(vault.join("note.md"), "hello\n").unwrap();
    std::fs::write(vault.join("sub/deep.md"), "deep").unwrap();
    std::fs::write(s.0.join("secret.txt"), "outside").unwrap();
    std::fs::create_dir_all(s.0.join("vault-x")).unwrap();
    std::fs::write(s.0.join("vault-x/secret.txt"), "sibling").unwrap();
    (s, vault)
}

fn served(vault: &Path, rel: &str) -> Option<String> {
    read_text(vault, rel)
}

#[test]
fn a_path_inside_the_vault_is_read_however_it_is_spelled() {
    let (_s, vault) = world("vg-in");
    for rel in ["note.md", "./note.md", "sub/../note.md", "sub/./deep.md", "sub//deep.md"] {
        assert!(served(&vault, rel).is_some(), "{rel}");
    }
    assert_eq!(served(&vault, "sub/deep.md").as_deref(), Some("deep"));
    assert_eq!(stat(&vault, "sub/deep.md").map(|f| f.size), Some(4));
}

#[test]
fn a_path_that_leaves_the_vault_names_nothing() {
    let (s, vault) = world("vg-out");
    let absolute = s.0.join("secret.txt").to_string_lossy().into_owned();
    let inside_absolute = vault.join("note.md").to_string_lossy().into_owned();
    for rel in [
        "../secret.txt",
        "sub/../../secret.txt",
        "../../../../../../secret.txt",
        "../vault-x/secret.txt",
        &absolute,
        &inside_absolute,
        "note.md\0.txt",
    ] {
        assert_eq!(served(&vault, rel), None, "{rel:?}");
        assert!(stat(&vault, rel).is_none(), "{rel:?}");
    }
}

#[test]
fn a_sibling_directory_that_shares_the_vault_name_prefix_is_outside() {
    let (_s, vault) = world("vg-sibling");
    for rel in ["../vault-x/secret.txt", "../VAULT-X/secret.txt", "../Vault-X/secret.txt"] {
        assert_eq!(served(&vault, rel), None, "{rel}");
    }
    let root_as_prefix = resolve(&vault, "../vault-x");
    assert_eq!(root_as_prefix, None, "the sibling directory itself is outside too");
}

#[test]
fn the_vault_root_and_directories_are_not_files() {
    let (_s, vault) = world("vg-dir");
    for rel in ["", ".", "sub", "sub/"] {
        assert!(stat(&vault, rel).is_none(), "{rel:?}");
        assert_eq!(served(&vault, rel), None, "{rel:?}");
    }
    assert!(resolve(&vault, "").is_some(), "the root itself resolves; it is just not a file");
    assert_eq!(served(&vault, "nope.md"), None);
}

#[test]
fn a_link_that_leaves_the_vault_is_refused_and_one_that_stays_is_served() {
    let (s, vault) = world("vg-link");
    let mut made = 0;
    if link_dir(&s.0.join("vault-x"), &vault.join("escape-dir")) {
        made += 1;
        assert_eq!(served(&vault, "escape-dir/secret.txt"), None, "a directory link out of the vault");
        assert!(stat(&vault, "escape-dir/secret.txt").is_none());
    }
    if link_dir(&vault.join("sub"), &vault.join("inside-dir")) {
        made += 1;
        assert_eq!(served(&vault, "inside-dir/deep.md").as_deref(), Some("deep"), "a link that stays inside the vault is read");
    }
    if link_file(&s.0.join("secret.txt"), &vault.join("escape-file.txt")) {
        made += 1;
        assert_eq!(served(&vault, "escape-file.txt"), None, "a file link out of the vault");
    } else {
        crate::fixture::skip("this account cannot create a file symlink; the file-link case did not run");
    }
    if made == 0 {
        crate::fixture::skip("no link kind could be created here; no link case ran");
    }
}

/// The vault itself reached through a link: the root is canonicalised too, so everything under it is still inside.
#[test]
fn a_vault_path_that_is_itself_a_link_serves_its_own_files_only() {
    let (s, vault) = world("vg-rootlink");
    let alias = s.0.join("alias");
    if !link_dir(&vault, &alias) {
        crate::fixture::skip("cannot create a directory link here");
        return;
    }
    assert_eq!(served(&alias, "note.md").as_deref(), Some("hello\n"));
    assert_eq!(served(&alias, "../secret.txt"), None);
}

#[test]
fn a_differently_cased_path_is_served_only_where_the_filesystem_ignores_case() {
    let (_s, vault) = world("vg-case");
    let insensitive = vault.join("NOTE.MD").exists();
    if !insensitive {
        eprintln!("SKIP: this filesystem is case-sensitive; the differently-cased path names nothing here");
        assert_eq!(served(&vault, "NOTE.MD"), None);
        return;
    }
    assert_eq!(served(&vault, "NOTE.MD").as_deref(), Some("hello\n"));
    assert_eq!(served(&vault, "SUB/Deep.MD").as_deref(), Some("deep"));
    assert_eq!(served(&vault, "../SECRET.TXT"), None, "case does not move a path out of the guard");
}

#[cfg(windows)]
#[test]
fn an_8_3_short_name_of_a_file_in_the_vault_is_served_and_streams_and_drives_are_refused() {
    use std::os::windows::process::CommandExt;
    let (_s, vault) = world("vg-83");
    let long = vault.join("a long file name.md");
    std::fs::write(&long, "short").unwrap();
    let out = std::process::Command::new("cmd").raw_arg(format!("/C for %I in (\"{}\") do @echo %~sI", long.display())).output().unwrap();
    let short_path = String::from_utf8_lossy(&out.stdout).trim().to_owned();
    let short_name = Path::new(&short_path).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    if short_name.is_empty() || short_name.eq_ignore_ascii_case("a long file name.md") {
        crate::fixture::skip("8.3 short names are disabled on this volume; the short-name case did not run");
    } else {
        assert_eq!(served(&vault, &short_name).as_deref(), Some("short"), "{short_name}");
    }
    for rel in
        ["note.md:stream", "note.md::$DATA", "C:note.md", "C:\\Windows\\win.ini", "\\\\?\\C:\\Windows\\win.ini", "\\Windows\\win.ini"]
    {
        assert_eq!(served(&vault, rel), None, "{rel}");
    }
}

#[cfg(windows)]
#[test]
fn a_stream_suffix_names_nothing_even_when_the_file_it_hangs_on_exists() {
    let (_s, vault) = world("vg-ads");
    assert_eq!(served(&vault, "note.md").as_deref(), Some("hello\n"));
    for rel in ["note.md:stream", "note.md::$DATA", "sub:x/deep.md", "sub/deep.md:$DATA", "note.md:"] {
        assert_eq!(served(&vault, rel), None, "{rel}");
        assert!(stat(&vault, rel).is_none(), "{rel}");
    }
}

/// Measured on Windows 11 with Rust's own calls: CON, COM1, LPT1, aux.md, con.txt and NUL.md fail at OPEN (error 2); NUL and `sub\NUL` open `\Device\Null`
/// and `GetFinalPathNameByHandleW` then fails (87). So `canonicalize` errors BEFORE the containment check and nothing is read; NUL does get opened.
#[cfg(windows)]
#[test]
fn a_reserved_device_name_names_nothing() {
    let (_s, vault) = world("vg-dev");
    for rel in ["CON", "NUL", "con.txt", "COM1", "LPT1", "aux.md", "sub/NUL", "sub/com1.txt", "NUL.md"] {
        assert_eq!(served(&vault, rel), None, "{rel}");
        assert!(stat(&vault, rel).is_none(), "{rel}");
    }
}

#[cfg(unix)]
#[test]
fn a_colon_is_an_ordinary_filename_character_here_and_names_no_stream() {
    let (_s, vault) = world("vg-colon");
    std::fs::write(vault.join("a:b.md"), "colon").unwrap();
    assert_eq!(served(&vault, "a:b.md").as_deref(), Some("colon"));
    assert_eq!(served(&vault, "note.md:stream"), None);
    assert_eq!(stat(&vault, "a:b.md").map(|f| f.size), Some(5));
}

#[test]
fn only_the_collapsed_path_has_to_lie_inside_the_root() {
    let root = Path::new("/vault-root");
    for rel in ["..", "../x", "a/../../x", "a/b/../../../x", "./../x", "../vault-root-x/secret", "../../x"] {
        assert_eq!(join_inside(root, rel), None, "{rel}");
    }
    for rel in ["a/../b", "a/b/../c", "./a", "a/..", "../vault-root/note.md", "sub/../../vault-root/note.md"] {
        assert!(join_inside(root, rel).is_some_and(|p| p.starts_with(root)), "{rel}");
    }
    assert_eq!(join_inside(root, "sub/../../vault-root/note.md"), Some(root.join("note.md")));
}

#[test]
fn a_path_that_steps_out_of_the_vault_and_back_in_is_served_as_in_ts() {
    let (_s, vault) = world("vg-reenter");
    let name = vault.file_name().unwrap().to_string_lossy().into_owned();
    for rel in [format!("../{name}/note.md"), format!("sub/../../{name}/note.md")] {
        assert_eq!(served(&vault, &rel).as_deref(), Some("hello\n"), "{rel}");
    }
    for rel in [format!("../{name}-x/secret.txt"), "../../x".to_owned(), "../secret.txt".to_owned()] {
        assert_eq!(served(&vault, &rel), None, "{rel}");
    }
}

#[test]
fn the_windows_order_folds_case_with_an_ordinal_tie_break_and_the_unix_order_does_not() {
    let names = ["UPPER.MD", "note.md", "Zed.md", "apple.md", "note.MD"];
    let sorted = |names: &[&str], fold: bool| {
        let mut v = names.iter().map(std::ffi::OsString::from).collect::<Vec<_>>();
        v.sort_by_cached_key(|n| order_key(n, fold));
        v.into_iter().map(|n| n.to_string_lossy().into_owned()).collect::<Vec<_>>()
    };
    assert_eq!(sorted(&names, true), ["apple.md", "note.MD", "note.md", "UPPER.MD", "Zed.md"]);
    assert_eq!(sorted(&names, false), ["UPPER.MD", "Zed.md", "apple.md", "note.MD", "note.md"]);
    let punctuation = ["_Index.md", "~t.md", "UPPER.MD", "b.md", "[x].md", "`d.md", "^c.md", "Zed.md", "apple.md", "note.md"];
    let measured_on_ntfs = ["apple.md", "b.md", "note.md", "UPPER.MD", "Zed.md", "[x].md", "^c.md", "_Index.md", "`d.md", "~t.md"];
    assert_eq!(sorted(&punctuation, true), measured_on_ntfs);
}

#[cfg(windows)]
#[test]
fn the_tree_of_a_windows_vault_lists_case_insensitively() {
    let (_s, vault) = world("vg-order");
    std::fs::write(vault.join("UPPER.MD"), "u").unwrap();
    std::fs::write(vault.join("apple.md"), "a").unwrap();
    let names: Vec<String> = tree(&vault).iter().map(|e| e["path"].as_str().unwrap().to_owned()).collect();
    assert_eq!(names, ["apple.md", "note.md", "sub", "sub/deep.md", "UPPER.MD"]);
}

#[test]
fn the_tree_lists_parents_before_children_skips_internals_and_links() {
    let (s, vault) = world("vg-tree");
    for ignored in [".git", ".obsidian", "node_modules"] {
        std::fs::create_dir_all(vault.join(ignored)).unwrap();
        std::fs::write(vault.join(ignored).join("x.md"), "x").unwrap();
    }
    std::fs::create_dir_all(vault.join("sub/inner")).unwrap();
    std::fs::write(vault.join("sub/inner/a.md"), "a").unwrap();
    if !link_dir(&s.0.join("vault-x"), &vault.join("a-link")) {
        crate::fixture::skip("cannot create a directory link here; the tree-skips-links case did not run");
        return;
    }
    let paths: Vec<(String, String)> =
        tree(&vault).iter().map(|e| (e["path"].as_str().unwrap().to_owned(), e["type"].as_str().unwrap().to_owned())).collect();
    let names: Vec<&str> = paths.iter().map(|(p, _)| p.as_str()).collect();
    assert_eq!(names, ["note.md", "sub", "sub/deep.md", "sub/inner", "sub/inner/a.md"], "the link is skipped");
    assert_eq!(paths[1].1, "dir");
    assert_eq!(paths[0].1, "file");
}

#[test]
fn the_tree_cap_is_checked_when_a_directory_is_entered() {
    let (_s, vault) = world("vg-cap");
    let wide = vault.join("wide");
    std::fs::create_dir_all(&wide).unwrap();
    for i in 0..(MAX_ENTRIES + 10) {
        std::fs::write(wide.join(format!("f{i:05}.md")), "").unwrap();
    }
    std::fs::create_dir_all(vault.join("zzz")).unwrap();
    std::fs::write(vault.join("zzz/late.md"), "").unwrap();
    let all = tree(&vault);
    assert!(all.len() > MAX_ENTRIES, "one directory may pass the cap");
    assert!(!all.iter().any(|e| e["path"] == "zzz/late.md"), "no directory is entered once the cap is reached");
    assert!(all.iter().any(|e| e["path"] == "zzz"), "the directory entry itself was listed before its contents were skipped");
}

#[test]
fn content_types_follow_the_allow_list_and_only_xml_families_are_active() {
    for (name, want) in [
        ("a.PNG", "image/png"),
        ("a.jpg", "image/jpeg"),
        ("a.jpeg", "image/jpeg"),
        ("a.gif", "image/gif"),
        ("a.webp", "image/webp"),
        ("a.bmp", "image/bmp"),
        ("a.ico", "image/x-icon"),
        ("a.avif", "image/avif"),
        ("a.svg", "image/svg+xml"),
        ("a.pdf", "application/pdf"),
        ("a.md", TEXT),
        ("a.markdown", TEXT),
        ("a.txt", TEXT),
        ("a.json", TEXT),
        ("a.csv", TEXT),
        ("a.tsv", TEXT),
        ("a.log", TEXT),
        ("a.yml", TEXT),
        ("a.yaml", TEXT),
        ("a.html", "application/octet-stream"),
        ("a.js", "application/octet-stream"),
        ("noext", "application/octet-stream"),
        (".md", "application/octet-stream"),
        ("a.svg.txt", TEXT),
    ] {
        assert_eq!(content_type(name), want, "{name}");
    }
    for active in ["image/svg+xml", "text/html", "text/xml", "application/xml", "application/xhtml+xml", "TEXT/HTML; charset=utf-8"] {
        assert!(is_active_document(active), "{active}");
    }
    for inert in ["application/pdf", "image/png", TEXT, "application/octet-stream", "application/json"] {
        assert!(!is_active_document(inert), "{inert}");
    }
}

/// Node's `realpathSync` of `vault.` or `sub./deep.md` is ENOENT. The premise is asserted on `std::fs` itself, never on the code under test:
/// a host where the dotted spelling does not reach the real directory cannot prove the refusal, so it fails.
#[cfg(windows)]
#[test]
fn a_vault_root_or_a_segment_ending_in_a_dot_or_space_names_nothing_though_win32_would_open_the_stripped_one() {
    let (_s, vault) = world("vg-dot");
    let dotted_root = vault.with_file_name("vault.");
    let spaced_root = vault.with_file_name("vault ");
    // Measured on windows-2025: Win32 strips a trailing dot from any segment but a trailing space only from the final one.
    assert!(std::fs::metadata(dotted_root.join("note.md")).is_ok(), "premise: std opens `vault./note.md` as `vault/note.md`");
    assert!(std::fs::metadata(vault.join("sub.").join("deep.md")).is_ok(), "premise: std opens `sub./deep.md` as `sub/deep.md`");
    assert!(served(&vault, "sub/deep.md").is_some(), "the same files through the plain spelling are served");
    assert!(served(&dotted_root, "note.md").is_none(), "refused: a root ending in a dot");
    assert!(served(&vault, "sub./deep.md").is_none(), "refused: a segment ending in a dot");
    assert!(stat(&dotted_root, "note.md").is_none() && stat(&vault, "sub./deep.md").is_none(), "stat refuses the same two");
    assert!(served(&vault, "sub./../note.md").is_some(), "a dotted segment that folds away is not one");
    assert!(std::fs::metadata(spaced_root.join("note.md")).is_err(), "premise: an intermediate trailing space is not stripped");
    assert!(std::fs::metadata(vault.join("sub ").join("deep.md")).is_err(), "premise: an intermediate trailing space is not stripped");
    assert!(served(&spaced_root, "note.md").is_none(), "parity with Node: a root ending in a space, found by neither");
    assert!(served(&vault, "sub /deep.md").is_none(), "parity with Node: a segment ending in a space, found by neither");
}

/// The FINAL segment: Win32 strips a trailing dot or space there, so `note.md.` and `note.md ` open `note.md` through `std::fs`; Node's `realpath` finds neither.
#[cfg(windows)]
#[test]
fn a_final_segment_ending_in_a_dot_or_space_names_nothing_though_win32_would_open_the_stripped_one() {
    let (_s, vault) = world("vg-final");
    for rel in ["note.md.", "note.md ", "sub/deep.md.", "sub/deep.md "] {
        assert!(std::fs::metadata(vault.join(rel)).is_ok(), "premise: std opens `{rel}` as the stripped name");
        assert!(served(&vault, rel).is_none(), "served refuses `{rel}`");
        assert!(stat(&vault, rel).is_none(), "stat refuses `{rel}`");
    }
    assert!(served(&vault, "note.md").is_some(), "the plain spelling is served");
}

/// Node's `readdirSync` of `vault.` is ENOENT, so `listVaultTree` answers []. Win32 strips the dot and `std` would list `vault`
/// (judge/runs/0227fdcc/node-measurement.txt). The premise is asserted on `std::fs`, never on the code under test.
#[cfg(windows)]
#[test]
fn a_vault_root_ending_in_a_dot_or_space_lists_nothing_though_win32_would_list_the_stripped_one() {
    let (_s, vault) = world("vg-tree-dot");
    let dotted_root = vault.with_file_name("vault.");
    let spaced_root = vault.with_file_name("vault ");
    assert!(std::fs::read_dir(&dotted_root).is_ok(), "premise: std lists `vault.` as `vault`");
    assert!(!tree(&vault).is_empty(), "the plain spelling lists its entries");
    assert!(tree(&dotted_root).is_empty(), "refused: a root ending in a dot");
    assert!(std::fs::read_dir(&spaced_root).is_err(), "premise: read_dir looks up `<dir>\\*`, so a trailing space is not stripped");
    assert!(tree(&spaced_root).is_empty(), "parity with Node: a root ending in a space lists nothing in either");
}

#[cfg(unix)]
#[test]
fn a_vault_root_ending_in_a_dot_lists_its_entries_as_an_ordinary_name_off_windows() {
    let s = scratch("vg-tree-unix");
    let vault = s.0.join("vault.");
    std::fs::create_dir_all(&vault).unwrap();
    std::fs::write(vault.join("note.md"), "hello\n").unwrap();
    assert_eq!(tree(&vault).len(), 1, "the one file is listed");
}

/// On Windows `loom_fspath::resolve("")` anchors on the working directory, so the empty root is refused by the guard itself.
#[test]
fn an_empty_vault_root_serves_nothing() {
    let (_s, _vault) = world("vg-empty");
    assert!(served(Path::new(""), "note.md").is_none());
    assert!(stat(Path::new(""), "Cargo.toml").is_none());
}

/// Node's `path.resolve` folds a `..` in the root before any link is followed; `std::path::absolute` leaves it for the OS, which follows the link first.
#[cfg(unix)]
#[test]
fn a_dot_dot_in_the_vault_root_is_folded_lexically_before_a_link_is_followed() {
    let (s, vault) = world("vg-root-dotdot");
    let target = s.0.join("deep").join("target");
    std::fs::create_dir_all(&target).unwrap();
    assert!(link_dir(&target, &s.0.join("link")), "the premise needs a symlink");
    let via_link = s.0.join("link").join("..").join("vault");
    assert!(std::fs::metadata(vault.join("note.md")).is_ok(), "the plain spelling exists");
    assert!(std::fs::metadata(via_link.join("note.md")).is_err(), "premise: the OS follows the link before the `..`");
    assert_eq!(served(&via_link, "note.md").as_deref(), Some("hello\n"));
}

#[cfg(unix)]
#[test]
fn a_vault_root_ending_in_a_dot_is_an_ordinary_name_off_windows() {
    let s = scratch("vg-dot-unix");
    let vault = s.0.join("vault.");
    std::fs::create_dir_all(&vault).unwrap();
    std::fs::write(vault.join("note.md"), "hello\n").unwrap();
    assert_eq!(served(&vault, "note.md").as_deref(), Some("hello\n"));
}
