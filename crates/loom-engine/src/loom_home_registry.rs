//! The paths under the daemon's home that a spawned agent's own `Edit`, `Write` and `Bash` may never touch. TS: `paths.ts`
//! `LOOM_HOME_WRITE_DENY_REGISTRY` and `LOOM_HOME_INSTRUCTION_WRITE_DENY_REGISTRY` (card 37310431).
//!
//! Both are STATIC. A live directory listing would deny a note the Platform or Setup agent legitimately writes, and would miss a path that does not
//! exist yet at a given spawn (decision 37310431). Every `rel` is relative to the home and `/`-separated, so it is join-ready for any real root.
//! The TS keeps a source-scanning guard that fails when a new `path.join(LOOM_HOME, ...)` is covered by neither registry; this port has no such
//! guard yet, so a new home path needs its entry here by hand.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EntryKind {
    File,
    Dir,
}

/// A sensitive path (data or a secret), denied for every role.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WriteDenyEntry {
    pub rel: &'static str,
    pub kind: EntryKind,
}

/// Which of the reserved Platform project's two bound paths a REBOUND home keeps its own copy of an instruction file at: the one that file's real
/// reader follows (decision 00a999e8). Never both for one entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlatformRoot {
    VaultPath,
    RepoPath,
}

/// A file a more privileged future session reads as INSTRUCTIONS. The exemption is PER ENTRY: `setup` is a lower-privilege operator whose cwd is
/// also the home, so a shared exempt set would let it write the Platform Lead's own instructions (decision 37310431). A plain, human-driven
/// session (no role) is exempt from every entry, which no entry can say, so the caller checks it once.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct InstructionDenyEntry {
    pub rel: &'static str,
    pub kind: EntryKind,
    pub exempt_roles: &'static [&'static str],
    pub platform_root: PlatformRoot,
}

const fn file(rel: &'static str) -> WriteDenyEntry {
    WriteDenyEntry { rel, kind: EntryKind::File }
}

const fn dir(rel: &'static str) -> WriteDenyEntry {
    WriteDenyEntry { rel, kind: EntryKind::Dir }
}

/// The Claude usage-limit record, relative to the home (TS `usage-awareness.ts` `STATE_PATH`). Named because the daemon READS it, not only denies it.
pub const CLAUDE_USAGE_REL: &str = "tmp/claude-usage.json";

pub const WRITE_DENY_REGISTRY: &[WriteDenyEntry] = &[
    file("loom.db"),
    file("loom.db-wal"),
    file("loom.db-shm"),
    file("secret.key"),
    file("gateway-loopback.key"),
    file(".env"),
    file(".gitignore"),
    file("skill-provenance.json"),
    file("restart-intent.json"),
    file("last-shutdown.json"),
    file("crash.log"),
    dir("reports"),
    file("daemon-supervisor.pid"),
    file("daemon.pid"),
    file("update-config.json"),
    dir("logs"),
    dir("skills"),
    dir("skill-base"),
    dir("companion-skills"),
    dir("companion-memory"),
    dir("backups"),
    dir("attachments"),
    dir("codescape"),
    dir("python"),
    dir("bin"),
    dir("node"),
    dir("deploy-backup"),
    dir("merge-danger-latches"),
    dir("merge-quarantines"),
    dir("gate-output"),
    dir("gate-timing"),
    dir("archives"),
    dir("codex-rollout-archive"),
    dir("tmp/settings"),
    dir("tmp/decision-records"),
    dir("tmp/companion-audio"),
    file(CLAUDE_USAGE_REL),
    dir("tmp/git-sentinel"),
];

const PLATFORM_ONLY: &[&str] = &["platform"];

const fn instruction(rel: &'static str, kind: EntryKind, platform_root: PlatformRoot) -> InstructionDenyEntry {
    InstructionDenyEntry { rel, kind, exempt_roles: PLATFORM_ONLY, platform_root }
}

pub const INSTRUCTION_WRITE_DENY_REGISTRY: &[InstructionDenyEntry] = &[
    instruction("PLATFORM-LEAD-RESUME*.md", EntryKind::File, PlatformRoot::VaultPath),
    instruction("CLAUDE.md", EntryKind::File, PlatformRoot::RepoPath),
    instruction(".claude", EntryKind::Dir, PlatformRoot::RepoPath),
    instruction("CLAUDE.local.md", EntryKind::File, PlatformRoot::RepoPath),
    instruction(".claude/rules", EntryKind::Dir, PlatformRoot::RepoPath),
    instruction("AGENTS.md", EntryKind::File, PlatformRoot::RepoPath),
    instruction(".claude/AGENTS.md", EntryKind::File, PlatformRoot::RepoPath),
];

#[cfg(test)]
mod tests;
