//! Where a manager's resume doc is and the size note about it. TS: `sessions/resume-doc-notes.ts` (`resolveResumeDocPath`, `resumeDocSizeWarning`).
//! @decision c1f2f095 — every resume-doc consumer resolves its path through `resume_doc_path`; a second formula can drift on a project with a
//! non-default filename. A filename that resolves outside the vault falls back to the default, so the daemon never vouches for an escaped path.
//! @decision 809cc4b5 — the threshold only decides whether the note fires; never add a tokenizer here, the harness reports the real token count.

use loom_contract::number::js_trim;
use loom_engine::{join_normalized, EnvPlatform};

const WARN_BYTES: u64 = 45 * 1024;
pub const DEFAULT_FILENAME: &str = "Orchestrator Log.md";

/// The resume doc under `vault_path` on this platform; see `resume_doc_path_on`.
pub fn resume_doc_path(vault_path: &str, filename_override: Option<&str>) -> String {
    resume_doc_path_on(EnvPlatform::current(), vault_path, filename_override)
}

/// The resume doc under `vault_path` spelled as Node's `path.join` spells it on `platform` (dots and repeated separators folded, `\` on Windows);
/// empty when no vault is bound. An empty or blank override is the default filename, and one that resolves outside the vault falls back to it.
pub fn resume_doc_path_on(platform: EnvPlatform, vault_path: &str, filename_override: Option<&str>) -> String {
    if vault_path.is_empty() {
        return String::new();
    }
    let filename = filename_override.map(js_trim).filter(|name| !name.is_empty()).unwrap_or(DEFAULT_FILENAME);
    let vault = join_normalized(vault_path, "", platform);
    let candidate = join_normalized(vault_path, filename, platform);
    let inside =
        !is_rooted(filename, platform) && (candidate == vault || candidate.starts_with(&format!("{}/", vault.trim_end_matches('/'))));
    let joined = join_normalized(vault_path, if inside { filename } else { DEFAULT_FILENAME }, platform);
    match platform {
        EnvPlatform::Windows => joined.replace('/', "\\"),
        EnvPlatform::Posix => joined,
    }
}

/// Node's `path.resolve(vault, name)` answers `name` itself for a rooted name (and, on Windows, a drive-prefixed one), so it is never inside the vault.
fn is_rooted(name: &str, platform: EnvPlatform) -> bool {
    match platform {
        EnvPlatform::Posix => name.starts_with('/'),
        EnvPlatform::Windows => {
            let bytes = name.as_bytes();
            name.starts_with(['/', '\\']) || (bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':')
        }
    }
}

/// The `[loom:resume-doc-size]` note when the doc exists and is at or over the threshold, else empty. Never fails: a missing or unreadable file is
/// nothing to warn about. `measured_at` is the ISO time stamped into the note.
#[expect(clippy::disallowed_methods, reason = "one synchronous stat, called from the blocking pool")]
pub fn size_warning(path: &str, measured_at: &str) -> String {
    let Ok(meta) = std::fs::metadata(path) else { return String::new() };
    if meta.len() < WARN_BYTES {
        return String::new();
    }
    let kb = (meta.len() as f64 / 1024.0 + 0.5).floor();
    format!(
        "[loom:resume-doc-size] Your resume doc (`{path}`) was ~{kb}KB as of {measured_at} \
         (measured-at \u{2014} NOT this message's send time; a delayed delivery can widen the gap). If you rotated \
         or changed this doc after that timestamp the number is stale: re-check its size yourself first. \
         Otherwise it is a heads-up, not a verdict: the KB figure only decides whether this note fires. The \
         harness caps are a hard ~256KB byte cap and a tighter ~25k-token cap that bites first, and \
         bytes-per-token swings with markup density (~2 for emoji/bold-heavy prose, ~4-5 for plain). **The \
         real test: your last full `Read` of this file already printed its own token count** (e.g. \
         \"NNNNN tokens, cap 25000\") \u{2014} check THAT against ~25k. If you don't recall it, rotate soon rather \
         than guess.\n\n\
         Rotate per your doctrine's size budget, but deal with CONTENT first: if the doc holds mostly standing \
         rules/method rather than transient state, those must be CARRIED FORWARD or HOMED (project memory, \
         a design doc, wherever they belong) before you reduce to a state-only doc; archiving it unread \
         would discard them silently. Jump straight to a state-only rewrite only if it holds nothing but \
         transient state.\n\n\
         **Do NOT Read this file and then Write directly back to that SAME path** \u{2014} a cap-truncated Read \
         does not satisfy the Write tool's \"read it first\" guard for that path, and you'll be stuck (no \
         delete-then-rewrite or scratchpad-copy workaround). Safe recipe: (1) move the file AS-IS, unread \u{2014} \
         a plain shell `mv` (or PowerShell `Move-Item`) to `<name>.archive/<YYYY-MM-DD>-NN.md`; (2) if you \
         need the old content to decide what to carry forward, Read the ARCHIVED copy (offset/limit if \
         large), a path you will never Write back to; (3) Write your doc, carrying forward as decided, at \
         the now-vacant original path; a Write to a path that no longer exists needs no prior Read either."
    )
}

#[cfg(test)]
mod tests;
