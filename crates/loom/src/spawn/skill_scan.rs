//! The spawn-time scan of `<cwd>/.claude/skills` for skills that carry a permission-widening frontmatter field. TS: `scanCwdSkillsForPermissionFrontmatter`
//! (skills/permission-scan.ts) and its caller (pty/host.ts:9674-9696), decision 015fdb23. DETECT ONLY: Loom does not own those files and never
//! strips them. Blocking filesystem reads, so the caller runs it on the blocking pool; it never fails, an unreadable entry makes the result
//! `incomplete` instead.
//!
//! The scan is gated on a Loom-driven role INSIDE [`scan_for_role`]: a caller could not pass a flag for a role it did not read, and a manager,
//! platform or plain session (the owner's own, interactive or already watched) gets no scan, no console noise and no event about its own repo.
#![expect(clippy::disallowed_methods, reason = "synchronous reads of one bounded directory the caller runs on the blocking pool")]

use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::time::{Duration, UNIX_EPOCH};

use loom_contract::enums::SessionRole;
use loom_skills::fs_guard::{is_link_path, UserRoot};
use loom_skills::inject::fingerprint_skill_dir;
use loom_skills::permission_widening::{detect_permission_widening, frontmatter_read_incomplete, is_scanned_permission_field, vector_text};
use sha2::{Digest, Sha256};

use super::node_code::{is_enoent, node_error_code, node_scandir_error_code};
use super::prepare::PrepareReport;

/// A directory with more entries than this is read only as far as the cap, and the rest is reported (never silently skipped).
pub const MAX_ENTRIES: usize = 64;
/// How much of a `SKILL.md` is read: frontmatter lives at the top.
pub const MAX_READ_BYTES: usize = 4096;
/// How many skipped names one `Entries` truncation lists; its `skipped` count is always the true one.
pub const TRUNCATION_NAMES_MAX: usize = 32;
/// The label a log line names the scanned directory by.
pub const SCOPE: &str = "<cwd>/.claude/skills";

const SKILLS_DIR: &[&str] = &[".claude", "skills"];

/// A skill Loom does not own that carries a scanned field. `content_hash` is the sha256 of the text scanned, only ever the dedupe key.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Finding {
    pub name: String,
    pub fields: Vec<&'static str>,
    pub content_hash: String,
}

/// A bound the scan hit, so a finding past it may have gone unseen.
#[derive(Debug, Clone, PartialEq)]
pub enum Truncation {
    /// The directory held more than [`MAX_ENTRIES`]; `names` are the first skipped (bounded) and `skipped` is how many there were.
    Entries { names: Vec<String>, skipped: usize },
    /// One skill's frontmatter block did not close within [`MAX_READ_BYTES`]. A file that merely continues past the cap after a closed block is
    /// not this. `size` and `mtime_ms` come from the same handle the head was read from, so a push dedupe key tracks a changing file.
    ReadBytes { name: String, size: u64, mtime_ms: Option<f64> },
}

/// One entry, or the whole directory (`name: None`), the scan could not read. A missing `SKILL.md` or directory is not one. `errno` is Node's error
/// CODE (`"EACCES"`, `"EISDIR"`; see `node_code`), `None` when Node would have no code (a file that is not a regular file and not a directory).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IncompleteEntry {
    pub name: Option<String>,
    pub errno: Option<String>,
}

impl IncompleteEntry {
    fn of(name: Option<String>, error: &io::Error) -> Self {
        Self { name, errno: errno_of(error) }
    }
}

