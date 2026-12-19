use serde_json::json;

use super::super::probe::fake::FakeProbe;
use super::*;

fn abs(p: &str) -> String {
    if cfg!(windows) {
        format!("C:{}", p.replace('/', "\\"))
    } else {
        p.to_owned()
    }
}

fn project(reserved: bool) -> Project {
    Project {
        id: "p".into(),
        name: "n".into(),
        repo_path: abs("/p"),
        vault_path: String::new(),
        config: json!({}),
        created_at: String::new(),
        archived_at: None,
        reserved,
        reference_repos: vec![],
        no_gate_by_design: false,
        deny_globs: vec![],
        repos: vec![],
        vault_only: false,
    }
}

fn live(id: &str, branch: Option<&str>) -> LiveSession {
    LiveSession { session_id: id.into(), branch: branch.map(Into::into), worktree_path: Some(abs("/w")) }
}

struct Dirs {
    home: String,
    worktrees: String,
}

impl Dirs {
    fn new() -> Self {
        Self { home: abs("/home/u/.loom"), worktrees: abs("/home/u/.loom-worktrees") }
    }
    fn get(&self) -> OperationalDirs<'_> {
        OperationalDirs { loom_home: &self.home, worktrees_dir: &self.worktrees }
    }
}

#[test]
fn any_live_worktree_session_blocks_and_is_named_in_the_text_and_the_body() {
    assert_eq!(check_live_worktree_sessions(&[]), Ok(()));
    let two = [live("s1", Some("b1")), live("s2", None)];
    let refusal = check_live_worktree_sessions(&two).unwrap_err();
    assert_eq!(refusal.error, "cannot make this change while 2 live worktree session(s) exist for this project — stop them first (s1, s2)");
    assert_eq!(refusal.live_sessions.unwrap()[0].to_json(), json!({"sessionId": "s1", "branch": "b1", "worktreePath": abs("/w")}));
    assert_eq!(live("s", None).to_json()["branch"], json!(null));
}

#[test]
fn the_daemon_home_and_its_ancestors_are_barred_and_an_unrelated_directory_is_not() {
    let (d, probe) = (Dirs::new(), FakeProbe::default());
    let barred = |dir: &str| is_loom_home_or_ancestor(&probe, &abs(dir), &d.home, &d.worktrees);
    assert!(barred("/home/u/.loom"), "the home itself");
    assert!(barred("/home/u/.loom/"), "a trailing separator is the same directory");
    assert!(barred("/home/u"), "an ancestor of both");
    assert!(barred("/home"), "a further ancestor");
    assert!(!barred("/home/u/.loom/sub"), "a directory inside the home is not an ancestor of it");
    assert!(!barred("/home/u/code"));
    assert!(!barred("/home/u/.loom-x"), "a name that merely shares the prefix");
    assert!(barred("/home/u/.loom-worktrees"), "the worktrees directory itself counts as a home");
}

#[test]
fn an_alias_of_the_home_through_a_link_is_barred() {
    let d = Dirs::new();
    let probe =
        FakeProbe { real: [(abs("/alias"), abs("/home/u")), (abs("/home/u/.loom"), abs("/home/u/.loom"))].into(), ..FakeProbe::default() };
    assert!(is_loom_home_or_ancestor(&probe, &abs("/alias"), &d.home, &d.worktrees));
}

#[cfg(unix)]
#[test]
fn the_filesystem_root_is_an_ancestor_of_the_home() {
    let d = Dirs::new();
    assert!(is_loom_home_or_ancestor(&FakeProbe::default(), "/", &d.home, &d.worktrees));
}

#[test]
fn a_reserved_project_is_barred_whatever_its_path() {
    let d = Dirs::new();
    assert!(manager_session_barred_from(&FakeProbe::default(), true, &abs("/anywhere"), d.get()));
    assert!(!manager_session_barred_from(&FakeProbe::default(), false, &abs("/anywhere"), d.get()));
}

