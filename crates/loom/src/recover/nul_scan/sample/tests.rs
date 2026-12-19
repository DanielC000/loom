use std::path::{Path, PathBuf};

use super::*;
use crate::canonical_git::tests::TempDir;

const SAMPLE: u64 = 8;
const BIG: u64 = 1 << 20;

fn root(dir: &TempDir) -> PathBuf {
    real_path(dir.path()).unwrap()
}

fn put(dir: &TempDir, name: &str, bytes: &[u8]) -> PathBuf {
    let path = dir.path().join(name);
    std::fs::write(&path, bytes).unwrap();
    path
}

fn verdict(dir: &TempDir, name: &str) -> Verdict {
    judge(&dir.path().join(name), &root(dir), BIG, SAMPLE).unwrap()
}

#[test]
fn a_file_of_nothing_but_zero_bytes_is_nul_filled_and_one_other_byte_clears_it() {
    let dir = TempDir::new("nul-zero");
    put(&dir, "zero", &[0; 5]);
    put(&dir, "almost", &[0, 0, 7, 0, 0]);
    assert_eq!(verdict(&dir, "zero"), Verdict::Nul);
    assert_eq!(verdict(&dir, "almost"), Verdict::Fine);
}

#[test]
fn an_empty_file_and_a_directory_are_not_judged() {
    let dir = TempDir::new("nul-empty");
    put(&dir, "empty", b"");
    std::fs::create_dir(dir.path().join("sub")).unwrap();
    assert_eq!(verdict(&dir, "empty"), Verdict::Skip);
    assert_eq!(verdict(&dir, "sub"), Verdict::Skip);
}

#[test]
fn a_long_file_is_judged_by_its_head_and_its_tail() {
    let dir = TempDir::new("nul-tail");
    let mut tail_alive = vec![0u8; (SAMPLE * 3) as usize];
    *tail_alive.last_mut().unwrap() = 1;
    put(&dir, "tail-alive", &tail_alive);
    let mut head_alive = vec![0u8; (SAMPLE * 3) as usize];
    head_alive[0] = 1;
    put(&dir, "head-alive", &head_alive);
    assert_eq!(verdict(&dir, "tail-alive"), Verdict::Fine, "a live byte only in the tail clears the file");
    assert_eq!(verdict(&dir, "head-alive"), Verdict::Fine);
    let mut middle_only = vec![0u8; (SAMPLE * 3) as usize];
    middle_only[(SAMPLE + 1) as usize] = 1;
    put(&dir, "middle-only", &middle_only);
    assert_eq!(verdict(&dir, "middle-only"), Verdict::Nul, "the unsampled middle of a long file is not read (the reference's own limit)");
}

#[test]
fn a_file_between_one_and_two_samples_is_read_whole() {
    let dir = TempDir::new("nul-mid");
    let mut bytes = vec![0u8; (SAMPLE + 4) as usize];
    *bytes.last_mut().unwrap() = 1;
    put(&dir, "rest-alive", &bytes);
    assert_eq!(verdict(&dir, "rest-alive"), Verdict::Fine, "a live byte past the head sample is still seen");
    put(&dir, "rest-zero", &vec![0u8; (SAMPLE + 4) as usize]);
    assert_eq!(verdict(&dir, "rest-zero"), Verdict::Nul);
}

#[test]
fn a_file_over_the_size_cap_is_not_read_and_one_at_the_cap_is() {
    let dir = TempDir::new("nul-cap");
    put(&dir, "over", &[0; 11]);
    put(&dir, "at", &[0; 10]);
    let over = judge(&dir.path().join("over"), &root(&dir), 10, SAMPLE).unwrap();
    let at = judge(&dir.path().join("at"), &root(&dir), 10, SAMPLE).unwrap();
    assert_eq!((over, at), (Verdict::Oversize, Verdict::Nul));
}

