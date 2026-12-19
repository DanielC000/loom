//! The skill store's home root asserts the boot's home pin before every write, delete and rename under it (card 7619ce82), and the store's lock holds a share
//! of the home claim for each call.

use std::fs;
use std::path::Path;
use std::sync::atomic::Ordering;
use std::sync::mpsc;

use crate::fs_guard::{
    append_text, copy_tree, create_dir, create_new_dir, guarded, remove_tree, rename, write_atomic, write_atomic_unique, GuardError,
};
use crate::paths::SKILLS;
use crate::testing::{bundle, guarded_fixture, read, skill_text, write, SwitchHome, MOVED};

/// Every file and directory under `dir`, relative, sorted.
fn entries(dir: &Path) -> Vec<String> {
    fn walk(dir: &Path, prefix: &str, out: &mut Vec<String>) {
        let Ok(read) = fs::read_dir(dir) else { return };
        for entry in read.flatten() {
            let name = format!("{prefix}{}", entry.file_name().to_string_lossy());
            out.push(name.clone());
            walk(&entry.path(), &format!("{name}/"), out);
        }
    }
    let mut out = Vec::new();
    walk(dir, "", &mut out);
    out.sort();
    out
}

fn is_home_refusal<T: std::fmt::Debug>(result: &Result<T, GuardError>) -> bool {
    matches!(result, Err(GuardError::Home(refused)) if refused.to_string() == MOVED)
}

/// Each fs_guard operation on the home root, refused while the home is shut and done once it is open again.
#[test]
fn each_fs_guard_operation_under_the_home_root_asserts_the_pin_first() {
    let home = SwitchHome::arc();
    let (_tmp, store) = guarded_fixture(&home);
    let root = store.home();
    write(&root.join("src/a.md"), "a");
    write(&root.join("old/x.md"), "x");
    let external = root.join("outside-src");
    write(&external.join("f.md"), "f");
    let before = entries(root);

    home.shut();
    let refused = [
        ("write_atomic", is_home_refusal(&write_atomic(root, &[SKILLS, "n", "SKILL.md"], b"n"))),
        ("write_atomic_unique", is_home_refusal(&write_atomic_unique(root, &[SKILLS, "n", "SKILL.md"], b"n"))),
        ("append_text", is_home_refusal(&append_text(root, &["log.txt"], "line"))),
        ("remove_tree", is_home_refusal(&remove_tree(root, &["old"]))),
        ("create_dir", is_home_refusal(&create_dir(root, &["fresh"]))),
        ("create_new_dir", is_home_refusal(&create_new_dir(root, &["fresh-new"]))),
        ("rename", is_home_refusal(&rename(root, &["old"], &["moved"]))),
        ("copy_tree", is_home_refusal(&copy_tree(&external, root, &["copied"], true))),
    ];
    for (op, was_refused) in refused {
        assert!(was_refused, "{op} was not refused with the home guard's own refusal while the home was shut");
    }
    assert_eq!(entries(root), before, "a refused operation changed the home");
    assert!(read(&root.join("old/x.md")) == "x");

    home.reopen();
    assert!(write_atomic(root, &[SKILLS, "n", "SKILL.md"], b"n").is_ok(), "control: the same write with the home open was refused");
    assert!(write_atomic_unique(root, &[SKILLS, "u", "SKILL.md"], b"u").is_ok());
    assert!(append_text(root, &["log.txt"], "line").is_ok());
    assert!(create_dir(root, &["fresh"]).is_ok());
    assert!(create_new_dir(root, &["fresh-new"]).is_ok());
    assert!(matches!(create_new_dir(root, &["fresh-new"]), Err(GuardError::Io(e)) if e.kind() == std::io::ErrorKind::AlreadyExists));
    assert!(rename(root, &["old"], &["moved"]).is_ok());
    assert!(copy_tree(&external, root, &["copied"], true).is_ok());
    assert!(remove_tree(root, &["moved"]).is_ok());
    assert_eq!(read(&root.join("copied/f.md")), "f");
}

