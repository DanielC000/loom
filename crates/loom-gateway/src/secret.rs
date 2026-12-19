//! The loopback secret: a random token kept in `<LOOM_HOME>/gateway-loopback.key`, required by human-only routes.
//!
//! It is created once and reused on every later boot, so a restart never invalidates a credential a browser or script already holds.
//! On Unix the file is created owner-only (0600); a secret readable by other local users would let any of them stop the daemon.
//! The file is always written whole: a temp file in the same directory is created exclusively, synced and renamed over the key, so a link at the key is
//! replaced and never written through, and a short write leaves no partial key.
//! @decision 7333f094 — a key that is unusable (a link, an unreadable, partial or foreign file) is regenerated, never refused; the one refusal is a real
//! directory at the key path.

#![allow(
    clippy::disallowed_methods,
    reason = "blocking fs: the one production caller runs inside the boot's blocking job, never on the async runtime"
)]

use std::fmt::Write as _;
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use loom_contract::atomic_write::{rename_retrying, unique_tmp_path};
use subtle::ConstantTimeEq;

const KEY_LEN: usize = 64;
/// A file longer than this cannot be a key plus its trailing white space.
const MAX_FILE_LEN: usize = 256;
/// Fresh temp names tried when one is already taken (a leftover of a crashed boot, or a planted link).
const TEMP_ATTEMPTS: usize = 8;

#[derive(Clone)]
pub struct LoopbackSecret(Arc<str>);

fn is_key(text: &str) -> bool {
    text.len() == KEY_LEN && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// The white space JavaScript's `trimEnd` strips (the TS twin's rule): Unicode white space and the byte-order mark, but not U+0085 (NEL), which
/// `char::is_whitespace` includes and JavaScript does not.
fn is_trailing_space(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

/// The key in `bytes`, or `None` (logged, without the content) when they are anything else, an empty file included.
fn key_in(bytes: &[u8]) -> Option<String> {
    let text = if bytes.len() <= MAX_FILE_LEN { std::str::from_utf8(bytes).ok() } else { None };
    if let Some(key) = text.map(|text| text.trim_end_matches(is_trailing_space)).filter(|key| is_key(key)) {
        return Some(key.to_owned());
    }
    tracing::warn!("[boot] the loopback key file is malformed; a new secret replaces it");
    None
}

/// Whether `opened` is the very file `checked` described (device and inode); only Unix can say. On Windows the check is vacuous and the open's own
/// reparse-point refusal (`open_checked`) is what closes a swap for a link.
#[cfg(unix)]
fn same_file(checked: &fs::Metadata, opened: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    checked.dev() == opened.dev() && checked.ino() == opened.ino()
}

#[cfg(not(unix))]
fn same_file(_: &fs::Metadata, _: &fs::Metadata) -> bool {
    true
}

/// Opens the key for reading without following a link (`NO_FOLLOW_FLAG`: `O_NOFOLLOW`, or `FILE_FLAG_OPEN_REPARSE_POINT` on Windows, where the handle
/// is then asked whether it is a link) and without ever waiting on it (`O_NONBLOCK`, so a FIFO swapped in after the link check cannot block the boot).
/// It confirms the handle is the file the link check saw, so a swap between the two is refused.
fn open_checked(path: &Path, checked: &fs::Metadata) -> io::Result<fs::File> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::custom_flags(&mut options, loom_store::NO_FOLLOW_FLAG | libc::O_NONBLOCK);
    #[cfg(windows)]
    std::os::windows::fs::OpenOptionsExt::custom_flags(&mut options, loom_store::NO_FOLLOW_FLAG);
    let file = options.open(path)?;
    if loom_store::opened_a_link(&file) {
        return Err(io::Error::other("the loopback key path is a link"));
    }
    let opened = file.metadata()?;
    if !opened.is_file() || !same_file(checked, &opened) {
        return Err(io::Error::other("the loopback key path changed while it was read"));
    }
    Ok(file)
}

/// The key on disk, or `None` when there is nothing usable there: nothing at all, a link or other non-file, a file that cannot be read, or content that
/// is not exactly a key (apart from trailing white space). Whatever is unusable is logged without its content and regenerated, never refused.
fn read_existing(path: &Path) -> Option<String> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return None,
        Err(e) => {
            tracing::warn!(kind = ?e.kind(), "[boot] the loopback key file is unreadable; a new secret replaces it");
            return None;
        }
    };
    if !meta.is_file() {
        tracing::warn!("[boot] the loopback key path is not a regular file");
        return None;
    }
    let mut bytes = Vec::new();
    let read = open_checked(path, &meta).and_then(|file| file.take(MAX_FILE_LEN as u64 + 1).read_to_end(&mut bytes));
    if let Err(e) = read {
        tracing::warn!(kind = ?e.kind(), "[boot] the loopback key file is unreadable; a new secret replaces it");
        return None;
    }
    key_in(&bytes)
}

