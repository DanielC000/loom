//! A byte stream and a process tree. This crate never interprets output; it only answers the terminal's own cursor-position request.
//!
//! All `unsafe` in the workspace's PTY path lives in `windows` and `posix`, one `// SAFETY:` line per block.

#![warn(clippy::undocumented_unsafe_blocks)]
// The only blocking waits are the thin session threads and the blocking stop path; callers run `kill` on a blocking thread.
#![cfg_attr(test, allow(clippy::disallowed_methods, reason = "unit tests make and read their own temp files and spawn their own helpers"))]

mod child;
mod cmdline;
mod dsr;
mod error;
#[cfg(unix)]
mod procfs;
mod pump;
mod spec;

#[cfg(unix)]
#[allow(unsafe_code)]
mod posix;
#[cfg(windows)]
#[allow(unsafe_code)]
mod windows;

pub use child::{ProcessTree, PtyChild, PtyWriter};
pub use cmdline::{windows_command_line, windows_env_block};
pub use dsr::DsrScanner;
pub use error::PtyError;
pub use spec::{ExitInfo, KillMode, SpawnSpec, StopReport, StopTimings, KILLED_EXIT_CODE};

#[cfg(unix)]
pub use posix::PosixPty;
#[cfg(windows)]
pub use windows::ConPty;

#[cfg(unix)]
pub type NativePty = PosixPty;
#[cfg(windows)]
pub type NativePty = ConPty;

/// Starts a child on a pseudo-terminal inside containment.
pub trait PtyBackend: Send + Sync + 'static {
    fn spawn(&self, spec: SpawnSpec) -> Result<PtyChild, PtyError>;
}
