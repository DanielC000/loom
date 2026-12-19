use serde_json::json;

use super::*;
use crate::testing::Tmp;
use crate::trust_lock::HostLockPlatform;

struct NoRepo;

impl CanonicalRootResolver for NoRepo {
    fn canonical_root(&self, _: &Path) -> Option<PathBuf> {
        None
    }
}

struct MainCheckout(PathBuf);

impl CanonicalRootResolver for MainCheckout {
    fn canonical_root(&self, _: &Path) -> Option<PathBuf> {
        Some(self.0.clone())
    }
}

/// A fake home with the engine config under `<home>/cfg`, and a working directory under the home (the walk for `.mcp.json` stops there).
struct World {
    tmp: Tmp,
    dirs: ClaudeDirs,
    lock: TrustLock<HostLockPlatform>,
}

impl World {
    fn new() -> Self {
        let tmp = Tmp::new();
        let dirs = ClaudeDirs::new(Some(tmp.join("home/cfg").to_str().unwrap()), tmp.join("home"));
        World { tmp, dirs, lock: TrustLock::new(HostLockPlatform, 1000, 12) }
    }

    fn work(&self) -> PathBuf {
        self.tmp.join("home/work/wt")
    }

    fn ctx<'a>(&'a self, resolver: &'a dyn CanonicalRootResolver) -> TrustContext<'a, HostLockPlatform> {
        TrustContext { dirs: &self.dirs, lock: &self.lock, resolver, retry_limit: 12 }
    }

    fn put(&self, text: &str) {
        fs::create_dir_all(self.dirs.json_path().parent().unwrap()).unwrap();
        fs::write(self.dirs.json_path(), text).unwrap();
    }

    fn read(&self) -> Value {
        serde_json::from_str(&fs::read_to_string(self.dirs.json_path()).unwrap()).unwrap()
    }

    fn raw(&self) -> String {
        fs::read_to_string(self.dirs.json_path()).unwrap()
    }

    fn key(&self) -> String {
        project_key(&self.work()).unwrap()
    }
}

#[test]
fn the_engine_dirs_follow_the_config_dir_when_set_and_the_home_otherwise() {
    let home = PathBuf::from("/h");
    let unset = ClaudeDirs::new(None, home.clone());
    assert_eq!(unset.config_home(), Path::new("/h"));
    assert_eq!(unset.user_settings_dir(), Path::new("/h/.claude"));
    assert_eq!(unset.projects_root(), Path::new("/h/.claude/projects"));
    assert_eq!(unset.json_path(), Path::new("/h/.claude.json"));
    let set = ClaudeDirs::new(Some("/cfg"), home.clone());
    assert_eq!(set.config_home(), Path::new("/cfg"));
    assert_eq!(set.user_settings_dir(), Path::new("/cfg"), "the config dir REPLACES ~/.claude, no extra level");
    assert_eq!(set.projects_root(), Path::new("/cfg/projects"));
    assert_eq!(set.json_path(), Path::new("/cfg/.claude.json"));
    assert_eq!(ClaudeDirs::new(Some(""), home).json_path(), Path::new("/h/.claude.json"), "an empty value is unset, as `||` reads it");
    assert_eq!(
        ClaudeDirs::new(Some("rel/cfg"), PathBuf::from("/h")).json_path(),
        Path::new("rel/cfg/.claude.json"),
        "a relative value is used as it is"
    );
}

#[test]
fn the_cli_key_is_the_canonical_root_with_forward_slashes_else_the_plain_key() {
    let dir = Path::new("/w/a/wt");
    assert_eq!(claude_cli_project_key(dir, &NoRepo), project_key(dir));
    assert_eq!(claude_cli_project_key(dir, &MainCheckout(PathBuf::from("/w/a"))).as_deref(), Some("/w/a"));
    assert_eq!(claude_cli_project_key(dir, &MainCheckout(PathBuf::from(r"C:\w\a"))).as_deref(), Some("C:/w/a"));
    assert_eq!(claude_cli_project_key(dir, &MainCheckout(PathBuf::new())), project_key(dir), "an empty root is no root");
}

