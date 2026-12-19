//! A relocated `CLAUDE_CONFIG_DIR`'s transcripts are denied by realpath beside the raw spelling (decision e0d5fefd, card e0d5fefd). The POSIX
//! paths are strings and the aliasing is an injected `canonicalize`, so they mean the same on a Windows host; the last tests use real links.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use loom_contract::enums::SessionRole;

use crate::claude_config::ClaudeDirs;
use crate::env::EnvPlatform;

use super::{try_other_project, try_role, try_transcript_root};
use crate::transcript::encode_project_dir;

const POSIX: EnvPlatform = EnvPlatform::Posix;
const WINDOWS: EnvPlatform = EnvPlatform::Windows;
const HOME_RULE: &str = "Read(~/.claude/projects/**)";

/// A realpath that maps the listed paths and leaves every other one as it is.
fn aliasing(links: &[(&str, &str)]) -> impl Fn(&Path) -> PathBuf {
    let links: HashMap<String, String> = links.iter().map(|(from, to)| ((*from).to_owned(), (*to).to_owned())).collect();
    move |path: &Path| {
        let key = path.to_string_lossy().into_owned();
        PathBuf::from(links.get(&key).cloned().unwrap_or(key))
    }
}

fn dirs(config_dir: &str) -> ClaudeDirs {
    ClaudeDirs::new(Some(config_dir), PathBuf::from("/h"))
}

fn root_rules(config_dir: &str, platform: EnvPlatform, canonicalize: &dyn Fn(&Path) -> PathBuf) -> Vec<String> {
    try_transcript_root(&dirs(config_dir), platform, canonicalize, false).unwrap()
}

fn label_of<T>(result: Result<T, crate::UnsafeDenyRoot>) -> String {
    result.err().expect("refused").label
}

#[test]
fn an_unaliased_config_dir_gets_the_raw_rules_alone() {
    assert_eq!(root_rules("/cfg", POSIX, &aliasing(&[])), [HOME_RULE, "Read(//cfg/projects/**)"]);
    assert_eq!(root_rules("/cfg", POSIX, &aliasing(&[("/cfg", "/cfg"), ("/cfg/projects", "/cfg/projects")])).len(), 2);
}

#[test]
fn an_unset_config_dir_never_asks_for_a_realpath() {
    let unset = ClaudeDirs::new(None, PathBuf::from("/h"));
    let must_not_run = |_: &Path| -> PathBuf { panic!("an unset CLAUDE_CONFIG_DIR has no root to resolve") };
    assert_eq!(try_transcript_root(&unset, POSIX, &must_not_run, false).unwrap(), [HOME_RULE]);
    assert_eq!(try_other_project(&unset, POSIX, "p", Path::new("/r"), &must_not_run, false).unwrap().len(), 2);
}

#[test]
fn a_link_at_projects_is_denied_by_its_realpath() {
    let rules = root_rules("/cfg", POSIX, &aliasing(&[("/cfg/projects", "/real/store")]));
    assert_eq!(rules, [HOME_RULE, "Read(//cfg/projects/**)", "Read(//real/store/**)"]);
}

#[test]
fn a_link_at_the_config_dir_is_denied_even_while_its_projects_does_not_exist_yet() {
    let rules = root_rules("/cfg", POSIX, &aliasing(&[("/cfg", "/real")]));
    assert_eq!(rules, [HOME_RULE, "Read(//cfg/projects/**)", "Read(//real/projects/**)"]);
}

#[test]
fn both_realpaths_are_denied_once_each_when_they_differ() {
    let rules = root_rules("/cfg", POSIX, &aliasing(&[("/cfg", "/real"), ("/cfg/projects", "/store/projects")]));
    assert_eq!(rules, [HOME_RULE, "Read(//cfg/projects/**)", "Read(//store/projects/**)", "Read(//real/projects/**)"]);
    let same = root_rules("/cfg", POSIX, &aliasing(&[("/cfg", "/real"), ("/cfg/projects", "/real/projects")]));
    assert_eq!(same, [HOME_RULE, "Read(//cfg/projects/**)", "Read(//real/projects/**)"]);
}

#[test]
fn another_projects_rules_follow_every_base() {
    let canon = aliasing(&[("/cfg/projects", "/real/store")]);
    let rules = try_other_project(&dirs("/cfg"), POSIX, "pid1", Path::new("/r/o"), &canon, false).unwrap();
    // the encoder absolutizes its argument on the host, so the expected name comes from the same encoder rather than a hand-written one
    let encoded = encode_project_dir(Path::new("/r/o"));
    assert_eq!(
        rules[2..],
        [
            "Read(//cfg/projects/*-pid1-*/**)".to_owned(),
            "Read(//real/store/*-pid1-*/**)".to_owned(),
            format!("Read(//cfg/projects/{encoded}/**)"),
            format!("Read(//real/store/{encoded}/**)"),
        ]
    );
}

