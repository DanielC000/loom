use super::*;

const POSIX: EnvPlatform = EnvPlatform::Posix;
const WINDOWS: EnvPlatform = EnvPlatform::Windows;

fn role(literal: &str) -> SessionRole {
    SessionRole::from(literal)
}

fn plain_dirs() -> ClaudeDirs {
    ClaudeDirs::new(None, PathBuf::from("/h"))
}

fn relocated_dirs() -> ClaudeDirs {
    ClaudeDirs::new(Some("/cfg"), PathBuf::from("/h"))
}

fn identity(p: &Path) -> PathBuf {
    p.to_path_buf()
}

fn strings(items: &[&str]) -> Vec<String> {
    items.iter().map(|s| (*s).to_owned()).collect()
}

// The refusal is the subject of `unsafe_roots`; every path here is a safe one, so these shims state the safe case once. The bases are resolved
// once per call, as `deny_list` does.

fn bases_of(dirs: &ClaudeDirs, platform: EnvPlatform) -> Option<Vec<String>> {
    super::spawn_transcript_bases(None, true, dirs, platform, &identity, false).unwrap()
}

fn transcript_root_read_deny_rules(dirs: &ClaudeDirs, platform: EnvPlatform) -> Vec<String> {
    super::transcript_root_read_deny_rules(bases_of(dirs, platform).as_deref(), platform)
}

fn other_project_transcript_deny_rules(dirs: &ClaudeDirs, platform: EnvPlatform, id: &str, repo: &Path) -> Vec<String> {
    super::other_project_transcript_deny_rules(bases_of(dirs, platform).as_deref(), platform, id, repo)
}

fn role_transcript_deny_rules(role: Option<&SessionRole>, dirs: &ClaudeDirs, platform: EnvPlatform, rules: &[String]) -> Vec<String> {
    super::role_transcript_deny_rules(role, bases_of(dirs, platform).as_deref(), platform, rules)
}

/// The fallible entry points over the inputs the spawn resolves: `role` and whether another project exists decide whether the root is checked.
fn try_transcript_root(
    dirs: &ClaudeDirs,
    platform: EnvPlatform,
    canonicalize: &dyn Fn(&Path) -> PathBuf,
    allow_unsafe: bool,
) -> Result<Vec<String>, crate::UnsafeDenyRoot> {
    let platform_role = SessionRole::from("platform");
    let bases = super::spawn_transcript_bases(Some(&platform_role), false, dirs, platform, canonicalize, allow_unsafe)?;
    Ok(super::transcript_root_read_deny_rules(bases.as_deref(), platform))
}

fn try_other_project(
    dirs: &ClaudeDirs,
    platform: EnvPlatform,
    id: &str,
    repo: &Path,
    canonicalize: &dyn Fn(&Path) -> PathBuf,
    allow_unsafe: bool,
) -> Result<Vec<String>, crate::UnsafeDenyRoot> {
    let worker = SessionRole::from("worker");
    let bases = super::spawn_transcript_bases(Some(&worker), true, dirs, platform, canonicalize, allow_unsafe)?;
    Ok(super::other_project_transcript_deny_rules(bases.as_deref(), platform, id, repo))
}

fn try_role(
    role: Option<&SessionRole>,
    dirs: &ClaudeDirs,
    platform: EnvPlatform,
    rules: &[String],
    canonicalize: &dyn Fn(&Path) -> PathBuf,
    allow_unsafe: bool,
) -> Result<Vec<String>, crate::UnsafeDenyRoot> {
    let bases = super::spawn_transcript_bases(role, false, dirs, platform, canonicalize, allow_unsafe)?;
    Ok(super::role_transcript_deny_rules(role, bases.as_deref(), platform, rules))
}

fn settings_dir_read_deny_rules(raw: &Path, real: &Path, platform: EnvPlatform) -> Vec<String> {
    super::settings_dir_read_deny_rules(raw, real, platform, false).unwrap()
}