#[cfg(unix)]
#[test]
fn a_path_that_is_not_utf8_is_refused_with_nothing_written_never_keyed_lossily() {
    use std::os::unix::ffi::OsStrExt;
    let w = World::new();
    let bad = PathBuf::from(std::ffi::OsStr::from_bytes(b"/w/caf\xE9"));
    assert_eq!(claude_cli_project_key(&bad, &NoRepo), None);
    assert_eq!(claude_cli_project_key(Path::new("/w/a"), &MainCheckout(bad.clone())), None, "a non-UTF-8 canonical root");
    let err = ensure_trusted(&w.ctx(&NoRepo), &bad).unwrap_err();
    assert!(matches!(err, TrustError::NotUtf8 { .. }) && !err.is_retryable(), "{err}");
    assert!(!w.dirs.json_path().exists());
    let err = ensure_trusted(&w.ctx(&MainCheckout(bad)), &w.work()).unwrap_err();
    assert!(matches!(err, TrustError::NotUtf8 { .. }), "{err}");
}

#[test]
fn mcp_names_come_from_every_mcp_json_between_the_directory_and_the_home_nearest_first_without_repeats() {
    let w = World::new();
    w.tmp.write("home/.mcp.json", r#"{"mcpServers":{"docker":{},"sentry":{}}}"#);
    w.tmp.write("home/work/.mcp.json", r#"{"mcpServers":{"sentry":{},"mid":{}}}"#);
    w.tmp.write("home/work/wt/.mcp.json", r#"{"mcpServers":{"local":{}}}"#);
    w.tmp.write("home/work/wt/sub/.mcp.json", "{ not json");
    assert_eq!(discover_project_mcp_server_names(&w.work(), w.dirs.home()), ["local", "sentry", "mid", "docker"]);
    assert_eq!(
        discover_project_mcp_server_names(&w.work().join("sub"), w.dirs.home()),
        ["local", "sentry", "mid", "docker"],
        "an unparseable file is skipped"
    );
}

#[test]
fn a_directory_outside_the_home_still_gets_the_homes_servers_and_the_walk_never_stops_at_the_wrong_place() {
    let w = World::new();
    w.tmp.write("home/.mcp.json", r#"{"mcpServers":{"homeonly-x7":{}}}"#);
    w.tmp.write("elsewhere/proj/.mcp.json", r#"{"mcpServers":{"p":{}}}"#);
    let names = discover_project_mcp_server_names(&w.tmp.join("elsewhere/proj"), w.dirs.home());
    assert_eq!(names.first().map(String::as_str), Some("p"));
    assert!(names.iter().any(|n| n == "homeonly-x7"), "{names:?}");
}

#[test]
fn mcp_names_follow_object_keys_order_with_array_index_names_first_and_ignore_other_shapes() {
    let w = World::new();
    w.tmp.write("home/.mcp.json", r#"{"mcpServers":{"b":{},"10":{},"a":{},"2":{},"01":{}}}"#);
    assert_eq!(discover_project_mcp_server_names(w.dirs.home(), w.dirs.home()), ["2", "10", "b", "a", "01"]);
    w.tmp.write("home/.mcp.json", r#"{"mcpServers":["x","y"]}"#);
    assert_eq!(discover_project_mcp_server_names(w.dirs.home(), w.dirs.home()), ["0", "1"]);
    for shape in [r#"{"mcpServers":null}"#, r#"{"mcpServers":"x"}"#, r#"{}"#, "[]"] {
        w.tmp.write("home/.mcp.json", shape);
        assert!(discover_project_mcp_server_names(w.dirs.home(), w.dirs.home()).is_empty(), "{shape}");
    }
}

#[test]
fn a_fresh_config_gets_the_trust_flags_and_the_import_decline_in_one_entry_and_the_lock_is_gone() {
    let w = World::new();
    let result = ensure_trusted(&w.ctx(&NoRepo), &w.work()).unwrap();
    assert_eq!(result, EnsureTrusted { locked: true, reason: None, retried_after: None });
    let entry = json!({
        "hasTrustDialogAccepted": true,
        "hasCompletedProjectOnboarding": true,
        "hasClaudeMdExternalIncludesApproved": false,
        "hasClaudeMdExternalIncludesWarningShown": true,
    });
    let mut projects = Map::new();
    projects.insert(w.key(), entry);
    assert_eq!(w.read(), json!({ "projects": projects }));
    assert!(!lock_path_of(&w.dirs.json_path()).exists());
    assert!(w.raw().starts_with("{\n  \"projects\": {\n"), "pretty JSON, two-space indent");
}

#[test]
fn every_key_the_code_does_not_own_survives_a_rewrite_in_order() {
    let w = World::new();
    let key = w.key();
    w.put(&format!(
        r#"{{"numStartups":7,"oauthAccount":{{"emailAddress":"x"}},"projects":{{"/other":{{"allowedTools":[]}},"{key}":{{"history":[1,2],"hasTrustDialogAccepted":false,"mcpServers":{{}}}}}},"tail":1.5}}"#
    ));
    ensure_trusted(&w.ctx(&NoRepo), &w.work()).unwrap();
    let cfg = w.read();
    assert_eq!(cfg.as_object().unwrap().keys().collect::<Vec<_>>(), ["numStartups", "oauthAccount", "projects", "tail"]);
    assert_eq!(cfg["oauthAccount"], json!({ "emailAddress": "x" }));
    assert_eq!(cfg["projects"]["/other"], json!({ "allowedTools": [] }));
    let entry = cfg["projects"][&key].as_object().unwrap();
    assert_eq!(
        entry.keys().collect::<Vec<_>>(),
        [
            "history",
            "hasTrustDialogAccepted",
            "mcpServers",
            "hasCompletedProjectOnboarding",
            "hasClaudeMdExternalIncludesApproved",
            "hasClaudeMdExternalIncludesWarningShown"
        ]
    );
    assert_eq!(entry["hasTrustDialogAccepted"], json!(true), "the existing flag is flipped in place");
    assert_eq!(cfg["tail"], json!(1.5));
}

#[test]
fn a_fully_decided_config_is_not_rewritten_and_never_takes_the_lock() {
    let w = World::new();
    let key = w.key();
    let text = format!(r#"{{"projects":{{"{key}":{{"hasTrustDialogAccepted":true,"hasClaudeMdExternalIncludesWarningShown":true}}}}}}"#);
    w.put(&text);
    let result = ensure_trusted(&w.ctx(&NoRepo), &w.work()).unwrap();
    assert!(result.locked && result.reason.is_none());
    assert_eq!(w.raw(), text, "byte for byte: nothing was written");
}

#[test]
fn a_trusted_entry_with_no_import_decision_is_not_decided_and_gets_the_decline() {
    let w = World::new();
    let key = w.key();
    w.put(&format!(r#"{{"projects":{{"{key}":{{"hasTrustDialogAccepted":true}}}}}}"#));
    ensure_trusted(&w.ctx(&NoRepo), &w.work()).unwrap();
    assert_eq!(w.read()["projects"][&key]["hasClaudeMdExternalIncludesWarningShown"], json!(true));
}

#[test]
fn discovered_mcp_servers_are_unioned_into_the_disabled_list_and_the_entry_reads_fully_decided() {
    let w = World::new();
    let key = w.key();
    w.tmp.write("home/.mcp.json", r#"{"mcpServers":{"x":{},"y":{}}}"#);
    w.put(&format!(r#"{{"projects":{{"{key}":{{"disabledMcpjsonServers":["a","x"],"enabledMcpjsonServers":["keep"]}}}}}}"#));
    ensure_trusted(&w.ctx(&NoRepo), &w.work()).unwrap();
    let entry = w.read()["projects"][&key].clone();
    assert_eq!(entry["disabledMcpjsonServers"], json!(["a", "x", "y"]));
    assert_eq!(entry["enabledMcpjsonServers"], json!(["keep"]), "a prior enable list is kept");
    assert_eq!(entry["enableAllProjectMcpServers"], json!(false));
    let after = w.raw();
    ensure_trusted(&w.ctx(&NoRepo), &w.work()).unwrap();
    assert_eq!(w.raw(), after, "the second call is the fast path");
}

#[test]
fn with_servers_to_disable_but_no_enable_list_one_is_created_empty_and_without_servers_the_mcp_keys_are_absent() {
    let w = World::new();
    w.tmp.write("home/.mcp.json", r#"{"mcpServers":{"x":{}}}"#);
    ensure_trusted(&w.ctx(&NoRepo), &w.work()).unwrap();
    assert_eq!(w.read()["projects"][&w.key()]["enabledMcpjsonServers"], json!([]));
    let bare = World::new();
    ensure_trusted(&bare.ctx(&NoRepo), &bare.work()).unwrap();
    let entry = bare.read()["projects"][&bare.key()].clone();
    for absent in ["disabledMcpjsonServers", "enabledMcpjsonServers", "enableAllProjectMcpServers"] {
        assert!(entry.get(absent).is_none(), "{absent}");
    }
}

#[test]
fn the_import_decline_lands_at_the_canonical_key_and_trust_at_the_worktrees_own() {
    let w = World::new();
    let canonical = project_key(&w.tmp.join("home/main")).unwrap();
    ensure_trusted(&w.ctx(&MainCheckout(w.tmp.join("home/main"))), &w.work()).unwrap();
    let projects = w.read()["projects"].clone();
    assert_eq!(projects[&w.key()], json!({ "hasTrustDialogAccepted": true, "hasCompletedProjectOnboarding": true }));
    assert_eq!(
        projects[&canonical],
        json!({ "hasClaudeMdExternalIncludesApproved": false, "hasClaudeMdExternalIncludesWarningShown": true })
    );
}

#[test]
fn a_humans_own_import_decision_is_never_overwritten() {
    for decided in [r#"{"hasClaudeMdExternalIncludesApproved":true}"#, r#"{"hasClaudeMdExternalIncludesWarningShown":true}"#] {
        let w = World::new();
        let canonical = project_key(&w.tmp.join("home/main")).unwrap();
        w.put(&format!(r#"{{"projects":{{"{canonical}":{decided}}}}}"#));
        ensure_trusted(&w.ctx(&MainCheckout(w.tmp.join("home/main"))), &w.work()).unwrap();
        assert_eq!(w.read()["projects"][&canonical], serde_json::from_str::<Value>(decided).unwrap(), "{decided}");
    }
}

#[test]
fn a_config_that_is_present_but_not_a_json_object_is_an_error_and_is_left_untouched() {
    for bad in ["", "{", "{\"projects\":", "[]", "null", "\u{feff}{}", "not json"] {
        let w = World::new();
        w.put(bad);
        let err = ensure_trusted(&w.ctx(&NoRepo), &w.work()).unwrap_err();
        assert!(matches!(err, TrustError::Unreadable { .. }) && err.is_retryable(), "{bad:?}: {err}");
        assert_eq!(w.raw(), bad, "{bad:?} was not overwritten");
        assert!(!lock_path_of(&w.dirs.json_path()).exists(), "no lock is left behind");
    }
}

#[test]
fn a_projects_value_of_the_wrong_shape_is_a_non_retryable_error_and_null_is_replaced() {
    let w = World::new();
    w.put(r#"{"projects":"nope"}"#);
    let err = ensure_trusted(&w.ctx(&NoRepo), &w.work()).unwrap_err();
    assert!(matches!(err, TrustError::Shape { .. }) && !err.is_retryable(), "{err}");
    assert_eq!(w.raw(), r#"{"projects":"nope"}"#);
    let w = World::new();
    w.put(r#"{"projects":null}"#);
    ensure_trusted(&w.ctx(&NoRepo), &w.work()).unwrap();
    assert_eq!(w.read()["projects"][&w.key()]["hasTrustDialogAccepted"], json!(true));
}

#[test]
fn a_missing_config_is_fresh_not_an_error() {
    let w = World::new();
    assert!(!w.dirs.json_path().exists());
    ensure_trusted(&w.ctx(&NoRepo), &w.work()).unwrap();
    assert!(w.dirs.json_path().exists());
}

#[test]
fn the_resilient_call_retries_once_after_the_pause_when_the_config_was_caught_mid_write() {
    let w = World::new();
    w.put("{\"projects\":");
    let mut pauses = 0;
    let result = ensure_trusted_resilient(&w.ctx(&NoRepo), &w.work(), &mut || {
        pauses += 1;
        w.put("{}");
    })
    .unwrap();
    assert_eq!(pauses, 1);
    assert!(result.retried_after.unwrap().contains("unreadable"));
    assert_eq!(w.read()["projects"][&w.key()]["hasTrustDialogAccepted"], json!(true));
}

#[test]
fn the_resilient_call_gives_up_after_one_retry_and_never_retries_what_a_pause_cannot_fix() {
    let w = World::new();
    w.put("{");
    let mut pauses = 0;
    let err = ensure_trusted_resilient(&w.ctx(&NoRepo), &w.work(), &mut || pauses += 1).unwrap_err();
    assert!(matches!(err, TrustError::Unreadable { .. }));
    assert_eq!(pauses, 1, "exactly one retry");
    assert_eq!(w.raw(), "{");
    let w = World::new();
    w.put(r#"{"projects":[]}"#);
    let mut pauses = 0;
    assert!(ensure_trusted_resilient(&w.ctx(&NoRepo), &w.work(), &mut || pauses += 1).is_err());
    assert_eq!(pauses, 0, "a wrong shape is not retried");
}

#[test]
fn an_uncontended_resilient_call_never_pauses() {
    let w = World::new();
    let mut pauses = 0;
    let result = ensure_trusted_resilient(&w.ctx(&NoRepo), &w.work(), &mut || pauses += 1).unwrap();
    assert_eq!((pauses, result.retried_after), (0, None));
}

#[test]
fn a_lock_that_cannot_be_had_degrades_to_an_unlocked_write_that_still_lands_and_says_why() {
    let w = World::new();
    let lock_file = lock_path_of(&w.dirs.json_path());
    fs::create_dir_all(lock_file.parent().unwrap()).unwrap();
    fs::write(&lock_file, format!("{{\"pid\":{},\"acquiredAt\":1}}", std::process::id())).unwrap();
    let impatient = TrustLock::new(HostLockPlatform, 0, 12);
    let ctx = TrustContext { dirs: &w.dirs, lock: &impatient, resolver: &NoRepo, retry_limit: 12 };
    let result = ensure_trusted(&ctx, &w.work()).unwrap();
    assert!(!result.locked && result.reason.unwrap().contains("busy after 0ms"));
    assert_eq!(w.read()["projects"][&w.key()]["hasTrustDialogAccepted"], json!(true), "the trust write must land before the spawn");
    assert!(lock_file.exists(), "somebody else's lock is left alone");
}

#[test]
fn concurrent_writers_never_lose_each_others_entries() {
    const WRITERS: usize = 12;
    const ROUNDS: usize = 5;
    let w = World::new();
    for round in 0..ROUNDS {
        w.put("{}");
        std::thread::scope(|scope| {
            for writer in 0..WRITERS {
                let w = &w;
                scope.spawn(move || {
                    // The transient-error budget is raised, as `LOOM_TRANSIENT_FS_RETRY_LIMIT` lets an operator on a contended Windows host.
                    let patient = TrustLock::new(HostLockPlatform, 60_000, 200);
                    let ctx = TrustContext { dirs: &w.dirs, lock: &patient, resolver: &NoRepo, retry_limit: 200 };
                    let result = ensure_trusted(&ctx, &w.tmp.join(&format!("home/work/p{writer}"))).unwrap();
                    assert!(result.locked, "a patient writer always gets the lock: {:?}", result.reason);
                });
            }
        });
        let cfg = w.read();
        let present = (0..WRITERS)
            .filter(|i| is_trusted(Some(&cfg["projects"][project_key(&w.tmp.join(&format!("home/work/p{i}"))).unwrap()])))
            .count();
        assert_eq!(present, WRITERS, "round {round}: a read-modify-write lost another writer's entry");
    }
}

#[cfg(unix)]
#[test]
fn the_configs_own_mode_is_kept_and_a_new_config_is_owner_only() {
    use std::os::unix::fs::PermissionsExt;
    let w = World::new();
    ensure_trusted(&w.ctx(&NoRepo), &w.work()).unwrap();
    assert_eq!(fs::metadata(w.dirs.json_path()).unwrap().permissions().mode() & 0o777, 0o600);
    let other = World::new();
    other.put("{}");
    fs::set_permissions(other.dirs.json_path(), fs::Permissions::from_mode(0o640)).unwrap();
    ensure_trusted(&other.ctx(&NoRepo), &other.work()).unwrap();
    assert_eq!(fs::metadata(other.dirs.json_path()).unwrap().permissions().mode() & 0o777, 0o640);
}

#[cfg(windows)]
#[test]
fn a_windows_working_directory_is_keyed_with_forward_slashes() {
    let w = World::new();
    let key = w.key();
    assert!(!key.contains('\\') && key.contains(":/"), "{key}");
    ensure_trusted(&w.ctx(&NoRepo), &w.work()).unwrap();
    assert!(w.read()["projects"].get(&key).is_some());
}

#[test]
fn what_javascript_reads_and_serde_json_refuses_survives_a_rewrite_byte_for_byte_in_every_member_it_does_not_own() {
    let w = World::new();
    let key = w.key();
    let deep = format!("{}{}", "[".repeat(300), "]".repeat(300));
    let lone = r#""x\ud800y""#;
    let unowned =
        [("lone", lone.to_owned()), ("overflow", "1e400".to_owned()), ("deep", deep), ("spaced", "{ \"a\" :  [ 1 ,2 ] }".to_owned())];
    let members: String = unowned.iter().map(|(k, v)| format!("\"{k}\": {v},\n  ")).collect();
    let other = r#""/other": { "n": -1E400, "s": "\ud83d", "d": 1.0 }"#;
    w.put(&format!("{{\n  {members}\"projects\": {{\n    {other},\n    \"{key}\": {{\"history\": [1]}}\n  }}\n}}\n"));
    ensure_trusted(&w.ctx(&NoRepo), &w.work()).unwrap();
    let after = w.raw();
    for (k, v) in &unowned {
        assert!(after.contains(&format!("\"{k}\": {v},")), "{k} was rewritten: {after}");
    }
    assert!(after.contains(other), "another project's entry was rewritten: {after}");
    assert!(after.ends_with("}\n"), "the trailing newline is the file's own");
    let entry = ConfigText::read(&w.dirs.json_path()).unwrap().entry(&key).unwrap().unwrap();
    assert_eq!(entry["hasTrustDialogAccepted"], json!(true));
    assert_eq!(entry["history"], json!([1]));
}

#[test]
fn the_entries_this_code_owns_are_reserialised_as_javascript_would_write_them() {
    let w = World::new();
    let key = w.key();
    w.put(&format!(r#"{{"projects":{{"{key}":{{"big":1e400,"one":1.0,"2":"b","1":"a","lone":"q\ud800"}}}}}}"#));
    ensure_trusted(&w.ctx(&NoRepo), &w.work()).unwrap();
    let after = w.raw();
    let entry = after.split("\"hasTrustDialogAccepted\"").next().unwrap();
    assert!(
        entry.contains("\"1\": \"a\",\n") && entry.find("\"1\"") < entry.find("\"2\"") && entry.find("\"2\"") < entry.find("\"big\""),
        "{after}"
    );
    assert!(after.contains("\"big\": null") && after.contains("\"one\": 1,"), "{after}");
    assert!(after.contains("\"lone\": \"q\u{fffd}\""), "an unpaired surrogate is the one lossy substitution: {after}");
}

#[test]
fn a_config_the_cli_wrote_with_a_valid_but_unusual_value_is_never_refused() {
    for unowned in [r#""k": "\ud800""#, r#""k": 1e400"#, r#""k": 1E-400"#] {
        let w = World::new();
        w.put(&format!("{{{unowned}}}"));
        ensure_trusted(&w.ctx(&NoRepo), &w.work()).unwrap();
        assert!(w.raw().starts_with(&format!("{{{unowned},\n  \"projects\"")), "{unowned}: {}", w.raw());
    }
}

#[test]
fn a_config_that_is_not_valid_utf8_is_unreadable_and_left_untouched() {
    let w = World::new();
    fs::create_dir_all(w.dirs.json_path().parent().unwrap()).unwrap();
    fs::write(w.dirs.json_path(), b"{\"k\":\"\xff\"}").unwrap();
    let err = ensure_trusted(&w.ctx(&NoRepo), &w.work()).unwrap_err();
    assert!(matches!(err, TrustError::Unreadable { .. }), "{err}");
    assert_eq!(fs::read(w.dirs.json_path()).unwrap(), b"{\"k\":\"\xff\"}");
}

#[test]
fn an_owned_project_key_that_appears_twice_has_only_its_last_occurrence_replaced() {
    let w = World::new();
    let key = w.key();
    let first = format!(r#""{key}":{{"a":1}}"#);
    w.put(&format!(r#"{{"projects":{{{first},"{key}":{{"b":2}}}}}}"#));
    ensure_trusted(&w.ctx(&NoRepo), &w.work()).unwrap();
    let raw = w.raw();
    assert!(raw.starts_with(&format!(r#"{{"projects":{{{first},"{key}":{{"#)), "{raw}");
    assert!(raw.contains("\"b\": 2") && raw.contains("hasTrustDialogAccepted"), "{raw}");
    assert_eq!(raw.matches("hasTrustDialogAccepted").count(), 1, "the earlier duplicate is left as it was");
}

#[test]
fn a_duplicate_projects_key_is_read_and_written_as_the_last_one_javascript_keeps() {
    let w = World::new();
    let key = w.key();
    w.put(r#"{"projects":{"/first":{}},"projects":{}}"#);
    ensure_trusted(&w.ctx(&NoRepo), &w.work()).unwrap();
    let raw = w.raw();
    assert!(raw.starts_with(r#"{"projects":{"/first":{}},"projects":{"#), "{raw}");
    assert!(raw.contains(&key));
}