fn errno_of(error: &io::Error) -> Option<String> {
    node_error_code(error)
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct ScanResult {
    pub findings: Vec<Finding>,
    pub truncated: Vec<Truncation>,
    pub incomplete_entries: Vec<IncompleteEntry>,
}

impl ScanResult {
    /// The result may be missing a real finding. Never read as clean, and never a reason to clear a stale dedupe key.
    pub fn incomplete(&self) -> bool {
        !self.incomplete_entries.is_empty()
    }

    /// Whether the caller raises the warning event: anything to report, or an `assistant` session, which always fires (even clean) so the handler can
    /// clear a stale dedupe key.
    pub fn needs_warning(&self, role: Option<&SessionRole>) -> bool {
        !self.findings.is_empty() || !self.truncated.is_empty() || self.incomplete() || role == Some(&SessionRole::Assistant)
    }
}

/// The scan for one spawn: `None` for a role that is not Loom-driven, else what [`scan_cwd_skills`] found among the skills the spawn did not
/// place itself (`report` carries what the injector claimed and the fingerprints it recorded placing).
pub fn scan_for_role(role: Option<&SessionRole>, cwd: &Path, report: &PrepareReport) -> Option<ScanResult> {
    role.is_some_and(SessionRole::is_loom_driven).then(|| scan_cwd_skills(cwd, &report.claimed_names, &report.claimed_fingerprints))
}

/// Scans the skills under `<cwd>/.claude/skills`. A name Loom claimed is skipped only while its CURRENT content fingerprint is one Loom recorded
/// placing there: bare membership is never enough, so a claimed skill edited since placement is scanned like any other, and one with no recorded
/// fingerprint cannot be verified and is scanned too.
pub fn scan_cwd_skills(cwd: &Path, claimed_names: &[String], claimed_fingerprints: &[(String, String)]) -> ScanResult {
    let dir: PathBuf = SKILLS_DIR.iter().fold(cwd.to_path_buf(), |path, part| path.join(part));
    let mut result = ScanResult::default();
    let entries = match fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(error) => {
            let errno = node_scandir_error_code(&error);
            if !is_enoent(errno.as_deref()) {
                result.incomplete_entries.push(IncompleteEntry { name: None, errno });
            }
            return result;
        }
    };
    let mut names: Vec<(String, bool)> = Vec::new();
    for entry in entries {
        match entry {
            Ok(entry) => {
                let name = entry.file_name().to_string_lossy().into_owned();
                let is_dir = match entry.file_type() {
                    Ok(kind) => kind.is_dir(),
                    Err(error) => {
                        result.incomplete_entries.push(IncompleteEntry::of(Some(name.clone()), &error));
                        false
                    }
                };
                names.push((name, is_dir));
            }
            Err(error) => result.incomplete_entries.push(IncompleteEntry::of(None, &error)),
        }
    }
    if names.len() > MAX_ENTRIES {
        let skipped = &names[MAX_ENTRIES..];
        result.truncated.push(Truncation::Entries {
            names: skipped.iter().take(TRUNCATION_NAMES_MAX).map(|(name, _)| name.clone()).collect(),
            skipped: skipped.len(),
        });
    }
    for (name, is_dir) in names.into_iter().take(MAX_ENTRIES) {
        let skill_dir = dir.join(&name);
        if !is_dir || is_link_path(&skill_dir) {
            continue;
        }
        if claimed_names.contains(&name) && is_unmodified_placement(&name, &skill_dir, claimed_fingerprints) {
            continue;
        }
        match read_head(&skill_dir.join("SKILL.md")) {
            Head::Missing => {}
            Head::Unreadable(errno) => result.incomplete_entries.push(IncompleteEntry { name: Some(name), errno }),
            Head::Read { content, truncated, size, mtime_ms } => {
                if truncated && frontmatter_read_incomplete(&content) {
                    result.truncated.push(Truncation::ReadBytes { name: name.clone(), size, mtime_ms });
                }
                let fields: Vec<&'static str> =
                    detect_permission_widening(&content).into_iter().filter(|v| is_scanned_permission_field(v)).collect();
                if !fields.is_empty() {
                    result.findings.push(Finding { name, fields, content_hash: sha256_hex(content.as_bytes()) });
                }
            }
        }
    }
    result
}

fn is_unmodified_placement(name: &str, skill_dir: &Path, recorded: &[(String, String)]) -> bool {
    let mut fingerprints = recorded.iter().filter(|(claimed, _)| claimed == name).map(|(_, fingerprint)| fingerprint.as_str()).peekable();
    if fingerprints.peek().is_none() {
        return false;
    }
    let Some(current) = fingerprint_skill_dir(&UserRoot(skill_dir.to_path_buf())) else { return false };
    fingerprints.any(|fingerprint| fingerprint == current)
}

enum Head {
    Missing,
    /// `errno` is `None` for a file that is not a regular file.
    Unreadable(Option<String>),
    Read {
        content: String,
        truncated: bool,
        size: u64,
        mtime_ms: Option<f64>,
    },
}

/// At most [`MAX_READ_BYTES`] of `file`, decoded as Node decodes a cut multi-byte sequence (U+FFFD). `truncated` is true when the real size, read
/// from the open handle, exceeds the cap, never inferred from having read exactly the cap.
///
/// The path is the repo's own and may be a FIFO or a link to a terminal, whose open or read would block the thread that runs the scan (the one
/// blocking-pool thread of the caller, after the start). A stat refuses anything that is not a regular file first; because the path can change
/// between that stat and the open, the open itself never waits (`O_NONBLOCK` on unix) and the kind is checked again on the open handle. A
/// `SKILL.md` that is a link is followed, as `openSync` follows it. A directory is `EISDIR`, the code Node's read of one returns on both OSes.
fn read_head(file: &Path) -> Head {
    match fs::metadata(file) {
        Ok(meta) if meta.is_dir() => return Head::Unreadable(Some("EISDIR".to_owned())),
        Ok(meta) if !meta.is_file() => return Head::Unreadable(None),
        Ok(_) => {}
        Err(error) => return missing_or_unreadable(&error),
    }
    read_open(file)
}

