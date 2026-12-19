//! The ambiguity rule (`physical.rs`, card ec926dbf): TS `canonical-home-posix-dotdot.mjs`, numbered as its sections are.

use super::*;

fn kind(env: &Env, account: &Path) -> Option<RefusalKind> {
    identity_refusal(env, account).map(|refused| refused.kind)
}

fn marked(home: &str, user_home: &Path) -> Env {
    env_of(&[("LOOM_WORKTREE", "x"), ("LOOM_HOME", home)], user_home)
}

#[cfg(unix)]
const MISMATCH: Option<RefusalKind> = Some(RefusalKind::Ambiguous(AmbiguousReason::Mismatch));
#[cfg(unix)]
const TAIL: Option<RefusalKind> = Some(RefusalKind::Ambiguous(AmbiguousReason::TailDotDot));
#[cfg(unix)]
const UNRESOLVABLE: Option<RefusalKind> = Some(RefusalKind::Ambiguous(AmbiguousReason::PhysicallyUnresolvable));

#[cfg(unix)]
mod posix {
    use std::os::unix::fs::{symlink, PermissionsExt};

    use loom_gateway::ProjectDirs;
    use loom_store::{HomeLock, StoreError};

    use super::*;
    use crate::real_home::physical::walk;

    /// `acct/.loom` is the protected account home and `acct/lnk` points outside it; `link` points at `somedir/sub`, so `link/..` is `somedir`
    /// physically and `root` lexically; `w/lnk` points at `somedir/sub` too.
    struct Fixture {
        _temp: Temp,
        root: PathBuf,
        acct: PathBuf,
        somedir: PathBuf,
        link: PathBuf,
        w: PathBuf,
    }

    fn fixture(tag: &str) -> Fixture {
        let temp = Temp::new(tag);
        let root = loom_engine::real_path(&temp.0).expect("the temp directory resolves");
        let (acct, elsewhere, somedir) = (root.join("acct"), root.join("elsewhere"), root.join("somedir"));
        let (sub, link, w) = (somedir.join("sub"), root.join("link"), root.join("w"));
        for dir in [acct.join(".loom"), elsewhere.join(".loom"), sub.clone(), somedir.join(".loom"), root.join(".loom"), w.clone()] {
            std::fs::create_dir_all(dir).expect("fixture directory");
        }
        symlink(&elsewhere, acct.join("lnk")).expect("symlink");
        symlink(&sub, &link).expect("symlink");
        symlink(&sub, w.join("lnk")).expect("symlink");
        Fixture { _temp: temp, root, acct, somedir, link, w }
    }

    fn spelled(parts: &[&PathBuf], rest: &str) -> String {
        format!("{}/{rest}", parts[0].display())
    }

    /// (1) The canonical form IS where the daemon's derived paths land: the directory `HomeLock` claims, which the database path derives from
    /// (`ProjectDirs::under(lock.home())`), is `canonical_home` of the raw home.
    #[tokio::test]
    async fn the_canonical_form_is_the_directory_the_daemon_locks_and_puts_its_database_in() {
        let f = fixture("cross");
        let spellings = [
            f.acct.join(".loom").display().to_string(),
            format!("{}/./.loom/", f.acct.display()),
            format!("{}/a/../acct/.loom", f.root.display()),
            spelled(&[&f.acct], "lnk/../.loom"),
            spelled(&[&f.link], "../.loom"),
        ];
        // Claims are never released here: the first spelling of a directory takes it, every later one must be refused naming that same lock file.
        let mut held: Vec<(PathBuf, HomeLock)> = Vec::new();
        for spelling in spellings {
            let env = env_of(&[("LOOM_HOME", &spelling)], &f.root);
            let canonical = canonical_home(&env.home_raw);
            let db = ProjectDirs::under(&env.home, &f.root).db;
            let db_dir = db.parent().expect("a parent");
            assert_eq!(loom_engine::real_path(&env.home).ok(), Some(canonical.clone()), "{spelling}: the locked directory");
            assert_eq!(loom_engine::real_path(db_dir).ok(), Some(canonical.clone()), "{spelling}: the database directory");
            let Some((_, claim)) = held.iter().find(|(dir, _)| *dir == canonical) else {
                held.push((canonical, HomeLock::acquire(&env.home).await.expect("the first spelling of a home locks")));
                continue;
            };
            let refused = HomeLock::acquire(&env.home).await.err().and_then(|e| match e {
                StoreError::HomeLocked(path) => loom_engine::real_path(&path).ok(),
                _ => None,
            });
            let claimed = loom_engine::real_path(claim.home()).ok().map(|dir| dir.join("daemon.lock"));
            assert_eq!(refused, claimed, "{spelling}: contends with the held claim on the same lock file");
        }
        assert_eq!(held.len(), 2, "the `link/..` spelling is another directory lexically; the other four are the account home");
        let physical = walk(&f.link.join("..").join(".loom")).expect("walks").path;
        assert_ne!(
            Some(physical),
            loom_engine::real_path(&f.root.join(".loom")).ok(),
            "control: a physical identity would name another directory"
        );
    }

