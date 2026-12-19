use std::fs;
use std::path::PathBuf;

use super::*;
use crate::inject::testing::*;
use crate::testing::{guarded_fixture, link_dir, read, skill_text, unlink_dir, write, SwitchHome, Tmp};

fn dir_of(t: &Tmp) -> Dir {
    let root = t.path().join("root");
    fs::create_dir_all(root.join("skills")).unwrap();
    Dir { root: UserRoot(root), comps: vec!["skills".to_owned()] }
}

fn store_skill(t: &Tmp, name: &str, text: &str) -> PathBuf {
    let src = t.path().join("src").join(name);
    write(&src.join("SKILL.md"), text);
    src
}

#[test]
fn a_copy_replaces_the_old_skill_whole_and_leaves_no_temp_directory() {
    let t = Tmp::new();
    let d = dir_of(&t);
    write(&d.path().join("a").join("old-only"), "old");
    assert!(copy_skill_atomic(&store_skill(&t, "a", "new"), &d, "a"));
    assert_eq!(read(&d.path().join("a").join("SKILL.md")), "new");
    assert!(!d.path().join("a").join("old-only").exists(), "the old copy is retired, not merged into");
    assert!(!d.path().join("a.loom-tmp").exists());
}

#[test]
fn a_stale_temp_directory_is_cleared_and_never_merged_into_the_new_copy() {
    let t = Tmp::new();
    let d = dir_of(&t);
    write(&d.path().join("a.loom-tmp").join("leftover"), "x");
    assert!(copy_skill_atomic(&store_skill(&t, "a", "new"), &d, "a"));
    assert!(!d.path().join("a").join("leftover").exists());
}

#[test]
fn a_copy_that_cannot_land_returns_false_and_keeps_the_old_skill() {
    let t = Tmp::new();
    let d = dir_of(&t);
    write(&d.path().join("a").join("SKILL.md"), "old");
    write(&d.path().join("a.loom-tmp"), "a file where the temp directory goes");
    assert!(!copy_skill_atomic(&store_skill(&t, "a", "new"), &d, "a"));
    assert_eq!(read(&d.path().join("a").join("SKILL.md")), "old");
    assert!(!copy_skill_atomic(&t.path().join("no-such-source"), &d, "a"));
}

#[test]
fn a_link_inside_the_store_source_is_skipped_and_never_delivered() {
    let t = Tmp::new();
    let d = dir_of(&t);
    let src = store_skill(&t, "a", "x");
    let outside = t.path().join("outside");
    write(&outside.join("secret"), "s");
    if !link_dir(&outside, &src.join("hop")) {
        return;
    }
    assert!(copy_skill_atomic(&src, &d, "a"));
    assert!(!d.path().join("a").join("hop").exists());
    unlink_dir(&src.join("hop"));
}

#[test]
fn quarantine_removes_the_dir_and_when_it_cannot_moves_it_outside_the_discovery_tree() {
    let t = Tmp::new();
    let d = dir_of(&t);
    let claude = Dir { root: d.root.clone(), comps: Vec::new() };
    write(&d.path().join("evil").join("SKILL.md"), "x");
    assert!(quarantine_undeliverable_dest(&d, &claude, "evil"));
    assert!(!d.path().join("evil").exists());
    assert!(quarantine_undeliverable_dest(&d, &claude, "never-existed"), "nothing to do is success");
}

#[test]
fn quarantine_moves_an_undeliverable_dir_outside_the_discovery_tree() {
    let t = Tmp::new();
    let d = dir_of(&t);
    let claude = Dir { root: d.root.clone(), comps: Vec::new() };
    write(&d.path().join("evil").join("SKILL.md"), "hazard");
    write(&d.root.join(QUARANTINED_SKILLS_DIRNAME).join("evil").join("old"), "prior copy");
    assert!(move_aside(&d, &claude, "evil"));
    assert_eq!(read(&d.root.join(QUARANTINED_SKILLS_DIRNAME).join("evil").join("SKILL.md")), "hazard");
    assert!(!d.root.join(QUARANTINED_SKILLS_DIRNAME).join("evil").join("old").exists(), "one fixed name: a prior copy is replaced");
    assert!(!d.path().join("evil").exists());
}

