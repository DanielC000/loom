//! Every write and delete under a Loom-owned root goes through here. A path is a root plus validated components, and no component that
//! already exists may be a symlink or a Windows reparse point (a junction, a mount point), so a link planted inside a root can never
//! redirect a write or a recursive delete outside it. A link as the LEAF of a delete is removed as the link, never followed.
//!
//! Reads still follow links, as the reference does; only changes are fenced. The check and the use are two filesystem calls, so a link
//! swapped in between them is a named residual: the roots sit under the owner's own home.

use std::ffi::OsString;
use std::fmt;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use loom_contract::atomic_write;
use loom_store::{GuardRefused, HomeAssert};

#[derive(Debug)]
pub enum GuardError {
    /// A component that is empty, a dot segment, carries a separator, or is a Windows device name.
    BadComponent(String),
    /// An existing component is a symlink or reparse point.
    Link(PathBuf),
    /// The home is not the one the daemon booted in (or the store closed): nothing was written. Carries the runtime wording the home guard gave it.
    Home(GuardRefused),
    Io(io::Error),
}

/// What a client is told of a [`GuardError::Home`]: the refusal's own wording names the home path, so it is only logged.
pub const HOME_REFUSED_CLIENT_TEXT: &str = "the skill store was not written: this daemon's home is no longer the one it started in";

const HOME_STAGE: &str = "the skill store";

impl fmt::Display for GuardError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            GuardError::BadComponent(c) => write!(f, "unusable path component {c:?}"),
            GuardError::Link(p) => write!(
                f,
                "{} is a symbolic link, junction or other reparse point, and Loom never writes through one: replace it with a real directory or file",
                p.display()
            ),
            GuardError::Home(refused) => write!(f, "{refused}"),
            GuardError::Io(e) => write!(f, "{e}"),
        }
    }
}

impl std::error::Error for GuardError {}

impl From<io::Error> for GuardError {
    fn from(e: io::Error) -> Self {
        GuardError::Io(e)
    }
}

/// A symlink, or on Windows ANY reparse point, not only the name-surrogate kinds (a symlink, a junction) that `FileType::is_symlink` reports.
/// At a trust boundary the conservative reading wins: a cloud-file placeholder or a deduplicated file is refused for a write and skipped by
/// a copy or a walk, rather than trusted to stay inside the root.
pub fn is_link(meta: &fs::Metadata) -> bool {
    meta.file_type().is_symlink() || attributes_are_a_link(file_attributes(meta))
}

const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;

/// The reparse-point bit alone decides, whatever the tag.
fn attributes_are_a_link(attributes: u32) -> bool {
    attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

#[cfg(windows)]
fn file_attributes(meta: &fs::Metadata) -> u32 {
    use std::os::windows::fs::MetadataExt;
    meta.file_attributes()
}

#[cfg(not(windows))]
fn file_attributes(_: &fs::Metadata) -> u32 {
    0
}

/// What a root's write guard refuses. The Loom-owned stores refuse any reparse point. A user's working directory refuses only what can
/// redirect a path (a symlink, a junction, a mount point): a cloud placeholder or a deduplicated file is delivered through, as the reference does.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinkRule {
    AnyReparsePoint,
    NameSurrogate,
}

/// Whether an entry that reports `is_symlink` (on Windows exactly the name-surrogate reparse tags, as `std` reads them) and these file
/// attributes is refused under `rule`.
fn refused(rule: LinkRule, is_symlink: bool, attributes: u32) -> bool {
    match rule {
        LinkRule::AnyReparsePoint => is_symlink || attributes_are_a_link(attributes),
        LinkRule::NameSurrogate => is_symlink,
    }
}

/// The attributes of the entry at `path`. A test can mark a path as a non-surrogate reparse point (`fake_reparse`), since no Linux file is one.
fn attributes(path: &Path, meta: &fs::Metadata) -> u32 {
    file_attributes(meta) | seam_attributes(path)
}

#[cfg(test)]
fn seam_attributes(path: &Path) -> u32 {
    if fake_reparse::is_marked(path) {
        FILE_ATTRIBUTE_REPARSE_POINT
    } else {
        0
    }
}

#[cfg(not(test))]
fn seam_attributes(_: &Path) -> u32 {
    0
}