fn new_options() -> OpenOptions {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options
}

fn random_hex() -> io::Result<String> {
    let mut bytes = [0u8; KEY_LEN / 2];
    getrandom::fill(&mut bytes).map_err(|e| io::Error::other(e.to_string()))?;
    Ok(bytes.iter().fold(String::with_capacity(KEY_LEN), |mut s, b| {
        let _ = write!(s, "{b:02x}");
        s
    }))
}

/// Removes the link at `path` and nothing it points at. On Unix `unlink` removes any symlink; on Windows a directory symlink or a junction needs
/// `remove_dir` (which would also remove an EMPTY real directory swapped in after the link check: a named residual).
#[cfg(unix)]
fn remove_link(path: &Path) -> io::Result<()> {
    fs::remove_file(path)
}

#[cfg(not(unix))]
fn remove_link(path: &Path) -> io::Result<()> {
    fs::remove_file(path).or_else(|_| fs::remove_dir(path))
}

/// Renames `temp` over `path`, retrying a transient failure (the shared `atomic_write` rule and backoff). When a rename fails and a link is at `path`, the link
/// (never what it points at) is removed once and the rename tried again; anything else that is not a regular file (a real directory) is refused at once with
/// an error that names no path and is never touched.
fn rename_over(
    rename: &mut dyn FnMut(&Path, &Path) -> io::Result<()>,
    sleep: &mut dyn FnMut(Duration),
    retry_limit: u32,
    temp: &Path,
    path: &Path,
) -> io::Result<()> {
    let mut removed_link = false;
    let mut attempt = |from: &Path, to: &Path| {
        let error = match rename(from, to) {
            Ok(()) => return Ok(()),
            Err(error) => error,
        };
        match fs::symlink_metadata(to) {
            Ok(meta) if meta.file_type().is_symlink() => {
                if removed_link {
                    return Err(error);
                }
                removed_link = true;
                remove_link(to)?;
                rename(from, to)
            }
            Ok(meta) if !meta.is_file() => {
                Err(io::Error::other("the loopback key path is not a regular file or a link: remove it by hand"))
            }
            _ => Err(error),
        }
    };
    rename_retrying(temp, path, retry_limit, &mut attempt, sleep)
}

/// Creates the temp file exclusively under the first of `TEMP_ATTEMPTS` names from `next_temp` that is free: a name that is taken (a leftover of a crashed
/// boot, or a planted link) is skipped, never opened, so nothing is written through it.
fn create_temp(next_temp: &mut dyn FnMut() -> PathBuf) -> io::Result<(fs::File, PathBuf)> {
    let mut taken = io::Error::from(io::ErrorKind::AlreadyExists);
    for _ in 0..TEMP_ATTEMPTS {
        let temp = next_temp();
        match new_options().open(&temp) {
            Ok(file) => return Ok((file, temp)),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => taken = e,
            Err(e) => return Err(e),
        }
    }
    Err(taken)
}

/// Writes `secret` to a temp file (created exclusively), syncs it and renames it over `path`. The temp is removed when any step fails.
fn replace_with(path: &Path, secret: &str, retry_limit: u32, next_temp: &mut dyn FnMut() -> PathBuf, seams: &mut Seams) -> io::Result<()> {
    let (mut file, temp) = create_temp(next_temp)?;
    let written = file.write_all(secret.as_bytes()).and_then(|()| file.sync_all());
    drop(file);
    if let Err(error) = written {
        let _ = fs::remove_file(&temp);
        return Err(error);
    }
    rename_over(seams.rename, seams.sleep, retry_limit, &temp, path)
}

/// The rename and the pause between retries, as parameters so a test can fail the rename.
struct Seams<'a> {
    rename: &'a mut dyn FnMut(&Path, &Path) -> io::Result<()>,
    sleep: &'a mut dyn FnMut(Duration),
}

/// A rename a test put in place of the real one for one key path (no pause between its retries).
type InjectedRename = dyn Fn(&Path, &Path) -> io::Result<()> + Send + Sync;

#[cfg(any(test, feature = "test-hooks"))]
pub mod test_hooks {
    //! A test seam on the key write of `LoopbackSecret::load_or_create`: the rename for one key path is replaced, so a test can fail it and count the
    //! retries through the production entry point. Only another crate's dev-dependency enables the feature.

    use std::io;
    use std::path::{Path, PathBuf};
    use std::sync::{Arc, Mutex};

    use super::InjectedRename;

    static INJECTED: Mutex<Vec<(PathBuf, Arc<InjectedRename>)>> = Mutex::new(Vec::new());