    /// (3) Without a marker the symlink-`..` spelling is the lexical `<root>/.loom`: a daemon already holding the plain home is seen through it
    /// (one daemon per directory), and releasing that lock frees it, so the refusal was the lock and nothing else.
    #[tokio::test]
    async fn a_symlink_dotdot_spelling_contends_with_the_plain_home_it_names_lexically() {
        let f = fixture("lockshare");
        let plain = HomeLock::acquire(&f.root.join(".loom")).await.expect("the plain home locks");
        let env = env_of(&[("LOOM_HOME", &spelled(&[&f.link], "../.loom"))], &f.root);
        assert!(
            matches!(HomeLock::acquire(&env.home).await, Err(StoreError::HomeLocked(_))),
            "the held plain home is seen through the spelling"
        );
        drop(plain);
        let freed = HomeLock::acquire_once_released(&env.home, HomeLock::RELEASE_BOUND).await;
        assert!(freed.is_ok(), "control: once released, the same spelling locks: {:?}", freed.err());
    }

    /// (2) The reviewer's bypass: the lexical form is the protected home, the physical one is not.
    #[test]
    fn a_symlink_then_dotdot_spelling_of_the_real_home_is_ambiguous_under_a_marker() {
        let f = fixture("bypass");
        let spelling = spelled(&[&f.acct], "lnk/../.loom");
        assert_eq!(
            canonical_home(Path::new(&spelling)),
            canonical_home(&f.acct.join(".loom")),
            "control: the lexical form is the real home"
        );
        let env = marked(&spelling, &f.root);
        assert_eq!(kind(&env, &f.acct), MISMATCH);
        let message = identity_refusal(&env, &f.acct).expect("refused").to_string();
        assert!(message.contains("resolves differently through a symlink and `..`"), "{message}");
        let opted_in = env_of(&[("LOOM_WORKTREE", "x"), ("LOOM_HOME", &spelling), ("LOOM_ALLOW_REAL_HOME_IN_SESSION", "1")], &f.root);
        assert_eq!(kind(&opted_in, &f.acct), None);
        assert_eq!(kind(&env_of(&[("LOOM_HOME", &spelling)], &f.root), &f.acct), None, "no marker: a human's boot is unchanged");
    }

    /// The mismatch compares against the REAL `canonical_home`, never the canonicaliser `refusal` was given: one that answers the physical reading
    /// (so the two agree) cannot hide a symlink-then-`..` home.
    #[test]
    fn an_injected_canonicaliser_cannot_hide_a_mismatch() {
        let f = fixture("injected");
        let env = marked(&spelled(&[&f.acct], "lnk/../.loom"), &f.root);
        let physical_reading = |path: &Path| walk(path).expect("walks").path;
        let refused = decide(&env, Some(&f.acct), &physical_reading, None).map(|refused| refused.kind);
        assert_eq!(refused, MISMATCH);
    }

    /// (3) A home that names no protected one is ambiguous too; without a marker its identity is the lexical form.
    #[test]
    fn an_ambiguous_home_is_refused_though_it_names_no_protected_home() {
        let f = fixture("nonprotected");
        let spelling = spelled(&[&f.link], "../.loom");
        assert_eq!(kind(&marked(&spelling, &f.root), &f.root.join("nowhere")), MISMATCH);
        assert_eq!(kind(&env_of(&[("LOOM_HOME", &spelling)], &f.root), &f.root.join("nowhere")), None);
        assert_eq!(canonical_home(Path::new(&spelling)), f.root.join(".loom"));
    }

