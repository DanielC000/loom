use std::fs;

use serde_json::json;

use super::*;
use crate::fs_guard::{fake_reparse, is_link_path};
use crate::inject::testing::*;
use crate::testing::{link_dir, link_file, read, reparse_file, skill_text, unlink_dir, write};
use crate::Provenance;

/// `a` placed by `s1` and then hand-edited, so the next call of any session releases it as modified.
fn released_a(f: &Fx) {
    f.skill("a", "v1").file("a", "references/r.md", "ref");
    f.call("s1").ok();
    write(&f.placed("a").join("SKILL.md"), "EDIT 1");
    f.call("s1").ok();
    assert_eq!(f.sidecar()["__released"]["a"]["reason"], "modified");
}

fn current_fp(f: &Fx) -> String {
    f.injector.released_skill_diff_summary(&f.cwd, "a").unwrap().current_fingerprint.unwrap()
}

#[test]
fn nothing_is_released_in_a_fresh_directory_or_one_whose_dot_claude_escapes() {
    let f = fx();
    assert!(f.injector.released_skills_at(&f.cwd).is_empty());
    f.skill("a", "a");
    f.call("s1").ok();
    assert!(f.injector.released_skills_at(&f.cwd).is_empty());
    assert!(f.injector.released_skill_diff_summary(&f.cwd, "a").is_none(), "a is not released");
    assert!(f.injector.released_skill_diff_summary(&f.cwd, "../x").is_none());
}

#[test]
fn the_list_names_each_released_copy_by_name_with_one_batched_tracked_check() {
    let f = fx();
    f.git_dir();
    f.skill("a", "a").skill("b", "b");
    f.call("s1").ok();
    write(&f.placed("a").join("SKILL.md"), "E");
    write(&f.placed("b").join("SKILL.md"), "E");
    f.call("s1").ok();
    f.tracked.answer(".claude/skills", Some(vec![".claude/skills/a/SKILL.md".to_owned()]));
    let rows = f.injector.released_skills_at(&f.cwd);
    assert_eq!(
        rows.iter().map(|r| (r.name.as_str(), r.reason, r.tracked)).collect::<Vec<_>>(),
        [("a", ReleaseReason::Modified, Tracked::Tracked), ("b", ReleaseReason::Modified, Tracked::Untracked)]
    );
    assert_eq!(f.tracked.call_count(), 1, "one listing for every name");
    f.tracked.answer(".claude/skills", None);
    assert!(
        f.injector.released_skills_at(&f.cwd).iter().all(|r| r.tracked == Tracked::Unknown),
        "a failed check is unknown, never untracked"
    );
}

#[test]
fn a_diff_summary_lists_every_file_either_side_has_and_which_differ() {
    let f = fx();
    released_a(&f);
    write(&f.placed("a").join("notes.md"), "mine");
    let d = f.injector.released_skill_diff_summary(&f.cwd, "a").unwrap();
    assert_eq!(d.reason, ReleaseReason::Modified);
    assert_eq!(d.current_fingerprint.as_deref(), Some(f.fingerprint("a").as_str()));
    assert_eq!(d.tracked, Tracked::Untracked);
    let files: Vec<(&str, bool)> = d.files.iter().map(|x| (x.path.as_str(), x.differs)).collect();
    assert_eq!(files, [("SKILL.md", true), ("notes.md", true), ("references/r.md", false)]);
}

#[test]
fn a_diff_file_is_served_only_for_a_path_in_the_live_file_set() {
    let f = fx();
    released_a(&f);
    let one = f.injector.released_skill_diff_file(&f.cwd, "a", "SKILL.md").unwrap();
    assert_eq!(one.on_disk.as_deref(), Some("EDIT 1"));
    assert_eq!(one.store.as_deref(), Some(skill_text("a", "v1").as_str()));
    for bad in ["../SKILL.md", "/etc/passwd", "references/../SKILL.md", "SKILL.MD", "missing.md", "", "references"] {
        assert!(f.injector.released_skill_diff_file(&f.cwd, "a", bad).is_none(), "{bad:?}");
    }
    assert!(f.injector.released_skill_diff_file(&f.cwd, "b", "SKILL.md").is_none());
}

