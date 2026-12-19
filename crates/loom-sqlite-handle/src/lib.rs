//! What a just-opened SQLite connection really holds, so a caller can compare it with where the home is now (card f7c02809).
//!
//! POSIX: SQLite resolves every link of the open path itself, so `Connection::path()` is the file's own canonical path. Windows: SQLite keeps the
//! path as written (a junction is not resolved), so the only truthful answer is the open file handle, which `win_handle` borrows from the connection.
//! The only `unsafe` in the workspace that belongs to the store lives in that module.

#![cfg_attr(test, allow(clippy::disallowed_methods, reason = "unit tests make and read their own temp files"))]

use std::io;
use std::path::{Path, PathBuf};

use rusqlite::Connection;

#[cfg(windows)]
mod win_handle;

/// The main database of one open connection, borrowed from it. The path and the Windows handle are looked up when this is made, `has_moved` when it
/// is asked, and a failed lookup is an error on the accessor, never a missing check: a caller that cannot say where the database is must refuse.
pub struct OpenedDb<'conn> {
    path: Result<PathBuf, String>,
    #[cfg(windows)]
    file: Result<std::mem::ManuallyDrop<std::fs::File>, String>,
    #[cfg(unix)]
    connection: &'conn Connection,
    #[cfg(windows)]
    connection: std::marker::PhantomData<&'conn Connection>,
}

/// SQLite's own answer (`SQLITE_FCNTL_HAS_MOVED`, the safe rusqlite wrapper): whether the file the connection HOLDS is no longer the file at the
/// canonical path it computed before the open, which also catches directories renamed away and back with no link involved.
#[cfg(unix)]
fn has_moved(conn: &Connection) -> Result<bool, String> {
    let mut moved: std::ffi::c_int = -1;
    conn.file_control(rusqlite::DEFAULT_NAME, rusqlite::FileControl::HasMoved(&mut moved)).map_err(|error| error.to_string())?;
    match moved {
        0 => Ok(false),
        1 => Ok(true),
        other => Err(format!("SQLite answered {other} to HAS_MOVED")),
    }
}

impl<'conn> OpenedDb<'conn> {
    pub fn of(conn: &'conn Connection) -> Self {
        Self {
            path: conn.path().filter(|path| !path.is_empty()).map(PathBuf::from).ok_or_else(|| "SQLite reports no path".to_string()),
            #[cfg(windows)]
            file: win_handle::main_file(conn),
            #[cfg(unix)]
            connection: conn,
            #[cfg(windows)]
            connection: std::marker::PhantomData,
        }
    }

    /// The path SQLite opened the main database at (canonical on POSIX, as written on Windows).
    pub fn path(&self) -> io::Result<&Path> {
        self.path.as_deref().map_err(|reason| io::Error::other(reason.clone()))
    }

    /// Whether the held file is no longer the file at the canonical path, asked of SQLite NOW (never remembered from when this value was made: the
    /// answer is only worth something at the instant the caller compares). An error means SQLite could not say.
    #[cfg(unix)]
    pub fn has_moved(&self) -> io::Result<bool> {
        has_moved(self.connection).map_err(io::Error::other)
    }

    /// The file handle SQLite holds for the main database, for READING its identity only: the `&File` could write or truncate the database, so no
    /// caller may do either (the one caller, `loom::real_home`, hands it to `loom_pty::handle_stat`). Narrowing it to an identity accessor would need
    /// `windows-sys` here, which the layering rule reserves for `loom-pty` and `loom-git`. Borrowed: never closed through this reference, and it
    /// cannot outlive the connection.
    #[cfg(windows)]
    pub fn file(&self) -> io::Result<&std::fs::File> {
        self.file.as_deref().map_err(|reason| io::Error::other(reason.clone()))
    }
}

/// A database opened for a test of a caller of `OpenedDb`. Only with the `test-support` feature, which no production build enables.
#[cfg(feature = "test-support")]
pub struct TestDb(Connection);

#[cfg(feature = "test-support")]
impl TestDb {
    pub fn open(path: &Path) -> io::Result<Self> {
        Connection::open(path).map(Self).map_err(io::Error::other)
    }

    pub fn opened(&self) -> OpenedDb<'_> {
        OpenedDb::of(&self.0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Scratch(PathBuf);

    impl Scratch {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("opened-{name}-{}", std::process::id()));
            std::fs::remove_dir_all(&dir).unwrap_or_default();
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            std::fs::remove_dir_all(&self.0).unwrap_or_default();
        }
    }

    #[test]
    fn an_in_memory_database_has_no_path() {
        let conn = Connection::open_in_memory().unwrap();
        assert!(OpenedDb::of(&conn).path().is_err());
    }

    #[test]
    fn a_file_database_reports_the_file_it_opened() {
        let dir = Scratch::new("file");
        let conn = Connection::open(dir.0.join("a.db")).unwrap();
        let opened = OpenedDb::of(&conn);
        assert!(opened.path().unwrap().ends_with("a.db"), "the reported path names the database file");
        #[cfg(windows)]
        assert!(opened.file().unwrap().metadata().unwrap().is_file(), "the borrowed handle is the database file");
    }

    #[cfg(unix)]
    #[test]
    fn a_database_is_unmoved_until_its_directory_is_renamed_away_and_another_put_in_its_place() {
        let dir = Scratch::new("moved");
        let (home, aside, other) = (dir.0.join("home"), dir.0.join("aside"), dir.0.join("other"));
        for d in [&home, &other] {
            std::fs::create_dir_all(d).unwrap();
        }
        std::fs::write(other.join("a.db"), b"").unwrap();
        let conn = Connection::open(home.join("a.db")).unwrap();
        assert!(!OpenedDb::of(&conn).has_moved().unwrap(), "a fresh open has not moved");
        std::fs::rename(&home, &aside).unwrap();
        std::fs::rename(&other, &home).unwrap();
        assert!(OpenedDb::of(&conn).has_moved().unwrap(), "another database now stands at the opened path");
    }

    #[cfg(unix)]
    #[test]
    fn the_path_is_canonical_through_a_link_in_the_directory() {
        let dir = Scratch::new("link");
        std::fs::create_dir_all(dir.0.join("real")).unwrap();
        std::os::unix::fs::symlink(dir.0.join("real"), dir.0.join("via")).unwrap();
        let conn = Connection::open(dir.0.join("via").join("a.db")).unwrap();
        let opened = OpenedDb::of(&conn);
        let path = opened.path().unwrap();
        assert!(path.starts_with(std::fs::canonicalize(dir.0.join("real")).unwrap()), "SQLite resolved the link at open: {path:?}");
    }
}
