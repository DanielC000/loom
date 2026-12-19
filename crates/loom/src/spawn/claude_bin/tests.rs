use std::ffi::OsString;

use super::*;
use crate::spawn::testing::Scratch;

fn exists_in<'a>(present: &'a [PathBuf]) -> impl Fn(&Path) -> bool + 'a {
    move |candidate| present.iter().any(|p| p == candidate)
}

fn search<'a>(platform: EnvPlatform, path: Option<&'a str>, pathext: Option<&'a str>) -> BinSearch<'a> {
    BinSearch { platform, path, pathext }
}

fn never(_: &Path) -> bool {
    panic!("this name is never looked up in PATH")
}

#[test]
fn the_first_path_directory_with_the_name_wins() {
    let present = [Path::new("/b").join("claude"), Path::new("/a").join("claude")];
    let found = resolve_executable("claude", &search(EnvPlatform::Posix, Some("/a:/b"), None), &exists_in(&present));
    assert_eq!(found, Some(Path::new("/a").join("claude")));
}

#[test]
fn empty_path_entries_are_skipped_and_a_missing_name_is_none() {
    let present = [Path::new("/b").join("claude")];
    let posix = search(EnvPlatform::Posix, Some(":/a::/b:"), None);
    assert_eq!(resolve_executable("claude", &posix, &exists_in(&present)), Some(Path::new("/b").join("claude")));
    assert_eq!(resolve_executable("other", &posix, &exists_in(&present)), None);
    assert_eq!(resolve_executable("claude", &search(EnvPlatform::Posix, None, None), &exists_in(&present)), None);
    assert_eq!(resolve_executable("", &posix, &never), None);
}

#[test]
fn windows_tries_the_pathext_entries_in_order_and_defaults_them() {
    let present = [PathBuf::from(r"d\claude.CMD"), PathBuf::from(r"d\claude.EXE")];
    let find = |pathext| resolve_executable("claude", &search(EnvPlatform::Windows, Some("d"), pathext), &exists_in(&present));
    assert_eq!(find(Some(".CMD;.EXE")), Some(PathBuf::from(r"d\claude.CMD")));
    assert_eq!(find(Some(".EXE;.CMD")), Some(PathBuf::from(r"d\claude.EXE")));
    assert_eq!(find(Some(";.CMD;;")), Some(PathBuf::from(r"d\claude.CMD")));
    assert_eq!(find(None), Some(PathBuf::from(r"d\claude.EXE")), "the default is .COM;.EXE;.BAT;.CMD");
    assert_eq!(find(Some("")), Some(PathBuf::from(r"d\claude.EXE")), "an empty PATHEXT is the default, as `||` makes it");
}

#[test]
fn windows_leaves_a_name_that_has_an_extension_alone() {
    let present = [PathBuf::from(r"d\claude.cmd.EXE"), PathBuf::from(r"d\claude.cmd")];
    let found = resolve_executable("claude.cmd", &search(EnvPlatform::Windows, Some("d"), None), &exists_in(&present));
    assert_eq!(found, Some(PathBuf::from(r"d\claude.cmd")));
    let only_suffixed = [PathBuf::from(r"d\claude.cmd.EXE")];
    assert_eq!(resolve_executable("claude.cmd", &search(EnvPlatform::Windows, Some("d"), None), &exists_in(&only_suffixed)), None);
    let dotfile = [PathBuf::from(r"d\.claude.EXE")];
    assert_eq!(
        resolve_executable(".claude", &search(EnvPlatform::Windows, Some("d"), None), &exists_in(&dotfile)),
        Some(PathBuf::from(r"d\.claude.EXE")),
        "a leading dot is not an extension"
    );
}

#[test]
fn a_drive_prefix_is_not_part_of_the_extension_test() {
    let present = [PathBuf::from(r"d\C:.x.EXE"), PathBuf::from(r"d\C:a.b")];
    let windows = search(EnvPlatform::Windows, Some("d"), None);
    assert_eq!(
        resolve_executable("C:.x", &windows, &exists_in(&present)),
        Some(PathBuf::from(r"d\C:.x.EXE")),
        "path.extname('C:.x') is empty"
    );
    assert_eq!(
        resolve_executable("C:a.b", &windows, &exists_in(&present)),
        Some(PathBuf::from(r"d\C:a.b")),
        "path.extname('C:a.b') is '.b'"
    );
}

