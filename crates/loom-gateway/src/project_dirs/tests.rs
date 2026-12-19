use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{mpsc, Arc};

use super::*;
use crate::fixture::scratch;

const ID: &str = "0f8fad5b-d9cb-469f-a165-70867728950e";
const NO_WAIT: Duration = Duration::from_millis(1);

#[test]
fn the_worktrees_dir_is_a_sibling_of_the_home_even_with_a_trailing_separator() {
    for home in ["/h/loom", "/h/loom/"] {
        let dirs = ProjectDirs::under(Path::new(home), Path::new("/w"));
        assert_eq!(dirs.worktrees, PathBuf::from("/h/loom-worktrees"), "home {home}");
    }
}

#[test]
fn only_a_uuid_shaped_id_is_a_project_segment() {
    assert!(is_uuid_shape(ID));
    assert!(is_uuid_shape(&ID.to_uppercase()));
    for bad in [
        "",
        "..",
        ".",
        "a/b",
        "../x",
        "0f8fad5b-d9cb-469f-a165-70867728950",
        "0f8fad5b-d9cb-469f-a165-70867728950e ",
        "0f8fad5bd9cb469fa16570867728950e",
        "0f8fad5b-d9cb-469f-a165-70867728950g",
        "0f8fad5b-d9cb-469f-a165-70867728950e-1",
    ] {
        assert!(!is_uuid_shape(bad), "{bad:?}");
    }
}

fn tree(root: &Path) -> PathBuf {
    let dir = root.join(ID);
    std::fs::create_dir_all(dir.join("a/b")).unwrap();
    std::fs::write(dir.join("a/b/f.txt"), b"12345").unwrap();
    std::fs::write(dir.join("top.txt"), b"123").unwrap();
    dir
}

#[tokio::test]
async fn removal_deletes_the_whole_directory_and_nothing_beside_it() {
    let s = scratch("rm");
    let dir = tree(&s.0);
    let sibling = s.0.join("0f8fad5b-d9cb-469f-a165-70867728950f");
    std::fs::create_dir_all(&sibling).unwrap();
    assert_eq!(remove_with(&s.0, ID, remove_directory, Duration::from_secs(5), 3, NO_WAIT).await, Removal::Removed);
    assert!(!dir.exists());
    assert!(sibling.exists());
    assert!(s.0.exists());
}

#[tokio::test]
async fn a_directory_that_is_already_gone_is_removed_as_far_as_the_caller_cares() {
    let s = scratch("rm-gone");
    assert_eq!(remove_with(&s.0, ID, remove_directory, Duration::from_secs(5), 3, NO_WAIT).await, Removal::Removed);
}

#[tokio::test]
async fn a_non_uuid_id_touches_nothing_and_never_calls_the_remover() {
    let s = scratch("rm-refuse");
    let victim = s.0.join("victim");
    std::fs::create_dir_all(&victim).unwrap();
    let calls = Arc::new(AtomicU32::new(0));
    for id in ["..", "../victim", "victim", ""] {
        let counted = calls.clone();
        let out = remove_with(
            &s.0,
            id,
            move |_| {
                counted.fetch_add(1, Ordering::SeqCst);
                Ok(())
            },
            Duration::from_secs(5),
            3,
            NO_WAIT,
        )
        .await;
        assert_eq!(out, Removal::Refused, "{id:?}");
    }
    assert_eq!(calls.load(Ordering::SeqCst), 0);
    assert!(victim.exists());
}

#[tokio::test]
async fn a_clean_failure_is_retried_up_to_three_attempts_and_then_reported() {
    let s = scratch("rm-retry");
    let calls = Arc::new(AtomicU32::new(0));
    let counted = calls.clone();
    let out = remove_with(
        &s.0,
        ID,
        move |_| {
            counted.fetch_add(1, Ordering::SeqCst);
            Err(io::Error::new(io::ErrorKind::PermissionDenied, "busy"))
        },
        Duration::from_secs(5),
        3,
        NO_WAIT,
    )
    .await;
    assert_eq!(out, Removal::Failed("busy".into()));
    assert_eq!(calls.load(Ordering::SeqCst), 3);

    let calls = Arc::new(AtomicU32::new(0));
    let counted = calls.clone();
    let out = remove_with(
        &s.0,
        ID,
        move |_| if counted.fetch_add(1, Ordering::SeqCst) < 2 { Err(io::Error::other("busy")) } else { Ok(()) },
        Duration::from_secs(5),
        3,
        NO_WAIT,
    )
    .await;
    assert_eq!(out, Removal::Removed);
    assert_eq!(calls.load(Ordering::SeqCst), 3);
}

#[tokio::test]
async fn a_removal_that_does_not_return_is_abandoned_once_and_never_retried() {
    let s = scratch("rm-wedged");
    let calls = Arc::new(AtomicU32::new(0));
    let counted = calls.clone();
    let (release, held) = mpsc::channel::<()>();
    let held = Arc::new(std::sync::Mutex::new(held));
    let out = remove_with(
        &s.0,
        ID,
        move |_| {
            counted.fetch_add(1, Ordering::SeqCst);
            held.lock().unwrap().recv().ok();
            Ok(())
        },
        Duration::from_millis(50),
        3,
        NO_WAIT,
    )
    .await;
    assert_eq!(out, Removal::Wedged);
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    release.send(()).unwrap();
}