    /// The seam is removed when this drops.
    pub struct Injected(PathBuf);

    impl Drop for Injected {
        fn drop(&mut self) {
            if let Ok(mut all) = INJECTED.lock() {
                all.retain(|(path, _)| *path != self.0);
            }
        }
    }

    /// Replaces the rename of the key write at `path` with `rename` until the guard drops.
    pub fn inject_rename(path: &Path, rename: impl Fn(&Path, &Path) -> io::Result<()> + Send + Sync + 'static) -> Injected {
        if let Ok(mut all) = INJECTED.lock() {
            all.push((path.to_path_buf(), Arc::new(rename)));
        }
        Injected(path.to_path_buf())
    }

    pub(super) fn rename_for(path: &Path) -> Option<Arc<InjectedRename>> {
        INJECTED.lock().ok()?.iter().find(|(key, _)| key == path).map(|(_, rename)| rename.clone())
    }
}

#[cfg(any(test, feature = "test-hooks"))]
fn injected_rename(path: &Path) -> Option<Arc<InjectedRename>> {
    test_hooks::rename_for(path)
}

#[cfg(not(any(test, feature = "test-hooks")))]
fn injected_rename(_: &Path) -> Option<Arc<InjectedRename>> {
    None
}

impl LoopbackSecret {
    /// Reads the secret at `path`, or creates it (owner-only on Unix) when the file is absent, unreadable or is not exactly a secret. `retry_limit` is how
    /// often a transient rename failure is retried (`env.transient_fs_retry_limit`).
    pub fn load_or_create(path: &Path, retry_limit: u32) -> io::Result<Self> {
        let injected = injected_rename(path);
        let mut seams = Seams {
            rename: &mut |from, to| injected.as_ref().map_or_else(|| fs::rename(from, to), |rename| rename(from, to)),
            sleep: &mut |wait| {
                if injected.is_none() {
                    std::thread::sleep(wait);
                }
            },
        };
        Self::load_or_create_using(path, retry_limit, &mut seams)
    }

    fn load_or_create_using(path: &Path, retry_limit: u32, seams: &mut Seams) -> io::Result<Self> {
        if let Some(existing) = read_existing(path) {
            return Ok(Self(existing.into()));
        }
        if let Some(dir) = path.parent() {
            fs::create_dir_all(dir)?;
        }
        let secret = random_hex()?;
        replace_with(path, &secret, retry_limit, &mut || unique_tmp_path(path), seams)?;
        Ok(Self(secret.into()))
    }

    pub fn matches(&self, presented: &str) -> bool {
        self.0.as_bytes().ct_eq(presented.as_bytes()).into()
    }
}

#[cfg(test)]
mod tests {
    use loom_contract::atomic_write::DEFAULT_RETRY_LIMIT;
    use loom_contract::test_support::{link_dir, link_file};

    use super::*;

    const RETRY: u32 = DEFAULT_RETRY_LIMIT;

    /// A fresh directory that holds the key path and, beside it, files the key must never be written into.
    struct Home(PathBuf);

    impl Home {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("loom-secret-{tag}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn key(&self) -> PathBuf {
            self.0.join("gateway-loopback.key")
        }

        fn outside(&self) -> PathBuf {
            self.0.join("outside.txt")
        }

        fn entries(&self) -> Vec<String> {
            let mut names: Vec<_> = fs::read_dir(&self.0).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
            names.sort();
            names
        }
    }

    impl Drop for Home {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn is_link(path: &Path) -> bool {
        fs::symlink_metadata(path).unwrap().file_type().is_symlink()
    }

    fn assert_fresh_key(home: &Home, secret: &LoopbackSecret) -> String {
        assert!(!is_link(&home.key()), "the key is still a link");
        let read = fs::read_to_string(home.key());
        assert!(read.is_ok(), "the key file cannot be read: {:?}", read.as_ref().err());
        let written = read.unwrap();
        assert!(is_key(&written), "the file is not a key (length {})", written.len());
        assert!(secret.matches(&written));
        written
    }

    #[test]
    fn the_written_secret_matches_and_nothing_else_does() {
        let home = Home::new("match");
        let secret = LoopbackSecret::load_or_create(&home.key(), RETRY).unwrap();
        let written = assert_fresh_key(&home, &secret);
        assert!(!secret.matches(&written[1..]));
        assert!(!secret.matches(""));
        assert_eq!(home.entries(), ["gateway-loopback.key"], "a temp file was left behind");
    }

    #[test]
    fn a_second_boot_reuses_the_secret_instead_of_rotating_it() {
        let home = Home::new("reuse");
        let first = LoopbackSecret::load_or_create(&home.key(), RETRY).unwrap();
        let on_disk = fs::read_to_string(home.key()).unwrap();
        let second = LoopbackSecret::load_or_create(&home.key(), RETRY).unwrap();
        assert!(second.matches(&on_disk) && first.matches(&on_disk));
        assert!(fs::read_to_string(home.key()).unwrap() == on_disk, "the second boot rewrote the key");
    }

