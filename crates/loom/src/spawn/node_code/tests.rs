//! Real errors from the real filesystem, not the table read back. The expected codes were recorded from Node 22 on the same operations
//! (`fs.readdirSync` of a file: `ENOTDIR`; `fs.openSync` of a missing path: `ENOENT`; `fs.openSync` of a file another handle holds with no sharing,
//! on Windows: `EBUSY`; `fs.readSync` of a directory handle on unix: `EISDIR`).

#![allow(clippy::disallowed_methods, reason = "a test provokes real filesystem errors synchronously")]

use std::fs;
use std::io;

use super::*;
use crate::spawn::testing::Scratch;

#[test]
fn an_error_with_no_os_code_has_no_node_code() {
    assert_eq!(node_error_code(&io::Error::other("not an os error")), None);
}

#[test]
fn a_read_dir_of_a_regular_file_is_enotdir_on_both_oses() {
    let scratch = Scratch::new("code-readdir-file");
    let file = scratch.file("plain");
    let error = fs::read_dir(&file).expect_err("a file cannot be listed");
    assert_eq!(node_scandir_error_code(&error).as_deref(), Some("ENOTDIR"));
}

#[test]
fn a_missing_path_is_enoent_and_is_what_counts_as_missing() {
    let scratch = Scratch::new("code-missing");
    let gone = scratch.path().join("nowhere");
    for error in [fs::read_dir(&gone).expect_err("no such directory"), fs::File::open(&gone).expect_err("no such file")] {
        assert_eq!(node_scandir_error_code(&error).as_deref(), Some("ENOENT"));
        assert!(is_enoent(node_error_code(&error).as_deref()));
    }
    assert!(!is_enoent(None) && !is_enoent(Some("ENOTDIR")));
}

#[cfg(windows)]
#[test]
fn a_file_another_handle_holds_with_no_sharing_is_ebusy() {
    use std::os::windows::fs::OpenOptionsExt;
    let scratch = Scratch::new("code-busy");
    let file = scratch.file("held");
    let _held = fs::OpenOptions::new().read(true).share_mode(0).open(&file).unwrap();
    let error = fs::File::open(&file).expect_err("the file is held exclusively");
    assert_eq!(node_error_code(&error).as_deref(), Some("EBUSY"));
}

#[cfg(unix)]
#[test]
fn a_read_of_a_directory_handle_is_eisdir() {
    use std::io::Read;
    let scratch = Scratch::new("code-eisdir");
    let mut handle = fs::File::open(scratch.path()).unwrap();
    let error = handle.read(&mut [0u8; 8]).expect_err("a directory cannot be read");
    assert_eq!(node_error_code(&error).as_deref(), Some("EISDIR"));
}

#[cfg(unix)]
#[test]
fn an_errno_libuv_does_not_list_reads_as_nodes_unknown_system_error() {
    let error = io::Error::from_raw_os_error(libc::ESTALE);
    assert_eq!(node_error_code(&error).as_deref(), Some(format!("Unknown system error -{}", libc::ESTALE).as_str()));
}

#[cfg(unix)]
#[test]
fn the_errno_names_libuv_lists_keep_their_names() {
    let names =
        [(libc::EACCES, "EACCES"), (libc::EPERM, "EPERM"), (libc::ELOOP, "ELOOP"), (libc::EMFILE, "EMFILE"), (libc::EFBIG, "EFBIG")];
    for (raw, name) in names {
        assert_eq!(node_error_code(&io::Error::from_raw_os_error(raw)).as_deref(), Some(name));
    }
}