    /// The check also runs on the DEFAULT home (`LOOM_HOME` unset), and on a RELATIVE spelling, which is made absolute against the working
    /// directory and not folded before the walk. NOT TS parity for the default home: TS folds `path.join(homeDir, ".loom")`, so a user home with a
    /// symlink then `..` is not refused there; Rust keeps `user_home.join(".loom")` unfolded and refuses it (fail closed). See decision ec926dbf.
    #[test]
    fn the_check_reads_the_raw_default_home_and_a_relative_spelling() {
        let f = fixture("rawinput");
        let user_home = format!("{}/../acct", f.link.display());
        let default_home = env_of(&[("LOOM_WORKTREE", "x")], Path::new(&user_home));
        assert_eq!(default_home.home_raw, Path::new(&user_home).join(".loom"));
        assert_eq!(kind(&default_home, &f.root.join("nowhere")), MISMATCH);

        let under = Temp::under_cwd("relative-link");
        let somedir = under.0.join("somedir");
        std::fs::create_dir_all(somedir.join("sub")).expect("directory");
        symlink(somedir.join("sub"), under.0.join("link")).expect("symlink");
        let relative = Path::new(under.0.file_name().expect("a name")).join("link").join("..").join(".loom");
        assert!(relative.is_relative());
        assert_eq!(kind(&marked(text(&relative), &f.root), &f.root.join("nowhere")), MISMATCH);
        let walked = walk(&relative).expect("walks");
        assert_eq!(
            Some(walked.path),
            loom_engine::real_path(&somedir).ok().map(|p| p.join(".loom")),
            "the kernel resolves `..` after the link"
        );
    }

    /// (4) A physical resolution that errors is a refusal, never a string fallback.
    #[test]
    fn a_home_the_kernel_cannot_resolve_is_refused_not_compared_as_a_string() {
        let f = fixture("unresolvable");
        let account = f.acct.as_path();
        std::fs::write(f.acct.join("somefile"), "x").expect("file");
        let not_a_dir = spelled(&[&f.acct], "somefile/../.loom");
        assert_eq!(kind(&marked(&not_a_dir, &f.root), account), UNRESOLVABLE, "ENOTDIR");
        assert!(walk(Path::new(&not_a_dir)).is_none());
        let message = identity_refusal(&marked(&not_a_dir, &f.root), account).expect("refused").to_string();
        assert!(message.contains("cannot be resolved physically"), "{message}");

        symlink(f.root.join("loopB"), f.root.join("loopA")).expect("symlink");
        symlink(f.root.join("loopA"), f.root.join("loopB")).expect("symlink");
        let looped = spelled(&[&f.root], "loopA/../.loom");
        assert_eq!(kind(&marked(&looped, &f.root), account), UNRESOLVABLE, "ELOOP");
        assert!(walk(Path::new(&looped)).is_none());
    }

    /// Makes the directory readable again on every exit, a failed assertion included, so the temp directory can be removed.
    struct Restore(PathBuf);