fn is_link_under(rule: LinkRule, path: &Path, meta: &fs::Metadata) -> bool {
    refused(rule, meta.file_type().is_symlink(), attributes(path, meta))
}

pub(crate) fn is_link_path_under(rule: LinkRule, p: &Path) -> bool {
    fs::symlink_metadata(p).is_ok_and(|m| is_link_under(rule, p, &m))
}

/// A reparse point that is not a symlink or junction: a cloud placeholder, a deduplicated file, an AF_UNIX socket.
fn is_other_reparse(path: &Path, meta: &fs::Metadata) -> bool {
    !meta.file_type().is_symlink() && attributes_are_a_link(attributes(path, meta))
}

mod sealed {
    pub trait Sealed {}
}

/// A directory the guard fences writes under, and how strictly. Sealed: only the roots below implement it, so a crate cannot add one that
/// admits by default over a path under the home.
/// @decision ad2eeae5 — do not drop the `sealed::Sealed` supertrait or implement `Root` for a bare path.
///
/// ```compile_fail,E0277
/// use loom_skills::fs_guard::{write_atomic, Root};
/// struct Local(std::path::PathBuf);
/// impl Root for Local {
///     fn path(&self) -> &std::path::Path {
///         &self.0
///     }
/// }
/// write_atomic(&Local("x".into()), &["f"], b"x").ok();
/// ```
///
/// ```compile_fail,E0277
/// loom_skills::fs_guard::write_atomic(std::path::Path::new("x"), &["f"], b"x").ok();
/// ```
///
/// ```compile_fail,E0277
/// loom_skills::fs_guard::write_atomic(&std::path::PathBuf::from("x"), &["f"], b"x").ok();
/// ```
///
/// ```compile_fail,E0277
/// let store = loom_skills::SkillStore::new("home", "assets");
/// loom_skills::fs_guard::write_atomic(&store.skills_dir(), &["f"], b"x").ok();
/// ```
///
/// ```compile_fail,E0624
/// let store = loom_skills::SkillStore::new("home", "assets");
/// loom_skills::fs_guard::write_atomic(&loom_skills::fs_guard::HomeRoot::new(store.skills_dir()), &["f"], b"x").ok();
/// ```
///
/// The same call with the store's own root compiles:
///
/// ```no_run
/// let store = loom_skills::SkillStore::new("home", "assets");
/// loom_skills::fs_guard::write_atomic(store.home(), &["f"], b"x").ok();
/// ```
pub trait Root: sealed::Sealed {
    fn path(&self) -> &Path;
    fn rule(&self) -> LinkRule {
        LinkRule::AnyReparsePoint
    }
    /// Asked first by every guarded path, before any component is looked at. A root whose directory must still be the one that was claimed refuses
    /// here; the default admits.
    fn admit(&self) -> Result<(), GuardError> {
        Ok(())
    }
}

/// The bundled skill assets: a directory outside the Loom home that no pin covers, so it admits.
///
/// There is no `Root` for a bare `Path` or `PathBuf`, and `Root` is sealed, so outside this crate a write can only be given one of the roots here.
/// The constructors that would build a non-asserting root over a path under the home are crate-private: this one, called in exactly one place,
/// `SkillStore::new`, from the `assets` it was given (`AssetRoot::new(self.skills_dir())` would be the same bypass under another name), and
/// `HomeRoot::new`. [`UserRoot`] is the one public constructor and is a named residual. The compile-error doctests are on [`Root`].
/// @decision ad2eeae5 — do not widen `new`, or build an `AssetRoot` from anything under the home.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AssetRoot(PathBuf);

impl AssetRoot {
    pub(crate) fn new(path: PathBuf) -> Self {
        Self(path)
    }
}

impl AsRef<Path> for AssetRoot {
    fn as_ref(&self) -> &Path {
        &self.0
    }
}

impl sealed::Sealed for AssetRoot {}
impl sealed::Sealed for UserRoot {}
impl sealed::Sealed for HomeRoot {}

impl Root for AssetRoot {
    fn path(&self) -> &Path {
        &self.0
    }
}

impl std::ops::Deref for AssetRoot {
    type Target = Path;
    fn deref(&self) -> &Path {
        &self.0
    }
}