/// A link at the project's name is removed itself; what it pointed at is left alone.
#[tokio::test]
async fn a_link_at_the_project_name_is_unlinked_not_followed() {
    let s = scratch("rm-link");
    let outside = s.0.join("outside");
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(outside.join("keep.txt"), b"keep").unwrap();
    let root = s.0.join("root");
    std::fs::create_dir_all(&root).unwrap();
    if !crate::fixture::link_dir(&outside, &root.join(ID)) {
        crate::fixture::skip("this platform or account cannot create a directory link");
        return;
    }
    assert_eq!(remove_with(&root, ID, remove_directory, Duration::from_secs(5), 3, NO_WAIT).await, Removal::Removed);
    assert!(outside.join("keep.txt").exists(), "the target of the link survived");
    assert!(std::fs::symlink_metadata(root.join(ID)).is_err(), "the link itself is gone");
}

/// A link INSIDE the project's directory, pointing out of it, is removed as a link: the remover never descends into the target.
#[tokio::test]
async fn a_link_nested_in_the_project_directory_is_unlinked_and_its_target_survives() {
    let s = scratch("rm-nested");
    let outside = s.0.join("outside");
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(outside.join("keep.txt"), b"keep").unwrap();
    let root = s.0.join("root");
    let dir = tree(&root);
    if !crate::fixture::link_dir(&outside, &dir.join("a/escape")) {
        crate::fixture::skip("this platform or account cannot create a directory link");
        return;
    }
    assert_eq!(remove_with(&root, ID, remove_directory, Duration::from_secs(5), 3, NO_WAIT).await, Removal::Removed);
    assert!(outside.join("keep.txt").exists(), "the target of the nested link survived");
    assert!(!dir.exists(), "the project directory is gone");
}

/// `gone` does not exist: a POSIX host cannot walk `<root>/gone/../w`, and it folds to `<root>/w`.
#[tokio::test]
async fn a_dotdot_root_removes_the_folded_directory() {
    let s = scratch("rm-fold");
    let dir = tree(&s.0.join("w"));
    let spelled = s.0.join("gone").join("..").join("w");
    assert_eq!(remove_with(&spelled, ID, remove_directory, Duration::from_secs(5), 3, NO_WAIT).await, Removal::Removed);
    assert!(!dir.exists(), "the folded directory is the one removed");
}

/// `<root>/link` points into `<root>/target/deep`: the OS reads `link/..` as `<root>/target`, the fold as `<root>`.
#[cfg(unix)]
#[tokio::test]
async fn a_symlink_before_dotdot_never_sends_the_removal_to_the_links_sibling() {
    let s = scratch("rm-fold-link");
    let deep = s.0.join("target").join("deep");
    std::fs::create_dir_all(&deep).unwrap();
    let walked = tree(&s.0.join("target").join("w"));
    let made = tree(&s.0.join("w"));
    assert!(crate::fixture::link_dir(&deep, &s.0.join("link")));
    let spelled = s.0.join("link").join("..").join("w");
    assert_eq!(remove_with(&spelled, ID, remove_directory, Duration::from_secs(5), 3, NO_WAIT).await, Removal::Removed);
    assert!(!made.exists(), "the folded directory is removed");
    assert!(walked.join("top.txt").exists(), "what the link's parent holds is left alone");
}

/// The unlink-never-follow rule holds at the folded spelling too.
#[cfg(unix)]
#[tokio::test]
async fn a_link_at_the_project_name_under_a_dotdot_root_is_unlinked_not_followed() {
    let s = scratch("rm-fold-name-link");
    let deep = s.0.join("target").join("deep");
    std::fs::create_dir_all(&deep).unwrap();
    let outside = s.0.join("outside");
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(outside.join("keep.txt"), b"keep").unwrap();
    std::fs::create_dir_all(s.0.join("w")).unwrap();
    assert!(crate::fixture::link_dir(&outside, &s.0.join("w").join(ID)));
    assert!(crate::fixture::link_dir(&deep, &s.0.join("link")));
    let spelled = s.0.join("link").join("..").join("w");
    assert_eq!(remove_with(&spelled, ID, remove_directory, Duration::from_secs(5), 3, NO_WAIT).await, Removal::Removed);
    assert!(std::fs::symlink_metadata(s.0.join("w").join(ID)).is_err(), "the link itself is gone");
    assert!(outside.join("keep.txt").exists(), "what it pointed at survived");
}

#[tokio::test]
async fn measuring_sums_the_files_and_reports_when_it_stopped_early() {
    let s = scratch("measure");
    let dir = tree(&s.0);
    assert_eq!(measure_dir(dir.clone(), 100, Duration::from_secs(5)).await, DirUsage { bytes: 8, truncated: false });
    let cut = measure_dir(dir.clone(), 2, Duration::from_secs(5)).await;
    assert!(cut.truncated, "{cut:?}");
    assert!(cut.bytes < 8);
    assert_eq!(measure_dir(s.0.join("missing"), 100, Duration::from_secs(5)).await, DirUsage { bytes: 0, truncated: false });
    assert!(measure_dir(dir, 100, Duration::ZERO).await.truncated, "a spent clock stops the walk");
}

#[tokio::test]
async fn measuring_never_follows_a_link() {
    let s = scratch("measure-link");
    let big = s.0.join("big");
    std::fs::create_dir_all(&big).unwrap();
    std::fs::write(big.join("x"), vec![0u8; 1000]).unwrap();
    let dir = tree(&s.0);
    if !crate::fixture::link_dir(&big, &dir.join("link")) {
        crate::fixture::skip("this platform or account cannot create a directory link");
        return;
    }
    assert_eq!(measure_dir(dir, 100, Duration::from_secs(5)).await.bytes, 8);
}