/// The refusal is the first statement of a guarded path: a bad component is not looked at once the home refuses.
#[test]
fn the_pin_is_asserted_before_any_component_is_looked_at() {
    let home = SwitchHome::arc();
    let (_tmp, store) = guarded_fixture(&home);
    home.shut();
    assert!(matches!(guarded(store.home(), &[".."]), Err(GuardError::Home(_))), "a bad component was named before the home was asked");
    home.reopen();
    assert!(
        matches!(guarded(store.home(), &[".."]), Err(GuardError::BadComponent(_))),
        "control: the bad component is refused with the home open"
    );
}

/// An agent write stamps its provenance before it writes the skill, and a refused stamp reads as `false`: the refusal must come first, so the caller
/// is told the home was refused and not that the stamp "could not be recorded".
#[test]
fn an_agent_write_into_a_shut_home_is_refused_as_the_home_before_its_provenance_stamp() {
    let home = SwitchHome::arc();
    let (tmp, store) = guarded_fixture(&home);
    let before = entries(tmp.path());
    home.shut();
    let refused = store.write_skill("n", &skill_text("n", "n"), Some(crate::Provenance::Agent));
    assert!(is_home_refusal(&refused), "an agent write into a shut home was not refused as the home: {refused:?}");
    assert_eq!(entries(tmp.path()), before, "a refused agent write changed the tree");
    home.reopen();
    assert!(
        store.write_skill("n", &skill_text("n", "n"), Some(crate::Provenance::Agent)).unwrap(),
        "control: the agent write with the home open was refused"
    );
}

/// The publish route writes the bundled asset, which no home root fences, so the home is asked before it reads the store's text and before that write.
#[test]
fn a_publish_into_a_shut_home_is_refused_and_the_bundled_asset_is_not_written() {
    let home = SwitchHome::arc();
    let (_tmp, store) = guarded_fixture(&home);
    bundle(&store, "w", &[("SKILL.md", &skill_text("w", "shipped"))]);
    store.seed_global_skills().unwrap();
    store.write_skill("w", &skill_text("w", "edited"), None).unwrap();
    let asset = store.assets_dir().join("w").join("SKILL.md");
    home.shut();
    let published = store.publish_skill_to_bundled("w");
    assert!(is_home_refusal(&published), "a publish into a shut home was not refused as the home: {published:?}");
    assert_eq!(read(&asset), skill_text("w", "shipped"), "a refused publish wrote the bundled asset");
    home.reopen();
    assert!(
        matches!(store.publish_skill_to_bundled("w"), Ok(crate::PublishOutcome::Published)),
        "control: the publish with the home open was refused"
    );
    assert_eq!(read(&asset), skill_text("w", "edited"));
}

/// The writes the callers make, through the store's own methods: all refused, none done.
#[test]
fn every_store_write_is_refused_while_the_home_is_shut_and_changes_nothing() {
    let home = SwitchHome::arc();
    let (tmp, store) = guarded_fixture(&home);
    bundle(&store, "b", &[("SKILL.md", &skill_text("b", "v1")), ("references/r.md", "r")]);
    store.seed_global_skills().unwrap();
    write(&store.skills_dir().join("mine/SKILL.md"), &skill_text("mine", "m"));
    let before = entries(tmp.path());
    let before_text = read(&store.skills_dir().join("mine/SKILL.md"));

    home.shut();
    assert!(is_home_refusal(&store.write_skill("mine", &skill_text("mine", "changed"), None)));
    assert!(is_home_refusal(&store.write_skill("fresh", &skill_text("fresh", "f"), Some(crate::Provenance::Human))));
    assert!(is_home_refusal(&store.make_skill_dir("hollow")));
    assert!(is_home_refusal(&store.delete_skill("mine")));
    assert!(is_home_refusal(&store.reset_skill_to_bundled("b")));
    bundle(&store, "c", &[("SKILL.md", &skill_text("c", "v1"))]);
    let after_bundle = entries(tmp.path());
    assert!(is_home_refusal(&store.seed_global_skills()), "the boot's seed wrote a new bundled skill into a shut home");
    assert!(is_home_refusal(&store.seed_base_snapshots()), "the base snapshot seed wrote into a shut home");
    assert_eq!(entries(tmp.path()), after_bundle, "a refused store write changed the tree");
    assert_ne!(before, after_bundle, "premise: the bundled skill was shipped, so the tree differs from before");
    assert_eq!(read(&store.skills_dir().join("mine/SKILL.md")), before_text);
    assert!(!store.base_dir().join("c.md").exists() && !store.skills_dir().join("c").exists());

    home.reopen();
    assert!(store.write_skill("mine", &skill_text("mine", "changed"), None).is_ok(), "control: the write with the home open was refused");
    assert_eq!(store.seed_global_skills().unwrap(), ["c"], "control: the seed with the home open did not seed");
    assert!(store.skills_dir().join("c/SKILL.md").exists() && store.base_dir().join("c.md").exists());
    assert!(store.delete_skill("mine").unwrap());
}

