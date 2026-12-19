use std::fs;

use serde_json::json;

use super::*;
use crate::testing::{bundle, fixture, link_dir, read, skill_text, unlink_dir, write};

/// A bundled skill `w` seeded once at v1, with a reference file, then shipped again at v2.
fn shipped_update() -> (crate::testing::Tmp, SkillStore) {
    let (t, s) = fixture();
    let (v1, v2) = (skill_text("w", "v1"), skill_text("w", "v2"));
    bundle(&s, "w", &[("SKILL.md", v1.as_str()), ("references/r.md", "ref v1")]);
    s.seed_global_skills().unwrap();
    bundle(&s, "w", &[("SKILL.md", v2.as_str()), ("references/r.md", "ref v2")]);
    (t, s)
}

fn store_md(s: &SkillStore, name: &str) -> String {
    read(&s.skills_dir().join(name).join("SKILL.md"))
}

/// Make every provenance write fail: a directory sits where its tmp file would go.
fn break_stamps(s: &SkillStore) -> std::path::PathBuf {
    let blocker = s.home().join("skill-provenance.json.tmp");
    fs::create_dir_all(&blocker).unwrap();
    blocker
}

#[test]
fn the_list_sorts_by_name_shapes_each_row_and_skips_a_directory_without_a_skill_md() {
    let (_t, s) = fixture();
    let zeta = skill_text("zeta", "z");
    bundle(&s, "zeta", &[("SKILL.md", zeta.as_str())]);
    s.seed_global_skills().unwrap();
    s.write_skill("alpha", &skill_text("alpha", "a"), Some(Provenance::Human)).unwrap();
    s.write_skill("agent-made", &skill_text("agent-made", "a"), Some(Provenance::Agent)).unwrap();
    s.write_skill("unstamped", &skill_text("unstamped", "a"), None).unwrap();
    fs::create_dir_all(s.skills_dir().join("hollow")).unwrap();
    write(&s.skills_dir().join("a-file-not-a-dir"), "x");
    let rows = s.list_skills();
    let names: Vec<&str> = rows.iter().map(|r| r["name"].as_str().unwrap()).collect();
    assert_eq!(names, ["agent-made", "alpha", "unstamped", "zeta"]);
    assert_eq!(rows[0].to_string(), r#"{"name":"agent-made","description":"agent-made skill","bundled":false,"provenance":"agent"}"#);
    assert_eq!(rows[1]["provenance"], "human");
    assert_eq!(rows[2]["provenance"], serde_json::Value::Null, "an unstamped skill is unknown, not omitted");
    assert_eq!(
        rows[3].to_string(),
        r#"{"name":"zeta","description":"zeta skill","bundled":true,"customized":false,"updateAvailable":false,"mdCustomized":false,"mdUpdateAvailable":false}"#
    );
}

#[test]
fn a_listed_skill_with_a_hazard_carries_the_permission_field_and_a_clean_one_does_not() {
    let (_t, s) = fixture();
    s.write_skill("risky", "---\nname: risky\nhooks: x\n---\n", Some(Provenance::Human)).unwrap();
    s.write_skill("clean", &skill_text("clean", "x"), Some(Provenance::Human)).unwrap();
    let rows = s.list_skills();
    assert_eq!(rows[1]["permissionWidening"], json!(["hooks"]));
    assert!(rows[0].get("permissionWidening").is_none());
}

#[test]
fn a_bundled_skill_reads_customized_and_update_available_across_skill_md_and_its_files() {
    let (_t, s) = shipped_update();
    let row = |s: &SkillStore| s.list_skills().into_iter().find(|r| r["name"] == "w").unwrap();
    let r = row(&s);
    assert_eq!((&r["customized"], &r["updateAvailable"], &r["mdUpdateAvailable"]), (&json!(false), &json!(true), &json!(true)));
    write(&s.skills_dir().join("w").join("references").join("r.md"), "my ref edit");
    let r = row(&s);
    assert_eq!(
        (&r["customized"], &r["mdCustomized"]),
        (&json!(true), &json!(false)),
        "a reference edit counts for the skill but not for SKILL.md"
    );
}

#[test]
fn reading_writing_and_deleting_follow_the_name_rule_and_the_stamp() {
    let (_t, s) = fixture();
    assert!(s.read_skill("../x").is_none() && s.read_skill("nope").is_none());
    assert!(!s.write_skill("Bad Name", "x", None).unwrap());
    assert!(s.write_skill("mine", "hello", Some(Provenance::Human)).unwrap());
    assert_eq!(s.read_skill("mine").unwrap(), Skill { name: "mine".into(), content: "hello".into() });
    assert_eq!(s.skill_provenance("mine"), Some(Provenance::Human));
    assert!(s.delete_skill("mine").unwrap());
    assert!(s.read_skill("mine").is_none() && s.skill_provenance("mine").is_none());
    assert!(s.delete_skill("mine").unwrap(), "deleting an absent skill is a success");
    assert!(!s.delete_skill("../x").unwrap());
}

#[test]
fn an_agent_write_stamps_first_and_lands_no_content_when_the_stamp_fails() {
    let (_t, s) = fixture();
    let blocker = break_stamps(&s);
    assert!(!s.write_skill("agentic", "evil", Some(Provenance::Agent)).unwrap());
    assert!(!s.skills_dir().join("agentic").exists(), "content landed while the stamp could not");
    fs::remove_dir_all(blocker).unwrap();
    assert!(s.write_skill("agentic", "ok", Some(Provenance::Agent)).unwrap());
    assert_eq!(s.skill_provenance("agentic"), Some(Provenance::Agent));
}

#[test]
fn a_write_into_a_skill_directory_that_is_a_link_is_refused_and_the_target_untouched() {
    let (t, s) = fixture();
    let outside = t.path().join("outside");
    write(&outside.join("SKILL.md"), "outside");
    assert!(link_dir(&outside, &s.skills_dir().join("linked")));
    assert!(s.write_skill("linked", "x", Some(Provenance::Human)).is_err());
    assert!(s.delete_skill("linked").is_ok());
    assert_eq!(read(&outside.join("SKILL.md")), "outside", "the delete or the write followed the link");
    assert!(!s.skills_dir().join("linked").exists(), "a delete removes the link itself");
    unlink_dir(&s.skills_dir().join("linked"));
}

#[test]
fn a_delete_and_a_reset_never_follow_a_link_nested_inside_the_skill_directory() {
    let (t, s) = shipped_update();
    let outside = t.path().join("outside");
    write(&outside.join("keep.txt"), "precious");
    s.write_skill("mine", &skill_text("mine", "x"), Some(Provenance::Human)).unwrap();
    assert!(link_dir(&outside, &s.skills_dir().join("mine").join("hop")));
    assert!(s.delete_skill("mine").unwrap());
    assert!(!s.skills_dir().join("mine").exists(), "the directory goes");
    assert_eq!(read(&outside.join("keep.txt")), "precious", "the delete descended the nested link");

    assert!(link_dir(&outside, &s.skills_dir().join("w").join("references").join("hop")));
    assert_eq!(s.reset_skill_to_bundled("w").unwrap(), ResetOutcome::Clean);
    assert!(!s.skills_dir().join("w").join("references").join("hop").exists(), "the reset leaves the link behind");
    assert_eq!(read(&outside.join("keep.txt")), "precious", "the reset descended the nested link");
    assert_eq!(store_md(&s, "w"), skill_text("w", "v2"));
}

#[test]
fn concurrent_human_writes_under_the_store_lock_all_end_stamped_human() {
    let (_t, s) = fixture();
    let names: Vec<String> = (0..48).map(|i| format!("c{i}")).collect();
    let start = std::sync::Barrier::new(names.len());
    std::thread::scope(|scope| {
        for name in &names {
            let (s, start) = (&s, &start);
            scope.spawn(move || {
                start.wait();
                s.lock().run(|| s.write_skill(name, &skill_text(name, "x"), Some(Provenance::Human)).unwrap());
            });
        }
    });
    for name in &names {
        assert_eq!(s.skill_provenance(name), Some(Provenance::Human), "{name} lost its stamp");
    }
}

/// Deterministic exclusion: a thread parked on a channel holds the lock, a second store call is issued meanwhile and must not finish, then
/// the holder is released and it must. The short wait only has to be long enough for an unlocked call (milliseconds) to have finished.
#[test]
fn a_store_call_waits_while_another_holds_the_lock_and_runs_once_it_is_released() {
    use std::sync::mpsc::{channel, RecvTimeoutError};
    use std::time::Duration;
    let (_t, s) = fixture();
    let (held_tx, held_rx) = channel();
    let (release_tx, release_rx) = channel::<()>();
    let holder = {
        let s = s.clone();
        std::thread::spawn(move || {
            s.lock().run(|| {
                held_tx.send(()).unwrap();
                release_rx.recv().unwrap();
            });
        })
    };
    held_rx.recv().unwrap();
    let (done_tx, done_rx) = channel();
    let caller = {
        let s = s.clone();
        std::thread::spawn(move || {
            s.lock().run(|| s.write_skill("waits", &skill_text("waits", "x"), Some(Provenance::Human)).unwrap());
            done_tx.send(()).unwrap();
        })
    };
    assert_eq!(
        done_rx.recv_timeout(Duration::from_millis(300)),
        Err(RecvTimeoutError::Timeout),
        "a store call ran while the lock was held"
    );
    assert!(!s.skills_dir().join("waits").exists(), "its write landed while the lock was held");
    release_tx.send(()).unwrap();
    done_rx.recv_timeout(Duration::from_secs(30)).expect("the store call never ran after the release");
    assert_eq!(s.skill_provenance("waits"), Some(Provenance::Human));
    holder.join().unwrap();
    caller.join().unwrap();
}

#[test]
fn an_update_is_available_for_a_bundled_skill_only_and_a_reference_file_alone_is_enough() {
    let (_t, s) = shipped_update();
    assert!(s.skill_update_available("w"));
    assert!(!s.skill_update_available("not-bundled") && !s.skill_update_available("../w"));
    let v1 = skill_text("w", "v1");
    bundle(&s, "w", &[("SKILL.md", v1.as_str())]);
    assert!(s.skill_update_available("w"), "SKILL.md is back in sync but the reference file is still behind");
    bundle(&s, "w", &[("references/r.md", "ref v1")]);
    assert!(!s.skill_update_available("w"));
}

#[test]
fn adopting_writes_the_text_stamps_human_advances_base_and_the_pristine_reference_file() {
    let (_t, s) = shipped_update();
    let shipped = skill_text("w", "v2");
    let AdoptOutcome::Adopted(skill) = s.adopt_skill_update("w", &shipped).unwrap() else { panic!("not adopted") };
    assert_eq!(skill.content, shipped);
    assert_eq!(store_md(&s, "w"), shipped);
    assert_eq!(s.skill_provenance("w"), Some(Provenance::Human));
    assert!(!s.skill_update_available("w"));
    assert_eq!(read(&s.skills_dir().join("w").join("references").join("r.md")), "ref v2");
    assert_eq!(s.adopt_skill_update("nope", "x").unwrap(), AdoptOutcome::NotBundled);
}

#[test]
fn a_failed_stamp_leaves_the_update_retryable_and_the_content_adopted() {
    let (_t, s) = shipped_update();
    let blocker = break_stamps(&s);
    assert_eq!(s.adopt_skill_update("w", "my resolved text").unwrap(), AdoptOutcome::StampFailed);
    assert_eq!(store_md(&s, "w"), "my resolved text", "the content did land");
    assert!(
        s.three_versions("w").unwrap().update_available(),
        "the SKILL.md base moved before the stamp: the retry would answer no update available"
    );
    fs::remove_dir_all(blocker).unwrap();
    assert!(matches!(s.adopt_skill_update("w", "my resolved text").unwrap(), AdoptOutcome::Adopted(_)));
    assert_eq!(s.skill_provenance("w"), Some(Provenance::Human));
    assert!(!s.skill_update_available("w"));
}

#[test]
fn the_merge_preview_applies_the_shipped_delta_and_reports_a_conflict_with_markers() {
    let (_t, s) = shipped_update();
    assert!(s.preview_skill_merge("w").unwrap().clean, "no edit: the shipped text, clean");
    write(&s.skills_dir().join("w").join("SKILL.md"), &skill_text("w", "my edit of v1"));
    let m = s.preview_skill_merge("w").unwrap();
    assert!(!m.clean && m.merged.contains("<<<<<<< mine") && m.merged.contains(">>>>>>> shipped"));
    assert_eq!(m.conflicts.len(), 1);
    assert!(s.preview_skill_merge("not-bundled").is_none() && s.preview_skill_merge("../w").is_none());
}

#[test]
fn the_update_diff_lists_skill_md_first_then_every_comparable_file() {
    let (_t, s) = shipped_update();
    let d = s.skill_update_diff("w").unwrap();
    assert_eq!(d["base"], skill_text("w", "v1"));
    assert_eq!(d["shipped"], skill_text("w", "v2"));
    assert_eq!(
        d["files"],
        json!([
            { "path": "SKILL.md", "customized": false, "updateAvailable": true },
            { "path": "references/r.md", "customized": false, "updateAvailable": true },
        ])
    );
    assert!(s.skill_update_diff("not-bundled").is_none());
}

#[test]
fn the_file_diff_carries_all_three_versions_and_a_hash_and_refuses_anything_untracked() {
    let (_t, s) = shipped_update();
    let d = s.skill_file_diff("w", "references/r.md").unwrap();
    assert_eq!((&d["base"], &d["mine"], &d["shipped"]), (&json!("ref v1"), &json!("ref v1"), &json!("ref v2")));
    assert_eq!(d["shippedHash"], content_hash("ref v2"));
    assert!(s.skill_file_diff("w", "SKILL.md").is_some(), "SKILL.md is readable here");
    for bad in ["../h/skill-provenance.json", "/etc/passwd", "references", "nope.md"] {
        assert!(s.skill_file_diff("w", bad).is_none(), "{bad}");
    }
}

#[test]
fn resolving_keeps_mine_or_takes_shipped_and_refuses_a_stale_hash_skill_md_and_a_synced_file() {
    let (_t, s) = shipped_update();
    let file = s.skills_dir().join("w").join("references").join("r.md");
    write(&file, "my edit");
    let hash = content_hash("ref v2");
    let stale = s.resolve_skill_file("w", "references/r.md", Take::Shipped, "0000000000000000").unwrap().unwrap_err();
    assert_eq!(
        stale,
        ResolveRefusal::Stale {
            message: "the shipped version of this file changed since you opened the diff — re-open it to see the current change",
            shipped_hash: hash.clone()
        }
    );
    assert_eq!(read(&file), "my edit", "a stale token discards nothing");
    assert!(s.resolve_skill_file("w", "references/r.md", Take::Mine, &hash).unwrap().is_ok());
    assert_eq!(read(&file), "my edit", "keeping mine leaves the file byte-identical");
    assert!(!s.base_dir().join(".pre-ff-backups").join("w").join("references").join("r.md").exists(), "nothing was overwritten: no backup");
    assert_eq!(s.extra_files_state("w"), (true, false), "the update is acknowledged, the edit still shows");
    bundle(&s, "w", &[("references/r.md", "ref v3")]);
    let hash3 = content_hash("ref v3");
    assert!(s.resolve_skill_file("w", "references/r.md", Take::Shipped, &hash3).unwrap().is_ok());
    assert_eq!(read(&file), "ref v3");
    assert_eq!(
        read(&s.base_dir().join(".pre-ff-backups").join("w").join("references").join("r.md")),
        "my edit",
        "the discarded text was backed up first"
    );
    assert!(matches!(s.resolve_skill_file("w", "references/r.md", Take::Mine, &hash3).unwrap(), Err(ResolveRefusal::NotDiverged(_))));
    assert!(matches!(s.resolve_skill_file("w", "SKILL.md", Take::Mine, &hash3).unwrap(), Err(ResolveRefusal::Invalid(_))));
    assert!(matches!(s.resolve_skill_file("w", "../x", Take::Mine, &hash3).unwrap(), Err(ResolveRefusal::Invalid(_))));
    assert!(matches!(s.resolve_skill_file("../w", "x", Take::Mine, &hash3).unwrap(), Err(ResolveRefusal::Invalid(_))));
}

#[test]
fn a_reset_restores_the_shipped_directory_rebases_every_file_and_stamps_human() {
    let (_t, s) = shipped_update();
    write(&s.skills_dir().join("w").join("SKILL.md"), "my edit");
    write(&s.skills_dir().join("w").join("references").join("r.md"), "my ref edit");
    write(&s.skills_dir().join("w").join("references").join("extra.md"), "mine only");
    assert_eq!(s.reset_skill_to_bundled("w").unwrap(), ResetOutcome::Clean);
    assert_eq!(store_md(&s, "w"), skill_text("w", "v2"));
    assert_eq!(read(&s.skills_dir().join("w").join("references").join("r.md")), "ref v2");
    assert!(!s.skills_dir().join("w").join("references").join("extra.md").exists(), "the whole directory is discarded");
    let r = s.list_skills().into_iter().find(|r| r["name"] == "w").unwrap();
    assert_eq!((&r["customized"], &r["updateAvailable"]), (&json!(false), &json!(false)), "every tracked file's base moved with it");
    assert_eq!(s.skill_provenance("w"), Some(Provenance::Human));
    assert_eq!(s.reset_skill_to_bundled("not-bundled").unwrap(), ResetOutcome::NotBundled);
    assert_eq!(s.reset_skill_to_bundled("../w").unwrap(), ResetOutcome::NotBundled);
}

#[test]
fn a_reset_with_a_failing_stamp_still_restores_the_content() {
    let (_t, s) = shipped_update();
    write(&s.skills_dir().join("w").join("SKILL.md"), "my edit");
    let _blocker = break_stamps(&s);
    assert_eq!(s.reset_skill_to_bundled("w").unwrap(), ResetOutcome::StampFailed);
    assert_eq!(store_md(&s, "w"), skill_text("w", "v2"));
}

#[test]
fn publishing_writes_the_store_text_over_the_asset_only_and_makes_it_the_base() {
    let (_t, s) = shipped_update();
    let edited = skill_text("w", "my published edit");
    write(&s.skills_dir().join("w").join("SKILL.md"), &edited);
    assert_eq!(s.publish_skill_to_bundled("w").unwrap(), PublishOutcome::Published);
    assert_eq!(read(&s.assets_dir().join("w").join("SKILL.md")), edited);
    assert_eq!(read(&s.base_file("w")), edited);
    assert_eq!(read(&s.assets_dir().join("w").join("references").join("r.md")), "ref v2", "only SKILL.md is published");
    s.write_skill("user-only", "x", None).unwrap();
    assert_eq!(s.publish_skill_to_bundled("user-only").unwrap(), PublishOutcome::NotBundled);
    assert!(!s.assets_dir().join("user-only").exists(), "a user skill never mints an asset directory");
    assert_eq!(s.publish_skill_to_bundled("../w").unwrap(), PublishOutcome::NotBundled);
}
