//! The skill store's writers assert the boot's pin (card 7619ce82): while the home path leads to another home a skill write, a delete and the seed touch
//! neither home, and once it leads home again they work, so a refusal is the pin's and not a broken store. The store is the one the boot wired.
#![allow(clippy::disallowed_methods, reason = "a test on its own thread; the writers' assertions are blocking fs checks")]

use loom_skills::fs_guard::GuardError;
use loom_skills::SkillStore;

use super::*;

const OTHER: &str = "the other home's skill";

fn skill(name: &str, body: &str) -> String {
    format!("---\nname: {name}\ndescription: {name} skill\n---\n\n{body}\n")
}

/// Every file and directory under `dir`, relative, sorted, with the text of each file.
fn tree(dir: &Path) -> Vec<(String, String)> {
    fn walk(dir: &Path, prefix: &str, out: &mut Vec<(String, String)>) {
        let Ok(read) = std::fs::read_dir(dir) else { return };
        for entry in read.flatten() {
            let name = format!("{prefix}{}", entry.file_name().to_string_lossy());
            let text = std::fs::read_to_string(entry.path()).unwrap_or_default();
            out.push((name.clone(), text));
            walk(&entry.path(), &format!("{name}/"), out);
        }
    }
    let mut out = Vec::new();
    walk(dir, "", &mut out);
    out.sort();
    out
}

fn assert_runtime_text(refused: &GuardError) {
    let text = refused.to_string();
    assert!(matches!(refused, GuardError::Home(_)), "not the home guard's refusal: {text}");
    assert!(text.starts_with("[run] REFUSING to write under LOOM_HOME"), "not worded for a running daemon: {text}");
    assert!(text.ends_with("(before: the skill store)"), "no stage named: {text}");
    assert!(!text.contains("[boot]"), "the boot's wording: {text}");
}

fn refusal<T: std::fmt::Debug>(result: Result<T, GuardError>, what: &str) -> GuardError {
    result.err().unwrap_or_else(|| unreachable!("{what} while the home led elsewhere was accepted"))
}

/// A full boot over bundled skill `b`, with the store the boot wired and the directory the bundled skills are read from.
async fn booted_with_assets(scene: &Scene, progress: &BootProgress) -> (Prepared, PathBuf) {
    let assets = scene.scratch.0.join("assets");
    std::fs::create_dir_all(assets.join("b")).unwrap();
    std::fs::write(assets.join("b").join("SKILL.md"), skill("b", "v1")).unwrap();
    let mut env = scene.env.clone();
    env.asset_skills = Some(assets.clone());
    let prepared = prepare_at_stages(&env, progress, || {}, |_, _| {})
        .await
        .unwrap_or_else(|error| unreachable!("a plain linked home was refused: {error:#}"));
    (prepared, assets)
}

/// One whole store call, as a route or the boot runs it: on a blocking thread, under the store's lock.
fn call<T: Send + 'static>(store: &SkillStore, job: impl FnOnce(&SkillStore) -> T + Send + 'static) -> T {
    let store = store.clone();
    std::thread::spawn(move || store.lock().run(|| job(&store))).join().unwrap_or_else(|_| unreachable!("the store call panicked"))
}