#[test]
fn a_file_symlink_in_the_copy_is_never_followed_by_a_diff_read() {
    let f = fx();
    released_a(&f);
    let secret = f.tmp.path().join("secret.txt");
    write(&secret, &skill_text("a", "v1"));
    let leaf = f.placed("a").join("SKILL.md");
    fs::remove_file(&leaf).unwrap();
    if !link_file(&secret, &leaf) {
        return;
    }
    let one = f.injector.released_skill_diff_file(&f.cwd, "a", "SKILL.md").unwrap();
    assert_eq!((one.on_disk, one.store), (None, Some(skill_text("a", "v1"))));
    let d = f.injector.released_skill_diff_summary(&f.cwd, "a").unwrap();
    assert_eq!(d.files.iter().map(|x| (x.path.as_str(), x.differs)).collect::<Vec<_>>(), [("SKILL.md", true), ("references/r.md", false)]);
}

#[test]
fn a_directory_link_inside_the_copy_is_never_followed_by_a_diff_read() {
    let f = fx();
    released_a(&f);
    let outside = f.tmp.path().join("outside");
    write(&outside.join("r.md"), "ref");
    let refs = f.placed("a").join("references");
    fs::remove_dir_all(&refs).unwrap();
    if !link_dir(&outside, &refs) {
        return;
    }
    let one = f.injector.released_skill_diff_file(&f.cwd, "a", "references/r.md").unwrap();
    assert_eq!((one.on_disk, one.store), (None, Some("ref".to_owned())));
    let d = f.injector.released_skill_diff_summary(&f.cwd, "a").unwrap();
    assert!(
        d.files.iter().any(|x| x.path == "references/r.md" && x.differs),
        "a linked file reads as missing, never as the store's own text: {:?}",
        d.files
    );
    unlink_dir(&refs);
}

#[test]
fn a_link_in_the_store_copy_is_never_followed_by_either_side_of_a_diff_read() {
    let f = fx();
    released_a(&f);
    let secret = f.tmp.path().join("secret.txt");
    write(&secret, "EDIT 1");
    let store_file = f.store.skills_dir().join("a").join("SKILL.md");
    fs::remove_file(&store_file).unwrap();
    if !link_file(&secret, &store_file) {
        return;
    }
    let one = f.injector.released_skill_diff_file(&f.cwd, "a", "SKILL.md").unwrap();
    assert_eq!((one.on_disk, one.store), (Some("EDIT 1".to_owned()), None), "the store side served the file the link points at");
    let d = f.injector.released_skill_diff_summary(&f.cwd, "a").unwrap();
    assert!(
        d.files.iter().any(|x| x.path == "SKILL.md" && x.differs),
        "a linked store file reads as missing, never as equal: {:?}",
        d.files
    );
}

#[test]
fn each_side_of_a_diff_read_follows_the_rule_of_its_own_root() {
    let f = fx();
    released_a(&f);
    let (store_file, copy_file) = (f.store.skills_dir().join("a").join("SKILL.md"), f.placed("a").join("references").join("r.md"));
    let (_store_marked, _copy_marked) = (fake_reparse::mark(&store_file), fake_reparse::mark(&copy_file));
    let store_side = f.injector.released_skill_diff_file(&f.cwd, "a", "SKILL.md").unwrap();
    assert_eq!((store_side.on_disk, store_side.store), (Some("EDIT 1".to_owned()), None), "the store refuses any reparse point");
    let copy_side = f.injector.released_skill_diff_file(&f.cwd, "a", "references/r.md").unwrap();
    assert_eq!(
        (copy_side.on_disk, copy_side.store),
        (Some("ref".to_owned()), Some("ref".to_owned())),
        "the project's copy refuses only a symlink or junction"
    );
}