fn host() -> EnvPlatform {
    if cfg!(windows) {
        WINDOWS
    } else {
        POSIX
    }
}

#[test]
fn a_relative_config_dir_with_no_alias_gets_the_raw_rules_alone() {
    // an un-aliased relative dir's realpath is its absolute spelling: it is the same root, so no base is added (the host's own resolve stands in
    // for the realpath of a directory that does not exist)
    let resolved = |path: &Path| crate::resolve(path);
    let forms = crate::permission_rules::claude_absolute_rules(crate::permission_rules::RuleTool::Read, "/x", "/**", host()).len();
    for (dir, universal) in [
        ("no-such-relative-cfg-dir", "Read(/no-such-relative-cfg-dir/projects/**)"),
        ("cfg/../no-such-d", "Read(/no-such-d/projects/**)"),
        ("../no-such-up", "Read(/../no-such-up/projects/**)"),
    ] {
        let rules = root_rules(dir, host(), &resolved);
        assert_eq!(rules.len(), 1 + forms, "{dir}: {rules:?}");
        assert_eq!(rules[..2], [HOME_RULE, universal], "{dir}");
    }
}

#[test]
fn a_blanket_role_gets_the_realpath_rules_and_a_worker_only_its_own_list() {
    let canon = aliasing(&[("/cfg", "/real")]);
    let rules = |role: &str| try_role(Some(&SessionRole::from(role)), &dirs("/cfg"), POSIX, &[], &canon, false).unwrap();
    assert!(rules("platform").contains(&"Read(//real/projects/**)".to_owned()));
    assert!(rules("worker").is_empty());
}

#[test]
fn a_case_variant_realpath_gets_no_separate_rule_on_windows_and_a_short_name_alias_does() {
    let case = root_rules(r"C:\Cfg", WINDOWS, &aliasing(&[(r"C:\Cfg", r"C:\CFG"), ("C:/Cfg/projects", r"C:\CFG\projects")]));
    assert_eq!(case, [HOME_RULE, "Read(//c/Cfg/projects/**)", "Read(C:/Cfg/projects/**)"]);
    let short = root_rules(r"C:\LONGCO~1", WINDOWS, &aliasing(&[(r"C:\LONGCO~1", r"C:\LongConfigName")]));
    assert_eq!(
        short,
        [
            HOME_RULE,
            "Read(//c/LONGCO~1/projects/**)",
            "Read(C:/LONGCO~1/projects/**)",
            "Read(//c/LongConfigName/projects/**)",
            "Read(C:/LongConfigName/projects/**)",
        ]
    );
}

#[test]
fn a_clean_alias_of_a_bracketed_real_dir_is_refused() {
    for links in [[("/cfg", "/re[al]")], [("/cfg/projects", "/st*re/projects")]] {
        let canon = aliasing(&links);
        assert_eq!(label_of(try_transcript_root(&dirs("/cfg"), POSIX, &canon, false)), "CLAUDE_CONFIG_DIR", "{links:?}");
        assert_eq!(
            label_of(try_other_project(&dirs("/cfg"), POSIX, "p", Path::new("/r"), &canon, false)),
            "CLAUDE_CONFIG_DIR",
            "{links:?}"
        );
        assert!(try_transcript_root(&dirs("/cfg"), POSIX, &canon, true).is_ok(), "the human opt-out");
    }
}

#[test]
fn a_posix_realpath_differing_only_by_a_backslash_is_refused_and_emits_no_duplicate_under_the_opt_out() {
    let canon = aliasing(&[("/x/we/ird/projects", r"/x/we\ird/projects")]);
    let set = dirs("/x/we/ird");
    assert_eq!(label_of(try_transcript_root(&set, POSIX, &canon, false)), "CLAUDE_CONFIG_DIR");
    let rules = try_transcript_root(&set, POSIX, &canon, true).unwrap();
    assert_eq!(rules, [HOME_RULE, "Read(//x/we/ird/projects/**)"], "the forward-slashed twin names the raw rule again");
    let other = try_other_project(&set, POSIX, "p", Path::new("/r"), &canon, true).unwrap();
    let mut unique = other.clone();
    unique.dedup();
    assert_eq!(other, unique);
    assert_eq!(other.len(), 4);
}

#[cfg(any(unix, windows))]
mod real_links {
    use super::*;
    use crate::canonical_or_resolved;

    struct Tree(PathBuf);

