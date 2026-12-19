//! The OS account's home directory, found the way Node's `os.userInfo().homedir` finds it (libuv `uv_os_get_passwd`), so an overridden `HOME` or
//! `USERPROFILE` cannot move it. POSIX: `getpwuid_r(geteuid())`, `pw_dir`. Windows: `GetUserProfileDirectoryW` on the process token.
//! `None` when the lookup fails; the caller then fails closed on the env-derived home (`real_home::refusal`).

use std::path::PathBuf;

pub fn account_home() -> Option<PathBuf> {
    imp::account_home()
}

#[cfg(unix)]
mod imp {
    use std::ffi::{CStr, OsString};
    use std::os::unix::ffi::OsStringExt;
    use std::path::PathBuf;

    const START_BYTES: usize = 1024;
    const MAX_BYTES: usize = 1 << 20;

    pub fn account_home() -> Option<PathBuf> {
        // SAFETY: `geteuid` takes no arguments and cannot fail.
        let uid = unsafe { libc::geteuid() };
        let mut buffer = vec![0u8; START_BYTES];
        loop {
            // SAFETY: `passwd` is plain C data (integers and pointers); all-zero is a valid value, and `getpwuid_r` overwrites it.
            let mut entry: libc::passwd = unsafe { std::mem::zeroed() };
            let mut found: *mut libc::passwd = std::ptr::null_mut();
            // SAFETY: `entry`, `buffer` and `found` outlive the call, and the buffer length passed is its real length.
            let code = unsafe { libc::getpwuid_r(uid, &mut entry, buffer.as_mut_ptr().cast(), buffer.len(), &mut found) };
            if code == libc::ERANGE && buffer.len() < MAX_BYTES {
                buffer.resize(buffer.len() * 2, 0);
                continue;
            }
            if code != 0 || found.is_null() || entry.pw_dir.is_null() {
                return None;
            }
            // SAFETY: on success `pw_dir` points at a NUL-terminated string inside `buffer`, which is alive and unmodified here.
            let dir = unsafe { CStr::from_ptr(entry.pw_dir) }.to_bytes().to_vec();
            return (!dir.is_empty()).then(|| PathBuf::from(OsString::from_vec(dir)));
        }
    }
}

#[cfg(windows)]
mod imp {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use std::path::PathBuf;

    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::Security::TOKEN_READ;
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
    use windows_sys::Win32::UI::Shell::GetUserProfileDirectoryW;

    pub fn account_home() -> Option<PathBuf> {
        let mut token: HANDLE = std::ptr::null_mut();
        // SAFETY: `GetCurrentProcess` is a pseudo-handle that needs no closing; `token` is a valid out pointer.
        if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_READ, &mut token) } == 0 {
            return None;
        }
        let dir = profile_directory(token);
        // SAFETY: `token` was opened above and is closed exactly once.
        unsafe { CloseHandle(token) };
        dir
    }

    fn profile_directory(token: HANDLE) -> Option<PathBuf> {
        let mut size: u32 = 0;
        // SAFETY: a null buffer with a zero size asks for the required length (in characters, NUL included) and fails with that length in `size`.
        unsafe { GetUserProfileDirectoryW(token, std::ptr::null_mut(), &mut size) };
        for _ in 0..3 {
            if size == 0 {
                return None;
            }
            let mut buffer = vec![0u16; size as usize];
            // SAFETY: `buffer` holds `size` characters and `size` is passed by pointer, as the call requires.
            let done = unsafe { GetUserProfileDirectoryW(token, buffer.as_mut_ptr(), &mut size) };
            if done != 0 {
                let text = &buffer[..buffer.iter().position(|c| *c == 0).unwrap_or(buffer.len())];
                return (!text.is_empty()).then(|| PathBuf::from(OsString::from_wide(text)));
            }
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn the_account_home_is_an_absolute_existing_directory() {
        let Some(home) = account_home() else {
            loom_contract::test_support::skip("this uid has no passwd entry (an unmapped container uid)");
            return;
        };
        assert!(home.is_absolute(), "{}", home.display());
        assert!(home.is_dir(), "{}", home.display());
    }

    /// The independent OS answer: `getent passwd <uid>`, field 6, for the uid `id -u` names. Neither reads the environment.
    #[cfg(unix)]
    #[test]
    fn the_account_home_is_the_passwd_entry_of_the_effective_uid() {
        let run = |program: &str, args: &[&str]| {
            let out = std::process::Command::new(program).args(args).output().ok().filter(|o| o.status.success())?;
            Some(String::from_utf8_lossy(&out.stdout).trim().to_owned()).filter(|s| !s.is_empty())
        };
        let entry = run("id", &["-u"]).and_then(|uid| run("getent", &["passwd", &uid]));
        let Some(dir) = entry.as_deref().and_then(|line| line.split(':').nth(5)).filter(|d| !d.is_empty()) else {
            loom_contract::test_support::skip("no `getent passwd` answer for this uid (getent absent or the uid unmapped)");
            return;
        };
        let found = account_home().expect("getent knows this uid, so the lookup must too");
        assert_eq!(std::fs::canonicalize(&found).ok(), std::fs::canonicalize(dir).ok(), "{} vs {dir}", found.display());
    }

    #[cfg(windows)]
    #[test]
    fn the_account_home_is_an_absolute_existing_directory() {
        let home = account_home().expect("this account has a home");
        assert!(home.is_absolute(), "{}", home.display());
        assert!(home.is_dir(), "{}", home.display());
    }

    /// An independent answer: in a normal session the account's home is the one the environment names, compared as the same directory. This
    /// assumes a non-container runner, where the profile directory and `USERPROFILE` are the same directory.
    #[cfg(windows)]
    #[test]
    fn the_account_home_is_the_directory_the_environment_names() {
        let named = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(std::path::PathBuf::from);
        let Some(named) = named else { return };
        let found = account_home().expect("this account has a home");
        assert_eq!(std::fs::canonicalize(&found).ok(), std::fs::canonicalize(&named).ok(), "{} vs {}", found.display(), named.display());
    }
}