#[test]
fn a_copy_holding_a_non_surrogate_reparse_entry_has_no_fingerprint_and_refuses_a_readopt_until_it_is_gone() {
    let f = fx();
    released_a(&f);
    let fp = current_fp(&f);
    let Some(entry) = reparse_file(&f.placed("a").join("cloud.md")) else { return };
    let d = f.injector.released_skill_diff_summary(&f.cwd, "a").unwrap();
    assert_eq!(d.current_fingerprint, None, "a copy with a file the walk skips cannot be told unchanged");
    let listed: Vec<&str> = d.files.iter().map(|x| x.path.as_str()).collect();
    assert_eq!(listed, ["SKILL.md", "references/r.md"], "the listing skips it, as the reference does");
    let refusal = f.injector.readopt_released_skill(&f.cwd, "a", &fp, false).unwrap_err();
    assert_eq!(refusal.code, ReAdoptCode::FingerprintMismatch);
    assert_eq!(read(&f.placed("a").join("SKILL.md")), "EDIT 1", "a refusal writes nothing");
    entry.remove();
    f.injector.readopt_released_skill(&f.cwd, "a", &fp, false).unwrap();
    assert_eq!(read(&f.placed("a").join("SKILL.md")), skill_text("a", "v1"), "the unchanged copy is readopted");
}

#[test]
fn a_readopt_of_a_copy_whose_child_directory_is_a_link_removes_the_link_and_never_its_target() {
    let f = fx();
    released_a(&f);
    let outside = f.tmp.path().join("outside");
    write(&outside.join("keep.txt"), "precious");
    write(&outside.join("r.md"), "outside");
    let refs = f.placed("a").join("references");
    fs::remove_dir_all(&refs).unwrap();
    if !link_dir(&outside, &refs) {
        return;
    }
    let fp = current_fp(&f);
    f.injector.readopt_released_skill(&f.cwd, "a", &fp, false).unwrap();
    assert_eq!(read(&outside.join("keep.txt")), "precious", "the readopt deleted through the link");
    assert_eq!(read(&outside.join("r.md")), "outside");
    assert!(!is_link_path(&refs), "the link was left in the copy");
    assert_eq!(read(&refs.join("r.md")), "ref", "the copy now holds the store's own directory");
}

#[test]
fn a_readopt_overwrites_with_the_store_copy_clears_the_release_and_marks_it_for_the_next_session() {
    let f = fx();
    released_a(&f);
    f.skill("a", "v2");
    let fp = current_fp(&f);
    f.injector.readopt_released_skill(&f.cwd, "a", &fp, false).unwrap();
    assert_eq!(read(&f.placed("a").join("SKILL.md")), skill_text("a", "v2"));
    let side = f.sidecar();
    assert!(side.get("__released").is_none());
    assert_eq!(side["__lastPlaced"]["a"], json!([f.fingerprint("a")]));
    assert!(side["__readopted"]["a"]["firstSeenAt"].as_u64().unwrap() >= T0);

    let out = f.call("s9").ok();
    assert_eq!(out.claimed_names, ["a"], "the next live session becomes its owner");
    assert_eq!(f.manifest()["s9"], json!(["a"]));
    assert!(f.sidecar().get("__readopted").is_none(), "the bridge resolves once a session claims it");
}

#[test]
fn a_readopted_copy_hand_edited_again_before_any_session_claims_it_is_never_overwritten_unseen() {
    let f = fx();
    released_a(&f);
    let fp = current_fp(&f);
    f.injector.readopt_released_skill(&f.cwd, "a", &fp, false).unwrap();
    write(&f.placed("a").join("SKILL.md"), "EDIT 2");
    f.skill("a", "v3");
    let out = f.call("s9").ok();
    assert_eq!(
        read(&f.placed("a").join("SKILL.md")),
        "EDIT 2",
        "decision 8b38b920: a readopted name goes through the same fingerprint gate"
    );
    assert!(out.claimed_names.is_empty());
    let side = f.sidecar();
    assert_eq!(side["__released"]["a"]["reason"], "modified");
    assert!(side.get("__readopted").is_none(), "its stale bridge is dropped");
    f.call("s10").ok();
    assert_eq!(read(&f.placed("a").join("SKILL.md")), "EDIT 2", "and it is the repo's own again afterwards");
}