fn loom_home_write_deny_rules(
    home: &Path,
    role: Option<&SessionRole>,
    platform_home: Option<&PlatformHomePaths>,
    canonicalize: &dyn Fn(&Path) -> PathBuf,
    platform: EnvPlatform,
) -> Vec<String> {
    super::loom_home_write_deny_rules(home, home, role, platform_home, canonicalize, platform, false).unwrap()
}

fn spawn_deny_list(deny: &[String], inputs: &SpawnDenyInputs<'_>) -> Vec<String> {
    super::spawn_deny_list(deny, inputs).unwrap()
}

mod relocated_root;
mod unsafe_roots;

// the transcript root

#[test]
fn the_transcript_rule_is_the_home_relative_glob_alone_until_the_config_dir_relocates_the_root() {
    assert_eq!(transcript_root_read_deny_rules(&plain_dirs(), POSIX), ["Read(~/.claude/projects/**)"]);
    assert_eq!(transcript_root_read_deny_rules(&plain_dirs(), WINDOWS), ["Read(~/.claude/projects/**)"]);
}

#[test]
fn a_relocated_root_adds_its_absolute_forms_beside_the_home_relative_rule_never_instead_of_it() {
    assert_eq!(transcript_root_read_deny_rules(&relocated_dirs(), POSIX), ["Read(~/.claude/projects/**)", "Read(//cfg/projects/**)"]);
    let windows = ClaudeDirs::new(Some(r"C:\cfg"), PathBuf::from(r"C:\h"));
    assert_eq!(
        transcript_root_read_deny_rules(&windows, WINDOWS),
        ["Read(~/.claude/projects/**)", "Read(//c/cfg/projects/**)", "Read(C:/cfg/projects/**)"]
    );
    let slashed = ClaudeDirs::new(Some("C:/cfg"), PathBuf::from("C:/h"));
    assert_eq!(transcript_root_read_deny_rules(&slashed, POSIX).len(), 2, "the plain C:/ form is Windows-only");
}

#[test]
fn an_empty_config_dir_is_unset_so_it_adds_nothing() {
    let dirs = ClaudeDirs::new(Some(""), PathBuf::from("/h"));
    assert_eq!(transcript_root_read_deny_rules(&dirs, POSIX).len(), 1);
}

#[test]
fn another_projects_rules_name_it_by_id_and_by_its_repo_directory_and_gain_absolute_siblings_when_relocated() {
    let repo = Path::new("/r/other.repo");
    let plain = other_project_transcript_deny_rules(&plain_dirs(), POSIX, "pid1", repo);
    let by_directory = format!("Read(~/.claude/projects/{}/**)", encode_project_dir(repo));
    assert_eq!(plain, vec!["Read(~/.claude/projects/*-pid1-*/**)".to_owned(), by_directory]);
    assert!(encode_project_dir(repo).ends_with("other-repo"));
    let moved = other_project_transcript_deny_rules(&relocated_dirs(), POSIX, "pid1", repo);
    assert_eq!(moved.len(), 4);
    assert_eq!(moved[2], "Read(//cfg/projects/*-pid1-*/**)");
    assert_eq!(moved[3], format!("Read(//cfg/projects/{}/**)", encode_project_dir(repo)));
    let windows = other_project_transcript_deny_rules(&ClaudeDirs::new(Some(r"C:\cfg"), PathBuf::from("/h")), WINDOWS, "p", repo);
    assert_eq!(windows.len(), 6, "each absolute form twice more");
}

#[test]
fn the_role_scope_is_the_blanket_set_for_the_blanket_roles_the_projects_for_a_worker_and_nothing_else() {
    let per_project = strings(&["Read(~/.claude/projects/*-x-*/**)"]);
    for blanket in ["assistant", "auditor", "workspace-auditor", "manager", "platform", "setup"] {
        let rules = role_transcript_deny_rules(Some(&role(blanket)), &plain_dirs(), POSIX, &per_project);
        assert_eq!(rules, ["Read(~/.claude/projects/**)"], "{blanket}: the worker's rules are inert for it");
    }
    assert_eq!(role_transcript_deny_rules(Some(&role("worker")), &plain_dirs(), POSIX, &per_project), per_project);
    assert!(role_transcript_deny_rules(Some(&role("worker")), &plain_dirs(), POSIX, &[]).is_empty());
    for outside in ["run", "operator", "somebody-else"] {
        assert!(role_transcript_deny_rules(Some(&role(outside)), &plain_dirs(), POSIX, &per_project).is_empty(), "{outside}");
    }
    assert!(role_transcript_deny_rules(None, &plain_dirs(), POSIX, &per_project).is_empty());
}

