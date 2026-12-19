use std::fs;
use std::path::PathBuf;

use serde_json::json;

use super::*;
use crate::inject::target::is_worktree_cwd;
use crate::inject::testing::*;
use crate::testing::{read, skill_text, write};

fn worktree(f: &Fx, name: &str) -> PathBuf {
    let wt = f.worktrees.join(name);
    fs::create_dir_all(&wt).unwrap();
    wt
}

/// `s1` placed `a` in `cwd`; `s2` then runs for a different subset with only itself live, so `s1`'s claim is dead.
fn orphan_by(f: &Fx, cwd: &std::path::Path) {
    f.call("s1").cwd(cwd).subset(&["a"]).ok();
    f.call("s2").cwd(cwd).subset(&["b"]).live(|sid| sid == "s2").ok();
}

#[test]
fn a_worktree_deletes_a_dead_sessions_copy_only_while_it_still_matches_what_loom_placed() {
    let f = fx();
    f.skill("a", "a").skill("b", "b");
    let wt = worktree(&f, "w1");
    orphan_by(&f, &wt);
    assert!(!wt.join(".claude").join("skills").join("a").exists(), "an unedited dead claim is deleted in a worktree");
    assert!(wt.join(".claude").join("skills").join("b").exists());
}

#[test]
fn a_worktree_keeps_a_dead_sessions_copy_that_was_edited_or_that_a_live_session_claims_or_that_has_no_recorded_fingerprint() {
    let f = fx();
    f.skill("a", "a").skill("b", "b");
    let wt = worktree(&f, "w1");
    f.call("s1").cwd(&wt).ok();
    let a = wt.join(".claude").join("skills").join("a");
    write(&a.join("SKILL.md"), "HAND EDIT");
    f.call("s2").cwd(&wt).subset(&["b"]).live(|sid| sid == "s2").ok();
    assert_eq!(read(&a.join("SKILL.md")), "HAND EDIT", "a copy that no longer matches is never deleted");

    let f = fx();
    f.skill("a", "a").skill("b", "b");
    let wt = worktree(&f, "w2");
    f.call("s1").cwd(&wt).ok();
    f.call("s3").cwd(&wt).ok();
    f.call("s2").cwd(&wt).subset(&["b"]).live(|sid| sid != "s1").ok();
    assert!(wt.join(".claude").join("skills").join("a").exists(), "s3 still claims it");

    let f = fx();
    f.skill("a", "a").skill("b", "b");
    let wt = worktree(&f, "w3");
    write(&wt.join(".claude").join("skills").join("a").join("SKILL.md"), &skill_text("a", "a"));
    write(&wt.join(".claude").join("skills").join(".loom-skills.json"), r#"{"s1":["a"]}"#);
    f.call("s2").cwd(&wt).subset(&["b"]).live(|sid| sid == "s2").ok();
    assert!(wt.join(".claude").join("skills").join("a").exists(), "a legacy claim has no recorded fingerprint to verify against");
}

#[test]
fn a_shared_cwd_never_deletes_a_dead_claim_inline_and_replaces_it_by_a_recopy_once_the_check_says_untracked() {
    let f = fx();
    f.git_dir();
    f.skill("a", "v1").skill("b", "b");
    orphan_by(&f, &f.cwd);
    f.injector.wait_for_checks();
    assert_eq!(read(&f.placed("a").join("SKILL.md")), skill_text("a", "v1"), "the first call only remembers the orphan");
    assert!(f.sidecar()["__pendingReclaim"]["a"]["deadFingerprints"].is_array());
    assert_eq!(f.tracked.call_count(), 1);
    assert_eq!(f.tracked.calls.lock().unwrap()[0].1, ".claude/skills/a");

    f.skill("a", "v2");
    let out = f.call("s3").live(|sid| sid == "s2" || sid == "s3").ok();
    assert!(out.claimed_names.contains(&"a".to_owned()));
    assert_eq!(read(&f.placed("a").join("SKILL.md")), skill_text("a", "v2"), "a later call that wants the name re-copies it");
    assert!(f.sidecar().get("__pendingReclaim").is_none(), "the pending record resolved");
    assert_eq!(f.tracked.call_count(), 1);
}

#[test]
fn a_dead_claim_in_a_tracked_directory_backs_off_for_an_hour_and_is_never_reclaimed() {
    let f = fx();
    f.git_dir();
    f.skill("a", "v1").skill("b", "b");
    f.tracked.answer(".claude/skills/a", Some(vec![".claude/skills/a/SKILL.md".to_owned()]));
    orphan_by(&f, &f.cwd);
    f.injector.wait_for_checks();
    f.skill("a", "v2");
    for _ in 0..3 {
        f.call("s3").live(|sid| sid != "s1").ok();
        f.injector.wait_for_checks();
    }
    assert_eq!(read(&f.placed("a").join("SKILL.md")), skill_text("a", "v1"), "a tracked copy is never replaced");
    assert_eq!(f.tracked.call_count(), 1, "the negative answer is cached: no new check inside the backoff");
    assert!(f.sidecar()["__pendingReclaim"]["a"].is_object(), "a backoff leaves the pending record alone");

    f.clock.advance(60 * 60 * 1000 + 1);
    f.call("s3").live(|sid| sid != "s1").ok();
    f.injector.wait_for_checks();
    assert_eq!(f.tracked.call_count(), 2, "the backoff is bounded: it re-checks once it expires");
}

#[test]
fn an_untracked_verdict_expires_after_a_minute_and_is_then_checked_again() {
    let f = fx();
    f.git_dir();
    f.skill("a", "v1").skill("b", "b");
    orphan_by(&f, &f.cwd);
    f.injector.wait_for_checks();
    f.clock.advance(60_001);
    f.call("s2").subset(&["b"]).live(|sid| sid == "s2").ok();
    f.injector.wait_for_checks();
    assert_eq!(f.tracked.call_count(), 2, "a stale verdict is dropped and re-checked, never consumed");
    assert_eq!(read(&f.placed("a").join("SKILL.md")), skill_text("a", "v1"));
}

#[test]
fn the_fail_closed_default_never_reclaims_and_leaves_the_orphan_pending() {
    let f = fx_fail_closed();
    f.git_dir();
    f.skill("a", "v1").skill("b", "b");
    orphan_by(&f, &f.cwd);
    f.injector.wait_for_checks();
    f.skill("a", "v2");
    for _ in 0..3 {
        f.call("s3").live(|sid| sid != "s1").ok();
        f.injector.wait_for_checks();
    }
    assert_eq!(read(&f.placed("a").join("SKILL.md")), skill_text("a", "v1"));
    assert!(f.sidecar()["__pendingReclaim"]["a"].is_object());
}

#[test]
fn without_a_repository_up_tree_a_wanted_dead_claim_is_replaced_at_once() {
    let f = fx();
    if innermost_git_repo_root(&f.cwd).is_some() {
        loom_contract::test_support::skip("the temp directory sits inside a git repository");
        return;
    }
    f.skill("a", "v1").skill("b", "b");
    f.call("s1").ok();
    f.skill("a", "v2");
    f.call("s2").live(|sid| sid == "s2").ok();
    assert_eq!(read(&f.placed("a").join("SKILL.md")), skill_text("a", "v2"));
    assert_eq!(f.tracked.call_count(), 0, "no repository, so no tracked-file risk to check");
}

#[test]
fn a_dead_claim_edited_since_is_released_as_modified_and_its_pending_record_dropped() {
    let f = fx();
    f.git_dir();
    f.skill("a", "v1").skill("b", "b");
    f.call("s1").subset(&["a"]).ok();
    write(&f.placed("a").join("SKILL.md"), "EDIT");
    f.call("s2").subset(&["b"]).live(|sid| sid == "s2").ok();
    assert_eq!(read(&f.placed("a").join("SKILL.md")), "EDIT");
    let side = f.sidecar();
    assert_eq!(side["__released"]["a"]["reason"], "modified");
    assert!(side.get("__pendingReclaim").is_none());
}

#[test]
fn a_dead_claim_with_no_recorded_fingerprint_is_released_as_unverifiable_and_never_reclaimed() {
    let f = fx();
    f.git_dir();
    f.skill("a", "a").skill("b", "b");
    write(&f.placed("a").join("SKILL.md"), &skill_text("a", "a"));
    write(&f.dir().join(".loom-skills.json"), r#"{"s1":["a"]}"#);
    f.call("s2").subset(&["b"]).live(|sid| sid == "s2").ok();
    assert_eq!(f.sidecar()["__released"]["a"]["reason"], "unverifiable-legacy");
    assert_eq!(f.tracked.call_count(), 0);
}

#[test]
fn an_orphan_still_unresolved_after_thirty_days_is_released_as_abandoned() {
    let f = fx_fail_closed();
    f.git_dir();
    f.skill("a", "v1").skill("b", "b");
    orphan_by(&f, &f.cwd);
    f.injector.wait_for_checks();
    assert!(f.sidecar()["__pendingReclaim"]["a"].is_object());
    f.clock.advance(30 * 24 * 60 * 60 * 1000 + 1);
    f.call("s2").subset(&["b"]).live(|sid| sid == "s2").ok();
    let side = f.sidecar();
    assert_eq!(side["__released"]["a"]["reason"], "abandoned");
    assert!(side.get("__pendingReclaim").is_none());
    assert_eq!(read(&f.placed("a").join("SKILL.md")), skill_text("a", "v1"), "Loom stopped trying; it never deleted it");
}

#[test]
fn a_pending_orphan_a_live_session_claims_again_is_resolved_and_not_touched() {
    let f = fx_fail_closed();
    f.git_dir();
    f.skill("a", "v1").skill("b", "b");
    orphan_by(&f, &f.cwd);
    f.injector.wait_for_checks();
    assert!(f.sidecar()["__pendingReclaim"]["a"].is_object());
    let mut manifest = f.manifest();
    manifest["s4"] = json!(["a"]);
    write(&f.dir().join(".loom-skills.json"), &manifest.to_string());
    f.call("s3").live(|sid| sid != "s1").ok();
    assert!(f.sidecar().get("__pendingReclaim").is_none(), "s4 claims it: nobody is orphaned");
}

#[test]
fn a_nested_repositorys_skill_dir_is_checked_in_the_repository_that_contains_it() {
    let f = fx();
    f.git_dir();
    let target = f.dir().join("a");
    write(&target.join("SKILL.md"), "x");
    assert_eq!(innermost_git_repo_root(&target), Some(f.cwd.clone()));
    fs::create_dir_all(f.dir().join(".git")).unwrap();
    assert_eq!(innermost_git_repo_root(&target), Some(f.dir()), "a repo below cwd wins: the walk starts at the skill dir, never at cwd");
    assert_eq!(pathspec_of(&f.cwd, &target), ".claude/skills/a");
    assert_eq!(pathspec_of(&target, &target), "");
}

#[test]
fn the_placement_registry_keeps_one_fingerprint_per_name_and_evicts_the_least_recent_cwd() {
    let s = Shared::default();
    s.record_placed("c1", "a", "f1");
    s.record_placed("c1", "a", "f2");
    s.record_placed("c1", "b", "g");
    assert_eq!(
        s.placed_for("c1", &["a".into(), "b".into(), "z".into()]),
        [("a".to_owned(), "f2".to_owned()), ("b".to_owned(), "g".to_owned())]
    );
    for i in 0..PLACED_MAX_CWDS {
        s.record_placed(&format!("cwd{i}"), "a", "f");
    }
    assert!(s.placed_for("c1", &["a".into()]).is_empty(), "the oldest cwd was evicted at the cap");
    assert!(!s.placed_for("cwd5", &["a".into()]).is_empty());
}

#[test]
fn a_cwd_under_the_worktrees_directory_is_a_worktree_cwd_and_the_directory_itself_is_not() {
    let f = fx();
    assert!(is_worktree_cwd(&f.worktrees, &f.worktrees.join("w1")));
    assert!(!is_worktree_cwd(&f.worktrees, &f.worktrees));
    assert!(!is_worktree_cwd(&f.worktrees, &f.cwd));
}

#[test]
fn a_cached_untracked_verdict_is_consumed_only_by_a_call_that_wants_the_name() {
    let f = fx();
    f.git_dir();
    f.skill("a", "v1").skill("b", "b");
    orphan_by(&f, &f.cwd);
    f.injector.wait_for_checks();
    assert_eq!(f.tracked.call_count(), 1);
    f.skill("a", "v2");

    f.call("s3").subset(&["b"]).live(|sid| sid != "s1").ok();
    assert!(f.sidecar()["__pendingReclaim"]["a"].is_object(), "a call that does not want the name leaves the orphan pending");
    assert_eq!(read(&f.placed("a").join("SKILL.md")), skill_text("a", "v1"));

    f.call("s4").subset(&["a"]).live(|sid| sid != "s1").ok();
    assert_eq!(read(&f.placed("a").join("SKILL.md")), skill_text("a", "v2"), "the call that wants it consumes the same, unexpired verdict");
    assert!(f.sidecar().get("__pendingReclaim").is_none());
    assert_eq!(f.tracked.call_count(), 1, "the non-wanting call neither spent the verdict nor asked again");
}

#[test]
fn without_a_repository_a_dead_claim_no_call_wants_stays_pending_until_one_does() {
    let f = fx();
    if innermost_git_repo_root(&f.cwd).is_some() {
        loom_contract::test_support::skip("the temp directory sits inside a git repository");
        return;
    }
    f.skill("a", "v1").skill("b", "b");
    orphan_by(&f, &f.cwd);
    assert!(f.sidecar()["__pendingReclaim"]["a"].is_object(), "nobody wants it: remembered, not reclaimed");
    f.skill("a", "v2");
    f.call("s3").subset(&["b"]).live(|sid| sid != "s1").ok();
    assert!(f.sidecar()["__pendingReclaim"]["a"].is_object());
    assert_eq!(read(&f.placed("a").join("SKILL.md")), skill_text("a", "v1"));
    f.call("s4").subset(&["a"]).live(|sid| sid != "s1").ok();
    assert_eq!(read(&f.placed("a").join("SKILL.md")), skill_text("a", "v2"));
    assert!(f.sidecar().get("__pendingReclaim").is_none());
}

#[test]
fn a_worktree_never_keeps_a_pending_reclaim_record() {
    let f = fx();
    f.skill("a", "a").skill("b", "b");
    let wt = worktree(&f, "w1");
    let side = wt.join(".claude").join("skills").join(".loom-skills-fingerprints.json");
    write(&side, r#"{"__pendingReclaim":{"a":{"deadFingerprints":["x"],"firstSeenAt":1}}}"#);
    f.call("s1").cwd(&wt).subset(&["b"]).ok();
    let after: serde_json::Value = serde_json::from_str(&read(&side)).unwrap();
    assert!(after.get("__pendingReclaim").is_none(), "{after}");
}

#[test]
fn pending_records_over_the_cap_are_dropped_oldest_first_and_recorded_as_abandoned() {
    let f = fx_fail_closed();
    f.git_dir();
    f.skill("b", "b");
    let mut pending = serde_json::Map::new();
    for i in 0..=PENDING_MAX {
        let name = format!("p{i:03}");
        write(&f.placed(&name).join("SKILL.md"), &skill_text(&name, "x"));
        let fp = fingerprint_skill_dir(&UserRoot(f.placed(&name))).unwrap();
        pending.insert(name, json!({"deadFingerprints": [fp], "firstSeenAt": T0 + i as u64}));
    }
    f.edit_sidecar(|side| {
        side.insert("__pendingReclaim".into(), pending.into());
    });
    f.call("s1").subset(&["b"]).ok();
    f.injector.wait_for_checks();
    let side = f.sidecar();
    let kept = side["__pendingReclaim"].as_object().unwrap();
    assert_eq!(kept.len(), PENDING_MAX);
    assert!(!kept.contains_key("p000") && kept.contains_key("p001") && kept.contains_key("p200"), "the oldest goes first");
    assert_eq!(side["__released"].as_object().unwrap().len(), 1);
    assert_eq!(side["__released"]["p000"]["reason"], "abandoned", "an eviction is recorded, never silent");
}

#[test]
fn an_edit_landing_after_the_orphan_was_remembered_is_released_as_modified_and_never_replaced() {
    let f = fx();
    f.git_dir();
    f.skill("a", "v1").skill("b", "b");
    orphan_by(&f, &f.cwd);
    f.injector.wait_for_checks();
    assert!(f.sidecar()["__pendingReclaim"]["a"].is_object());
    write(&f.placed("a").join("SKILL.md"), "EDIT");
    f.skill("a", "v2");
    f.call("s3").subset(&["a"]).live(|sid| sid != "s1").ok();
    assert_eq!(read(&f.placed("a").join("SKILL.md")), "EDIT", "the repair never overwrites a copy edited since the check");
    let side = f.sidecar();
    assert_eq!(side["__released"]["a"]["reason"], "modified");
    assert!(side.get("__pendingReclaim").is_none());
}

#[test]
fn a_tracked_check_that_fails_backs_off_for_an_hour_and_leaves_the_orphan_pending() {
    let f = fx();
    f.git_dir();
    f.skill("a", "v1").skill("b", "b");
    f.tracked.answer(".claude/skills/a", None);
    orphan_by(&f, &f.cwd);
    f.injector.wait_for_checks();
    f.skill("a", "v2");
    for _ in 0..3 {
        f.call("s3").live(|sid| sid != "s1").ok();
        f.injector.wait_for_checks();
    }
    assert_eq!(f.tracked.call_count(), 1, "one failed check across discovery and repeated calls inside the backoff");
    assert!(f.sidecar()["__pendingReclaim"]["a"].is_object());
    assert_eq!(read(&f.placed("a").join("SKILL.md")), skill_text("a", "v1"), "a check that cannot answer never reclaims");
}
