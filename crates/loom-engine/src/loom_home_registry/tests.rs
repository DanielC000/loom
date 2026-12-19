use super::*;
use crate::claude_config::CLAUDE_DOCTRINE_DIR;

fn rows(entries: &[WriteDenyEntry]) -> Vec<String> {
    entries.iter().map(|e| format!("{} {}", if e.kind == EntryKind::File { "file" } else { "dir" }, e.rel)).collect()
}

/// paths.ts 798-838, one line per entry, in that order.
const WRITE_DENY_ROWS: &str = "file loom.db
file loom.db-wal
file loom.db-shm
file secret.key
file gateway-loopback.key
file .env
file .gitignore
file skill-provenance.json
file restart-intent.json
file last-shutdown.json
file crash.log
dir reports
file daemon-supervisor.pid
file daemon.pid
file update-config.json
dir logs
dir skills
dir skill-base
dir companion-skills
dir companion-memory
dir backups
dir attachments
dir codescape
dir python
dir bin
dir node
dir deploy-backup
dir merge-danger-latches
dir merge-quarantines
dir gate-output
dir gate-timing
dir archives
dir codex-rollout-archive
dir tmp/settings
dir tmp/decision-records
dir tmp/companion-audio
file tmp/claude-usage.json
dir tmp/git-sentinel";

#[test]
fn the_write_deny_registry_is_every_ts_entry_with_its_kind_in_order() {
    let want: Vec<&str> = WRITE_DENY_ROWS.lines().collect();
    assert_eq!(rows(WRITE_DENY_REGISTRY), want);
}

#[test]
fn the_instruction_registry_is_every_ts_entry_with_its_root_and_only_the_platform_exempt() {
    // paths.ts 850-858
    let got: Vec<(&str, EntryKind, PlatformRoot)> =
        INSTRUCTION_WRITE_DENY_REGISTRY.iter().map(|e| (e.rel, e.kind, e.platform_root)).collect();
    let want = [
        ("PLATFORM-LEAD-RESUME*.md", EntryKind::File, PlatformRoot::VaultPath),
        ("CLAUDE.md", EntryKind::File, PlatformRoot::RepoPath),
        (".claude", EntryKind::Dir, PlatformRoot::RepoPath),
        ("CLAUDE.local.md", EntryKind::File, PlatformRoot::RepoPath),
        (".claude/rules", EntryKind::Dir, PlatformRoot::RepoPath),
        ("AGENTS.md", EntryKind::File, PlatformRoot::RepoPath),
        (".claude/AGENTS.md", EntryKind::File, PlatformRoot::RepoPath),
    ];
    assert_eq!(got, want);
    assert!(INSTRUCTION_WRITE_DENY_REGISTRY.iter().all(|e| e.exempt_roles == ["platform"]), "setup is deliberately never exempt");
}

#[test]
fn the_engine_dir_entries_follow_the_engines_own_dir_name() {
    for entry in INSTRUCTION_WRITE_DENY_REGISTRY.iter().filter(|e| e.rel.contains('/')) {
        assert!(entry.rel.starts_with(&format!("{CLAUDE_DOCTRINE_DIR}/")), "{}", entry.rel);
    }
    assert!(INSTRUCTION_WRITE_DENY_REGISTRY.iter().any(|e| e.rel == CLAUDE_DOCTRINE_DIR));
}

#[test]
fn no_path_is_in_a_registry_twice_and_every_rel_is_relative_and_slash_separated() {
    let all: Vec<&str> = WRITE_DENY_REGISTRY.iter().map(|e| e.rel).chain(INSTRUCTION_WRITE_DENY_REGISTRY.iter().map(|e| e.rel)).collect();
    for (i, rel) in all.iter().enumerate() {
        assert!(!rel.starts_with('/') && !rel.contains('\\') && !rel.contains(".."), "{rel}");
        assert!(!all[i + 1..].contains(rel), "{rel} twice");
    }
}
