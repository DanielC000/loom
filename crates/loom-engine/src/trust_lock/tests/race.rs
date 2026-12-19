//! The break and release races of decision 1e2bdb9c, each as explicit phases: the fake runs a closure "as another process" at a named
//! operation, so nothing depends on timing.

use super::*;

const NAME: &str = ".claude.json.loom-lock";
const LIVE: &str = r#"{"pid":9,"acquiredAt":5,"nonce":"live-nonce"}"#;
const OTHER_LIVE: &str = r#"{"pid":10,"acquiredAt":6,"nonce":"other-nonce"}"#;
const OLD_DEAD: &str = r#"{"pid":77,"acquiredAt":5,"nonce":"dead-nonce"}"#;

/// Between the break verdict and the move-aside, `holder` takes over the path.
fn replaced_at_break(holder: &'static str) -> Fake {
    Fake::new().held(10, 1, OLD_DEAD).dead(77).on(move |fake, op| {
        if op == "before_break" && fake.count("before_break") == 1 {
            fake.take();
            fake.put(0, holder);
        }
    })
}

fn no_secrets(warns: &[String]) {
    for warn in warns {
        for secret in ["nonce", "acquiredAt", "live-nonce", "other-nonce", "dead-nonce"] {
            assert!(!warn.contains(secret), "a warning carries lock content: {warn}");
        }
    }
}

#[test]
fn w1_a_lock_replaced_between_the_break_verdict_and_the_move_aside_is_put_back_not_deleted() {
    let fake = replaced_at_break(LIVE);
    let newer_ino = {
        let run = lock(&fake, 0).with_lock(Path::new(LOCK), false, || ());
        assert!(!run.held, "the live holder keeps the lock");
        fake.lock_file().unwrap()
    };
    assert_eq!(newer_ino.content, LIVE);
    assert_eq!(newer_ino.ino, 2, "put back by hard link: the holder keeps its inode");
    assert_eq!((fake.count("rename"), fake.count("link")), (1, 1), "moved aside once and linked back, never renamed back");
    assert!(fake.aside_files().is_empty(), "the aside copy is dropped once linked back");
    assert!(fake.warns().is_empty(), "a clean put-back is not a double hold");
}

#[test]
fn w1_after_a_mismatched_break_the_stuck_memo_is_keyed_on_the_live_holder_so_a_second_caller_degrades_at_once() {
    let fake = replaced_at_break(LIVE);
    let trust = lock(&fake, 0);
    assert!(!trust.with_lock(Path::new(LOCK), false, || ()).held);
    let again = trust.with_lock(Path::new(LOCK), false, || ());
    assert!(again.reason.is_some_and(|r| r.contains("previously-observed stuck incarnation")), "keyed on the judged holder instead");
}

#[test]
fn w2_a_holder_whose_lock_was_broken_and_retaken_does_not_free_the_next_holders_lock() {
    for reuse in [false, true] {
        let fake = Fake::new();
        fake.reuse_inos.set(reuse);
        let run = lock(&fake, 200).with_lock(Path::new(LOCK), false, || {
            fake.take();
            fake.put(0, OTHER_LIVE);
        });
        assert!(run.held);
        let theirs = fake.lock_file().unwrap();
        assert_eq!(theirs.content, OTHER_LIVE, "reuse_inos={reuse}: the next holder's lock is still there");
        assert!(fake.aside_files().is_empty());
        let warns = fake.warns();
        assert_eq!(warns.len(), 1, "{warns:?}");
        assert!(
            warns[0].contains(NAME) && warns[0].contains("pid=4242") && warns[0].contains("was replaced by another holder"),
            "{warns:?}"
        );
        no_secrets(&warns);
    }
}

#[test]
fn x1_a_fresh_lock_whose_inode_the_old_one_had_is_not_broken_because_the_identity_captured_by_path_is_its_own() {
    for zero in [false, true] {
        let fake = Fake::new().held(70_000, 7, OLD_DEAD).on(|fake, op| {
            if op == "read" && fake.count("read") == 1 {
                fake.take();
                fake.put(0, LIVE);
            }
        });
        if zero {
            fake.zero_inos.set(true);
            fake.take();
            fake.put(70_000, OLD_DEAD);
        } else {
            fake.reuse_inos.set(true);
        }
        let run = lock(&fake, 0).with_lock(Path::new(LOCK), false, || ());
        assert!(!run.held, "zero_inos={zero}: the newer, live holder keeps the lock");
        assert_eq!(fake.lock_file().map(|f| f.content), Some(LIVE.to_owned()), "zero_inos={zero}");
        assert_eq!(fake.count("rename"), 1);
        assert!(fake.aside_files().is_empty());
    }
}

