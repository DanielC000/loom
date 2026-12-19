//! The `code` Node gives a failed filesystem call (`err.code`: `"EACCES"`, `"EISDIR"`), which the skill scan's event and dedupe keys persist
//! (service.ts:14836-14897, permission-scan.ts:179/246/255), and which decides whether a `SKILL.md` is missing or unreadable (`ENOENT` only,
//! permission-scan.ts:180, 247). On unix Node's code is the libc symbolic name of the errno when libuv's `UV_ERRNO_MAP` names it; on Windows it is the
//! name of the libuv error that `uv_translate_sys_error` makes of the Win32 code. An error that carries no OS code has no `code` (`None`, Node's
//! `null`).
//!
//! This is a port of libuv's translation for the Win32 errors a filesystem call returns, so it differs from Node exactly where Rust's `std` calls
//! a different Win32 API than libuv does for the same operation: `read_dir` fails with `ERROR_DIRECTORY` (267) from `FindFirstFileExW` on a path that
//! is a file, which libuv's general table reads as `ENOENT` but which Node's own `scandir` reports as `ENOTDIR` (see [`node_scandir_error_code`]).
//! A code the table lacks is the reference's own: `UNKNOWN` on Windows (`UV_UNKNOWN`) and `Unknown system error -N` on unix (`uv.errname`'s fallback,
//! which is what Node prints for an errno `UV_ERRNO_MAP` does not list, such as `ESTALE`).
//! Verified: the names against libuv v1.48.0 `include/uv.h` (`UV_ERRNO_MAP`) and `src/win/error.c`, and the three Windows codes of the real-error
//! tests against Node 22 on a Windows host. NOT verified: the unix table against a running Node, and the Windows table's rows beyond those three.

use std::io;

/// Node's `err.code` for an I/O error, `None` when the error has no OS code.
pub fn node_error_code(error: &io::Error) -> Option<String> {
    error.raw_os_error().map(os_code)
}

/// Node's `err.code` for a failed `readdir`/`scandir`. Rust's `read_dir` on Windows calls `FindFirstFileExW`, which answers `ERROR_DIRECTORY` (267)
/// for a path that is a file; Node's `scandir` opens the directory first and reports `ENOTDIR`. The mapping lives here, at the one call kind that
/// differs, and not in the table, because 267 from any other call (`CreateFileW`) really is libuv's `ENOENT`.
pub fn node_scandir_error_code(error: &io::Error) -> Option<String> {
    #[cfg(windows)]
    {
        if error.raw_os_error() == Some(267) {
            return Some("ENOTDIR".to_owned());
        }
    }
    node_error_code(error)
}

/// What the reference calls missing: a code of exactly `ENOENT`, never merely a "not found" kind.
pub fn is_enoent(code: Option<&str>) -> bool {
    code == Some("ENOENT")
}

#[cfg(unix)]
fn os_code(raw: i32) -> String {
    // The fs-reachable names of libuv's `UV_ERRNO_MAP` (v1.48.0); an errno it does not list is `Unknown system error -N` in Node.
    #[rustfmt::skip]
    const TABLE: &[(i32, &str)] = &[
        (libc::E2BIG, "E2BIG"), (libc::EACCES, "EACCES"), (libc::EAGAIN, "EAGAIN"), (libc::EBADF, "EBADF"), (libc::EBUSY, "EBUSY"),
        (libc::ECANCELED, "ECANCELED"), (libc::EEXIST, "EEXIST"), (libc::EFAULT, "EFAULT"), (libc::EFBIG, "EFBIG"), (libc::EILSEQ, "EILSEQ"),
        (libc::EINTR, "EINTR"), (libc::EINVAL, "EINVAL"), (libc::EIO, "EIO"), (libc::EISDIR, "EISDIR"), (libc::ELOOP, "ELOOP"),
        (libc::EMFILE, "EMFILE"), (libc::EMLINK, "EMLINK"), (libc::ENAMETOOLONG, "ENAMETOOLONG"), (libc::ENFILE, "ENFILE"),
        (libc::ENODATA, "ENODATA"), (libc::ENODEV, "ENODEV"), (libc::ENOENT, "ENOENT"), (libc::ENOMEM, "ENOMEM"), (libc::ENOSPC, "ENOSPC"),
        (libc::ENOSYS, "ENOSYS"), (libc::ENOTCONN, "ENOTCONN"), (libc::ENOTDIR, "ENOTDIR"), (libc::ENOTEMPTY, "ENOTEMPTY"),
        (libc::ENOTSUP, "ENOTSUP"), (libc::ENOTTY, "ENOTTY"), (libc::ENXIO, "ENXIO"), (libc::EOVERFLOW, "EOVERFLOW"), (libc::EPERM, "EPERM"),
        (libc::EPIPE, "EPIPE"), (libc::EPROTO, "EPROTO"), (libc::ERANGE, "ERANGE"), (libc::EROFS, "EROFS"), (libc::ESPIPE, "ESPIPE"),
        (libc::ESRCH, "ESRCH"), (libc::ETIMEDOUT, "ETIMEDOUT"), (libc::ETXTBSY, "ETXTBSY"), (libc::EXDEV, "EXDEV"),
    ];
    match TABLE.iter().find(|(errno, _)| *errno == raw) {
        Some((_, name)) => (*name).to_owned(),
        None => format!("Unknown system error {}", -i64::from(raw)),
    }
}

