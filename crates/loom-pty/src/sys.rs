//! Two host queries the trust lock needs and `std` cannot answer: whether a recorded pid is confirmed gone, and which file a path really is.
//!
//! Both fail toward "do not break the lock": every error, every unknown code and every ambiguity reads as "not confirmed dead" or as an
//! error the caller treats as a different file.

#![allow(clippy::disallowed_methods, reason = "synchronous queries; the lock code that calls them runs on the blocking pool")]

use std::io;
use std::path::Path;

/// What `stat` calls `st_dev` and `st_ino` (libuv fills the same two fields on Windows from the volume serial number and the file index), so
/// two paths that name the same file and a file that was removed and created again compare as TS's incarnation guard does.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FileIdentity {
    pub dev: u64,
    pub ino: u64,
}

/// What one `stat` shows of a file: its identity, its modification time (ms since the epoch, negative before it) and its hard-link count
/// (`st_nlink`, `nNumberOfLinks`) and whether it is a directory (`isDirectory()`, `FILE_ATTRIBUTE_DIRECTORY`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FileStat {
    pub identity: FileIdentity,
    pub mtime_ms: i64,
    pub nlink: u64,
    pub is_dir: bool,
}

/// The same facts as [`file_stat`], read from a file that is already open, so they describe that file whatever its path names now.
pub fn handle_stat(file: &std::fs::File) -> io::Result<FileStat> {
    handle_stat_impl(file)
}

/// The identity and mtime of the file at `path`, links followed (`fs.statSync`), both read from one open file so they describe one file.
pub fn file_stat(path: &Path) -> io::Result<FileStat> {
    file_stat_impl(path)
}

/// The index of the file `file` is an open handle of (`fstat`). On Windows this is the file index of that handle, the same number
/// `file_stat` reports for the path, so a file created and later looked up by path compare equal. Only the index is offered because the
/// TS incarnation guard compares nothing more (`1e2bdb9c`: a Node handle's `dev` and a path's differ on NTFS); in Rust `handle_stat` and
/// `file_stat` both read `GetFileInformationByHandle` and agree on `dev` too (`docs/decisions/9b812231-*`).
pub fn handle_ino(file: &std::fs::File) -> io::Result<u64> {
    handle_ino_impl(file)
}

/// True only when `pid` is certainly no longer a process: `kill(pid, 0)` answers ESRCH on POSIX, and on Windows `OpenProcess` refuses with
/// `ERROR_INVALID_PARAMETER` or the process object is signalled (what libuv's `uv_kill(pid, 0)` reports as ESRCH). A permission error, an
/// unknown error, pid 0 and a pid beyond `i32::MAX` are all "not confirmed dead": Node's `process.kill` refuses such a pid with
/// `ERR_INVALID_ARG_TYPE` before any syscall, which is not ESRCH, so a garbage holder pid never breaks a live lock.
pub fn pid_is_confirmed_dead(pid: u32) -> bool {
    i32::try_from(pid).is_ok_and(|pid| pid != 0 && pid_is_confirmed_dead_impl(pid))
}

#[cfg(unix)]
fn stat_of(meta: &std::fs::Metadata) -> FileStat {
    use std::os::unix::fs::MetadataExt;
    let mtime_ms = meta.mtime().saturating_mul(1000).saturating_add(meta.mtime_nsec() / 1_000_000);
    FileStat { identity: FileIdentity { dev: meta.dev(), ino: meta.ino() }, mtime_ms, nlink: meta.nlink(), is_dir: meta.is_dir() }
}

#[cfg(unix)]
fn file_stat_impl(path: &Path) -> io::Result<FileStat> {
    Ok(stat_of(&std::fs::metadata(path)?))
}

#[cfg(unix)]
fn handle_stat_impl(file: &std::fs::File) -> io::Result<FileStat> {
    Ok(stat_of(&file.metadata()?))
}

#[cfg(unix)]
fn handle_ino_impl(file: &std::fs::File) -> io::Result<u64> {
    use std::os::unix::fs::MetadataExt;
    Ok(file.metadata()?.ino())
}

#[cfg(unix)]
fn pid_is_confirmed_dead_impl(pid: i32) -> bool {
    if pid == 0 {
        return false;
    }
    // SAFETY: `kill` with signal 0 sends nothing and only reports whether `pid` exists; the arguments are plain integers.
    let rc = unsafe { libc::kill(pid, 0) };
    rc == -1 && io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
}

#[cfg(windows)]
fn by_handle_info(file: &std::fs::File) -> io::Result<windows_sys::Win32::Storage::FileSystem::BY_HANDLE_FILE_INFORMATION> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION};

    // SAFETY: `BY_HANDLE_FILE_INFORMATION` is plain integers; all-zero is a valid value.
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    // SAFETY: `file` owns a live file handle for the whole call and `info` is a valid, writable out-pointer.
    let ok = unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(info)
}

#[cfg(windows)]
fn file_index(info: &windows_sys::Win32::Storage::FileSystem::BY_HANDLE_FILE_INFORMATION) -> u64 {
    (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow)
}