    #[test]
    fn a_valid_key_is_used_and_left_byte_for_byte_alone() {
        let home = Home::new("untouched");
        let key = random_hex().unwrap();
        let padded_to_the_bound = " ".repeat(MAX_FILE_LEN - KEY_LEN);
        for ending in ["", "\n", "\r\n", " \t\n", "\u{b}", "\u{a0}", "\u{feff}", "\u{2028}", padded_to_the_bound.as_str()] {
            let content = format!("{key}{ending}");
            fs::write(home.key(), &content).unwrap();
            let secret = LoopbackSecret::load_or_create(&home.key(), RETRY).unwrap();
            assert!(secret.matches(&key), "ending {ending:?}");
            assert!(fs::read_to_string(home.key()).unwrap() == content, "ending {ending:?} was rewritten");
            assert_eq!(home.entries(), ["gateway-loopback.key"]);
        }
    }

    #[test]
    fn a_file_that_is_not_exactly_a_key_is_replaced_by_a_real_one() {
        let home = Home::new("malformed");
        let key = random_hex().unwrap();
        let cases: Vec<(&str, Vec<u8>)> = vec![
            ("empty", vec![]),
            ("blank", b" \n".to_vec()),
            ("short", key.as_bytes()[..10].to_vec()),
            ("one short", key.as_bytes()[..KEY_LEN - 1].to_vec()),
            ("one long", format!("{key}0").into_bytes()),
            ("not hex", format!("{}g", &key[..KEY_LEN - 1]).into_bytes()),
            ("upper case", key.to_uppercase().into_bytes()),
            ("not text", [&[0xff_u8, 0xfe][..], &key.as_bytes()[2..]].concat()),
            ("a key then text", format!("{key} x").into_bytes()),
            ("a key then a gap and text", format!("{key}  x").into_bytes()),
            ("a key then a next-line character (JavaScript's trimEnd keeps it)", format!("{key}\u{85}").into_bytes()),
            ("a key with a leading space", format!(" {key}").into_bytes()),
            ("a key with a leading byte-order mark", format!("\u{feff}{key}").into_bytes()),
            ("a valid key padded past the bound", format!("{key}{}", " ".repeat(MAX_FILE_LEN - KEY_LEN + 1)).into_bytes()),
        ];
        for (what, content) in cases {
            fs::write(home.key(), &content).unwrap();
            let secret = LoopbackSecret::load_or_create(&home.key(), RETRY).unwrap();
            let written = assert_fresh_key(&home, &secret);
            assert!(written.as_bytes() != content.as_slice(), "{what} was accepted");
            assert_eq!(home.entries(), ["gateway-loopback.key"], "{what} left a temp file");
        }
    }

    #[test]
    fn a_missing_directory_is_made() {
        let home = Home::new("nested");
        let nested = home.0.join("not").join("yet").join("gateway-loopback.key");
        assert!(LoopbackSecret::load_or_create(&nested, RETRY).is_ok());
        assert!(nested.is_file());
    }

    fn assert_outside_untouched(home: &Home, content: &str) {
        assert!(fs::read_to_string(home.outside()).unwrap() == content, "the secret was written through the link");
    }

    #[test]
    fn a_file_symlink_to_an_empty_outside_file_is_replaced_not_written_through() {
        let home = Home::new("symlink-empty");
        fs::write(home.outside(), "").unwrap();
        if !link_file(&home.outside(), &home.key()) {
            return;
        }
        let secret = LoopbackSecret::load_or_create(&home.key(), RETRY).unwrap();
        assert_fresh_key(&home, &secret);
        assert_outside_untouched(&home, "");
    }

    #[test]
    fn a_hard_link_to_an_empty_outside_file_is_replaced_not_written_through() {
        let home = Home::new("hardlink-empty");
        fs::write(home.outside(), "").unwrap();
        fs::hard_link(home.outside(), home.key()).unwrap();
        let secret = LoopbackSecret::load_or_create(&home.key(), RETRY).unwrap();
        assert_fresh_key(&home, &secret);
        assert_outside_untouched(&home, "");
    }

    #[test]
    fn a_dangling_symlink_is_replaced_and_its_target_is_never_created() {
        let home = Home::new("symlink-dangling");
        if !link_file(&home.outside(), &home.key()) {
            return;
        }
        let secret = LoopbackSecret::load_or_create(&home.key(), RETRY).unwrap();
        assert_fresh_key(&home, &secret);
        assert!(!home.outside().exists(), "the secret was written through the dangling link");
    }