    impl Drop for Restore {
        fn drop(&mut self) {
            std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(0o700)).unwrap_or_default();
        }
    }

    #[test]
    fn a_home_under_an_unreadable_directory_is_refused() {
        let f = fixture("eacces");
        let locked = f.root.join("noaccess");
        std::fs::create_dir_all(&locked).expect("directory");
        let _restore = Restore(locked.clone());
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000)).expect("chmod");
        let readable_anyway = std::fs::read_dir(&locked).is_ok();
        let spelling = format!("{}/child/../.loom", locked.display());
        let (refused, walked) = (kind(&marked(&spelling, &f.root), &f.acct), walk(Path::new(&spelling)));
        if readable_anyway {
            loom_contract::test_support::skip("running as root bypasses directory permissions");
            return;
        }
        assert_eq!(refused, UNRESOLVABLE, "EACCES");
        assert!(walked.is_none());
    }

    /// (4c) A `..` in the MISSING tail: physical and lexical agree (the kernel never saw it), yet it is refused.
    #[test]
    fn a_dotdot_in_the_missing_tail_is_refused() {
        let f = fixture("tail");
        let spelling = spelled(&[&f.w], "newdir/../lnk/../.loom");
        let physical = walk(Path::new(&spelling)).expect("walks").path;
        assert_eq!(physical, canonical_home(Path::new(&spelling)), "control: the two readings agree, the blind spot of a plain comparison");
        assert_eq!(physical, f.w.join(".loom"));
        let env = marked(&spelling, &f.root);
        assert_eq!(kind(&env, &f.acct), TAIL);
        assert!(identity_refusal(&env, &f.acct).expect("refused").to_string().contains("after a path component that does not exist yet"));
        assert_eq!(kind(&env_of(&[("LOOM_HOME", &spelling)], &f.root), &f.acct), None, "no marker: unchanged");
        assert_eq!(kind(&marked(&spelled(&[&f.w], "newdir/deeper/.loom"), &f.root), &f.acct), None, "a missing tail without `..` is fine");
    }

    /// (5) Plain spellings keep their verdicts.
    #[test]
    fn plain_spellings_keep_their_verdicts() {
        let f = fixture("plain");
        std::fs::create_dir_all(f.root.join("a").join("b")).expect("directory");
        assert_eq!(canonical_home(&f.root.join("a").join("b").join("..").join("c")), f.root.join("a").join("c"));
        assert_eq!(canonical_home(Path::new(&format!("{}//a/./b/", f.root.display()))), f.root.join("a").join("b"));
        let verdict = |home: String| kind(&marked(&home, &f.root), &f.acct);
        assert_eq!(verdict(f.acct.join(".loom").display().to_string()), Some(RefusalKind::RealHome));
        assert_eq!(verdict(spelled(&[&f.root], "a/b/../c")), None);
        assert_eq!(verdict(f.root.join("new").join("deep").display().to_string()), None);
        assert_eq!(verdict(spelled(&[&f.acct], "x/../.loom")), TAIL, "a `..` after a missing component is refused even for the real home");
    }

    /// (6) The walk's own rules, and the segment split TS uses (`.`, repeated and trailing separators dropped, `..` kept).
    #[test]
    fn the_walk_resolves_the_existing_prefix_and_folds_the_missing_tail() {
        let f = fixture("walk");
        let at = |spelling: String| walk(Path::new(&spelling)).map(|w| (w.path, w.tail_has_dotdot));
        let parent = f.root.parent().expect("a parent").to_owned();
        assert_eq!(at(spelled(&[&f.link], "../.loom")), Some((f.somedir.join(".loom"), false)));
        assert_eq!(at(spelled(&[&f.root], "missing/../../x")), Some((parent.join("x"), true)));
        assert_eq!(at(spelled(&[&f.link], "missing/../../x")), Some((f.somedir.join("x"), true)));
        assert_eq!(at(spelled(&[&f.root], "missing/../x")), Some((f.root.join("x"), true)));
        assert_eq!(at("/../..".to_owned()), Some((PathBuf::from("/"), false)));
        assert_eq!(at(spelled(&[&f.root], "a/./b//../c/")), Some((f.root.join("a").join("c"), true)), "a, b missing: `..` pops b");
        std::fs::create_dir_all(f.root.join("a").join("b")).expect("directory");
        assert_eq!(
            at(spelled(&[&f.root], "a/./b//../c/")),
            Some((f.root.join("a").join("c"), false)),
            "a, b exist: the kernel resolves `..`"
        );
    }
}

#[cfg(windows)]
mod windows {
    use super::*;
    use crate::real_home::physical::ambiguity;

    /// TS returns null on win32: the POSIX rule never fires, so the lexical fold and the identity fallback decide as before.
    #[test]
    fn windows_does_not_apply_the_posix_ambiguity_rule() {
        let t = Temp::new("winnoambiguity");
        let file = t.0.join("somefile");
        std::fs::write(&file, "x").expect("file");
        for spelling in [t.0.join("missing").join("..").join(".loom"), file.join("..").join(".loom"), t.0.join("a").join("..").join("b")] {
            assert_eq!(ambiguity(&spelling), None, "{}", spelling.display());
            assert_eq!(kind(&marked(text(&spelling), &t.0), &t.0.join("account")), None, "{}", spelling.display());
        }
    }

    #[test]
    fn windows_still_refuses_a_dotted_spelling_of_the_real_home_as_the_real_home() {
        let t = Temp::new("winrealdots");
        let account = t.0.join("account");
        let spelling = account.join("missing").join("..").join(".loom");
        assert_eq!(kind(&marked(text(&spelling), &t.0), &account), Some(RefusalKind::RealHome));
    }
}
