//! The read-only view of a project's vault: the guard that turns a vault-relative path into a real file, the flat tree, and the
//! content type of a served file.
//!
//! TS: `vault/browser.ts`. The guard is the trust boundary of the vault reader: a path the caller chose must never name a byte
//! outside the vault. Two layers, as in TS: the path is joined to the vault root and collapsed lexically (`.` and `..`, the whole path first; a result outside the root, an
//! absolute path and a drive-prefixed path are refused before any file is touched), then BOTH the result and the root are canonicalised (the OS resolves symlinks,
//! junctions, 8.3 names and case) and the result must lie under the root by whole path components. No case folding is done
//! here: a fold could only accept more.

#![allow(clippy::disallowed_methods, reason = "every filesystem call here runs on the blocking pool, never on the async runtime")]

use std::path::{Component, Path, PathBuf};

use serde_json::{json, Value};

const IGNORED: [&str; 3] = [".git", ".obsidian", "node_modules"];
const MAX_ENTRIES: usize = 5000;

/// The real path of `rel` inside `vault`, or `None` when it names nothing, escapes the vault, or cannot be read. A root or a segment ending in a
/// dot or space names nothing: Node's `realpath` takes it literally, where `std::fs` would open the stripped sibling (@decision 0227fdcc).
pub(crate) fn resolve(vault: &Path, rel: &str) -> Option<PathBuf> {
    if vault.as_os_str().is_empty() {
        return None;
    }
    let root = loom_fspath::resolve(vault);
    let target = join_inside(&root, rel)?;
    if loom_fspath::aliases_on_windows(&target) {
        return None;
    }
    let real = std::fs::canonicalize(target).ok()?;
    let real_root = std::fs::canonicalize(&root).ok()?;
    real.starts_with(&real_root).then_some(real)
}

/// The root joined with `rel`, collapsed lexically over the WHOLE path: only the final result has to lie inside the root, as in TS, so a
/// `..` may step out and back in (`../<vault-dir>/note.md`). Refused: NUL, `:` on Windows, an absolute path, a prefix.
pub(super) fn join_inside(root: &Path, rel: &str) -> Option<PathBuf> {
    if rel.contains('\0') || (cfg!(windows) && rel.contains(':')) {
        return None;
    }
    let mut out = root.to_path_buf();
    for part in Path::new(rel).components() {
        match part {
            Component::Normal(name) => out.push(name),
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    out.starts_with(root).then_some(out)
}

pub(crate) struct VaultFile {
    pub real: PathBuf,
    pub size: u64,
}

/// A regular file through the same guard: its real path and size. Directories and everything else are `None`.
pub(crate) fn stat(vault: &Path, rel: &str) -> Option<VaultFile> {
    let real = resolve(vault, rel)?;
    let meta = std::fs::metadata(&real).ok()?;
    meta.is_file().then_some(VaultFile { real, size: meta.len() })
}

/// The file's text (invalid UTF-8 read as replacement characters, as Node does), or `None`.
pub(crate) fn read_text(vault: &Path, rel: &str) -> Option<String> {
    let real = resolve(vault, rel)?;
    std::fs::read(real).ok().map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
}

/// Every directory and file under the vault, flat, parents before children, each directory in name order. A link is
/// neither, so it is skipped. The cap is checked when a directory is entered, as in TS, so one large directory can pass it. A directory with a
/// segment ending in a dot or space lists nothing, as `readdirSync` of it answers ENOENT; a child directory literally named so (made through
/// `\\?\`) is listed by Node and skipped here, because `std::fs` cannot open it (@decision f120b18f).
pub(crate) fn tree(vault: &Path) -> Vec<Value> {
    let mut out = Vec::new();
    walk(vault, "", &mut out);
    out
}

/// NTFS lists a directory in the order of its upcase table, so on Windows the name folds to UPPER case one character at a time (ordinal tie-break);
/// elsewhere it is the raw name bytes, as libuv sorts. An approximation: a character whose uppercase is several characters (`ß` is `SS`) stays as it is,
/// as NTFS maps one UTF-16 unit to one.
fn order_key(name: &std::ffi::OsStr, case_insensitive: bool) -> (std::ffi::OsString, std::ffi::OsString) {
    let folded = if case_insensitive { name.to_string_lossy().chars().map(fold_upper).collect::<String>().into() } else { name.to_owned() };
    (folded, name.to_owned())
}

fn fold_upper(c: char) -> char {
    let mut upper = c.to_uppercase();
    match (upper.next(), upper.next()) {
        (Some(one), None) => one,
        _ => c,
    }
}

fn walk(dir: &Path, rel: &str, out: &mut Vec<Value>) {
    if out.len() >= MAX_ENTRIES || loom_fspath::aliases_on_windows(dir) {
        return;
    }
    let Ok(read) = std::fs::read_dir(dir) else { return };
    let mut entries: Vec<_> = read.flatten().collect();
    entries.sort_by_cached_key(|e| order_key(&e.file_name(), cfg!(windows)));
    for entry in entries {
        let name = entry.file_name().to_string_lossy().into_owned();
        if IGNORED.contains(&name.as_str()) {
            continue;
        }
        let child = if rel.is_empty() { name } else { format!("{rel}/{name}") };
        let Ok(kind) = entry.file_type() else { continue };
        if kind.is_dir() {
            out.push(json!({ "path": child, "type": "dir" }));
            walk(&entry.path(), &child, out);
        } else if kind.is_file() {
            out.push(json!({ "path": child, "type": "file" }));
        }
    }
}

const TEXT: &str = "text/plain; charset=utf-8";

/// Content-Type by extension: a short allow-list, everything else is opaque bytes.
pub(crate) fn content_type(rel: &str) -> &'static str {
    let ext = Path::new(rel).extension().map(|e| format!(".{}", e.to_string_lossy().to_lowercase()));
    match ext.as_deref() {
        Some(".png") => "image/png",
        Some(".jpg" | ".jpeg") => "image/jpeg",
        Some(".gif") => "image/gif",
        Some(".webp") => "image/webp",
        Some(".bmp") => "image/bmp",
        Some(".ico") => "image/x-icon",
        Some(".avif") => "image/avif",
        Some(".svg") => "image/svg+xml",
        Some(".pdf") => "application/pdf",
        Some(".md" | ".markdown" | ".txt" | ".json" | ".csv" | ".tsv" | ".log" | ".yml" | ".yaml") => TEXT,
        _ => "application/octet-stream",
    }
}

/// Would a browser run this type as a scriptable document if the raw URL were opened directly? PDF is deliberately not one
/// (decision 68bef69c: the viewer runs its own restricted engine, and a sandboxed frame cannot show it).
pub(crate) fn is_active_document(content_type: &str) -> bool {
    let essence = content_type.split(';').next().unwrap_or("").trim().to_lowercase();
    matches!(essence.as_str(), "text/html" | "text/xml" | "application/xml") || essence.ends_with("+xml")
}

#[cfg(test)]
mod tests;