    #[test]
    fn a_symlink_to_an_outside_file_holding_a_valid_key_is_not_adopted() {
        let home = Home::new("symlink-valid");
        let foreign = random_hex().unwrap();
        fs::write(home.outside(), &foreign).unwrap();
        if !link_file(&home.outside(), &home.key()) {
            return;
        }
        let secret = LoopbackSecret::load_or_create(&home.key(), RETRY).unwrap();
        let written = assert_fresh_key(&home, &secret);
        assert!(written != foreign, "a key reached through a link was adopted");
        assert_outside_untouched(&home, &foreign);
    }

    /// A directory link in the key's slot is replaced on every host, and nothing reaches the directory it points at.
    #[test]
    fn a_directory_link_at_the_key_is_never_written_through() {
        let home = Home::new("dirlink");
        let target = home.0.join("target-dir");
        fs::create_dir(&target).unwrap();
        if !link_dir(&target, &home.key()) {
            return;
        }
        let secret = LoopbackSecret::load_or_create(&home.key(), RETRY).unwrap();
        assert_fresh_key(&home, &secret);
        assert!(target.is_dir() && fs::read_dir(&target).unwrap().next().is_none(), "the linked directory was written into or removed");
    }

    #[test]
    fn a_real_directory_in_the_key_slot_is_the_one_refusal_and_is_left_untouched() {
        let home = Home::new("dir-slot");
        fs::create_dir(home.key()).unwrap();
        fs::write(home.key().join("inside.txt"), "inside").unwrap();
        let error = LoopbackSecret::load_or_create(&home.key(), RETRY).err().unwrap();
        assert!(error.to_string().contains("not a regular file"), "{error}");
        assert!(!error.to_string().contains("gateway-loopback"), "the error names the path: {error}");
        assert!(home.key().join("inside.txt").is_file(), "the directory was changed");
        assert_eq!(home.entries(), ["gateway-loopback.key"], "a failed write left its temp file");
    }

    /// What a rename that will not pass fails with: not a kind the shared rule retries.
    fn terminal() -> io::Error {
        io::Error::other("terminal")
    }

    /// What a held handle fails a rename with, on every host the shared rule retries it.
    fn transient() -> io::Error {
        io::Error::from(io::ErrorKind::PermissionDenied)
    }

    /// Runs `rename_over` with a rename that fails as `fail(call)` says (`None` = really rename), returning the result, the rename count and the sleeps in ms.
    fn run_rename(temp: &Path, key: &Path, fail: impl FnMut(usize) -> Option<io::Error>) -> (io::Result<()>, usize, Vec<u64>) {
        run_rename_limited(RETRY, temp, key, fail)
    }

    fn run_rename_limited(
        limit: u32,
        temp: &Path,
        key: &Path,
        mut fail: impl FnMut(usize) -> Option<io::Error>,
    ) -> (io::Result<()>, usize, Vec<u64>) {
        let (mut calls, mut sleeps) = (0, Vec::new());
        let outcome = rename_over(
            &mut |from, to| {
                calls += 1;
                fail(calls).map_or_else(|| fs::rename(from, to), Err)
            },
            &mut |wait| sleeps.push(u64::try_from(wait.as_millis()).unwrap()),
            limit,
            temp,
            key,
        );
        (outcome, calls, sleeps)
    }

    #[test]
    fn the_configured_retry_limit_decides_how_often_a_transient_failure_is_retried() {
        let home = Home::new("limit");
        let temp = home.0.join("t.tmp");
        fs::write(&temp, "new").unwrap();
        for limit in [0, 3] {
            let (outcome, calls, sleeps) = run_rename_limited(limit, &temp, &home.key(), |_| Some(transient()));
            assert!(outcome.is_err());
            assert_eq!((calls, sleeps.len()), (1 + limit as usize, limit as usize), "limit {limit}");
            fs::write(&temp, "new").unwrap();
        }
    }

    #[test]
    fn a_link_is_removed_once_and_the_rename_tried_again_and_its_target_is_left_alone() {
        let home = Home::new("remove-link");
        fs::write(home.outside(), "outside").unwrap();
        if !link_file(&home.outside(), &home.key()) {
            return;
        }
        let temp = home.0.join("t.tmp");
        fs::write(&temp, "x").unwrap();
        let (outcome, calls, _) = run_rename(&temp, &home.key(), |_| Some(terminal()));
        assert!(outcome.is_err());
        assert_eq!(calls, 2, "the rename was not retried exactly once after the link went");
        assert!(fs::symlink_metadata(home.key()).is_err(), "the link is still there");
        assert_outside_untouched(&home, "outside");
    }