#[test]
fn x1_the_reused_inode_really_matches_so_only_the_abandonment_reverdict_protects_the_new_lock() {
    let fake = Fake::new().held(70_000, 7, OLD_DEAD).on(|fake, op| {
        if op == "read" && fake.count("read") == 1 {
            fake.take();
            fake.put(0, LIVE);
        }
    });
    fake.reuse_inos.set(true);
    lock(&fake, 0).with_lock(Path::new(LOCK), false, || ());
    assert_eq!(fake.lock_file().map(|f| f.ino), Some(7), "the newer lock got the older one's inode");
}

#[test]
fn e1_a_third_process_that_recreates_the_lock_while_ours_is_aside_is_never_clobbered() {
    let fake = Fake::new().held(10, 1, OLD_DEAD).dead(77).on(|fake, op| match op {
        "before_break" if fake.count("before_break") == 1 => {
            fake.take();
            fake.put(0, LIVE);
        }
        "link" => {
            fake.put(0, OTHER_LIVE);
        }
        _ => {}
    });
    let run = lock(&fake, 0).with_lock(Path::new(LOCK), false, || ());
    assert!(!run.held);
    assert_eq!(fake.lock_file().map(|f| f.content), Some(OTHER_LIVE.to_owned()), "the third holder's lock is untouched");
    assert_eq!(fake.count("rename"), 1, "no rename put-back, which would have clobbered it");
    assert!(fake.aside_files().is_empty(), "the set-aside copy was dropped");
    let warns = fake.warns();
    assert_eq!(warns.len(), 1, "{warns:?}");
    assert!(
        warns[0].contains(NAME) && warns[0].contains("pid=9") && warns[0].contains("ino=") && warns[0].contains("possible double hold")
    );
    no_secrets(&warns);
}

#[test]
fn l1_a_put_back_that_fails_for_another_reason_leaves_the_aside_copy_and_warns_without_a_rename_back() {
    let fake = replaced_at_break(LIVE);
    fake.link_fails.set(Some(io::ErrorKind::PermissionDenied));
    let mut seen = None;
    let run = lock(&fake, 0).with_lock(Path::new(LOCK), false, || seen = Some(fake.aside_files()));
    assert!(run.held, "with the live lock aside the path is free, and the caller takes it (a warned possible double hold)");
    let aside = seen.unwrap();
    assert_eq!(aside.len(), 1, "the aside copy is left in place");
    assert_eq!(aside[0].1.content, LIVE);
    assert_eq!(fake.count("rename"), 2, "the move-aside and our own release, never a rename back");
    let warns = fake.warns();
    assert!(warns.iter().any(|w| w.contains("could not put back") && w.contains("PermissionDenied") && w.contains("pid=9")), "{warns:?}");
    no_secrets(&warns);
}

#[test]
fn u1_an_identity_with_nothing_to_compare_never_removes_anything() {
    let fake = Fake::new().held(10, 1, LIVE);
    let trust = lock(&fake, 0);
    for unknown in [Incarnation { ino: None, raw: None }, Incarnation { ino: Some(0), raw: None }] {
        for breaking in [true, false] {
            assert_eq!(trust.remove_if_incarnation(Path::new(LOCK), &unknown, breaking), Removal::Failed);
        }
    }
    assert_eq!(fake.count("rename"), 0, "nothing was even moved");
    assert!(fake.lock_file().is_some());
}

#[test]
fn u1_a_release_with_an_unknown_identity_leaves_the_lock_to_the_stale_paths_and_warns() {
    let fake = Fake::new();
    fake.anonymous_create.set(true);
    let run = lock(&fake, 200).with_lock(Path::new(LOCK), false, || ());
    assert!(run.held);
    assert!(fake.lock_file().is_some(), "an unknown identity matches every file, so it removes none");
    assert_eq!(fake.count("rename"), 0);
    let warns = fake.warns();
    assert_eq!(warns.len(), 1);
    assert!(warns[0].contains("was not released") && warns[0].contains("ino=unknown"), "{warns:?}");
}

#[test]
fn a_release_whose_move_aside_is_refused_warns_leaves_the_lock_and_does_not_spin() {
    let fake = Fake::new();
    let run = lock(&fake, 200).with_lock(Path::new(LOCK), false, || fake.rename_fails.set(Some(io::ErrorKind::PermissionDenied)));
    assert!(run.held);
    assert!(fake.lock_file().is_some());
    assert_eq!((fake.count("rename"), fake.sleeps().len()), (1, 0));
    assert!(fake.warns()[0].contains("was not released"));
}