async fn away_and_back_refused(shape: Shape, name: &str) {
    let Some(scene) = shape.scene(name) else { return };
    let progress = BootProgress::default();
    let (prepared, assets) = booted_with_assets(&scene, &progress).await;
    let store = prepared.skills.clone();
    assert!(
        scene.claimed.join("skills").join("b").join("SKILL.md").exists(),
        "premise: the boot seeded the bundled skill into the claimed home"
    );
    assert!(call(&store, |s| s.write_skill("mine", &skill("mine", "claimed"), None)).unwrap());
    let other = scene.t2_home.join("skills").join("mine").join("SKILL.md");
    std::fs::create_dir_all(other.parent().unwrap()).unwrap();
    std::fs::write(&other, OTHER).unwrap();
    std::fs::create_dir_all(assets.join("c")).unwrap();
    std::fs::write(assets.join("c").join("SKILL.md"), skill("c", "v1")).unwrap();
    let (claimed_before, other_before) = (tree(&scene.claimed), tree(&scene.t2_home));

    let moves = shape.moves(&scene);
    assert!(
        (moves.away)() && std::fs::metadata(scene.x.join(".loom").join(REACH)).is_ok(),
        "the home path does not lead away: this test proved nothing"
    );
    let led_to = scene.env.home.join("skills").join("mine").join("SKILL.md");
    assert_eq!(std::fs::read_to_string(&led_to).unwrap(), OTHER, "premise: the home path leads to the other home's skill");
    let led_to_before = tree(&scene.env.home);
    assert_runtime_text(&refusal(call(&store, |s| s.write_skill("mine", &skill("mine", "swapped"), None)), "a skill write"));
    assert_runtime_text(&refusal(call(&store, |s| s.delete_skill("mine")), "a skill delete"));
    assert_runtime_text(&refusal(call(&store, |s| s.seed_global_skills()), "the seed"));
    assert_eq!(tree(&scene.env.home), led_to_before, "a refused writer touched the home the path led to");
    assert_eq!(std::fs::read_to_string(&led_to).unwrap(), OTHER);
    assert!(progress.home_refused(), "a swap found at runtime must stop the shutdown marker");

    assert!(
        (moves.back)() && std::fs::metadata(scene.x.join(".loom").join(REACH)).is_err(),
        "the home path did not come back: this test proved nothing"
    );
    assert_eq!(tree(&scene.claimed), claimed_before, "a refusal changed the claimed home");
    assert!(
        call(&store, |s| s.write_skill("mine", &skill("mine", "back"), None)).unwrap(),
        "control: a write after the home came back was refused"
    );
    assert!(
        std::fs::read_to_string(scene.claimed.join("skills/mine/SKILL.md")).unwrap().contains("back"),
        "control: the write missed the claimed home"
    );
    assert_eq!(call(&store, |s| s.seed_global_skills()).unwrap(), ["c"], "control: the seed after the home came back did not seed");
    assert!(call(&store, |s| s.delete_skill("mine")).unwrap());
    assert_eq!(tree(&scene.t2_home), other_before, "a writer after the home came back touched the other home");
    prepared.store.close().await;
}

#[tokio::test]
async fn a_skill_write_a_delete_and_the_seed_while_the_home_led_elsewhere_touch_neither_home_and_work_once_it_is_back() {
    away_and_back_refused(Shape::Link, "sg-link").await;
}

#[cfg(unix)]
#[tokio::test]
async fn a_skill_write_a_delete_and_the_seed_while_the_directories_were_renamed_touch_neither_home_and_work_once_they_are_back() {
    away_and_back_refused(Shape::Rename, "sg-rename").await;
}

/// The store's close released the pin: a write after it is refused as released and does not mark the home refused.
#[tokio::test]
async fn a_skill_write_after_the_store_closed_is_refused_as_a_released_pin_and_does_not_mark_the_home_refused() {
    let Some(scene) = scene("sg-closed") else { return };
    let progress = BootProgress::default();
    let (prepared, _assets) = booted_with_assets(&scene, &progress).await;
    let store = prepared.skills.clone();
    prepared.store.close().await;
    let before = tree(&scene.claimed);
    assert_runtime_text(&refusal(call(&store, |s| s.write_skill("late", &skill("late", "x"), None)), "a skill write after the close"));
    assert_eq!(tree(&scene.claimed), before, "a write after the close landed");
    assert!(!progress.home_refused(), "a write after the close marked the home refused");
}

/// A store the boot wired has its writes under the pin: an unswapped home passes, so the control write lands in the claimed home.
#[tokio::test]
async fn a_skill_write_in_the_booted_home_lands_there() {
    let Some(scene) = scene("sg-ok") else { return };
    let progress = BootProgress::default();
    let (prepared, _assets) = booted_with_assets(&scene, &progress).await;
    assert!(call(&prepared.skills, |s| s.write_skill("mine", &skill("mine", "here"), None)).unwrap());
    assert!(scene.claimed.join("skills/mine/SKILL.md").exists());
    assert!(!progress.home_refused());
    prepared.store.close().await;
}
