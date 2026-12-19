//! Whether one file looks NUL-filled: a delayed write lost to a crash leaves a file at its full size but entirely 0x00. TS: `sampleLooksNulFilled`,
//! `looksNulFilled`, `isInsideRealRoot` (git/worktrees.ts:1135-1175). Read-only; the bytes are judged and dropped, never kept or logged.

#![expect(clippy::disallowed_methods, reason = "runs on the blocking pool, inside the scan's budget")]

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

use loom_engine::real_path;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Verdict {
    Nul,
    Fine,
    /// Larger than the size cap: not read.
    Oversize,
    /// Not a regular file, empty, or resolving outside the worktree: not judged.
    Skip,
}

/// Entirely 0x00. Anything short of that also matches legitimate sparse binaries (SQLite, wasm fixtures); an empty sample is never flagged.
fn all_zero(bytes: &[u8]) -> bool {
    !bytes.is_empty() && bytes.iter().all(|b| *b == 0)
}

/// `real` inside `root`, both already resolved by [`real_path`]: one spelling on every platform (no `\\?\` prefix), so the prefix test is exact.
pub(super) fn is_inside(root: &Path, real: &Path) -> bool {
    real.strip_prefix(root).is_ok_and(|rest| !rest.as_os_str().is_empty())
}

/// Opened first and judged on the HANDLE, so a swap between a stat and the open cannot change what is read. On unix `O_NONBLOCK` keeps the open of a
/// FIFO a worker planted from waiting for a writer; the handle is then not a regular file and is skipped before any read.
fn open_without_blocking(path: &Path) -> std::io::Result<File> {
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    options.open(path)
}

fn read_range(file: &mut File, start: u64, len: u64) -> std::io::Result<Vec<u8>> {
    file.seek(SeekFrom::Start(start))?;
    let mut bytes = Vec::new();
    file.take(len).read_to_end(&mut bytes)?;
    Ok(bytes)
}

/// `abs` is judged by the file it REALLY is: a link or junction inside the worktree can make `link/secret.bin` resolve outside it while a stat of the
/// full path still reports a regular file, so the real path must sit inside the real `root` and is read through. The head and, past twice the sample,
/// the tail are read; between one and two samples the rest follows the head.
pub(super) fn judge(abs: &Path, root: &Path, max_file_bytes: u64, sample_bytes: u64) -> std::io::Result<Verdict> {
    let real = real_path(abs)?;
    if !is_inside(root, &real) {
        return Ok(Verdict::Skip);
    }
    // A pre-filter for directories only (Windows cannot open one as a file); every other kind, a FIFO included, is judged on the handle.
    if std::fs::symlink_metadata(&real)?.is_dir() {
        return Ok(Verdict::Skip);
    }
    let mut file = open_without_blocking(&real)?;
    let meta = file.metadata()?;
    if !meta.is_file() || meta.len() == 0 {
        return Ok(Verdict::Skip);
    }
    let size = meta.len();
    if size > max_file_bytes {
        return Ok(Verdict::Oversize);
    }
    let head_len = size.min(sample_bytes);
    let mut sample = read_range(&mut file, 0, head_len)?;
    if size > sample_bytes * 2 {
        sample.extend(read_range(&mut file, size - sample_bytes, sample_bytes)?);
    } else if size > head_len {
        sample.extend(read_range(&mut file, head_len, size - head_len)?);
    }
    Ok(if all_zero(&sample) { Verdict::Nul } else { Verdict::Fine })
}

#[cfg(test)]
mod tests;