#[test]
fn a_release_finding_nothing_at_the_path_is_quiet() {
    let fake = Fake::new();
    lock(&fake, 200).with_lock(Path::new(LOCK), false, || fake.take());
    assert!(fake.warns().is_empty() && fake.files.borrow().is_empty());
}

#[test]
fn o1_a_lock_restored_for_a_holder_that_has_since_died_is_broken_by_the_dead_pid_path() {
    let fake = replaced_at_break(LIVE).on(|fake, op| match op {
        "before_break" if fake.count("before_break") == 1 => {
            fake.take();
            fake.put(0, LIVE);
        }
        "sleep" => {
            fake.dead.borrow_mut().insert(9);
        }
        _ => {}
    });
    let run = lock(&fake, 200).with_lock(Path::new(LOCK), false, || ());
    assert!(run.held, "{:?}", run.reason);
    assert_eq!(fake.sleeps(), [50]);
    assert!(fake.files.borrow().is_empty());
}

#[test]
fn o2_a_restored_lock_keeps_its_mtime_so_the_ceiling_path_breaks_it_when_its_holder_is_gone() {
    let fake = Fake::new().held(10, 1, OLD_DEAD).dead(77).on(|fake, op| match op {
        "before_break" if fake.count("before_break") == 1 => {
            fake.take();
            fake.put(0, LIVE);
        }
        "sleep" => fake.now.set(fake.now.get() + 61_000),
        _ => {}
    });
    let run = lock(&fake, 200).with_lock(Path::new(LOCK), false, || ());
    assert!(run.held, "{:?}", run.reason);
    assert!(fake.files.borrow().is_empty());
}

#[test]
fn s2_a_stale_lock_that_cannot_be_removed_feeds_the_stuck_memo_and_the_next_caller_degrades_at_once() {
    let fake = Fake::new().held(10, 1, OLD_DEAD).dead(77);
    fake.rename_fails.set(Some(io::ErrorKind::PermissionDenied));
    let trust = lock(&fake, 200);
    assert!(!trust.with_lock(Path::new(LOCK), false, || ()).held);
    let waited = fake.sleeps().len();
    let again = trust.with_lock(Path::new(LOCK), false, || ());
    assert!(again.reason.unwrap().contains("previously-observed stuck incarnation"));
    assert_eq!(fake.sleeps().len(), waited);
}

#[test]
fn c1_an_older_build_reads_the_holder_this_one_writes_and_c2_this_one_reads_a_holder_with_no_nonce() {
    /// What `readLockHolderContent` at sha:26bfb8e7 does: it reads `pid` and `acquiredAt` and ignores every other key.
    fn old_reader(text: &str) -> Option<(u64, f64)> {
        let value: Value = serde_json::from_str(text).ok()?;
        let pid = value.get("pid")?.as_u64().filter(|p| *p > 0)?;
        Some((pid, value.get("acquiredAt")?.as_f64()?))
    }
    let fake = Fake::new();
    let content = lock(&fake, 1).holder_content();
    assert!(content.contains("\"nonce\""));
    assert_eq!(old_reader(&content), Some((4242, START as f64)));
    assert_eq!(parse_holder(&content), Some(Holder { pid: 4242, acquired_at: START as f64 }));
    assert_eq!(parse_holder(r#"{"pid":4242,"acquiredAt":1}"#), Some(Holder { pid: 4242, acquired_at: 1.0 }));
}

#[test]
fn two_aside_names_in_one_process_differ_and_carry_the_pid() {
    let fake = Fake::new();
    let trust = lock(&fake, 1);
    let (a, b) = (trust.aside_path(Path::new(LOCK)), trust.aside_path(Path::new(LOCK)));
    assert_ne!(a, b);
    assert!(a.to_string_lossy().starts_with(&format!("{LOCK}.aside-4242-")));
    let host = TrustLock::new(HostLockPlatform, 1, 1);
    let (a, b) = (host.aside_path(Path::new(LOCK)), host.aside_path(Path::new(LOCK)));
    assert_ne!(a, b);
    assert!(a.to_string_lossy().contains(&format!(".aside-{}-", std::process::id())));
}

#[test]
fn a_refused_rename_on_a_break_degrades_and_is_never_taken_for_a_removal() {
    let fake = Fake::new().held(70_000, 1, LIVE);
    fake.rename_fails.set(Some(io::ErrorKind::PermissionDenied));
    let run = lock(&fake, 200).with_lock(Path::new(LOCK), true, || ());
    assert!(run.value.is_none() && run.reason.is_some_and(|r| r.contains("could not be removed")));
    assert!(fake.lock_file().is_some());
}
