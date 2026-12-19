//! The one `unsafe` shim: the file handle SQLite holds for a connection's main database (`SQLITE_FCNTL_WIN32_GET_HANDLE`).

#![allow(unsafe_code, reason = "the Windows file handle of an open SQLite database exists only behind sqlite3_file_control")]

use std::ffi::c_void;
use std::fs::File;
use std::mem::ManuallyDrop;
use std::os::windows::io::{FromRawHandle, RawHandle};

use rusqlite::{ffi, Connection};

const INVALID_HANDLE_VALUE: isize = -1;

pub(crate) fn main_file(conn: &Connection) -> Result<ManuallyDrop<File>, String> {
    let mut raw: *mut c_void = std::ptr::null_mut();
    // SAFETY: `conn` is a live `&Connection`, so its `sqlite3` pointer is valid for this call; it is only passed to SQLite below, never kept.
    let db = unsafe { conn.handle() };
    // SAFETY: `db` is valid (above); "main" is a NUL-terminated literal; for this opcode SQLite writes one `HANDLE` (a pointer-sized value) through
    // the argument, which is the address of `raw`, a pointer-sized local that outlives the call.
    let rc =
        unsafe { ffi::sqlite3_file_control(db, c"main".as_ptr(), ffi::SQLITE_FCNTL_WIN32_GET_HANDLE, (&raw mut raw).cast::<c_void>()) };
    if rc != ffi::SQLITE_OK || raw.is_null() || raw as isize == INVALID_HANDLE_VALUE {
        return Err(format!("SQLite gave no file handle (result code {rc})"));
    }
    // SAFETY: `raw` is the handle SQLite's own `winFile` owns and keeps open for as long as the connection is open. `ManuallyDrop` means this `File`
    // never closes it, so SQLite stays its only owner; the caller's borrow of the connection bounds how long the `File` is reachable (`OpenedDb`).
    Ok(ManuallyDrop::new(unsafe { File::from_raw_handle(raw as RawHandle) }))
}