/// libuv's `uv_translate_sys_error` (src/win/error.c, v1.48.0), every case that is not a Winsock error, in the table's own grouping by result.
#[cfg(windows)]
fn os_code(raw: i32) -> String {
    use self::win32::*;
    let name = match raw as u32 {
        ERROR_NOACCESS | ERROR_ELEVATION_REQUIRED | ERROR_CANT_ACCESS_FILE => "EACCES",
        ERROR_ADDRESS_ALREADY_ASSOCIATED => "EADDRINUSE",
        ERROR_INVALID_FLAGS | ERROR_INVALID_HANDLE => "EBADF",
        ERROR_LOCK_VIOLATION | ERROR_PIPE_BUSY | ERROR_SHARING_VIOLATION => "EBUSY",
        ERROR_OPERATION_ABORTED => "ECANCELED",
        ERROR_NO_UNICODE_TRANSLATION => "ECHARSET",
        ERROR_CONNECTION_ABORTED => "ECONNABORTED",
        ERROR_CONNECTION_REFUSED => "ECONNREFUSED",
        ERROR_NETNAME_DELETED => "ECONNRESET",
        ERROR_ALREADY_EXISTS | ERROR_FILE_EXISTS => "EEXIST",
        ERROR_BUFFER_OVERFLOW => "EFAULT",
        ERROR_HOST_UNREACHABLE => "EHOSTUNREACH",
        ERROR_INSUFFICIENT_BUFFER | ERROR_INVALID_DATA | ERROR_INVALID_PARAMETER | ERROR_SYMLINK_NOT_SUPPORTED => "EINVAL",
        ERROR_BEGINNING_OF_MEDIA
        | ERROR_BUS_RESET
        | ERROR_CRC
        | ERROR_DEVICE_DOOR_OPEN
        | ERROR_DEVICE_REQUIRES_CLEANING
        | ERROR_DISK_CORRUPT
        | ERROR_EOM_OVERFLOW
        | ERROR_FILEMARK_DETECTED
        | ERROR_GEN_FAILURE
        | ERROR_INVALID_BLOCK_LENGTH
        | ERROR_IO_DEVICE
        | ERROR_NO_DATA_DETECTED
        | ERROR_NO_SIGNAL_SENT
        | ERROR_OPEN_FAILED
        | ERROR_SETMARK_DETECTED
        | ERROR_SIGNAL_REFUSED => "EIO",
        ERROR_CANT_RESOLVE_FILENAME => "ELOOP",
        ERROR_TOO_MANY_OPEN_FILES => "EMFILE",
        ERROR_FILENAME_EXCED_RANGE => "ENAMETOOLONG",
        ERROR_NETWORK_UNREACHABLE => "ENETUNREACH",
        ERROR_BAD_PATHNAME
        | ERROR_DIRECTORY
        | ERROR_ENVVAR_NOT_FOUND
        | ERROR_FILE_NOT_FOUND
        | ERROR_INVALID_NAME
        | ERROR_INVALID_DRIVE
        | ERROR_INVALID_REPARSE_DATA
        | ERROR_MOD_NOT_FOUND
        | ERROR_PATH_NOT_FOUND => "ENOENT",
        ERROR_NOT_ENOUGH_MEMORY | ERROR_OUTOFMEMORY => "ENOMEM",
        ERROR_CANNOT_MAKE | ERROR_DISK_FULL | ERROR_EA_TABLE_FULL | ERROR_END_OF_MEDIA | ERROR_HANDLE_DISK_FULL => "ENOSPC",
        ERROR_NOT_CONNECTED => "ENOTCONN",
        ERROR_DIR_NOT_EMPTY => "ENOTEMPTY",
        ERROR_NOT_SUPPORTED => "ENOTSUP",
        ERROR_BROKEN_PIPE => "EOF",
        ERROR_ACCESS_DENIED | ERROR_PRIVILEGE_NOT_HELD => "EPERM",
        ERROR_BAD_PIPE | ERROR_NO_DATA | ERROR_PIPE_NOT_CONNECTED => "EPIPE",
        ERROR_WRITE_PROTECT => "EROFS",
        ERROR_SEM_TIMEOUT => "ETIMEDOUT",
        ERROR_NOT_SAME_DEVICE => "EXDEV",
        ERROR_INVALID_FUNCTION => "EISDIR",
        ERROR_META_EXPANSION_TOO_LONG => "E2BIG",
        _ => "UNKNOWN",
    };
    name.to_owned()
}

#[cfg(windows)]
mod win32;

#[cfg(test)]
mod tests;