/// The seed's swallowed writes (backfill, retire, stamp) are refused too: nothing lands in a shut home even when the seed itself returns `Ok`.
#[test]
fn a_seed_that_only_backfills_writes_nothing_into_a_shut_home() {
    let home = SwitchHome::arc();
    let (tmp, store) = guarded_fixture(&home);
    bundle(&store, "b", &[("SKILL.md", &skill_text("b", "v1"))]);
    store.seed_global_skills().unwrap();
    bundle(&store, "b", &[("SKILL.md", &skill_text("b", "v1")), ("references/new.md", "new")]);
    let before = entries(tmp.path());
    home.shut();
    let _ = store.seed_global_skills();
    assert_eq!(entries(tmp.path()), before, "a backfill landed in a shut home");
    home.reopen();
    store.seed_global_skills().unwrap();
    assert!(store.skills_dir().join("b/references/new.md").exists(), "control: the backfill with the home open did not land");
}

/// A call holds a share of the home claim from before it takes the mutex until its job returns.
#[test]
fn the_lock_holds_a_share_of_the_home_claim_for_the_whole_job() {
    let home = SwitchHome::arc();
    let (_tmp, store) = guarded_fixture(&home);
    assert_eq!(home.live(), 0);
    let inside = store.lock().run(|| home.live());
    assert_eq!(inside, 1, "the job did not hold a share of the home claim");
    assert_eq!(home.live(), 0, "the share outlived the job");
    let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| store.lock().run(|| panic!("job"))));
    assert!(panicked.is_err());
    assert_eq!(home.live(), 0, "a panicking job kept its share");
}

/// The claim comes first, then the mutex: a call waiting for the mutex already holds its share.
#[test]
fn a_call_waiting_for_the_mutex_already_holds_its_share() {
    let home = SwitchHome::arc();
    let (_tmp, store) = guarded_fixture(&home);
    let lock = store.lock();
    let (entered, entered_rx) = mpsc::channel();
    let (release, release_rx) = mpsc::channel::<()>();
    let first = {
        let lock = lock.clone();
        std::thread::spawn(move || {
            lock.run(|| {
                entered.send(()).unwrap();
                release_rx.recv().unwrap();
            })
        })
    };
    entered_rx.recv().unwrap();
    let second = {
        let lock = lock.clone();
        std::thread::spawn(move || lock.run(|| ()))
    };
    while lock.waiting() == 0 {
        std::thread::yield_now();
    }
    assert_eq!(home.live(), 2, "the call parked on the mutex did not hold its share yet");
    release.send(()).unwrap();
    first.join().unwrap();
    second.join().unwrap();
    assert_eq!(home.live(), 0);
}

/// The pin was released (the store closed): no share is handed out and every write is refused by the guard, not skipped.
#[test]
fn a_released_pin_hands_out_no_share_and_refuses_every_write() {
    let home = SwitchHome::arc();
    let (tmp, store) = guarded_fixture(&home);
    home.released.store(true, Ordering::SeqCst);
    let before = entries(tmp.path());
    let ran = store.lock().run(|| (home.live(), store.write_skill("n", &skill_text("n", "n"), None)));
    assert_eq!(ran.0, 0, "a share was handed out for a released pin");
    assert!(is_home_refusal(&ran.1), "a write after the release was not refused: {:?}", ran.1);
    assert_eq!(entries(tmp.path()), before);
}

/// A store nothing guards (a reader, a test) still writes and runs its lock.
#[test]
fn a_store_built_without_a_home_guard_writes_and_runs_its_lock() {
    let (_tmp, store) = crate::testing::fixture();
    assert!(store.write_skill("n", &skill_text("n", "n"), None).unwrap());
    assert!(store.lock().run(|| true));
}
