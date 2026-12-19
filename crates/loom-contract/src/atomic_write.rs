//! One atomic file write for every crate: the content goes to a temp file next to the target and is renamed over it. A rename that fails
//! the way a briefly held handle does (an antivirus, an indexer, a reader that has the target open) is retried a bounded number of times.
//! TS: `writeJsonAtomic` and `isTransientFsError` (`write-json-atomic.ts`).
//!
//! Synchronous: async callers run it on the blocking pool. The two seams (rename and sleep) are parameters so a test drives every branch.

#![allow(
    clippy::disallowed_methods,
    reason = "synchronous filesystem work that every caller runs on the blocking pool; the sleep is the retry backoff"
)]

use std::ffi::OsString;
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

/// How often the rename is retried when the caller does not pass its own limit (`LOOM_TRANSIENT_FS_RETRY_LIMIT` unset).
pub const DEFAULT_RETRY_LIMIT: u32 = 12;

/// The longest pause between two rename attempts.
const BACKOFF_CEILING_MS: u64 = 50;

/// Windows error codes that mean "someone holds the file": access denied (libuv reports EPERM), sharing violation (EBUSY), lock violation.
const WINDOWS_TRANSIENT_CODES: [i32; 3] = [5, 32, 33];

/// EPERM, EACCES and EBUSY on POSIX, and on Windows the three codes a held handle produces.
pub fn is_transient_fs_error(error: &io::Error) -> bool {
    is_transient_on(error, cfg!(windows))
}

/// [`is_transient_fs_error`] under an explicit platform rule, so both rules are testable on one host.
pub fn is_transient_on(error: &io::Error, windows: bool) -> bool {
    matches!(error.kind(), io::ErrorKind::PermissionDenied | io::ErrorKind::ResourceBusy)
        || (windows && error.raw_os_error().is_some_and(|code| WINDOWS_TRANSIENT_CODES.contains(&code)))
}

/// The pause before retry number `attempt` (counted from 0): 1, 2, 4, 8, 16, 32, then 50 ms.
pub fn retry_backoff(attempt: u32) -> Duration {
    Duration::from_millis((1u64 << attempt.min(6)).min(BACKOFF_CEILING_MS))
}