// the settings directory

#[test]
fn an_unaliased_settings_dir_is_one_rule_and_an_aliased_one_adds_the_real_directorys() {
    let raw = Path::new("/h/.loom/tmp/settings");
    assert_eq!(settings_dir_read_deny_rules(raw, raw, POSIX), ["Read(//h/.loom/tmp/settings/**)"]);
    assert_eq!(
        settings_dir_read_deny_rules(raw, Path::new("/real/loom/tmp/settings"), POSIX),
        ["Read(//h/.loom/tmp/settings/**)", "Read(//real/loom/tmp/settings/**)"]
    );
}

#[test]
fn on_windows_the_two_spellings_are_one_when_only_the_case_or_the_slashes_differ() {
    let raw = Path::new(r"C:\Users\Me\.loom\tmp\settings");
    assert_eq!(
        settings_dir_read_deny_rules(raw, Path::new("c:/users/me/.loom/tmp/settings"), WINDOWS).len(),
        2,
        "no alias: both forms of the raw one"
    );
    assert_eq!(
        settings_dir_read_deny_rules(raw, Path::new(r"D:\real\tmp\settings"), WINDOWS),
        [
            "Read(//c/Users/Me/.loom/tmp/settings/**)",
            "Read(C:/Users/Me/.loom/tmp/settings/**)",
            "Read(//d/real/tmp/settings/**)",
            "Read(D:/real/tmp/settings/**)"
        ]
    );
    let posix = settings_dir_read_deny_rules(Path::new("/A/b"), Path::new("/a/b"), POSIX);
    assert_eq!(posix.len(), 2, "a POSIX path is case-sensitive, so a case difference is an alias");
}

// the home

fn home_rules_for(role: Option<&SessionRole>, platform_home: Option<&PlatformHomePaths>) -> Vec<String> {
    loom_home_write_deny_rules(Path::new("/real/.loom"), role, platform_home, &identity, POSIX)
}

#[test]
fn the_data_registry_applies_to_every_role_and_to_a_session_with_none() {
    let none = home_rules_for(None, None);
    assert_eq!(none.len(), WRITE_DENY_REGISTRY.len());
    assert_eq!(none[0], "Edit(//real/.loom/loom.db)");
    assert!(none.contains(&"Edit(//real/.loom/logs/**)".to_owned()));
    assert!(none.contains(&"Edit(//real/.loom/tmp/settings/**)".to_owned()));
    for r in ["worker", "manager", "platform", "setup", "run"] {
        assert!(home_rules_for(Some(&role(r)), None).starts_with(&none), "{r}");
    }
}

#[test]
fn a_file_is_an_exact_rule_and_a_dir_is_a_recursive_one() {
    let rules = home_rules_for(None, None);
    assert!(rules.contains(&"Edit(//real/.loom/secret.key)".to_owned()));
    assert!(rules.contains(&"Edit(//real/.loom/tmp/claude-usage.json)".to_owned()));
    assert!(rules.contains(&"Edit(//real/.loom/reports/**)".to_owned()));
}

#[test]
fn the_instruction_registry_denies_every_role_but_the_platform_lead_and_exempts_a_session_with_no_role() {
    let instruction = |r: Option<&SessionRole>| {
        home_rules_for(r, None).into_iter().filter(|rule| rule.contains("CLAUDE.md") || rule.contains("RESUME")).collect::<Vec<_>>()
    };
    assert!(instruction(None).is_empty(), "a plain session writes its own notes");
    assert!(instruction(Some(&role("platform"))).is_empty(), "the Lead authors its own instructions");
    for r in ["setup", "worker", "manager", "assistant", "run"] {
        let got = instruction(Some(&role(r)));
        assert!(got.contains(&"Edit(//real/.loom/CLAUDE.md)".to_owned()), "{r}");
        assert!(got.contains(&"Edit(//real/.loom/PLATFORM-LEAD-RESUME*.md)".to_owned()), "{r}");
    }
    let setup = home_rules_for(Some(&role("setup")), None);
    for expected in ["Edit(//real/.loom/.claude/**)", "Edit(//real/.loom/.claude/rules/**)", "Edit(//real/.loom/.claude/AGENTS.md)"] {
        assert!(setup.contains(&expected.to_owned()), "{expected}");
    }
    assert_eq!(setup.len(), WRITE_DENY_REGISTRY.len() + INSTRUCTION_WRITE_DENY_REGISTRY.len());
}