#[test]
fn the_would_place_probe_matches_a_real_placement_and_leaves_no_scratch_behind() {
    let f = fx();
    f.skill("a", "a");
    f.call("s1").ok();
    let trust = Trust::load(&f.store);
    let env = f.injector.env();
    assert_eq!(would_place_fingerprint(env, &trust, "a", false), Some(f.fingerprint("a")));
    assert_eq!(would_place_fingerprint(env, &trust, "missing", false), None);
    assert_eq!(fs::read_dir(env.scratch_home.join("tmp")).map(|r| r.count()).unwrap_or(0), 0, "the throwaway copy is removed");
    write(&f.store.skills_dir().join("evil").join("SKILL.md"), "---\nname: &x e\nhooks: y\n---\n");
    assert_eq!(would_place_fingerprint(env, &Trust::load(&f.store), "evil", false), None, "an undeliverable skill has no fingerprint");
    assert_eq!(fs::read_dir(env.scratch_home.join("tmp")).map(|r| r.count()).unwrap_or(0), 0, "and the probe is removed on that path too");
}

#[test]
fn the_probe_is_never_created_in_a_directory_that_already_sits_at_its_name() {
    let t = Tmp::new();
    let scratch = t.path().join("scratch");
    write(&scratch.join("tmp").join("loom-skill-wouldplace-taken").join("planted"), "p");
    let mut names = ["taken", "fresh"].into_iter().map(str::to_owned);
    let probe = Probe::create_named(&HomeRoot::new(scratch.clone()), &mut || names.next().unwrap()).unwrap();
    assert_eq!(probe.dir, scratch.join("tmp").join("loom-skill-wouldplace-fresh"));
    assert_eq!(
        read(&scratch.join("tmp").join("loom-skill-wouldplace-taken").join("planted")),
        "p",
        "the pre-existing directory is untouched"
    );
    drop(probe);
    assert!(scratch.join("tmp").join("loom-skill-wouldplace-taken").exists(), "and is never removed by the probe's cleanup");
    assert!(!scratch.join("tmp").join("loom-skill-wouldplace-fresh").exists());
}

#[test]
fn the_probe_is_never_created_through_a_link_planted_at_its_name() {
    let t = Tmp::new();
    let scratch = t.path().join("scratch");
    let outside = t.path().join("outside");
    write(&outside.join("secret"), "s");
    fs::create_dir_all(scratch.join("tmp")).unwrap();
    if !link_dir(&outside, &scratch.join("tmp").join("loom-skill-wouldplace-taken")) {
        return;
    }
    let mut names = ["taken", "fresh"].into_iter().map(str::to_owned);
    let probe = Probe::create_named(&HomeRoot::new(scratch.clone()), &mut || names.next().unwrap()).unwrap();
    assert_eq!(probe.dir, scratch.join("tmp").join("loom-skill-wouldplace-fresh"));
    drop(probe);
    assert_eq!(read(&outside.join("secret")), "s", "nothing was written through or removed behind the link");
    assert_eq!(fs::read_dir(&outside).unwrap().count(), 1);
    unlink_dir(&scratch.join("tmp").join("loom-skill-wouldplace-taken"));
}

#[test]
fn a_probe_whose_every_candidate_name_is_taken_is_not_created() {
    let t = Tmp::new();
    let scratch = t.path().join("scratch");
    write(&scratch.join("tmp").join("loom-skill-wouldplace-same").join("planted"), "p");
    assert!(Probe::create_named(&HomeRoot::new(scratch.clone()), &mut || "same".to_owned()).is_none());
    assert_eq!(read(&scratch.join("tmp").join("loom-skill-wouldplace-same").join("planted")), "p");
}

fn guarded_env(home: &std::sync::Arc<SwitchHome>) -> (Tmp, crate::paths::SkillStore, InjectEnv) {
    let (tmp, store) = guarded_fixture(home);
    write(&store.skills_dir().join("a").join("SKILL.md"), &skill_text("a", "a"));
    let env = InjectEnv::for_home(store.clone(), tmp.path().join("wt"));
    (tmp, store, env)
}