#[cfg(windows)]
fn handle_ino_impl(file: &std::fs::File) -> io::Result<u64> {
    Ok(file_index(&by_handle_info(file)?))
}

#[cfg(windows)]
fn file_stat_impl(path: &Path) -> io::Result<FileStat> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{FILE_FLAG_BACKUP_SEMANTICS, FILE_READ_ATTRIBUTES};

    // Attribute access only, so a lock holder's handle that denies read sharing does not block the look, and the default full share mode.
    // Backup semantics is what lets Windows open a directory at all (`fs.statSync` of one); it changes nothing for a file.
    let file = std::fs::OpenOptions::new().access_mode(FILE_READ_ATTRIBUTES).custom_flags(FILE_FLAG_BACKUP_SEMANTICS).open(path)?;
    handle_stat_impl(&file)
}

#[cfg(windows)]
fn handle_stat_impl(file: &std::fs::File) -> io::Result<FileStat> {
    /// 100 ns ticks per millisecond, and the milliseconds from 1601-01-01 (the `FILETIME` epoch) to 1970-01-01.
    const TICKS_PER_MS: u64 = 10_000;
    const EPOCH_DIFF_MS: i64 = 11_644_473_600_000;
    use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_DIRECTORY;
    let info = by_handle_info(file)?;
    let written = (u64::from(info.ftLastWriteTime.dwHighDateTime) << 32) | u64::from(info.ftLastWriteTime.dwLowDateTime);
    let mtime_ms = i64::try_from(written / TICKS_PER_MS).unwrap_or(i64::MAX).saturating_sub(EPOCH_DIFF_MS);
    Ok(FileStat {
        identity: FileIdentity { dev: u64::from(info.dwVolumeSerialNumber), ino: file_index(&info) },
        mtime_ms,
        nlink: u64::from(info.nNumberOfLinks),
        is_dir: info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0,
    })
}