#[test]
fn windows_candidates_are_joined_as_path_win32_join_does() {
    let found = |dir: &str| {
        resolve_executable("claude", &search(EnvPlatform::Windows, Some(dir), None), &|path| path.to_string_lossy().ends_with("claude.EXE"))
    };
    assert_eq!(found("d"), Some(PathBuf::from(r"d\claude.EXE")));
    assert_eq!(found("C:"), Some(PathBuf::from(r"C:\claude.EXE")), "a bare drive entry is not the drive-relative C:claude.EXE");
    assert_eq!(found(r"C:\"), Some(PathBuf::from(r"C:\claude.EXE")));
    assert_eq!(found(r"C:\x\"), Some(PathBuf::from(r"C:\x\claude.EXE")));
    assert_eq!(found("d/e"), Some(PathBuf::from(r"d\e\claude.EXE")));
}

#[test]
fn windows_path_entries_split_at_semicolons_in_order_and_keep_their_drive_colons() {
    let present = [PathBuf::from(r"D:\two\claude.EXE"), PathBuf::from(r"C:\one\claude.EXE")];
    let found = resolve_executable("claude", &search(EnvPlatform::Windows, Some(r"C:\none;C:\one;D:\two"), None), &exists_in(&present));
    assert_eq!(found, Some(PathBuf::from(r"C:\one\claude.EXE")));
    let second = [PathBuf::from(r"D:\two\claude.EXE")];
    let found = resolve_executable("claude", &search(EnvPlatform::Windows, Some(r"C:\none;D:\two"), None), &exists_in(&second));
    assert_eq!(found, Some(PathBuf::from(r"D:\two\claude.EXE")));
}

#[test]
fn posix_never_appends_an_extension() {
    let present = [Path::new("d").join("claude.EXE")];
    assert_eq!(resolve_executable("claude", &search(EnvPlatform::Posix, Some("d"), Some(".EXE")), &exists_in(&present)), None);
}

#[test]
fn a_rooted_windows_name_is_absolute_and_a_drive_relative_one_is_not() {
    let windows = search(EnvPlatform::Windows, Some("d"), None);
    for rooted in [r"\x", "/x", r"C:\x", "C:/x", r"\\host\share\claude.exe"] {
        assert_eq!(resolve_executable(rooted, &windows, &never), Some(PathBuf::from(rooted)), "{rooted}");
    }
    let drive_relative = [PathBuf::from(r"d\C:x.EXE")];
    assert_eq!(resolve_executable("C:x", &windows, &exists_in(&drive_relative)), Some(PathBuf::from(r"d\C:x.EXE")));
}

#[test]
fn a_posix_absolute_name_is_returned_as_it_is() {
    assert_eq!(
        resolve_executable("/usr/bin/claude", &search(EnvPlatform::Posix, Some("/x"), None), &never),
        Some(PathBuf::from("/usr/bin/claude"))
    );
}

#[test]
fn a_name_with_a_separator_resolves_against_the_working_directory_with_dots_folded() {
    let cwd = std::env::current_dir().unwrap();
    let expected = cwd.join("bin").join("claude");
    for platform in [EnvPlatform::Posix, EnvPlatform::Windows] {
        assert_eq!(resolve_executable("sub/../bin/./claude", &search(platform, Some("d"), None), &never), Some(expected.clone()));
    }
}

fn env_with(vars: &[(&str, &OsString)], home: &Path) -> Env {
    Env::from_vars(vars.iter().map(|(k, v)| (OsString::from(k), (*v).clone())), Some(home.to_path_buf())).unwrap()
}

fn claude_file(dir: &Path) -> PathBuf {
    let file = dir.join(if cfg!(windows) { "claude.EXE" } else { "claude" });
    std::fs::write(&file, "").unwrap();
    file
}

#[tokio::test]
async fn the_real_path_is_searched_through_the_boot_snapshot() {
    let scratch = Scratch::new("bin-path");
    let bin_dir = scratch.path().join("bin");
    std::fs::create_dir_all(&bin_dir).unwrap();
    let file = claude_file(&bin_dir);
    let path = OsString::from(format!("{}", bin_dir.display()));
    let found = resolve_claude_bin(&env_with(&[("PATH", &path)], scratch.path())).await;
    assert_eq!(found, Some(file.clone()));
    let other = env_with(&[("Path", &path)], scratch.path());
    assert_eq!(resolve_claude_bin(&other).await, Some(file.clone()), "a `Path` spelling is the fallback on every platform");
    let lower = env_with(&[("path", &path)], scratch.path());
    assert_eq!(resolve_claude_bin(&lower).await.is_some(), cfg!(windows), "a third case folds on Windows only");
    assert_eq!(resolve_claude_bin(&env_with(&[], scratch.path())).await, None);
}

#[cfg(unix)]
#[tokio::test]
async fn an_empty_path_falls_back_to_the_other_spelling() {
    let scratch = Scratch::new("bin-empty-path");
    let bin_dir = scratch.path().join("bin");
    std::fs::create_dir_all(&bin_dir).unwrap();
    let file = claude_file(&bin_dir);
    let (empty, path) = (OsString::new(), bin_dir.into_os_string());
    let both = env_with(&[("PATH", &empty), ("Path", &path)], scratch.path());
    assert_eq!(resolve_claude_bin(&both).await, Some(file));
}

#[tokio::test]
async fn the_configured_name_wins_over_path() {
    let scratch = Scratch::new("bin-configured");
    let bin_dir = scratch.path().join("bin");
    std::fs::create_dir_all(&bin_dir).unwrap();
    let file = claude_file(&bin_dir);
    let named = file.clone().into_os_string();
    let configured = env_with(&[("LOOM_CLAUDE_BIN", &named)], scratch.path());
    assert_eq!(resolve_claude_bin(&configured).await, Some(file));
}

#[tokio::test]
async fn a_hit_under_a_relative_path_entry_is_resolved_against_the_working_directory() {
    let scratch = Scratch::new("bin-relative");
    let (here, manifest) = (OsString::from("."), OsString::from("Cargo.toml"));
    let env = env_with(&[("PATH", &here), ("LOOM_CLAUDE_BIN", &manifest)], scratch.path());
    assert_eq!(resolve_claude_bin(&env).await, Some(std::env::current_dir().unwrap().join("Cargo.toml")));
}

#[cfg(windows)]
#[tokio::test]
async fn windows_picks_the_exe_of_a_real_exe_and_cmd_pair_unless_pathext_says_otherwise() {
    let scratch = Scratch::new("bin-pair");
    let bin_dir = scratch.path().join("bin");
    std::fs::create_dir_all(&bin_dir).unwrap();
    let (exe, cmd) = (bin_dir.join("claude.EXE"), bin_dir.join("claude.CMD"));
    std::fs::write(&exe, "").unwrap();
    std::fs::write(&cmd, "").unwrap();
    let path = bin_dir.clone().into_os_string();
    let default = env_with(&[("Path", &path)], scratch.path());
    assert_eq!(resolve_claude_bin(&default).await, Some(exe.clone()));
    let cmd_first = OsString::from(".CMD;.EXE");
    let reordered = env_with(&[("PATH", &path), ("pathext", &cmd_first)], scratch.path());
    assert_eq!(resolve_claude_bin(&reordered).await, Some(cmd));
    let named = OsString::from("claude.EXE");
    let with_ext = env_with(&[("PATH", &path), ("LOOM_CLAUDE_BIN", &named)], scratch.path());
    assert_eq!(resolve_claude_bin(&with_ext).await, Some(exe));
}

#[cfg(windows)]
#[tokio::test]
async fn windows_returns_a_rooted_name_without_a_drive_unchanged() {
    let scratch = Scratch::new("bin-rooted");
    let rooted = OsString::from(r"\no-such-dir\claude.exe");
    let env = env_with(&[("LOOM_CLAUDE_BIN", &rooted)], scratch.path());
    assert_eq!(resolve_claude_bin(&env).await, Some(PathBuf::from(r"\no-such-dir\claude.exe")));
}