/// Missing is a code of exactly `ENOENT` (permission-scan.ts:180, 247): any other failure, a "not found" kind included, is a gap in the scan.
fn missing_or_unreadable(error: &io::Error) -> Head {
    let errno = errno_of(error);
    if is_enoent(errno.as_deref()) {
        Head::Missing
    } else {
        Head::Unreadable(errno)
    }
}

/// `milliseconds = seconds * 1e3 + nanoseconds / 1e6`, the order of operations of Node's `msFromTimeSpec`: the two roundings differ from
/// `as_secs_f64() * 1000.0` for about a quarter of all timestamps.
pub(crate) fn node_mtime_ms(age: Duration) -> f64 {
    age.as_secs() as f64 * 1000.0 + f64::from(age.subsec_nanos()) / 1e6
}

fn open_without_waiting(file: &Path) -> io::Result<fs::File> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK | libc::O_NOCTTY);
    }
    options.open(file)
}

/// The open, the kind check on the handle, and the bounded read.
fn read_open(file: &Path) -> Head {
    let handle = match open_without_waiting(file) {
        Ok(handle) => handle,
        Err(error) => return missing_or_unreadable(&error),
    };
    let (size, mtime_ms) = match handle.metadata() {
        Ok(meta) if meta.is_dir() => return Head::Unreadable(Some("EISDIR".to_owned())),
        Ok(meta) if !meta.is_file() => return Head::Unreadable(None),
        Ok(meta) => (meta.len(), meta.modified().ok().and_then(|time| time.duration_since(UNIX_EPOCH).ok()).map(node_mtime_ms)),
        Err(error) => return Head::Unreadable(errno_of(&error)),
    };
    let mut buffer = Vec::new();
    if let Err(error) = handle.take(MAX_READ_BYTES as u64).read_to_end(&mut buffer) {
        return Head::Unreadable(errno_of(&error));
    }
    Head::Read { content: String::from_utf8_lossy(&buffer).into_owned(), truncated: size > MAX_READ_BYTES as u64, size, mtime_ms }
}

fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|byte| format!("{byte:02x}")).collect()
}

/// The plain label of a scanned vector (TS `SKILL_PERMISSION_FIELD_LABEL`, the `terse` half of the one `VECTOR_TEXT` table).
fn field_label(vector: &str) -> &str {
    vector_text(vector).map_or(vector, |text| text.terse)
}

/// A skill directory's name as a log line carries it: the repo is not Loom's, so a name may hold a newline or a control character that would
/// forge a line of the shared log. Debug-style escapes keep it on its own line and still readable.
fn shown(name: &str) -> String {
    name.escape_debug().to_string()
}

/// The log lines of a scan (host.ts:9681-9692): one per finding naming the repo-relative path and the fields, one per truncation, one if the scan
/// could not fully run. Each names the session and a path under the scanned directory, never a file's content.
pub fn scan_log_lines(session_id: &str, scan: &ScanResult) -> Vec<String> {
    const PREFIX: &str = "[pty][skill-permission-widening]";
    let mut lines = Vec::new();
    for finding in &scan.findings {
        let labels = finding.fields.iter().map(|field| field_label(field)).collect::<Vec<_>>().join(", ");
        lines.push(format!(
            "{PREFIX} {session_id}: .claude/skills/{}/SKILL.md carries {labels} — Loom does not own this file, never stripped, see card 979f29b9",
            shown(&finding.name)
        ));
    }
    for truncation in &scan.truncated {
        let (cap, names, skipped) = match truncation {
            Truncation::Entries { names, skipped } => ("entries", names.clone(), Some(*skipped)),
            Truncation::ReadBytes { name, .. } => ("readBytes", vec![name.clone()], None),
        };
        let named =
            if names.is_empty() { "none named".to_owned() } else { names.iter().map(|name| shown(name)).collect::<Vec<_>>().join(", ") };
        let total = skipped.filter(|count| *count > 0).map(|count| format!(" ({count} total skipped)")).unwrap_or_default();
        lines.push(format!("{PREFIX} {session_id}: scan truncated at the {cap} cap ({SCOPE}) — {named}{total} may hide an undetected finding, see card 015fdb23"));
    }
    if scan.incomplete() {
        lines.push(format!(
            "{PREFIX} {session_id}: scan INCOMPLETE (I/O error reading {SCOPE}) — results may be missing a finding, see card 015fdb23"
        ));
    }
    lines
}

#[cfg(test)]
mod tests;