/// `<file>.<pid>.<n>.loom.tmp`: a name no other call or process shares.
pub fn unique_tmp_path(file: &Path) -> PathBuf {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let mut name: OsString = file.as_os_str().to_owned();
    name.push(format!(".{}.{}.loom.tmp", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
    PathBuf::from(name)
}

/// Writes `content` to `tmp` (POSIX mode `mode` at create, ignored on Windows), then renames it over `file`. A transient rename failure is
/// retried up to `retry_limit` times with [`retry_backoff`] between the tries; a terminal failure, or a failed write, removes the temp file.
pub fn commit_tmp(
    tmp: &Path,
    file: &Path,
    content: &[u8],
    mode: Option<u32>,
    retry_limit: u32,
    rename: &mut dyn FnMut(&Path, &Path) -> io::Result<()>,
    sleep: &mut dyn FnMut(Duration),
) -> io::Result<()> {
    let mut file_handle = open_tmp(tmp, mode)?;
    if let Err(e) = file_handle.write_all(content) {
        drop(file_handle);
        let _ = fs::remove_file(tmp);
        return Err(e);
    }
    drop(file_handle);
    rename_retrying(tmp, file, retry_limit, rename, sleep)
}

/// Renames `tmp` over `file`. A transient failure is retried up to `retry_limit` times with [`retry_backoff`] between the tries; a terminal one removes `tmp`.
pub fn rename_retrying(
    tmp: &Path,
    file: &Path,
    retry_limit: u32,
    rename: &mut dyn FnMut(&Path, &Path) -> io::Result<()>,
    sleep: &mut dyn FnMut(Duration),
) -> io::Result<()> {
    let mut attempt = 0;
    loop {
        match rename(tmp, file) {
            Ok(()) => return Ok(()),
            Err(e) if attempt < retry_limit && is_transient_fs_error(&e) => {
                sleep(retry_backoff(attempt));
                attempt += 1;
            }
            Err(e) => {
                let _ = fs::remove_file(tmp);
                return Err(e);
            }
        }
    }
}

/// Creates `tmp` only if nothing is at that name: a file or link planted there is an error, never followed, and never removed.
fn open_tmp(tmp: &Path, mode: Option<u32>) -> io::Result<fs::File> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    set_mode(&mut options, mode);
    options.open(tmp)
}

#[cfg(unix)]
fn set_mode(options: &mut fs::OpenOptions, mode: Option<u32>) {
    if let Some(mode) = mode {
        std::os::unix::fs::OpenOptionsExt::mode(options, mode);
    }
}

#[cfg(not(unix))]
fn set_mode(_: &mut fs::OpenOptions, _: Option<u32>) {}

/// The whole write: the parents are created, a unique temp file is written and renamed over `file`.
pub fn write_file_atomic(file: &Path, content: &[u8], mode: Option<u32>, retry_limit: u32) -> io::Result<()> {
    if let Some(parent) = file.parent().filter(|p| !p.as_os_str().is_empty()) {
        fs::create_dir_all(parent)?;
    }
    let tmp = unique_tmp_path(file);
    commit_tmp(&tmp, file, content, mode, retry_limit, &mut |from, to| fs::rename(from, to), &mut std::thread::sleep)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("aw-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn transient() -> io::Error {
        io::Error::from(io::ErrorKind::PermissionDenied)
    }

    /// Runs `commit_tmp` with a rename that fails `fails` times, and returns the result with the recorded sleeps in ms and the rename count.
    fn run(fails: u32, error: fn() -> io::Error, limit: u32) -> (io::Result<()>, Vec<u64>, u32, PathBuf) {
        let dir = scratch(&format!("run-{fails}-{limit}-{}", COUNTER.fetch_add(1, Ordering::Relaxed)));
        let file = dir.join("target.json");
        fs::write(&file, b"old").unwrap();
        let tmp = dir.join("target.json.tmp");
        let mut sleeps = Vec::new();
        let mut calls = 0;
        let result = commit_tmp(
            &tmp,
            &file,
            b"new",
            None,
            limit,
            &mut |from, to| {
                calls += 1;
                if calls <= fails {
                    return Err(error());
                }
                fs::rename(from, to)
            },
            &mut |d| sleeps.push(u64::try_from(d.as_millis()).unwrap()),
        );
        (result, sleeps, calls, dir)
    }

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    #[test]
    fn the_backoff_is_one_two_four_eight_sixteen_thirty_two_then_fifty() {
        let ms: Vec<u64> = (0..10).map(|a| u64::try_from(retry_backoff(a).as_millis()).unwrap()).collect();
        assert_eq!(ms, [1, 2, 4, 8, 16, 32, 50, 50, 50, 50]);
        assert_eq!(retry_backoff(u32::MAX), Duration::from_millis(50), "a huge attempt number neither overflows nor exceeds the ceiling");
    }

    #[test]
    fn a_rename_that_fails_twelve_times_lands_on_the_thirteenth_try_after_exactly_the_documented_sleeps() {
        let (result, sleeps, calls, dir) = run(12, transient, DEFAULT_RETRY_LIMIT);
        result.unwrap();
        assert_eq!(calls, 13);
        assert_eq!(sleeps, [1, 2, 4, 8, 16, 32, 50, 50, 50, 50, 50, 50]);
        assert_eq!(fs::read(dir.join("target.json")).unwrap(), b"new");
        assert!(!dir.join("target.json.tmp").exists());
    }

    #[test]
    fn a_rename_that_fails_thirteen_times_is_an_error_leaves_the_target_alone_and_removes_the_temp() {
        let (result, sleeps, calls, dir) = run(13, transient, DEFAULT_RETRY_LIMIT);
        assert!(result.is_err());
        assert_eq!(calls, 13, "the first try plus twelve retries, no fourteenth");
        assert_eq!(sleeps.len(), 12);
        assert_eq!(fs::read(dir.join("target.json")).unwrap(), b"old");
        assert!(!dir.join("target.json.tmp").exists());
    }

    #[test]
    fn the_retry_limit_decides_how_many_retries_there_are() {
        for (limit, expected_calls) in [(0u32, 1u32), (1, 2), (2, 3), (50, 51)] {
            let (result, sleeps, calls, _) = run(u32::MAX, transient, limit);
            assert!(result.is_err());
            assert_eq!((calls, sleeps.len() as u32), (expected_calls, limit), "limit {limit}");
        }
    }

    #[test]
    fn a_failure_that_is_not_transient_is_never_retried_and_removes_the_temp() {
        let (result, sleeps, calls, dir) = run(1, || io::Error::from(io::ErrorKind::NotFound), DEFAULT_RETRY_LIMIT);
        assert_eq!(result.unwrap_err().kind(), io::ErrorKind::NotFound);
        assert_eq!((calls, sleeps.len()), (1, 0));
        assert!(!dir.join("target.json.tmp").exists());
        assert_eq!(fs::read(dir.join("target.json")).unwrap(), b"old");
    }

    #[test]
    fn busy_and_permission_denied_are_transient_everywhere_and_the_windows_codes_only_on_windows() {
        assert!(is_transient_on(&io::Error::from(io::ErrorKind::PermissionDenied), false));
        assert!(is_transient_on(&io::Error::from(io::ErrorKind::ResourceBusy), false));
        assert!(!is_transient_on(&io::Error::from(io::ErrorKind::NotFound), true));
        for code in [5, 32, 33] {
            assert!(is_transient_on(&io::Error::from_raw_os_error(code), true), "raw {code} on Windows");
        }
        assert!(!is_transient_on(&io::Error::from_raw_os_error(2), true), "ERROR_FILE_NOT_FOUND is not transient");
        assert!(!is_transient_on(&io::Error::from_raw_os_error(34), true));
        // Raw 33 and 34 are not a Windows code on POSIX: only the kind decides there.
        #[cfg(windows)]
        assert!(is_transient_fs_error(&io::Error::from_raw_os_error(33)));
    }

    #[test]
    fn the_temp_exists_with_the_content_when_the_rename_starts_and_is_gone_after_a_terminal_failure() {
        let dir = scratch("tmp-present");
        let (tmp, file) = (dir.join("t.tmp"), dir.join("t.json"));
        let mut seen = None;
        let result = commit_tmp(
            &tmp,
            &file,
            b"new",
            None,
            DEFAULT_RETRY_LIMIT,
            &mut |from, _| {
                seen = Some(fs::read(from));
                Err(io::Error::from(io::ErrorKind::NotFound))
            },
            &mut |_| {},
        );
        assert!(result.is_err());
        assert_eq!(seen.unwrap().unwrap(), b"new", "the failure came after the temp was written, so removing it is what is under test");
        assert!(!tmp.exists());
        assert!(!file.exists());
    }

    /// Named gap: a `write_all` failure after the temp was created has no seam to inject through, so that removal is not exercised here.
    #[test]
    fn a_temp_that_cannot_be_created_is_an_error_and_is_never_renamed() {
        let dir = scratch("tmpfail");
        let tmp = dir.join("no-such-dir").join("t.tmp");
        let mut renamed = false;
        let result = commit_tmp(
            &tmp,
            &dir.join("f"),
            b"x",
            None,
            DEFAULT_RETRY_LIMIT,
            &mut |_, _| {
                renamed = true;
                Ok(())
            },
            &mut |_| {},
        );
        assert!(result.is_err() && !renamed);
    }

    fn commit_never_renames(tmp: &Path, file: &Path) -> io::Result<()> {
        commit_tmp(tmp, file, b"new", None, 0, &mut |_, _| panic!("a refused temp is never renamed"), &mut |_| {})
    }

    #[test]
    fn a_file_already_at_the_temp_name_is_refused_and_left_alone() {
        let dir = scratch("tmp-exists");
        let (tmp, file) = (dir.join("t.tmp"), dir.join("t.json"));
        fs::write(&tmp, b"planted").unwrap();
        assert_eq!(commit_never_renames(&tmp, &file).unwrap_err().kind(), io::ErrorKind::AlreadyExists);
        assert_eq!(fs::read(&tmp).unwrap(), b"planted");
    }

    #[cfg(unix)]
    #[test]
    fn a_link_planted_at_the_temp_name_is_never_written_through() {
        let dir = scratch("tmp-link");
        let (tmp, file, victim) = (dir.join("t.tmp"), dir.join("t.json"), dir.join("victim"));
        fs::write(&victim, b"precious").unwrap();
        std::os::unix::fs::symlink(&victim, &tmp).unwrap();
        assert!(commit_never_renames(&tmp, &file).is_err());
        assert_eq!(fs::read(&victim).unwrap(), b"precious");
        assert!(tmp.symlink_metadata().is_ok(), "the planted link is not removed either");
    }

    #[test]
    fn every_temp_name_is_unique_and_names_the_target() {
        let a = unique_tmp_path(Path::new("x/y.json"));
        let b = unique_tmp_path(Path::new("x/y.json"));
        assert_ne!(a, b);
        assert!(a.to_string_lossy().starts_with("x/y.json.") || a.to_string_lossy().starts_with("x\\y.json."));
        assert!(a.to_string_lossy().ends_with(".loom.tmp"));
    }

    #[test]
    fn write_file_atomic_creates_the_parents_and_replaces_the_file_without_leaving_a_temp() {
        let dir = scratch("whole");
        let file = dir.join("a").join("b").join("f.json");
        write_file_atomic(&file, b"one", None, DEFAULT_RETRY_LIMIT).unwrap();
        write_file_atomic(&file, b"two", None, DEFAULT_RETRY_LIMIT).unwrap();
        assert_eq!(fs::read(&file).unwrap(), b"two");
        assert_eq!(fs::read_dir(file.parent().unwrap()).unwrap().count(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn a_file_is_created_with_the_requested_mode() {
        use std::os::unix::fs::PermissionsExt;
        let dir = scratch("mode");
        let file = dir.join("secret.json");
        write_file_atomic(&file, b"{}", Some(0o600), DEFAULT_RETRY_LIMIT).unwrap();
        assert_eq!(fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600);
    }

    #[cfg(windows)]
    #[test]
    fn a_target_held_open_without_sharing_is_replaced_once_the_holder_lets_go() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = scratch("held");
        let file = dir.join("held.json");
        fs::write(&file, b"old").unwrap();
        let mut holder = Some(fs::OpenOptions::new().read(true).share_mode(0).open(&file).unwrap());
        let tmp = unique_tmp_path(&file);
        let mut renames = 0;
        let mut sleeps = 0;
        commit_tmp(
            &tmp,
            &file,
            b"new",
            None,
            DEFAULT_RETRY_LIMIT,
            &mut |from, to| {
                renames += 1;
                fs::rename(from, to)
            },
            &mut |_| {
                sleeps += 1;
                drop(holder.take());
            },
        )
        .unwrap();
        assert!(renames >= 2 && sleeps >= 1, "the first rename must have hit the held handle: {renames} renames, {sleeps} sleeps");
        assert_eq!(fs::read(&file).unwrap(), b"new");
        assert!(!tmp.exists());
    }
}