    impl Tree {
        fn new(tag: &str) -> Self {
            let root = std::env::temp_dir().join(format!("lm-rr-{tag}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&root);
            std::fs::create_dir_all(&root).unwrap();
            let real = canonical_or_resolved(&root);
            let unsafe_reason = crate::permission_rules::unsafe_glob_root_reason(&real.to_string_lossy(), host());
            assert!(
                unsafe_reason.is_none(),
                "the temp dir {real:?} holds {unsafe_reason:?}: run these tests with TMPDIR or TEMP on a plain path"
            );
            Self(real)
        }

        /// `name` is `/`-separated and joined component by component: a `/` inside one `join` argument stays a `/` on Windows, where `mklink`
        /// reads it as a switch.
        fn path(&self, name: &str) -> PathBuf {
            name.split('/').fold(self.0.clone(), |path, part| path.join(part))
        }

        fn dir(&self, rel: &str) -> PathBuf {
            let path = self.path(rel);
            std::fs::create_dir_all(&path).unwrap();
            path
        }

        #[cfg(unix)]
        fn link(&self, name: &str, target: &Path) -> PathBuf {
            let path = self.path(name);
            std::os::unix::fs::symlink(target, &path).unwrap();
            path
        }

        #[cfg(windows)]
        fn link(&self, name: &str, target: &Path) -> PathBuf {
            let path = self.path(name);
            let made = std::process::Command::new("cmd").arg("/C").arg("mklink").arg("/J").arg(&path).arg(target).output().unwrap();
            assert!(made.status.success(), "mklink /J: {}", String::from_utf8_lossy(&made.stdout));
            path
        }
    }

    impl Drop for Tree {
        fn drop(&mut self) {
            // std's remove_dir_all removes a link or junction itself and never follows it into its target
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn rules_for(config_dir: &Path, platform: EnvPlatform) -> Vec<String> {
        let dir = config_dir.to_string_lossy().into_owned();
        try_transcript_root(&dirs(&dir), platform, &canonical_or_resolved, false).unwrap()
    }

    #[test]
    fn a_real_link_at_the_config_dir_is_denied_by_its_real_projects_dir_even_before_that_exists() {
        let tree = Tree::new("cfg");
        let real = tree.dir("real_cfg");
        let link = tree.link("link_cfg", &real);
        let rules = rules_for(&link, host());
        let want = crate::permission_rules::claude_absolute_rules(
            crate::permission_rules::RuleTool::Read,
            &crate::join_normalized(&real.to_string_lossy(), "projects", host()),
            "/**",
            host(),
        );
        assert!(want.iter().all(|rule| rules.contains(rule)), "{rules:?} lacks {want:?}");
    }

    #[test]
    fn a_real_link_at_projects_is_denied_by_its_real_target() {
        let tree = Tree::new("proj");
        let cfg = tree.dir("cfg");
        let store = tree.dir("store");
        let projects = tree.link("cfg/projects", &store);
        assert_eq!(canonical_or_resolved(&projects), store);
        let rules = rules_for(&cfg, host());
        let want = crate::permission_rules::claude_absolute_rules(
            crate::permission_rules::RuleTool::Read,
            &store.to_string_lossy(),
            "/**",
            host(),
        );
        assert!(want.iter().all(|rule| rules.contains(rule)), "{rules:?} lacks {want:?}");
    }

    #[test]
    fn an_unaliased_real_dir_adds_nothing_to_the_raw_rules() {
        let tree = Tree::new("plain");
        let cfg = tree.dir("cfg");
        tree.dir("cfg/projects");
        let count = crate::permission_rules::claude_absolute_rules(crate::permission_rules::RuleTool::Read, "/x", "/**", host()).len();
        assert_eq!(rules_for(&cfg, host()).len(), 1 + count);
    }

    /// Measured: Win32 strips a trailing dot, so Rust's realpath follows the alias to the real directory where Node's `realpathSync` is ENOENT
    /// and falls back to the raw spelling. The alias is therefore covered here (never narrower than the reference).
    #[cfg(windows)]
    #[test]
    fn a_trailing_dot_alias_resolves_to_the_real_dir_and_is_denied() {
        let tree = Tree::new("dot");
        let cfg = tree.dir("cfg");
        tree.dir("cfg/projects");
        let dotted = PathBuf::from(format!("{}.", cfg.to_string_lossy()));
        assert_eq!(canonical_or_resolved(&dotted.join("projects")), cfg.join("projects"));
        let rules = rules_for(&dotted, EnvPlatform::Windows);
        let real = crate::join_normalized(&cfg.to_string_lossy(), "projects", EnvPlatform::Windows);
        let want =
            crate::permission_rules::claude_absolute_rules(crate::permission_rules::RuleTool::Read, &real, "/**", EnvPlatform::Windows);
        assert!(want.iter().all(|rule| rules.contains(rule)), "{rules:?} lacks {want:?}");
    }
}