#[test]
fn a_readopt_refuses_a_name_that_is_not_released_an_invalid_name_and_a_stale_fingerprint() {
    let f = fx();
    released_a(&f);
    let refusal = |r: ReAdoptResult| r.unwrap_err();
    let r = refusal(f.injector.readopt_released_skill(&f.cwd, "b", "x", false));
    assert_eq!(
        (r.code, r.message.as_str()),
        (ReAdoptCode::NotReleased, "'b' is not currently released from Loom management at this project")
    );
    let r = refusal(f.injector.readopt_released_skill(&f.cwd, "../a", "x", false));
    assert_eq!((r.code, r.message.as_str()), (ReAdoptCode::NotReleased, "invalid skill name"));

    let fp = current_fp(&f);
    write(&f.placed("a").join("SKILL.md"), "EDIT AFTER THE DIFF");
    let r = refusal(f.injector.readopt_released_skill(&f.cwd, "a", &fp, false));
    assert_eq!(r.code, ReAdoptCode::FingerprintMismatch);
    assert_eq!(read(&f.placed("a").join("SKILL.md")), "EDIT AFTER THE DIFF", "a refusal writes nothing");
    assert!(f.sidecar()["__released"]["a"].is_object());
}

#[test]
fn a_readopt_refuses_a_copy_with_a_tracked_file_and_one_whose_tracked_state_cannot_be_verified() {
    let f = fx();
    f.git_dir();
    released_a(&f);
    let fp = current_fp(&f);
    f.tracked.answer(".claude/skills/a", Some(vec![".claude/skills/a/SKILL.md".to_owned()]));
    assert_eq!(f.injector.readopt_released_skill(&f.cwd, "a", &fp, false).unwrap_err().code, ReAdoptCode::Tracked);
    f.tracked.answer(".claude/skills/a", None);
    let r = f.injector.readopt_released_skill(&f.cwd, "a", &fp, false).unwrap_err();
    assert_eq!(r.code, ReAdoptCode::TrackUnknown);
    assert!(r.message.contains("could not verify"), "never reported as a confirmed tracked copy: {}", r.message);
    assert_eq!(read(&f.placed("a").join("SKILL.md")), "EDIT 1");
}

#[test]
fn the_fail_closed_default_refuses_every_readopt_inside_a_repository() {
    let f = fx_fail_closed();
    f.git_dir();
    released_a(&f);
    let fp = current_fp(&f);
    assert_eq!(f.injector.readopt_released_skill(&f.cwd, "a", &fp, false).unwrap_err().code, ReAdoptCode::TrackUnknown);
}

#[test]
fn a_readopt_of_a_skill_gone_from_the_store_is_refused() {
    let f = fx();
    released_a(&f);
    let fp = current_fp(&f);
    fs::remove_dir_all(f.store.skills_dir().join("a")).unwrap();
    let r = f.injector.readopt_released_skill(&f.cwd, "a", &fp, false).unwrap_err();
    assert_eq!((r.code, r.message.as_str()), (ReAdoptCode::CopyFailed, "'a' no longer exists in the skill store"));
}

#[test]
fn a_readopt_applies_the_same_placement_transforms_a_live_session_would() {
    let f = fx();
    f.bundled("loom-pickup", "p");
    f.call("s1").ok();
    write(&f.placed("loom-pickup").join("SKILL.md"), "EDIT");
    f.call("s1").ok();
    let fp = f.injector.released_skill_diff_summary(&f.cwd, "loom-pickup").unwrap().current_fingerprint.unwrap();
    f.injector.readopt_released_skill(&f.cwd, "loom-pickup", &fp, true).unwrap();
    assert_eq!(read(&f.placed("loom-pickup").join("SKILL.md")), format!("{}\nFRAGMENT\n", skill_text("loom-pickup", "p")));

    let g = fx();
    g.skill("x", "x").stamp("x", Provenance::Agent);
    g.call("s1").ok();
    write(&g.placed("x").join("SKILL.md"), "EDIT");
    g.call("s1").ok();
    write(&g.store.skills_dir().join("x").join("SKILL.md"), "---\nname: x\nhooks: y\n---\nb\n");
    let fp = g.injector.released_skill_diff_summary(&g.cwd, "x").unwrap().current_fingerprint.unwrap();
    g.injector.readopt_released_skill(&g.cwd, "x", &fp, false).unwrap();
    assert_eq!(read(&g.placed("x").join("SKILL.md")), "---\nname: x\n---\nb\n", "an agent-stamped skill is stripped on readopt too");
}