/// A user's working directory: [`LinkRule::NameSurrogate`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UserRoot(pub PathBuf);

impl Root for UserRoot {
    fn path(&self) -> &Path {
        &self.0
    }
    fn rule(&self) -> LinkRule {
        LinkRule::NameSurrogate
    }
}

impl std::ops::Deref for UserRoot {
    type Target = PathBuf;
    fn deref(&self) -> &PathBuf {
        &self.0
    }
}

/// The Loom home's skill store: every write under it first asserts the boot's home pin (card 7619ce82). Without a home guard (a reader, a test) it admits.
/// @decision 7619ce82 — only the home root asserts: a user's working directory (`UserRoot`) and the bundled assets are not under the pin.
#[derive(Clone)]
pub struct HomeRoot {
    path: PathBuf,
    home: Option<Arc<dyn HomeAssert>>,
    stage: &'static str,
}

impl HomeRoot {
    pub(crate) fn new(path: PathBuf) -> Self {
        Self { path, home: None, stage: HOME_STAGE }
    }

    pub(crate) fn asserting(self, home: Arc<dyn HomeAssert>) -> Self {
        Self { home: Some(home), ..self }
    }

    /// The same root whose refusals name `stage`, for a caller that is not the skill store itself.
    pub fn staged(&self, stage: &'static str) -> Self {
        Self { stage, ..self.clone() }
    }
}

impl fmt::Debug for HomeRoot {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("HomeRoot").field("path", &self.path).field("asserting", &self.home.is_some()).finish()
    }
}

impl Root for HomeRoot {
    fn path(&self) -> &Path {
        &self.path
    }
    fn admit(&self) -> Result<(), GuardError> {
        let Some(home) = &self.home else { return Ok(()) };
        home.assert(self.stage).map_err(|refused| {
            tracing::error!(error = %refused, stage = self.stage, "[skills] refused a write under the home");
            GuardError::Home(refused)
        })
    }
}

impl std::ops::Deref for HomeRoot {
    type Target = Path;
    fn deref(&self) -> &Path {
        &self.path
    }
}

impl AsRef<Path> for HomeRoot {
    fn as_ref(&self) -> &Path {
        &self.path
    }
}

pub fn is_link_path(p: &Path) -> bool {
    is_link_path_under(LinkRule::AnyReparsePoint, p)
}

#[cfg(windows)]
fn windows_reserved(c: &str) -> bool {
    let stem = c.split('.').next().unwrap_or("").trim_end().to_ascii_lowercase();
    let numbered = |p: &str| stem.strip_prefix(p).is_some_and(|n| n.len() == 1 && matches!(n.as_bytes()[0], b'1'..=b'9'));
    matches!(stem.as_str(), "con" | "prn" | "aux" | "nul") || numbered("com") || numbered("lpt") || c.ends_with('.') || c.ends_with(' ')
}

fn component_ok(c: &str) -> bool {
    if c.is_empty() || c == "." || c == ".." || c.contains(['/', '\0']) {
        return false;
    }
    #[cfg(windows)]
    if c.contains(['\\', ':']) || windows_reserved(c) {
        return false;
    }
    true
}

/// `root` joined with `comps`, every component validated and none of the existing ones a link.
pub fn guarded(root: &(impl Root + ?Sized), comps: &[&str]) -> Result<PathBuf, GuardError> {
    root.admit()?;
    let mut p = root.path().to_path_buf();
    for c in comps {
        if !component_ok(c) {
            return Err(GuardError::BadComponent((*c).to_owned()));
        }
        p.push(c);
        match fs::symlink_metadata(&p) {
            Ok(m) if is_link_under(root.rule(), &p, &m) => return Err(GuardError::Link(p)),
            Ok(_) => {}
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        }
    }
    Ok(p)
}

fn tmp_of(file: &Path) -> PathBuf {
    let mut name: OsString = file.as_os_str().to_owned();
    name.push(".tmp");
    PathBuf::from(name)
}