#[test]
fn a_file_inside_the_root_is_judged_whatever_the_spelling_of_the_path_to_it() {
    let dir = TempDir::new("nul-spelling");
    std::fs::create_dir(dir.path().join("a")).unwrap();
    std::fs::create_dir(dir.path().join("b")).unwrap();
    put(&dir, "a/zero", &[0; 4]);
    let dotted: &Path = &dir.path().join("b").join("..").join("a").join("zero");
    assert_eq!(
        judge(dotted, &root(&dir), BIG, SAMPLE).unwrap(),
        Verdict::Nul,
        "a verbatim-versus-plain mismatch would refuse a file that is inside"
    );
}

#[test]
fn is_inside_wants_a_strictly_deeper_path() {
    assert!(is_inside(Path::new("/r"), Path::new("/r/a")));
    assert!(!is_inside(Path::new("/r"), Path::new("/r")));
    assert!(!is_inside(Path::new("/r"), Path::new("/rr/a")));
    assert!(!is_inside(Path::new("/r/a"), Path::new("/r")));
}

/// Deviation from the reference (`!back.startsWith("..")`), which refuses a file whose NAME starts with two dots: a component compare does not.
#[test]
fn a_file_named_with_leading_dots_is_inside() {
    assert!(is_inside(Path::new("/r"), Path::new("/r/..foo")));
    assert!(!is_inside(Path::new("/r/a"), Path::new("/r/b/..foo")));
}

#[cfg(unix)]
#[test]
fn a_fifo_in_the_worktree_is_skipped_without_waiting_for_a_writer() {
    let dir = TempDir::new("nul-fifo");
    let fifo = dir.path().join("pipe");
    let made = std::process::Command::new("mkfifo").arg(&fifo).output().unwrap();
    assert!(made.status.success(), "mkfifo: {}", String::from_utf8_lossy(&made.stderr));
    let (tx, rx) = std::sync::mpsc::channel();
    let root = root(&dir);
    std::thread::spawn(move || {
        let _ = tx.send(judge(&fifo, &root, BIG, SAMPLE).map_err(|e| e.to_string()));
    });
    let verdict = rx.recv_timeout(std::time::Duration::from_secs(10)).expect("the FIFO open blocked waiting for a writer");
    assert_eq!(verdict, Ok(Verdict::Skip));
}

fn outside_file(dir: &TempDir) -> PathBuf {
    let outside = dir.path().join("outside");
    std::fs::create_dir(&outside).unwrap();
    put(dir, "outside/secret.bin", &[0; 4]);
    outside
}

#[cfg(unix)]
#[test]
fn a_symlinked_directory_that_leaves_the_worktree_is_not_judged() {
    let dir = TempDir::new("nul-symlink");
    let outside = outside_file(&dir);
    let tree = dir.path().join("tree");
    std::fs::create_dir(&tree).unwrap();
    std::os::unix::fs::symlink(&outside, tree.join("link")).unwrap();
    let verdict = judge(&tree.join("link").join("secret.bin"), &real_path(&tree).unwrap(), BIG, SAMPLE).unwrap();
    assert_eq!(verdict, Verdict::Skip);
    let control = judge(&outside.join("secret.bin"), &real_path(&outside).unwrap(), BIG, SAMPLE).unwrap();
    assert_eq!(control, Verdict::Nul, "control: the same file is judged when its own directory is the root");
}

#[cfg(windows)]
#[test]
fn a_junction_that_leaves_the_worktree_is_not_judged() {
    let dir = TempDir::new("nul-junction");
    let outside = outside_file(&dir);
    let tree = dir.path().join("tree");
    std::fs::create_dir(&tree).unwrap();
    let made = std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(tree.join("link")).arg(&outside).output().unwrap();
    assert!(made.status.success(), "mklink /J: {}", String::from_utf8_lossy(&made.stdout));
    let verdict = judge(&tree.join("link").join("secret.bin"), &real_path(&tree).unwrap(), BIG, SAMPLE).unwrap();
    assert_eq!(verdict, Verdict::Skip);
    let control = judge(&outside.join("secret.bin"), &real_path(&outside).unwrap(), BIG, SAMPLE).unwrap();
    assert_eq!(control, Verdict::Nul, "control: the same file is judged when its own directory is the root");
}