#[test]
fn a_released_skill_dir_that_is_a_link_out_of_the_working_directory_is_neither_read_nor_written() {
    let f = fx();
    released_a(&f);
    let outside = f.tmp.path().join("outside");
    write(&outside.join("SKILL.md"), "OUTSIDE");
    fs::remove_dir_all(f.placed("a")).unwrap();
    if !link_dir(&outside, &f.placed("a")) {
        return;
    }
    assert!(f.injector.released_skill_diff_summary(&f.cwd, "a").is_none());
    assert!(f.injector.released_skill_diff_file(&f.cwd, "a", "SKILL.md").is_none());
    let r = f.injector.readopt_released_skill(&f.cwd, "a", "x", false).unwrap_err();
    assert_eq!(r.code, ReAdoptCode::CopyFailed);
    assert!(r.message.contains("escaping its working directory"));
    assert_eq!(read(&outside.join("SKILL.md")), "OUTSIDE");
    unlink_dir(&f.placed("a"));
}

#[test]
fn a_dot_claude_that_escapes_the_working_directory_reads_as_nothing_released_and_refuses_a_readopt() {
    let f = fx();
    let outside = f.tmp.path().join("outside");
    write(&outside.join("skills").join(".loom-skills-fingerprints.json"), r#"{"__released":{"a":{"reason":"modified","firstSeenAt":1}}}"#);
    if !link_dir(&outside, &f.cwd.join(".claude")) {
        return;
    }
    assert!(f.injector.released_skills_at(&f.cwd).is_empty());
    assert!(f.injector.released_skill_diff_summary(&f.cwd, "a").is_none());
    let r = f.injector.readopt_released_skill(&f.cwd, "a", "x", false).unwrap_err();
    assert_eq!(r.code, ReAdoptCode::CopyFailed);
    assert!(r.message.starts_with("this project's skills directory could not be safely resolved"));
    unlink_dir(&f.cwd.join(".claude"));
}

fn parks(f: &Fx, call: impl FnOnce(Injector, std::path::PathBuf) + Send + 'static) {
    let (inj, cwd) = (f.injector.clone(), f.cwd.clone());
    assert!(!finishes_while_store_locked(&f.store, move || call(inj, cwd)), "the call must wait for the store lock");
}

#[test]
fn every_released_entry_point_waits_while_a_rest_write_holds_the_store_lock() {
    let f = fx();
    released_a(&f);
    parks(&f, |i, cwd| {
        i.released_skills_at(&cwd);
    });
    parks(&f, |i, cwd| {
        i.released_skill_diff_summary(&cwd, "a");
    });
    parks(&f, |i, cwd| {
        i.released_skill_diff_file(&cwd, "a", "SKILL.md");
    });
    let fp = current_fp(&f);
    parks(&f, move |i, cwd| {
        i.readopt_released_skill(&cwd, "a", &fp, false).unwrap();
    });
    assert_eq!(read(&f.placed("a").join("SKILL.md")), skill_text("a", "v1"), "and it ran once the lock was released");
}

#[test]
fn a_readopt_bounds_only_the_readopted_records_never_the_released_ones() {
    let f = fx();
    released_a(&f);
    f.edit_sidecar(|s| {
        let filler: serde_json::Map<String, serde_json::Value> =
            (0..=200).map(|i| (format!("r{i:03}"), json!({"reason": "modified", "firstSeenAt": 1_700_000_000_000u64 + i}))).collect();
        s["__released"].as_object_mut().unwrap().extend(filler);
    });
    let fp = current_fp(&f);
    f.injector.readopt_released_skill(&f.cwd, "a", &fp, false).unwrap();
    assert_eq!(f.sidecar()["__released"].as_object().unwrap().len(), 201, "the 201 other released records are all kept");
}
