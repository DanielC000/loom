use std::fs;

use serde_json::json;

use super::testing::*;
use super::*;
use crate::fs_guard::is_link_path;
use crate::testing::{link_dir, read, skill_text, unlink_dir, write};
use crate::Provenance;

#[test]
fn a_session_gets_an_independent_copy_of_every_store_skill_recorded_in_its_manifest_and_sidecar_and_hidden_from_git() {
    let f = fx();
    f.git_dir();
    f.skill("alpha", "a").file("alpha", "references/r.md", "ref").skill("beta", "b");
    let out = f.call("s1").ok();
    assert_eq!(out.claimed_names, ["alpha", "beta"]);
    assert_eq!(read(&f.placed("alpha").join("SKILL.md")), skill_text("alpha", "a"));
    assert_eq!(read(&f.placed("alpha").join("references").join("r.md")), "ref");
    assert!(!is_link_path(&f.placed("alpha")), "a copy, never a link (decision 56475ff6)");
    assert_eq!(f.manifest(), json!({"s1": ["alpha", "beta"]}));
    let (fa, fb) = (f.fingerprint("alpha"), f.fingerprint("beta"));
    assert_eq!(f.sidecar(), json!({"__lastPlaced": {"alpha": [fa.clone()], "beta": [fb.clone()]}}));
    assert_eq!(out.claimed_fingerprints, [("alpha".to_owned(), fa), ("beta".to_owned(), fb)]);
    let exclude = read(&f.exclude_file());
    for entry in [
        "/.claude/skills/alpha",
        "/.claude/skills/beta",
        "/.claude/skills/.loom-skills.json",
        "/.claude/skills/.loom-skills.json.*.loom.tmp",
        "/.claude/skills/.loom-skills-fingerprints.json.*.loom.tmp",
        "/.claude/settings.local.json",
        "/.claude/.loom-quarantined-skills/",
    ] {
        assert!(exclude.lines().any(|l| l == entry), "{entry} missing from {exclude}");
    }
}

#[test]
fn a_store_with_no_skills_directory_injects_nothing_and_creates_nothing() {
    let f = fx();
    fs::remove_dir_all(f.store.skills_dir()).unwrap();
    assert_eq!(f.call("s1").ok(), InjectOutcome::default());
    assert!(!f.cwd.join(".claude").exists());
}

#[test]
fn a_directory_no_session_claims_is_the_repos_own_and_is_never_touched_or_claimed() {
    let f = fx();
    f.skill("mine", "store");
    write(&f.placed("mine").join("SKILL.md"), "REPO'S OWN");
    let out = f.call("s1").ok();
    assert_eq!(read(&f.placed("mine").join("SKILL.md")), "REPO'S OWN");
    assert!(out.claimed_names.is_empty());
    assert_eq!(f.manifest(), json!({"s1": []}));
    assert_eq!(f.sidecar(), json!({}));
}

#[test]
fn a_claimed_copy_is_refreshed_from_the_store_while_it_is_still_the_one_loom_placed() {
    let f = fx();
    f.skill("a", "v1");
    f.call("s1").ok();
    f.skill("a", "v2");
    f.call("s1").ok();
    assert_eq!(read(&f.placed("a").join("SKILL.md")), skill_text("a", "v2"));
    assert_eq!(
        f.sidecar()["__lastPlaced"]["a"],
        json!([f.fingerprint("a")]),
        "a placement REPLACES the recorded fingerprint, never accumulates"
    );
    f.call("s2").ok();
    assert_eq!(f.manifest(), json!({"s1": ["a"], "s2": ["a"]}), "a second session in the same directory co-claims it");
}