    /// The link is recognised as a link (not as the file it points at): the rename that follows it succeeds, so it is the link that went.
    #[test]
    fn a_link_that_blocks_the_rename_is_removed_and_the_rename_then_lands() {
        let home = Home::new("link-then-lands");
        fs::write(home.outside(), "outside").unwrap();
        if !link_file(&home.outside(), &home.key()) {
            return;
        }
        let temp = home.0.join("t.tmp");
        fs::write(&temp, "new").unwrap();
        let (outcome, calls, _) = run_rename(&temp, &home.key(), |call| (call == 1).then(terminal));
        assert!(outcome.is_ok(), "{outcome:?}");
        assert_eq!(calls, 2);
        assert!(!is_link(&home.key()) && fs::read_to_string(home.key()).unwrap() == "new");
        assert_outside_untouched(&home, "outside");
    }

    #[test]
    fn a_link_is_seen_as_no_key_even_when_it_points_at_a_valid_one() {
        let home = Home::new("seen-as-link");
        fs::write(home.outside(), random_hex().unwrap()).unwrap();
        if !link_file(&home.outside(), &home.key()) {
            return;
        }
        assert!(read_existing(&home.key()).is_none(), "a key was read through a link");
    }

    #[test]
    fn a_failure_that_is_not_transient_is_not_retried() {
        let home = Home::new("no-retry");
        let temp = home.0.join("t.tmp");
        let (outcome, calls, sleeps) = run_rename(&temp, &home.key(), |_| Some(terminal()));
        assert!(outcome.is_err());
        assert_eq!((calls, sleeps.len()), (1, 0));
    }

    #[test]
    fn a_transient_failure_is_retried_with_the_shared_backoff_and_then_lands() {
        let home = Home::new("transient-lands");
        let temp = home.0.join("t.tmp");
        fs::write(&temp, "new").unwrap();
        let (outcome, calls, sleeps) = run_rename(&temp, &home.key(), |call| (call <= 2).then(transient));
        assert!(outcome.is_ok(), "{outcome:?}");
        assert_eq!((calls, sleeps.as_slice()), (3, &[1, 2][..]));
        assert!(fs::read_to_string(home.key()).unwrap() == "new");
    }

    #[test]
    fn a_transient_failure_that_never_passes_is_given_up_on_after_the_shared_limit_and_leaves_no_temp() {
        let home = Home::new("transient-never");
        let temp = home.0.join("t.tmp");
        fs::write(&temp, "new").unwrap();
        let (outcome, calls, sleeps) = run_rename(&temp, &home.key(), |_| Some(transient()));
        assert!(outcome.is_err());
        assert_eq!((calls, sleeps.len()), (1 + DEFAULT_RETRY_LIMIT as usize, DEFAULT_RETRY_LIMIT as usize));
        assert!(!temp.exists(), "the temp file was left behind");
    }

    /// Plants a hard link to the outside file at the first `planted` temp names, and writes the key with the next `names` names.
    fn write_with_planted_temps(home: &Home, planted: usize, names: usize) -> io::Result<()> {
        fs::write(home.outside(), "outside").unwrap();
        let temps: Vec<PathBuf> = (0..names).map(|n| home.0.join(format!("temp-{n}.tmp"))).collect();
        for temp in &temps[..planted] {
            fs::hard_link(home.outside(), temp).unwrap();
        }
        let mut names = temps.into_iter();
        let mut seams = Seams { rename: &mut |from, to| fs::rename(from, to), sleep: &mut |_| {} };
        replace_with(&home.key(), &random_hex().unwrap(), RETRY, &mut || names.next().unwrap(), &mut seams)
    }

    /// The limit handed to `load_or_create` reaches the key write's rename: a transient failure is retried exactly that often.
    #[test]
    fn the_retry_limit_handed_to_load_or_create_is_the_one_the_rename_uses() {
        for limit in [0, 3] {
            let home = Home::new(&format!("write-limit-{limit}"));
            let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let counted = calls.clone();
            let _injected = test_hooks::inject_rename(&home.key(), move |_, _| {
                counted.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Err(transient())
            });
            assert!(LoopbackSecret::load_or_create(&home.key(), limit).is_err());
            assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1 + limit as usize, "limit {limit}");
            assert_eq!(home.entries(), Vec::<String>::new(), "a failed write left a file");
        }
    }

    /// A temp name that is taken (a leftover of a crashed boot, or a planted link) is skipped for a fresh one, and never written through.
    #[test]
    fn a_temp_name_that_is_taken_is_skipped_for_a_fresh_one_and_never_written_through() {
        let home = Home::new("temp-taken");
        let written = write_with_planted_temps(&home, TEMP_ATTEMPTS - 1, TEMP_ATTEMPTS);
        assert!(written.is_ok(), "a taken temp name was not skipped: {written:?}");
        assert_outside_untouched(&home, "outside");
        assert!(is_key(&fs::read_to_string(home.key()).unwrap()), "no key was written");
    }