#[test]
fn a_rebound_home_gets_each_entry_at_the_root_its_own_reader_follows_and_never_the_other() {
    let rebound = PlatformHomePaths {
        repo_paths: vec![PathBuf::from("/repo/a"), PathBuf::from("/repo/b")],
        vault_path: Some(PathBuf::from("/vault/v")),
    };
    let rules = home_rules_for(Some(&role("worker")), Some(&rebound));
    for want in [
        "Edit(//repo/a/CLAUDE.md)",
        "Edit(//repo/b/CLAUDE.md)",
        "Edit(//repo/a/.claude/**)",
        "Edit(//repo/b/AGENTS.md)",
        "Edit(//vault/v/PLATFORM-LEAD-RESUME*.md)",
    ] {
        assert!(rules.contains(&want.to_owned()), "{want}");
    }
    for never in ["Edit(//vault/v/CLAUDE.md)", "Edit(//repo/a/PLATFORM-LEAD-RESUME*.md)"] {
        assert!(!rules.contains(&never.to_owned()), "{never}");
    }
    assert!(!rules.iter().any(|r| r.contains("/repo/a/loom.db")), "the data registry never moves");
}

#[test]
fn a_rebound_root_is_canonicalized_and_one_that_is_the_real_home_adds_nothing() {
    let alias = |p: &Path| if p == Path::new("/alias/home") { PathBuf::from("/real/.loom") } else { p.to_path_buf() };
    let rebound = PlatformHomePaths {
        repo_paths: vec![PathBuf::from("/alias/home"), PathBuf::new()],
        vault_path: Some(PathBuf::from("/alias/home")),
    };
    let rules = loom_home_write_deny_rules(Path::new("/real/.loom"), Some(&role("worker")), Some(&rebound), &alias, POSIX);
    assert_eq!(rules.len(), WRITE_DENY_REGISTRY.len() + INSTRUCTION_WRITE_DENY_REGISTRY.len());
    let resolved = |p: &Path| PathBuf::from(format!("/canon/{}", p.file_name().unwrap().to_string_lossy()));
    let rebound = PlatformHomePaths { repo_paths: vec![PathBuf::from("/x/repo")], vault_path: None };
    let rules = loom_home_write_deny_rules(Path::new("/real/.loom"), Some(&role("worker")), Some(&rebound), &resolved, POSIX);
    assert!(rules.contains(&"Edit(//canon/repo/CLAUDE.md)".to_owned()));
}

#[test]
fn the_platform_lead_is_exempt_at_a_rebound_root_too() {
    let rebound = PlatformHomePaths { repo_paths: vec![PathBuf::from("/repo/a")], vault_path: Some(PathBuf::from("/vault/v")) };
    let rules = home_rules_for(Some(&role("platform")), Some(&rebound));
    assert_eq!(rules.len(), WRITE_DENY_REGISTRY.len());
}

#[test]
fn on_windows_a_home_rule_has_both_forms_and_a_trailing_slash_on_the_home_is_not_doubled() {
    let rules = loom_home_write_deny_rules(Path::new(r"C:\Users\Me\.loom"), None, None, &identity, WINDOWS);
    assert_eq!(&rules[..2], ["Edit(//c/Users/Me/.loom/loom.db)", "Edit(C:/Users/Me/.loom/loom.db)"]);
    let rooted = loom_home_write_deny_rules(Path::new("/"), None, None, &identity, POSIX);
    assert_eq!(rooted[0], "Edit(//loom.db)");
}