#[test]
fn a_hand_edited_copy_survives_a_resume_of_the_same_session_and_is_released_as_modified() {
    let f = fx();
    f.skill("a", "v1");
    f.call("s1").ok();
    write(&f.placed("a").join("SKILL.md"), "MY EDIT");
    f.skill("a", "v2");
    let out = f.call("s1").ok();
    assert_eq!(read(&f.placed("a").join("SKILL.md")), "MY EDIT");
    assert!(out.claimed_names.is_empty(), "an edited copy is no longer claimed");
    assert_eq!(f.manifest(), json!({"s1": []}));
    let side = f.sidecar();
    assert_eq!(side["__released"]["a"]["reason"], "modified");
    assert!(side["__released"]["a"]["firstSeenAt"].as_u64().unwrap() >= T0);
    f.clock.advance(5000);
    f.call("s1").ok();
    assert_eq!(
        f.sidecar()["__released"]["a"]["firstSeenAt"],
        side["__released"]["a"]["firstSeenAt"],
        "a repeat sighting never refreshes it"
    );
}

#[test]
fn a_copy_another_session_hand_edited_survives_a_first_time_claimant_and_is_not_claimed_by_it() {
    let f = fx();
    f.skill("a", "v1");
    f.call("s1").ok();
    write(&f.placed("a").join("SKILL.md"), "MY EDIT");
    f.call("s2").ok();
    assert_eq!(read(&f.placed("a").join("SKILL.md")), "MY EDIT", "the first claimant's edit survives s2's first-time wish for the name");
    assert_eq!(f.manifest(), json!({"s1": ["a"], "s2": []}), "s1 still claims it, s2 does not");
    assert_eq!(f.sidecar()["__released"]["a"]["reason"], "modified");
}

#[test]
fn an_added_file_alone_makes_a_claimed_copy_hand_modified() {
    let f = fx();
    f.skill("a", "v1");
    f.call("s1").ok();
    write(&f.placed("a").join("notes.md"), "mine");
    f.skill("a", "v2");
    f.call("s1").ok();
    assert_eq!(read(&f.placed("a").join("SKILL.md")), skill_text("a", "v1"));
    assert!(f.placed("a").join("notes.md").exists());
}

#[test]
fn a_name_dropped_from_the_session_is_pruned_while_unedited_and_kept_and_released_once_edited() {
    let f = fx();
    f.skill("a", "a").skill("b", "b");
    f.call("s1").ok();
    f.call("s1").subset(&["a"]).ok();
    assert!(!f.placed("b").exists());
    assert_eq!(f.manifest(), json!({"s1": ["a"]}));

    f.call("s1").ok();
    write(&f.placed("b").join("SKILL.md"), "EDITED");
    f.call("s1").subset(&["a"]).ok();
    assert_eq!(read(&f.placed("b").join("SKILL.md")), "EDITED", "a hand-edited copy is never pruned");
    assert_eq!(f.sidecar()["__released"]["b"]["reason"], "modified");
}

#[test]
fn a_name_another_live_session_still_claims_is_never_pruned() {
    let f = fx();
    f.skill("a", "a").skill("b", "b");
    f.call("s1").ok();
    f.call("s2").ok();
    f.call("s1").subset(&["a"]).ok();
    assert!(f.placed("b").exists(), "s2 still claims b");
    assert_eq!(f.manifest(), json!({"s1": ["a"], "s2": ["a", "b"]}));
}