    /// The names are bounded: when every one is taken the write fails, nothing goes through a link, and no key appears.
    #[test]
    fn when_every_temp_name_is_taken_the_write_fails_and_nothing_is_written_through() {
        let home = Home::new("temp-all-taken");
        let error = write_with_planted_temps(&home, TEMP_ATTEMPTS, TEMP_ATTEMPTS).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::AlreadyExists);
        assert_outside_untouched(&home, "outside");
        assert!(!home.key().exists(), "a key was written although no temp file could be created exclusively");
    }

    #[derive(Clone, Default)]
    struct Captured(Arc<std::sync::Mutex<Vec<u8>>>);

    impl Write for Captured {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(bytes);
            Ok(bytes.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for Captured {
        type Writer = Captured;

        fn make_writer(&'a self) -> Captured {
            self.clone()
        }
    }

    /// What `run` logs, as text.
    fn logged(run: impl FnOnce()) -> String {
        let captured = Captured::default();
        let subscriber = tracing_subscriber::fmt().with_writer(captured.clone()).with_ansi(false).finish();
        tracing::subscriber::with_default(subscriber, run);
        let text = String::from_utf8_lossy(&captured.0.lock().unwrap()).into_owned();
        text
    }

    #[test]
    fn every_key_that_is_replaced_is_warned_about_without_its_content() {
        let home = Home::new("warned");
        let key = random_hex().unwrap();
        let malformed = format!("{}g", &key[..KEY_LEN - 1]);
        for (what, content, says) in [("empty", String::new(), "malformed"), ("malformed", malformed, "malformed")] {
            fs::write(home.key(), &content).unwrap();
            let log = logged(|| {
                LoopbackSecret::load_or_create(&home.key(), RETRY).unwrap();
            });
            assert!(log.contains(says), "{what}: nothing was warned: {log}");
            assert!(!log.contains(&key[..32]), "{what}: the warning carries the key");
        }
    }

    #[test]
    fn a_valid_key_is_not_warned_about() {
        let home = Home::new("quiet");
        fs::write(home.key(), random_hex().unwrap()).unwrap();
        assert!(logged(|| drop(LoopbackSecret::load_or_create(&home.key(), RETRY).unwrap())).is_empty());
    }

    /// A key file that cannot be read is replaced, not a reason to refuse the boot (the rename needs only the directory).
    #[cfg(unix)]
    #[test]
    fn an_unreadable_key_is_regenerated_not_refused() {
        use std::os::unix::fs::PermissionsExt;
        let home = Home::new("unreadable");
        let original = random_hex().unwrap();
        fs::write(home.key(), &original).unwrap();
        fs::set_permissions(home.key(), fs::Permissions::from_mode(0o000)).unwrap();
        if fs::File::open(home.key()).is_ok() {
            loom_contract::test_support::skip("the key is readable at mode 000 (running as root)");
            return;
        }
        let log = logged(|| {
            let loaded = LoopbackSecret::load_or_create(&home.key(), RETRY);
            assert!(loaded.is_ok(), "an unreadable key refused the boot: {:?}", loaded.as_ref().err());
            let secret = loaded.unwrap();
            assert!(!secret.matches(&original), "the unreadable key was used");
            assert_fresh_key(&home, &secret);
        });
        assert!(log.contains("unreadable"), "{log}");
    }

    /// The open itself refuses a link (`O_NOFOLLOW`; on Windows the handle of the link itself, which is refused), even when the metadata it was handed
    /// is the link target's own.
    #[test]
    fn the_key_is_opened_without_following_a_link() {
        let home = Home::new("nofollow");
        fs::write(home.outside(), random_hex().unwrap()).unwrap();
        if !link_file(&home.outside(), &home.key()) {
            return;
        }
        let target = fs::metadata(home.outside()).unwrap();
        assert!(open_checked(&home.key(), &target).is_err(), "the key was opened through a link");
    }

    /// What was opened must be the file the link check described (device and inode), so a swap between the two is refused.
    #[cfg(unix)]
    #[test]
    fn a_file_swapped_in_after_the_check_is_refused() {
        let home = Home::new("swapped");
        let other = home.0.join("other.txt");
        fs::write(&other, "other").unwrap();
        fs::write(home.key(), random_hex().unwrap()).unwrap();
        let described = fs::symlink_metadata(&other).unwrap();
        assert!(open_checked(&home.key(), &described).is_err(), "a different file than the one checked was read");
        assert!(open_checked(&home.key(), &fs::symlink_metadata(home.key()).unwrap()).is_ok());
    }

    /// The link check refuses a link before any open: its own warning (not "unreadable", which a refused open would log) names it.
    #[test]
    fn a_link_is_refused_at_the_link_check_before_any_open() {
        let home = Home::new("link-check");
        fs::write(home.outside(), random_hex().unwrap()).unwrap();
        if !link_file(&home.outside(), &home.key()) {
            return;
        }
        let log = logged(|| assert!(read_existing(&home.key()).is_none()));
        assert!(log.contains("not a regular file"), "the link was not stopped by the link check: {log}");
    }

    /// Makes a FIFO at `path`.
    #[cfg(unix)]
    #[allow(clippy::disallowed_methods, reason = "the test makes a pipe with the system's own mkfifo")]
    fn make_fifo(path: &Path) {
        let made = std::process::Command::new("mkfifo").arg(path).output().unwrap();
        assert!(made.status.success(), "mkfifo: {}", String::from_utf8_lossy(&made.stderr));
    }

    /// Runs `call` on its own thread and returns what it returned. A call that is still blocked after a generous bound (the bound is only how long a failure
    /// may take, never a wait a pass depends on) fails the test; the pipe is first opened from both ends without waiting, so a call blocked opening it
    /// for either end is released, and the thread is left to finish by itself.
    #[cfg(unix)]
    fn returns_without_waiting_on<T: Send + 'static>(fifo: &Path, call: impl FnOnce() -> T + Send + 'static) -> T {
        use std::os::unix::fs::OpenOptionsExt;
        let (sender, receiver) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || drop(sender.send(call())));
        let Ok(value) = receiver.recv_timeout(Duration::from_secs(30)) else {
            let reader = OpenOptions::new().read(true).custom_flags(libc::O_NONBLOCK).open(fifo);
            let writer = OpenOptions::new().write(true).custom_flags(libc::O_NONBLOCK).open(fifo);
            drop((reader, writer, worker));
            panic!("the call blocked on the pipe");
        };
        let _ = worker.join();
        value
    }

    #[cfg(unix)]
    #[test]
    fn a_pipe_at_the_key_path_is_replaced_by_a_key_without_blocking() {
        let home = Home::new("fifo-slot");
        make_fifo(&home.key());
        let key = home.key();
        let secret = returns_without_waiting_on(&home.key(), move || LoopbackSecret::load_or_create(&key, RETRY));
        assert_fresh_key(&home, &secret.unwrap());
        assert!(fs::metadata(home.key()).unwrap().is_file(), "the pipe is still in the key's slot");
    }

    /// A pipe swapped in after the link check must not block the open (`O_NONBLOCK`): it is then refused, because it is not the file that was checked.
    #[cfg(unix)]
    #[test]
    fn a_pipe_swapped_in_after_the_check_does_not_block_the_open_and_is_refused() {
        let home = Home::new("fifo-swapped");
        let checked = home.0.join("checked.txt");
        fs::write(&checked, random_hex().unwrap()).unwrap();
        make_fifo(&home.key());
        let (key, described) = (home.key(), fs::symlink_metadata(&checked).unwrap());
        let opened = returns_without_waiting_on(&home.key(), move || open_checked(&key, &described).map(drop));
        assert!(opened.is_err(), "a pipe was opened as the key");
    }

    /// The handle must be a regular file even when the metadata it is compared with is the pipe's own (same device and inode).
    #[cfg(unix)]
    #[test]
    fn a_pipe_is_refused_even_when_it_is_the_file_that_was_checked() {
        let home = Home::new("fifo-checked");
        make_fifo(&home.key());
        let (key, described) = (home.key(), fs::symlink_metadata(home.key()).unwrap());
        let opened = returns_without_waiting_on(&home.key(), move || open_checked(&key, &described).map(drop));
        assert!(opened.is_err(), "a pipe was opened as the key");
    }

    #[cfg(unix)]
    #[test]
    fn the_secret_file_is_owner_only_not_world_readable() {
        use std::os::unix::fs::PermissionsExt;
        let home = Home::new("mode");
        LoopbackSecret::load_or_create(&home.key(), RETRY).unwrap();
        assert_eq!(fs::metadata(home.key()).unwrap().permissions().mode() & 0o777, 0o600);
    }

    #[cfg(unix)]
    #[test]
    fn an_empty_file_that_was_world_readable_is_replaced_by_an_owner_only_key() {
        use std::os::unix::fs::PermissionsExt;
        let home = Home::new("empty-mode");
        fs::write(home.key(), "").unwrap();
        fs::set_permissions(home.key(), fs::Permissions::from_mode(0o644)).unwrap();
        LoopbackSecret::load_or_create(&home.key(), RETRY).unwrap();
        assert_eq!(fs::metadata(home.key()).unwrap().permissions().mode() & 0o777, 0o600);
    }
}