#[test]
fn a_relocated_root_is_folded_the_way_node_path_join_folds_it_on_posix() {
    // path.posix.join(<dir>, "projects"), then the `//` form
    let rules = |dir: &str| transcript_root_read_deny_rules(&ClaudeDirs::new(Some(dir), PathBuf::from("/h")), POSIX);
    for (dir, want) in [
        ("/srv/x/../claude", "Read(//srv/claude/projects/**)"),
        ("/srv//claude", "Read(//srv/claude/projects/**)"),
        ("/srv/./claude/", "Read(//srv/claude/projects/**)"),
        ("/../claude", "Read(//claude/projects/**)"),
    ] {
        assert_eq!(rules(dir), ["Read(~/.claude/projects/**)", want], "{dir}");
    }
}

#[test]
fn a_relocated_root_is_folded_the_way_node_path_join_folds_it_on_windows() {
    // path.win32.join(<dir>, "projects"), then both forms
    let rules = |dir: &str| transcript_root_read_deny_rules(&ClaudeDirs::new(Some(dir), PathBuf::from("/h")), WINDOWS);
    for (dir, universal, plain) in [
        (r"C:\a\..\b", "Read(//c/b/projects/**)", "Read(C:/b/projects/**)"),
        (r"C:\a\\b", "Read(//c/a/b/projects/**)", "Read(C:/a/b/projects/**)"),
        ("C:/a/../../b", "Read(//c/b/projects/**)", "Read(C:/b/projects/**)"),
        ("/srv/x/../claude", "Read(//srv/claude/projects/**)", "Read(/srv/claude/projects/**)"),
        (r"\\srv\share\x\..\y", "Read(///srv/share/y/projects/**)", "Read(//srv/share/y/projects/**)"),
        (r"\\srv\\share\cfg", "Read(///srv/share/cfg/projects/**)", "Read(//srv/share/cfg/projects/**)"),
        (r"\\srv\", "Read(///srv/projects//**)", "Read(//srv/projects//**)"),
    ] {
        assert_eq!(rules(dir), ["Read(~/.claude/projects/**)", universal, plain], "{dir}");
    }
}

#[test]
fn another_projects_absolute_rules_use_the_folded_root_too() {
    let dirs = ClaudeDirs::new(Some("/srv/x/../claude"), PathBuf::from("/h"));
    let rules = other_project_transcript_deny_rules(&dirs, POSIX, "pid1", Path::new("/r/other"));
    assert_eq!(rules[2], "Read(//srv/claude/projects/*-pid1-*/**)");
    assert_eq!(rules[3], format!("Read(//srv/claude/projects/{}/**)", encode_project_dir(Path::new("/r/other"))));
}

#[test]
fn two_projects_whose_repo_paths_encode_alike_yield_the_rule_twice_as_the_reference_does() {
    let dirs = plain_dirs();
    let (a, b) = (Path::new("/a/b-c"), Path::new("/a/b.c"));
    assert_eq!(encode_project_dir(a), encode_project_dir(b));
    let mut rules = other_project_transcript_deny_rules(&dirs, POSIX, "p1", a);
    rules.extend(other_project_transcript_deny_rules(&dirs, POSIX, "p2", b));
    let worker = role("worker");
    let out = spawn_deny_list(&[], &inputs(Some(&worker), bases_of(&dirs, POSIX).as_deref(), &rules, &identity));
    let shared = format!("Read(~/.claude/projects/{}/**)", encode_project_dir(a));
    assert_eq!(out.iter().filter(|rule| **rule == shared).count(), 2);
    assert_eq!(
        spawn_deny_list(&out, &inputs(Some(&worker), bases_of(&dirs, POSIX).as_deref(), &rules, &identity)),
        out,
        "a second pass adds nothing"
    );
}

#[test]
fn on_windows_a_rebound_root_that_differs_from_the_home_only_in_case_or_slashes_adds_nothing() {
    let rebound =
        PlatformHomePaths { repo_paths: vec![PathBuf::from(r"c:\users\me\.loom")], vault_path: Some(PathBuf::from("C:/USERS/ME/.loom")) };
    let home = Path::new(r"C:\Users\Me\.loom");
    let worker = role("worker");
    let with = loom_home_write_deny_rules(home, Some(&worker), Some(&rebound), &identity, WINDOWS);
    assert_eq!(with, loom_home_write_deny_rules(home, Some(&worker), None, &identity, WINDOWS));
    let posix_home = Path::new("/Real/.loom");
    let posix_rebound = PlatformHomePaths { repo_paths: vec![PathBuf::from("/real/.loom")], vault_path: None };
    let posix = loom_home_write_deny_rules(posix_home, Some(&worker), Some(&posix_rebound), &identity, POSIX);
    assert!(
        posix.len() > loom_home_write_deny_rules(posix_home, Some(&worker), None, &identity, POSIX).len(),
        "a POSIX path is case-sensitive"
    );
}

// the composition

fn inputs<'a>(
    role: Option<&'a SessionRole>,
    transcript_bases: Option<&'a [String]>,
    worker_rules: &'a [String],
    canonicalize: &'a dyn Fn(&Path) -> PathBuf,
) -> SpawnDenyInputs<'a> {
    SpawnDenyInputs {
        role,
        transcript_bases,
        platform: POSIX,
        worker_project_rules: worker_rules,
        settings_dir: Path::new("/real/.loom/tmp/settings"),
        settings_dir_real: Path::new("/real/.loom/tmp/settings"),
        loom_home_raw: Path::new("/real/.loom"),
        loom_home_real: Path::new("/real/.loom"),
        platform_home: None,
        canonicalize,
        allow_unsafe_roots: false,
    }
}