/// Card 2902c014: the probe's scratch area is under the home, so a probe asks the boot's home pin first, makes nothing under a shut home, and
/// works again once the home is back.
#[test]
fn a_would_place_probe_away_from_the_home_makes_nothing_and_works_once_the_home_is_back() {
    let home = SwitchHome::arc();
    let (_tmp, store, env) = guarded_env(&home);
    let trust = Trust::load(&store);
    home.shut();
    assert_eq!(would_place_fingerprint(&env, &trust, "a", false), None, "a shut home still built a probe");
    assert!(!store.home().join("tmp").exists(), "a refused probe created the scratch area under the home");
    home.reopen();
    assert!(would_place_fingerprint(&env, &trust, "a", false).is_some(), "control: the same probe with the home open was refused");
    assert_eq!(fs::read_dir(env.scratch_home.join("tmp")).map(|r| r.count()).unwrap_or(0), 0, "and it leaves no probe behind");
}

/// The probe's own cleanup asks the home too: a probe dropped after the home moved removes nothing (a raw removal would delete whatever sits at
/// that path now), and the stale directory it leaves under the home it was made in is the named residual.
#[test]
fn a_probe_dropped_away_from_the_home_removes_nothing_and_leaves_its_directory() {
    let home = SwitchHome::arc();
    let (_tmp, _store, env) = guarded_env(&home);
    let probe = Probe::create(&env.scratch_home).unwrap();
    let dir = probe.dir.clone();
    write(&dir.join("marker"), "m");
    home.shut();
    drop(probe);
    assert!(dir.join("marker").exists(), "a probe dropped away from the home removed what stands at its path");
    assert_eq!(read(&dir.join("marker")), "m");
    home.reopen();
    let again = Probe::create(&env.scratch_home).unwrap();
    drop(again);
    assert!(dir.exists(), "the stale probe is the named residual: a later probe never removes it");
}

#[test]
fn a_probe_is_refused_away_from_the_home_and_made_once_it_is_back() {
    let home = SwitchHome::arc();
    let (_tmp, _store, env) = guarded_env(&home);
    home.shut();
    assert!(Probe::create(&env.scratch_home).is_none());
    home.reopen();
    assert!(Probe::create(&env.scratch_home).is_some(), "control: the same probe with the home open was refused");
}

/// The probe's area is a component of the guarded path, not part of the root: a link planted at `<home>/tmp` is refused, and nothing is created
/// or later removed behind it.
#[test]
fn a_probe_is_refused_when_a_link_sits_at_the_homes_tmp_and_nothing_lands_behind_it() {
    let home = SwitchHome::arc();
    let (tmp, store, env) = guarded_env(&home);
    let outside = tmp.path().join("outside");
    write(&outside.join("secret"), "s");
    if !link_dir(&outside, &store.home().join("tmp")) {
        return;
    }
    assert!(Probe::create(&env.scratch_home).is_none(), "a probe was made through a link at the home's tmp");
    assert_eq!(would_place_fingerprint(&env, &Trust::load(&store), "a", false), None);
    assert_eq!(fs::read_dir(&outside).unwrap().count(), 1, "something was created behind the link");
    assert_eq!(read(&outside.join("secret")), "s");
    unlink_dir(&store.home().join("tmp"));
}

#[test]
fn two_probe_names_drawn_in_a_row_differ() {
    assert_ne!(unpredictable_suffix(), unpredictable_suffix());
}

#[test]
fn a_clean_skill_file_is_never_rewritten() {
    let t = Tmp::new();
    let d = dir_of(&t);
    let trust = Trust::load(&crate::SkillStore::new(t.path().join("h"), t.path().join("a")));
    write(&d.path().join("a").join("SKILL.md"), &skill_text("a", "clean"));
    let before = fs::metadata(d.path().join("a").join("SKILL.md")).unwrap().modified().unwrap();
    assert!(apply_placement_transforms(&trust, &crate::SkillStore::new(t.path().join("h"), t.path().join("a")), &d, "a", None, false));
    assert_eq!(fs::metadata(d.path().join("a").join("SKILL.md")).unwrap().modified().unwrap(), before);
}