#[cfg(windows)]
fn pid_is_confirmed_dead_impl(pid: i32) -> bool {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
    use windows_sys::Win32::Foundation::{ERROR_INVALID_PARAMETER, WAIT_OBJECT_0};
    use windows_sys::Win32::Storage::FileSystem::SYNCHRONIZE;
    use windows_sys::Win32::System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_QUERY_INFORMATION, PROCESS_TERMINATE};

    let Ok(pid) = u32::try_from(pid) else { return false };
    // SAFETY: `OpenProcess` takes plain integers and returns a new handle or null.
    let raw = unsafe { OpenProcess(PROCESS_TERMINATE | PROCESS_QUERY_INFORMATION | SYNCHRONIZE, 0, pid) };
    if raw.is_null() {
        return io::Error::last_os_error().raw_os_error() == i32::try_from(ERROR_INVALID_PARAMETER).ok();
    }
    // SAFETY: `raw` is a handle this function just opened and nothing else owns; the `OwnedHandle` closes it.
    let process = unsafe { OwnedHandle::from_raw_handle(raw as RawHandle) };
    // SAFETY: `process` is a live process handle with SYNCHRONIZE access; a zero timeout polls without blocking. As libuv does, a process
    // object that is signalled is a process that exited, whatever its exit code (an exit code of 259 included).
    unsafe { WaitForSingleObject(process.as_raw_handle(), 0) == WAIT_OBJECT_0 }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("pty-sys-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn the_running_test_process_is_not_confirmed_dead_and_pid_zero_never_is() {
        assert!(!pid_is_confirmed_dead(std::process::id()));
        assert!(!pid_is_confirmed_dead(0));
    }

    #[test]
    fn a_process_this_one_may_not_signal_is_alive_not_dead() {
        // Pid 1 (init) cannot be signalled by a non-root user (EPERM); pid 4 is the Windows System process (access denied on open).
        let pid = if cfg!(windows) { 4 } else { 1 };
        assert!(!pid_is_confirmed_dead(pid), "pid {pid} exists, so it is never confirmed dead");
    }

    #[test]
    fn a_process_that_exited_and_was_reaped_is_confirmed_dead() {
        let program = if cfg!(windows) { "cmd" } else { "true" };
        let args: &[&str] = if cfg!(windows) { &["/C", "exit", "0"] } else { &[] };
        let mut child = std::process::Command::new(program).args(args).spawn().unwrap();
        let pid = child.id();
        child.wait().unwrap();
        assert!(pid_is_confirmed_dead(pid), "pid {pid} was reaped, and no other process may have taken it within this test");
    }

    #[test]
    fn a_pid_beyond_what_the_platform_can_address_is_not_confirmed_dead() {
        assert!(!pid_is_confirmed_dead(u32::MAX));
    }

    #[test]
    fn a_file_keeps_its_identity_and_a_recreated_file_gets_another_while_the_old_one_is_still_held() {
        let dir = scratch("identity");
        let path = dir.join("lock");
        std::fs::write(&path, b"a").unwrap();
        let first = file_stat(&path).unwrap().identity;
        assert_eq!(first, file_stat(&path).unwrap().identity);
        let held = std::fs::File::open(&path).unwrap();
        // A file removed and created under the same name cannot get the held one's identity; on Windows the held handle blocks the remove,
        // so the comparison uses a second name instead.
        let other = dir.join("other");
        std::fs::write(&other, b"a").unwrap();
        assert_ne!(first, file_stat(&other).unwrap().identity);
        drop(held);
    }

    #[test]
    fn the_index_of_an_open_handle_is_the_index_the_path_reports() {
        let dir = scratch("handle-ino");
        let path = dir.join("lock");
        let file = std::fs::OpenOptions::new().write(true).create_new(true).open(&path).unwrap();
        let from_handle = handle_ino(&file).unwrap();
        assert_ne!(from_handle, 0);
        assert_eq!(from_handle, file_stat(&path).unwrap().identity.ino);
        let other = dir.join("other");
        std::fs::write(&other, b"a").unwrap();
        assert_ne!(from_handle, file_stat(&other).unwrap().identity.ino, "another file has another index");
    }

    #[test]
    fn the_link_count_follows_a_hard_link_and_an_open_handle_reports_what_the_path_reports() {
        let dir = scratch("nlink");
        let path = dir.join("file");
        std::fs::write(&path, b"a").unwrap();
        assert_eq!(file_stat(&path).unwrap().nlink, 1);
        let alias = dir.join("alias");
        std::fs::hard_link(&path, &alias).unwrap();
        assert_eq!(file_stat(&path).unwrap().nlink, 2);
        assert_eq!(file_stat(&alias).unwrap().nlink, 2);
        let open = std::fs::File::open(&path).unwrap();
        assert_eq!(handle_stat(&open).unwrap(), file_stat(&path).unwrap());
        std::fs::remove_file(&alias).unwrap();
        assert_eq!(handle_stat(&open).unwrap().nlink, 1);
    }

    #[test]
    fn a_directory_has_an_identity_and_another_directory_has_another() {
        let dir = scratch("directory");
        let (a, b) = (dir.join("a"), dir.join("b"));
        std::fs::create_dir_all(&a).unwrap();
        std::fs::create_dir_all(&b).unwrap();
        let first = file_stat(&a).unwrap().identity;
        assert_eq!(first, file_stat(&a).unwrap().identity);
        assert_ne!(first.ino, file_stat(&b).unwrap().identity.ino);
    }

    #[test]
    fn a_stat_says_whether_the_path_is_a_directory() {
        let dir = scratch("is-dir");
        let file = dir.join("file");
        std::fs::write(&file, b"a").unwrap();
        assert!(file_stat(&dir).unwrap().is_dir, "a directory reports is_dir");
        assert!(!file_stat(&file).unwrap().is_dir, "a file does not");
        assert!(!handle_stat(&std::fs::File::open(&file).unwrap()).unwrap().is_dir, "nor does an open file handle");
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_to_a_directory_is_a_directory_to_a_stat_that_follows_links() {
        let dir = scratch("is-dir-link");
        let target = dir.join("target");
        std::fs::create_dir_all(&target).unwrap();
        let link = dir.join("link");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        assert!(file_stat(&link).unwrap().is_dir);
    }

    #[test]
    fn a_missing_file_has_no_identity() {
        let dir = scratch("missing");
        assert!(file_stat(&dir.join("none")).is_err());
    }

    #[test]
    fn the_mtime_of_a_file_is_the_one_the_file_was_given() {
        let dir = scratch("mtime");
        let path = dir.join("lock");
        let when = std::time::UNIX_EPOCH + std::time::Duration::from_millis(1_700_000_123_456);
        let file = std::fs::File::create(&path).unwrap();
        file.set_modified(when).unwrap();
        drop(file);
        assert_eq!(file_stat(&path).unwrap().mtime_ms, 1_700_000_123_456);
    }

    #[test]
    fn a_pid_that_does_not_fit_an_int32_is_never_confirmed_dead_even_when_the_platform_would_call_it_absent() {
        for pid in [i32::MAX as u32 + 1, u32::MAX - 1] {
            assert!(!pid_is_confirmed_dead(pid), "pid {pid}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_file_held_open_with_no_sharing_can_still_be_statted() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = scratch("held");
        let path = dir.join("lock");
        std::fs::write(&path, b"a").unwrap();
        let _holder = std::fs::OpenOptions::new().read(true).share_mode(0).open(&path).unwrap();
        assert!(file_stat(&path).is_ok(), "attribute access is not refused by a handle that denies data sharing");
    }

    #[cfg(windows)]
    #[test]
    fn a_process_that_exited_with_code_259_is_confirmed_dead() {
        let mut child = std::process::Command::new("cmd").args(["/C", "exit", "259"]).spawn().unwrap();
        let pid = child.id();
        let status = child.wait().unwrap();
        assert_eq!(status.code(), Some(259));
        assert!(pid_is_confirmed_dead(pid), "pid {pid} exited with STILL_ACTIVE's value and is gone");
    }
}