/// `atomicWriteFile`: the content goes to `<file>.tmp` and is renamed over `file`; the parents are created. The temp path is a fixed name,
/// as in the reference, and a link already sitting there is refused rather than written through.
pub fn write_atomic(root: &(impl Root + ?Sized), comps: &[&str], content: &[u8]) -> Result<(), GuardError> {
    let file = guarded(root, comps)?;
    if let Some(parent) = file.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = tmp_of(&file);
    if is_link_path_under(root.rule(), &tmp) {
        return Err(GuardError::Link(tmp));
    }
    fs::write(&tmp, content)?;
    fs::rename(&tmp, &file)?;
    Ok(())
}

/// `writeJsonAtomic`'s write: the content goes to `<file>.<pid>.<n>.loom.tmp`, a name no other call or process shares, and is renamed over
/// `file`. A rename that fails the way an antivirus or indexer holding the file does is retried (1, 2, 4 ... 50 ms, at most 12 times); a
/// terminal failure removes the temp file. The parents are created.
pub fn write_atomic_unique(root: &(impl Root + ?Sized), comps: &[&str], content: &[u8]) -> Result<(), GuardError> {
    write_atomic_unique_with(root, comps, content, &mut |from, to| fs::rename(from, to))
}

pub(crate) fn write_atomic_unique_with(
    root: &(impl Root + ?Sized),
    comps: &[&str],
    content: &[u8],
    rename: &mut dyn FnMut(&Path, &Path) -> io::Result<()>,
) -> Result<(), GuardError> {
    let file = guarded(root, comps)?;
    if let Some(parent) = file.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = atomic_write::unique_tmp_path(&file);
    if is_link_path_under(root.rule(), &tmp) {
        return Err(GuardError::Link(tmp));
    }
    atomic_write::commit_tmp(&tmp, &file, content, None, atomic_write::DEFAULT_RETRY_LIMIT, rename, &mut std::thread::sleep)?;
    Ok(())
}

/// `fs.appendFileSync` under the guard: the parents are created and a link anywhere on the path, the file itself included, is refused.
pub fn append_text(root: &(impl Root + ?Sized), comps: &[&str], text: &str) -> Result<(), GuardError> {
    use std::io::Write;
    let file = guarded(root, comps)?;
    if let Some(parent) = file.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::OpenOptions::new().append(true).create(true).open(file)?.write_all(text.as_bytes())?;
    Ok(())
}

/// `fs.rmSync(path, {recursive, force})`: a missing path is fine, a link leaf goes as the link, a directory goes recursively.
pub fn remove_tree(root: &(impl Root + ?Sized), comps: &[&str]) -> Result<(), GuardError> {
    let Some((leaf, parents)) = comps.split_last() else { return Err(GuardError::BadComponent(String::new())) };
    let p = guarded(root, parents)?;
    if !component_ok(leaf) {
        return Err(GuardError::BadComponent((*leaf).to_owned()));
    }
    let p = p.join(leaf);
    match fs::symlink_metadata(&p) {
        Ok(m) if is_link_under(root.rule(), &p, &m) => fs::remove_file(&p).or_else(|_| fs::remove_dir(&p))?,
        Ok(m) if m.is_dir() => fs::remove_dir_all(&p)?,
        Ok(_) => fs::remove_file(&p)?,
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }
    Ok(())
}

/// `fs.mkdirSync(path, {recursive})` under the guard.
pub fn create_dir(root: &(impl Root + ?Sized), comps: &[&str]) -> Result<(), GuardError> {
    let p = guarded(root, comps)?;
    fs::create_dir_all(p)?;
    Ok(())
}

/// `fs.mkdirSync(path)` under the guard, exclusive: a path that already exists is `Io(AlreadyExists)` and a link at it is `Link`, never reused. The parent must exist.
pub fn create_new_dir(root: &(impl Root + ?Sized), comps: &[&str]) -> Result<(), GuardError> {
    let p = guarded(root, comps)?;
    fs::create_dir(p)?;
    Ok(())
}

/// `fs.renameSync` of a directory under the guard, both ends inside `root`.
pub fn rename(root: &(impl Root + ?Sized), from: &[&str], to: &[&str]) -> Result<(), GuardError> {
    let (a, b) = (guarded(root, from)?, guarded(root, to)?);
    fs::rename(a, b)?;
    Ok(())
}