#[test]
fn the_deny_list_keeps_the_projects_own_rules_first_then_transcript_then_settings_then_home() {
    let dirs = plain_dirs();
    let manager = role("manager");
    let own = strings(&["Bash(rm:*)", "Read(~/.claude/projects/**)"]);
    let out = spawn_deny_list(&own, &inputs(Some(&manager), bases_of(&dirs, POSIX).as_deref(), &[], &identity));
    assert_eq!(&out[..2], own, "what the project already denied is untouched and first");
    assert_eq!(out[2], "Read(//real/.loom/tmp/settings/**)", "the transcript rule was already there, so the settings rule is next");
    assert_eq!(out[3], "Edit(//real/.loom/loom.db)");
    assert_eq!(out.len(), 2 + 1 + home_rules_for(Some(&manager), None).len());
    let worker = role("worker");
    let per_project = strings(&["Read(~/.claude/projects/*-x-*/**)"]);
    let out = spawn_deny_list(&[], &inputs(Some(&worker), bases_of(&dirs, POSIX).as_deref(), &per_project, &identity));
    assert_eq!(out[0], per_project[0]);
    assert_eq!(out[1], "Read(//real/.loom/tmp/settings/**)");
    assert_eq!(out[2], "Edit(//real/.loom/loom.db)");
}

#[test]
fn composing_twice_changes_nothing() {
    let dirs = relocated_dirs();
    let setup = role("setup");
    let once = spawn_deny_list(&strings(&["X"]), &inputs(Some(&setup), bases_of(&dirs, POSIX).as_deref(), &[], &identity));
    let twice = spawn_deny_list(&once, &inputs(Some(&setup), bases_of(&dirs, POSIX).as_deref(), &[], &identity));
    assert_eq!(once, twice);
    assert_eq!(once.iter().filter(|r| r.as_str() == "Read(~/.claude/projects/**)").count(), 1);
}

#[test]
fn a_session_with_no_role_still_gets_the_settings_dir_and_the_data_registry_but_no_transcript_deny() {
    let dirs = plain_dirs();
    let out = spawn_deny_list(&[], &inputs(None, bases_of(&dirs, POSIX).as_deref(), &[], &identity));
    assert_eq!(out[0], "Read(//real/.loom/tmp/settings/**)");
    assert!(!out.iter().any(|r| r.contains(".claude/projects")));
    assert_eq!(out.len(), 1 + WRITE_DENY_REGISTRY.len());
}