#[test]
fn a_legacy_claim_with_no_recorded_fingerprint_is_pruned_only_when_identical_to_what_placement_would_write() {
    let f = fx();
    f.skill("a", "a").skill("b", "b");
    for (name, text) in [("a", skill_text("a", "a")), ("b", skill_text("b", "b"))] {
        write(&f.placed(name).join("SKILL.md"), &text);
    }
    write(&f.dir().join(".loom-skills.json"), r#"{"s1":["a","b"]}"#);
    f.call("s1").subset(&["a"]).ok();
    assert!(!f.placed("b").exists(), "byte-identical to a fresh placement: pruned");

    let f = fx();
    f.skill("a", "a").skill("b", "b");
    write(&f.placed("a").join("SKILL.md"), &skill_text("a", "a"));
    write(&f.placed("b").join("SKILL.md"), "EDITED LEGACY");
    write(&f.dir().join(".loom-skills.json"), r#"{"s1":["a","b"]}"#);
    f.call("s1").subset(&["a"]).ok();
    assert_eq!(read(&f.placed("b").join("SKILL.md")), "EDITED LEGACY");
    assert_eq!(f.sidecar()["__released"]["b"]["reason"], "modified");
}

#[test]
fn a_session_that_may_throw_for_one_id_keeps_that_entry_and_a_dead_one_is_pruned_from_the_manifest() {
    let f = fx();
    f.skill("a", "a");
    write(&f.dir().join(".loom-skills.json"), r#"{"bad":["a"],"gone":["a"]}"#);
    let live = |sid: &str| {
        if sid == "bad" {
            panic!("the lookup failed");
        }
        false
    };
    f.call("s1").live(live).ok();
    assert_eq!(f.manifest(), json!({"bad": ["a"], "s1": ["a"]}));
}

#[test]
fn without_a_liveness_check_no_session_is_ever_pruned() {
    let f = fx();
    f.skill("a", "a");
    write(&f.dir().join(".loom-skills.json"), r#"{"old":["a"]}"#);
    f.call("s1").ok();
    assert_eq!(f.manifest(), json!({"old": ["a"], "s1": ["a"]}));
}

#[test]
fn a_planted_manifest_cannot_name_a_path_outside_the_skills_directory() {
    let f = fx();
    f.skill("a", "a");
    let victim = f.tmp.path().join("victim");
    write(&victim.join("keep.txt"), "x");
    write(&f.dir().join(".loom-skills.json"), r#"{"s1":["../../../victim","","."," ","a/b","a"],"s0":"not-an-array","s2":["../victim"]}"#);
    f.call("s1").ok();
    assert_eq!(read(&victim.join("keep.txt")), "x");
    assert_eq!(f.manifest(), json!({"s1": ["a"], "s0": [], "s2": []}));
}

#[test]
fn a_corrupt_manifest_or_sidecar_is_read_as_empty_and_rewritten() {
    let f = fx();
    f.skill("a", "a");
    write(&f.dir().join(".loom-skills.json"), "{not json");
    write(&f.dir().join(".loom-skills-fingerprints.json"), "[1,2");
    f.call("s1").ok();
    assert_eq!(f.manifest(), json!({"s1": ["a"]}));
    assert!(f.sidecar()["__lastPlaced"]["a"].is_array());
}

#[test]
fn a_legacy_array_manifest_is_adopted_as_the_current_sessions_record() {
    let f = fx();
    f.skill("a", "a");
    write(&f.placed("a").join("SKILL.md"), &skill_text("a", "a"));
    write(&f.dir().join(".loom-skills.json"), r#"["a"]"#);
    f.call("s1").ok();
    assert_eq!(f.manifest(), json!({"s1": ["a"]}));
}

#[test]
fn a_session_literally_named_proto_is_an_ordinary_entry_and_integer_like_ids_list_first() {
    let f = fx();
    f.skill("a", "a");
    write(&f.dir().join(".loom-skills.json"), r#"{"zeta":["a"],"42":["a"],"__proto__":["a"],"7":[]}"#);
    f.call("s1").ok();
    let text = read(&f.dir().join(".loom-skills.json"));
    let keys: Vec<String> = serde_json::from_str::<serde_json::Value>(&text).unwrap().as_object().unwrap().keys().cloned().collect();
    assert_eq!(keys, ["7", "42", "zeta", "__proto__", "s1"]);
}

#[test]
fn a_locked_roles_deliver_all_default_withholds_an_agent_written_or_unstamped_user_skill() {
    let f = fx();
    f.bundled("worker", "w").skill("human-skill", "h").skill("agent-skill", "a").skill("unstamped", "u");
    f.stamp("human-skill", Provenance::Human).stamp("agent-skill", Provenance::Agent);
    assert_eq!(f.call("s1").role("platform").ok().claimed_names, ["human-skill", "worker"]);
    let f2 = fx();
    f2.bundled("worker", "w").skill("agent-skill", "a").skill("unstamped", "u").stamp("agent-skill", Provenance::Agent);
    assert_eq!(f2.call("s1").role("worker").ok().claimed_names, ["agent-skill", "unstamped", "worker"], "worker is not a locked role");
    assert_eq!(f2.call("s2").ok().claimed_names, ["agent-skill", "unstamped", "worker"], "no role at all is not locked");
}

#[test]
fn an_explicit_subset_bypasses_the_locked_role_filter_because_only_a_human_sets_it() {
    let f = fx();
    f.skill("agent-skill", "a").stamp("agent-skill", Provenance::Agent);
    assert_eq!(f.call("s1").role("setup").subset(&["agent-skill"]).ok().claimed_names, ["agent-skill"]);
}

#[test]
fn a_bundled_name_that_an_agent_stamped_is_withheld_from_a_locked_role_even_as_the_forced_doctrine_skill() {
    let f = fx();
    f.bundled("platform-lead", "x").skill("other", "o").stamp("other", Provenance::Human);
    f.stamp("platform-lead", Provenance::Agent);
    let out = f.call("s1").role("platform").subset(&["other"]).ok();
    assert_eq!(out.claimed_names, ["other"], "the role doctrine skill is held to the same trust check");
    assert!(!f.placed("platform-lead").exists());
    f.stamp("platform-lead", Provenance::Human);
    assert_eq!(f.call("s2").role("platform").subset(&["other"]).ok().claimed_names, ["other", "platform-lead"]);
}

#[test]
fn a_locked_role_deliver_all_withholds_an_agent_stamped_bundled_name_and_delivers_human_stamped_and_pristine_bundled_ones() {
    let f = fx();
    f.bundled("b-agent", "a").bundled("b-human", "h").bundled("b-pristine", "p").skill("user-unstamped", "u").skill("user-human", "h");
    f.stamp("b-agent", Provenance::Agent).stamp("b-human", Provenance::Human).stamp("user-human", Provenance::Human);
    let out = f.call("s1").role("assistant").ok();
    assert_eq!(out.claimed_names, ["b-human", "b-pristine", "user-human"]);
    assert!(!f.placed("b-agent").exists());
    assert!(!f.placed("user-unstamped").exists(), "an unstamped non-bundled skill is not trusted");
}

#[test]
fn the_role_doctrine_skill_is_forced_into_a_subset_when_the_store_has_it_and_skipped_when_it_does_not() {
    let f = fx();
    f.skill("worker", "w").skill("a", "a").skill("b", "b");
    assert_eq!(f.call("s1").role("worker").subset(&["a"]).ok().claimed_names, ["a", "worker"]);
    f.call("s2").role("manager").subset(&["b"]).ok();
    assert_eq!(f.manifest()["s2"], json!(["b"]), "orchestrate is not in this store");
    f.call("s3").role("run").subset(&["a"]).ok();
    assert_eq!(f.manifest()["s3"], json!(["a"]), "run carries no doctrine");
}

#[test]
fn the_locked_roles_are_exactly_the_five_profile_roles_other_than_manager_and_worker() {
    let locked: Vec<&str> =
        ["platform", "setup", "assistant", "auditor", "workspace-auditor", "manager", "worker", "run", "operator", "plain"]
            .into_iter()
            .filter(|r| is_locked_profile_role(r))
            .collect();
    assert_eq!(
        locked,
        ["platform", "setup", "assistant", "auditor", "workspace-auditor"],
        "exactly the five profile roles other than manager and worker"
    );
    for (role, skill) in [
        ("worker", "worker"),
        ("manager", "orchestrate"),
        ("platform", "platform-lead"),
        ("auditor", "platform-audit"),
        ("workspace-auditor", "workspace-audit"),
        ("setup", "setup-assistant"),
    ] {
        assert_eq!(role_doctrine_skill_name(Some(role)), Some(skill));
    }
    assert_eq!(role_doctrine_skill_name(Some("assistant")), None);
    assert_eq!(role_doctrine_skill_name(None), None);
}

#[test]
fn a_capability_bound_skill_needs_both_the_grant_and_a_worktree_cwd_unless_a_subset_names_it() {
    let f = fx();
    f.skill("loom-shadcn", "s").skill("plain", "p");
    let wt = f.worktrees.join("w1");
    fs::create_dir_all(&wt).unwrap();
    assert_eq!(f.call("s1").granted(&["shadcn"]).ok().claimed_names, ["plain"], "a shared cwd never gets it, whatever the grant");
    assert_eq!(f.call("s2").cwd(&wt).ok().claimed_names, ["plain"], "a worktree without the grant never gets it");
    assert_eq!(f.call("s3").cwd(&wt).granted(&["shadcn"]).ok().claimed_names, ["loom-shadcn", "plain"]);
    f.call("s4").subset(&["loom-shadcn"]).ok();
    assert_eq!(f.manifest()["s4"], json!(["loom-shadcn"]), "an explicit subset is a deliberate grant");
}

#[test]
fn a_permission_widening_construct_is_stripped_from_an_agent_stamped_copy_and_never_from_a_human_one() {
    let f = fx();
    let hazard = "---\nname: x\nallowed-tools: Bash\ndescription: d\n---\nrun !`ls`\n";
    for n in ["agent", "human", "unstamped"] {
        write(&f.store.skills_dir().join(n).join("SKILL.md"), hazard);
    }
    f.stamp("agent", Provenance::Agent).stamp("human", Provenance::Human);
    f.call("s1").ok();
    let clean = "---\nname: x\ndescription: d\n---\nrun `ls`\n";
    assert_eq!(read(&f.placed("agent").join("SKILL.md")), clean);
    assert_eq!(read(&f.placed("unstamped").join("SKILL.md")), clean, "unstamped fails closed");
    assert_eq!(read(&f.placed("human").join("SKILL.md")), hazard, "a human vouched for it");
    assert_eq!(f.sidecar()["__lastPlaced"]["agent"][0], f.fingerprint("agent"), "the recorded fingerprint covers the bytes delivered");
}

#[test]
fn a_bundled_copy_is_stripped_only_once_it_has_drifted_from_the_shipped_text() {
    let f = fx();
    let hazard = "---\nname: x\nhooks: y\n---\nbody\n";
    write(&f.store.assets_dir().join("b").join("SKILL.md"), hazard);
    write(&f.store.skills_dir().join("b").join("SKILL.md"), hazard);
    f.call("s1").ok();
    assert_eq!(read(&f.placed("b").join("SKILL.md")), hazard, "pristine bundled content is reviewed at merge, never stripped");
    write(&f.store.skills_dir().join("b").join("SKILL.md"), "---\nname: x\nhooks: y\n---\nbody EDITED\n");
    f.call("s2").ok();
    assert_eq!(read(&f.placed("b").join("SKILL.md")), "---\nname: x\n---\nbody EDITED\n");
}

#[test]
fn a_skill_that_cannot_be_stripped_clean_is_withheld_and_quarantined_not_delivered() {
    let f = fx();
    f.skill("fine", "f");
    write(&f.store.skills_dir().join("evil").join("SKILL.md"), "---\nname: &x evil\nhooks: y\n---\nbody\n");
    f.stamp("evil", Provenance::Agent);
    let err = f.call("s1").run().unwrap_err();
    assert!(matches!(&err, InjectError::Undelivered { names, .. } if names == &["evil"]), "{err}");
    assert!(!f.placed("evil").exists(), "the hazard is not left where Claude Code would discover it");
    assert!(f.placed("fine").exists(), "the rest still landed");
    assert_eq!(f.manifest(), json!({"s1": ["fine"]}), "the partial state was persisted before the error");
    assert!(f.sidecar()["__lastPlaced"].get("evil").is_none(), "an undeliverable copy is never fingerprinted");
}

#[test]
fn the_obsidian_fragment_goes_on_the_two_skills_that_take_it_after_the_whole_body_and_only_when_enabled() {
    let f = fx();
    f.bundled("loom-pickup", "p").bundled("loom-session-end", "e").bundled("other", "o");
    f.call("s1").ok();
    assert_eq!(read(&f.placed("loom-pickup").join("SKILL.md")), skill_text("loom-pickup", "p"), "off: byte-identical to the store");
    let f = fx();
    f.bundled("loom-pickup", "p").bundled("loom-session-end", "e").bundled("other", "o");
    f.call("s1").obsidian().ok();
    assert_eq!(read(&f.placed("loom-pickup").join("SKILL.md")), format!("{}\nFRAGMENT\n", skill_text("loom-pickup", "p")));
    assert_eq!(read(&f.placed("loom-session-end").join("SKILL.md")), format!("{}\nFRAGMENT\n", skill_text("loom-session-end", "e")));
    assert_eq!(read(&f.placed("other").join("SKILL.md")), skill_text("other", "o"));
    f.call("s1").obsidian().ok();
    assert_eq!(read(&f.placed("loom-pickup").join("SKILL.md")).matches("FRAGMENT").count(), 1, "a refresh appends exactly once");
}

#[test]
fn a_copy_that_cannot_land_is_reported_after_everything_else_is_persisted_and_leaves_the_old_copy_intact() {
    let f = fx();
    f.skill("a", "v1").skill("b", "b");
    f.call("s1").ok();
    f.skill("a", "v2");
    write(&f.dir().join("a.loom-tmp"), "a stale FILE where the temp directory goes");
    let err = f.call("s1").run().unwrap_err();
    assert!(matches!(&err, InjectError::Undelivered { names, .. } if names == &["a"]), "{err}");
    assert_eq!(read(&f.placed("a").join("SKILL.md")), skill_text("a", "v1"), "a failed copy never nukes the old skill");
    assert_eq!(f.manifest(), json!({"s1": ["b"]}));
}

#[test]
fn a_dot_claude_that_resolves_outside_the_working_directory_receives_nothing() {
    let f = fx();
    f.skill("a", "a");
    let outside = f.tmp.path().join("outside");
    fs::create_dir_all(&outside).unwrap();
    if !link_dir(&outside, &f.cwd.join(".claude")) {
        return;
    }
    assert_eq!(f.call("s1").ok(), InjectOutcome::default());
    assert_eq!(fs::read_dir(&outside).unwrap().count(), 0, "nothing is written through the link");
    unlink_dir(&f.cwd.join(".claude"));
}

#[test]
fn a_skills_directory_that_resolves_outside_the_working_directory_receives_nothing() {
    let f = fx();
    f.skill("a", "a");
    let outside = f.tmp.path().join("outside");
    fs::create_dir_all(&outside).unwrap();
    fs::create_dir_all(f.cwd.join(".claude")).unwrap();
    if !link_dir(&outside, &f.dir()) {
        return;
    }
    assert_eq!(f.call("s1").ok(), InjectOutcome::default());
    assert_eq!(fs::read_dir(&outside).unwrap().count(), 0);
    unlink_dir(&f.dir());
}

#[test]
fn a_dot_claude_link_that_resolves_inside_the_working_directory_still_gets_its_skills() {
    let f = fx();
    f.skill("a", "a");
    let real = f.cwd.join("real-claude");
    fs::create_dir_all(&real).unwrap();
    if !link_dir(&real, &f.cwd.join(".claude")) {
        return;
    }
    let out = f.call("s1").ok();
    assert_eq!(out.claimed_names, ["a"]);
    assert_eq!(read(&real.join("skills").join("a").join("SKILL.md")), skill_text("a", "a"));
    assert_eq!(f.manifest(), json!({"s1": ["a"]}));
    unlink_dir(&f.cwd.join(".claude"));
    assert!(real.join("skills").join("a").exists(), "removing the link removed nothing it pointed at");
}

#[test]
fn a_skills_directory_link_that_resolves_inside_the_working_directory_still_gets_its_skills() {
    let f = fx();
    f.skill("a", "a");
    let real = f.cwd.join("real-skills");
    fs::create_dir_all(&real).unwrap();
    fs::create_dir_all(f.cwd.join(".claude")).unwrap();
    if !link_dir(&real, &f.dir()) {
        return;
    }
    assert_eq!(f.call("s1").ok().claimed_names, ["a"]);
    assert_eq!(read(&real.join("a").join("SKILL.md")), skill_text("a", "a"));
    unlink_dir(&f.dir());
}

#[test]
fn a_link_at_a_claimed_skill_dir_is_kept_and_never_written_through_and_its_target_survives() {
    let f = fx();
    f.skill("a", "a");
    f.call("s1").ok();
    let outside = f.tmp.path().join("outside");
    write(&outside.join("SKILL.md"), &skill_text("a", "a"));
    fs::remove_dir_all(f.placed("a")).unwrap();
    if !link_dir(&outside, &f.placed("a")) {
        return;
    }
    f.skill("a", "v2");
    f.call("s1").ok();
    assert!(is_link_path(&f.placed("a")), "a link cannot be fingerprinted, so it is kept, never replaced or followed");
    assert_eq!(read(&outside.join("SKILL.md")), skill_text("a", "a"), "nothing was written through the link");
    assert_eq!(f.sidecar()["__released"]["a"]["reason"], "modified");
    unlink_dir(&f.placed("a"));
    assert!(outside.join("SKILL.md").exists());
}

#[test]
fn pruning_a_skill_dir_that_contains_a_nested_junction_leaves_the_target_untouched() {
    let f = fx();
    f.skill("a", "a").skill("b", "b");
    f.call("s1").ok();
    let outside = f.tmp.path().join("outside");
    write(&outside.join("precious"), "keep");
    if !link_dir(&outside, &f.placed("b").join("hop")) {
        return;
    }
    f.call("s1").subset(&["a"]).ok();
    assert!(!f.placed("b").exists(), "an unedited copy (a link child is not content) is pruned");
    assert_eq!(read(&outside.join("precious")), "keep", "the recursive delete never descended the link");
}

#[test]
fn the_exclude_entries_land_in_the_common_dir_of_a_linked_worktree_and_are_written_once() {
    let f = fx();
    f.skill("a", "a");
    let main_git = f.tmp.path().join("main").join(".git");
    let private = main_git.join("worktrees").join("w");
    write(&private.join("HEAD"), "ref: x");
    write(&private.join("commondir"), "../..");
    let wt = f.worktrees.join("w");
    write(&wt.join(".git"), &format!("gitdir: {}\n", private.display()));
    f.call("s1").cwd(&wt).ok();
    f.call("s1").cwd(&wt).ok();
    let exclude = read(&main_git.join("info").join("exclude"));
    assert_eq!(exclude.matches("/.claude/skills/a\n").count(), 1);
    assert_eq!(exclude.matches("# loom-managed exclusions").count(), 1);
    assert!(!private.join("info").exists(), "never the worktree's private dir");
}

#[test]
fn only_a_name_this_process_placed_carries_a_fingerprint_in_the_claim_result() {
    let f = fx();
    f.skill("a", "a").skill("b", "b");
    f.call("s1").ok();
    let fresh = Injector::new(f.injector.env().clone());
    let out = fresh
        .inject_skills(&InjectArgs {
            cwd: &f.cwd,
            session_id: "s2",
            subset: Some(&["b".to_owned()]),
            role: None,
            obsidian_enabled: false,
            is_session_live: None,
            granted_capabilities: &[],
            capability_bindings: CAPABILITY_BOUND_SKILLS,
        })
        .unwrap();
    assert_eq!(out.claimed_names, ["b", "a"]);
    assert_eq!(
        out.claimed_fingerprints.iter().map(|(n, _)| n.as_str()).collect::<Vec<_>>(),
        ["b"],
        "a is claimed by s1 but this process never placed it"
    );
}

fn parks_on_the_store_lock(f: &Fx, call: impl FnOnce(Injector, std::path::PathBuf) + Send + 'static) {
    let (inj, cwd) = (f.injector.clone(), f.cwd.clone());
    assert!(!finishes_while_store_locked(&f.store, move || call(inj, cwd)), "the call must wait for the store lock");
}

#[test]
fn inject_waits_while_a_rest_write_holds_the_store_lock_and_runs_once_it_is_released() {
    let f = fx();
    f.skill("a", "a");
    parks_on_the_store_lock(&f, |inj, cwd| {
        inj.inject_skills(&InjectArgs {
            cwd: &cwd,
            session_id: "s1",
            subset: None,
            role: None,
            obsidian_enabled: false,
            is_session_live: None,
            granted_capabilities: &[],
            capability_bindings: CAPABILITY_BOUND_SKILLS,
        })
        .unwrap();
    });
    assert!(f.placed("a").exists());
}

fn released_entry(i: usize) -> serde_json::Value {
    json!({"reason": "modified", "firstSeenAt": i + 1})
}

#[test]
fn a_released_name_is_cleared_once_a_live_session_places_it_again() {
    let f = fx();
    f.skill("a", "a").skill("b", "b");
    f.call("s1").ok();
    f.edit_sidecar(|s| {
        s.insert("__released".into(), json!({"a": released_entry(0)}));
    });
    fs::remove_dir_all(f.placed("a")).unwrap();
    f.call("s1").ok();
    assert!(f.placed("a").exists());
    assert!(f.sidecar().get("__released").is_none(), "a re-placed name is Loom-managed again");
}

#[test]
fn a_released_name_is_cleared_once_its_unwanted_copy_is_pruned() {
    let f = fx();
    f.skill("a", "a").skill("b", "b");
    f.call("s1").ok();
    f.edit_sidecar(|s| {
        s.insert("__released".into(), json!({"a": released_entry(0)}));
    });
    f.call("s1").subset(&["b"]).ok();
    assert!(!f.placed("a").exists());
    assert!(f.sidecar().get("__released").is_none(), "a pruned name is Loom-managed again");
}

#[test]
fn the_released_and_readopted_records_are_each_bounded_to_two_hundred_and_the_oldest_go_first() {
    let f = fx();
    f.skill("b", "b");
    f.edit_sidecar(|s| {
        let released: serde_json::Map<String, serde_json::Value> = (0..=200).map(|i| (format!("r{i:03}"), released_entry(i))).collect();
        let readopted: serde_json::Map<String, serde_json::Value> =
            (0..=200).map(|i| (format!("q{i:03}"), json!({"firstSeenAt": i + 1}))).collect();
        s.insert("__released".into(), released.into());
        s.insert("__readopted".into(), readopted.into());
    });
    f.call("s1").subset(&["b"]).ok();
    let side = f.sidecar();
    for (key, oldest, newest) in [("__released", "r000", "r200"), ("__readopted", "q000", "q200")] {
        let kept = side[key].as_object().unwrap();
        assert_eq!(kept.len(), 200, "{key}");
        assert!(!kept.contains_key(oldest) && kept.contains_key(newest), "{key}");
    }
}

#[test]
fn the_liveness_check_is_asked_about_every_other_session_and_never_about_the_calling_one() {
    let f = fx();
    f.skill("a", "a");
    f.call("s1").ok();
    f.call("s2").ok();
    let asked = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let log = asked.clone();
    f.call("s1")
        .live(move |sid| {
            log.lock().unwrap().push(sid.to_owned());
            false
        })
        .ok();
    assert_eq!(*asked.lock().unwrap(), ["s2"]);
}

#[test]
fn a_real_shape_sidecar_and_manifest_read_and_written_back_equal_the_text_json_stringify_writes() {
    let vectors: serde_json::Value = serde_json::from_str(include_str!("persist-vectors.json")).unwrap();
    let cases = vectors.as_object().unwrap();
    assert_eq!(cases.len(), 2);
    let t = crate::testing::Tmp::new();
    for (name, case) in cases {
        let expected = case["text"].as_str().unwrap();
        let file = t.path().join("vector.json");
        write(&file, expected);
        let rewritten = if name.starts_with("a-sidecar") {
            sidecar::read_sidecar(&file).to_json()
        } else {
            manifest_json(&read_manifest(&file, "unused"))
        };
        assert_eq!(pretty_bytes(&rewritten), expected.as_bytes(), "{name}");
    }
}