/// `fs.cpSync(src, dest, {recursive: true, force})`: `src` is a directory outside the guard (the bundled assets or the store); the
/// destination is `root` + `comps`. A link inside `src` is skipped, never followed or recreated. With `overwrite` false an entry that already
/// exists is left alone.
pub fn copy_tree(src: &Path, root: &(impl Root + ?Sized), comps: &[&str], overwrite: bool) -> Result<(), GuardError> {
    fs::create_dir_all(guarded(root, comps)?)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let ty = entry.file_type()?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        let mut next: Vec<&str> = comps.to_vec();
        next.push(name);
        if ty.is_symlink() || is_link_path(&entry.path()) {
            continue;
        }
        if ty.is_dir() {
            copy_tree(&entry.path(), root, &next, overwrite)?;
        } else if ty.is_file() {
            let dest = guarded(root, &next)?;
            if !overwrite && fs::symlink_metadata(&dest).is_ok() {
                continue;
            }
            fs::copy(entry.path(), dest)?;
        }
    }
    Ok(())
}

/// How [`scan_files`] treats what it cannot trust or cannot read.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Scan {
    /// A reparse point is skipped and an unreadable entry is passed over: a listing.
    Lenient,
    /// A non-surrogate reparse point, or any error, ends the scan with `None`: "cannot verify" never means "empty".
    Strict,
}

/// Every regular file under `dir` as a `/`-separated relative path (unsorted). A symlink or junction is never followed, in either mode. A
/// non-surrogate reparse point (a cloud placeholder, a deduplicated file) is skipped by `Lenient`, as the reference's `readdir` skips every reparse
/// entry, and ends a `Strict` scan before the entry is opened, so a placeholder is never hydrated.
pub(crate) fn scan_files(dir: &Path, mode: Scan) -> Option<Vec<String>> {
    fn rec(dir: &Path, prefix: &str, mode: Scan, out: &mut Vec<String>) -> Option<()> {
        let entries = match fs::read_dir(dir) {
            Ok(entries) => entries,
            Err(_) if mode == Scan::Lenient => return Some(()),
            Err(_) => return None,
        };
        for entry in entries {
            let Ok(entry) = entry else {
                if mode == Scan::Strict {
                    return None;
                }
                continue;
            };
            let (Ok(meta), Ok(name)) = (entry.metadata(), entry.file_name().into_string()) else {
                if mode == Scan::Strict {
                    return None;
                }
                continue;
            };
            let rel = if prefix.is_empty() { name } else { format!("{prefix}/{name}") };
            if meta.file_type().is_symlink() {
                continue;
            }
            match (mode, is_other_reparse(&entry.path(), &meta)) {
                (Scan::Strict, true) => return None,
                (Scan::Lenient, true) => continue,
                _ => {}
            }
            let ty = meta.file_type();
            if ty.is_dir() {
                rec(&entry.path(), &rel, mode, out)?;
            } else if ty.is_file() {
                out.push(rel);
            }
        }
        Some(())
    }
    let mut out = Vec::new();
    rec(dir, "", mode, &mut out)?;
    Some(out)
}

/// Every regular file under `dir` as a `/`-separated relative path, never following a link and skipping any reparse point; missing or
/// unreadable is empty.
pub fn walk_files(dir: &Path) -> Vec<String> {
    scan_files(dir, Scan::Lenient).unwrap_or_default()
}

pub fn read_text(p: &Path) -> Option<String> {
    fs::read(p).ok().map(|b| String::from_utf8_lossy(&b).into_owned())
}

/// `read_text` of `rel` (`/`-separated) under `base`, for text that is served to a caller: `None` when any component below `base` is a link
/// under `rule` (a store refuses any reparse point, a user's directory a symlink or junction), so a link planted in the copy never serves
/// a file from outside it. It only reads: it takes no root because nothing under it is written. The check and the read are two calls, so a
/// link swapped in between them is a named residual.
pub fn read_text_unlinked(base: &Path, rule: LinkRule, rel: &str) -> Option<String> {
    let mut path = base.to_path_buf();
    for part in rel.split('/') {
        path.push(part);
        if is_link_path_under(rule, &path) {
            return None;
        }
    }
    read_text(&path)
}

#[cfg(test)]
pub(crate) mod fake_reparse;
#[cfg(test)]
mod tests;