fn rebind(
    project: Option<&Project>,
    human: bool,
    managers: &[LiveSession],
    worktrees: &[LiveSession],
    target: &str,
    probe: &FakeProbe,
) -> Result<(), Refusal> {
    let d = Dirs::new();
    let input = RebindInput { project, human_authorized: human, live_managers: managers, live_worktrees: worktrees, dirs: d.get() };
    check_repo_rebind(probe, &abs(target), &input)
}

#[test]
fn a_reserved_project_is_refused_unless_a_human_asked() {
    let (p, probe) = (project(true), FakeProbe::default().repo(&abs("/new")));
    assert_eq!(
        rebind(Some(&p), false, &[], &[], "/new", &probe).unwrap_err().error,
        "cannot rebind repoPath for a reserved/system project (the workspace home) — only a human may do this"
    );
    assert_eq!(rebind(Some(&p), true, &[], &[], "/new", &probe), Ok(()), "a human may, with no live manager and no worktree session");
}

#[test]
fn the_target_must_be_an_existing_git_repository() {
    let p = project(false);
    assert_eq!(
        rebind(Some(&p), true, &[], &[], "/nope", &FakeProbe::default()).unwrap_err().error,
        format!("repoPath is not an existing git repository: {}", abs("/nope"))
    );
}

#[test]
fn a_target_a_manager_may_never_start_in_is_refused_while_a_manager_lives() {
    let p = project(false);
    let probe = FakeProbe::default().repo(&abs("/home/u"));
    let managers = [live("m1", Some("ignored"))];
    let refusal = rebind(Some(&p), true, &managers, &[], "/home/u", &probe).unwrap_err();
    assert_eq!(
        refusal.error,
        "cannot rebind repoPath to a reserved/system home (or an ancestor of it) while 1 live manager session(s) exist for this project — stop them first (m1)"
    );
    assert_eq!(refusal.live_sessions, Some(vec![live("m1", Some("ignored"))]), "the body carries what the caller mapped");
    assert_eq!(rebind(Some(&p), true, &[], &[], "/home/u", &probe), Ok(()), "no live manager, no refusal");
    let ordinary = FakeProbe::default().repo(&abs("/code"));
    assert_eq!(rebind(Some(&p), true, &managers, &[], "/code", &ordinary), Ok(()), "an ordinary target ignores live managers");
}

#[test]
fn a_live_worktree_session_blocks_a_rebind_with_the_rebind_text() {
    let p = project(false);
    let probe = FakeProbe::default().repo(&abs("/code"));
    let refusal = rebind(Some(&p), true, &[], &[live("w1", Some("b"))], "/code", &probe).unwrap_err();
    assert_eq!(refusal.error, "cannot rebind repoPath while 1 live worktree session(s) exist for this project — stop them first (w1)");
    assert_eq!(refusal.live_sessions.unwrap(), vec![live("w1", Some("b"))]);
}

#[test]
fn an_unknown_project_skips_the_project_gates_but_not_the_repository_check() {
    let probe = FakeProbe::default().repo(&abs("/code"));
    assert_eq!(rebind(None, false, &[], &[], "/code", &probe), Ok(()));
    assert!(rebind(None, false, &[], &[], "/nope", &probe).is_err());
}

#[cfg(windows)]
#[test]
fn a_rebind_target_that_windows_would_strip_to_a_real_repo_is_refused() {
    use super::super::probe::RealProbe;
    struct Scratch(std::path::PathBuf);
    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    let dir = std::env::temp_dir().join(format!("loom-gw-rebind-alias-{}", std::process::id()));
    let _scratch = Scratch(dir.clone());
    let repo = dir.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    assert!(std::process::Command::new("git").args(["init", "-q"]).arg(&repo).status().unwrap().success());
    let real = repo.to_str().unwrap().to_owned();
    let dirs = OperationalDirs { loom_home: r"C:\h", worktrees_dir: r"C:\w" };
    let input = RebindInput { project: None, human_authorized: true, live_managers: &[], live_worktrees: &[], dirs };

    let accepted = check_repo_rebind(&RealProbe, &real, &input);
    let refused = check_repo_rebind(&RealProbe, &format!("{real}."), &input);
    assert!(accepted.is_ok());
    assert_eq!(refused.unwrap_err().error, format!("repoPath is not an existing git repository: {real}."));
}
