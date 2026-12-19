//! The `permissions.deny` rules a spawn adds to its project's own: the transcript root, the per-session settings directory and the home's
//! sensitive paths. Pure over paths the caller resolved (the realpaths come from [`crate::canonical_or_resolved`]); every rule only ever GROWS the
//! deny list. TS: `claude-transcript.ts` 47-90, `claude-settings.ts` 440-496, `loom-home-deny.ts`, `host.ts` `withTranscriptRootDenyForSpawn`.
//!
//! A deny list over a derived set fails open on anything it does not enumerate; none of this is a filesystem boundary. Arbitrary `Bash` code
//! stays an accepted residual (decisions f2bb9dbe, d78f8217).
//! @decision fa1ec761 — rules are only ever unioned into a project's deny list, never replacing it, and the home registries are static data.

use std::path::{Path, PathBuf};

use loom_contract::enums::SessionRole;
use loom_contract::profile::codex_compat::is_transcript_root_deny_role;

use crate::claude_config::ClaudeDirs;
use crate::env::EnvPlatform;
use crate::fspath::{join_normalized, resolve};
use crate::loom_home_registry::{EntryKind, PlatformRoot, INSTRUCTION_WRITE_DENY_REGISTRY, WRITE_DENY_REGISTRY};
use crate::permission_rules::{assert_glob_safe_root, claude_absolute_rules, union_deny, RuleTool, UnsafeDenyRoot};
use crate::transcript::encode_project_dir;

/// The home-relative rule that covers the whole transcript root. Kept as written when `CLAUDE_CONFIG_DIR` is unset: the engine expands `~/`
/// itself.
pub const TRANSCRIPT_ROOT_READ_DENY_RULE: &str = "Read(~/.claude/projects/**)";

/// The path as the text a rule is built from. A path that is not UTF-8 cannot be named by a rule either way; the lossy text names a path that
/// does not exist, which denies nothing and is never wider than the real one.
fn text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// The transcript-root rule, plus (only when `CLAUDE_CONFIG_DIR` relocates the root) every absolute form of the real root. All of them apply:
/// neither form is proven to be the one the engine honours (decision a92a0913). `bases` is [`spawn_transcript_bases`]'s answer, computed once
/// per spawn.
pub fn transcript_root_read_deny_rules(bases: Option<&[String]>, platform: EnvPlatform) -> Vec<String> {
    let mut rules = vec![TRANSCRIPT_ROOT_READ_DENY_RULE.to_owned()];
    if let Some(bases) = bases {
        rules.extend(rules_over_bases(bases, "/**", platform));
    }
    rules
}

/// The bases the spawn's transcript rules are built over, resolved ONCE: `None` when `CLAUDE_CONFIG_DIR` is unset or when no rule of this spawn
/// splices it (a role outside the blanket set with no other project), so only a root that feeds a rule is checked for glob characters.
pub fn spawn_transcript_bases(
    role: Option<&SessionRole>,
    has_other_projects: bool,
    dirs: &ClaudeDirs,
    platform: EnvPlatform,
    canonicalize: &dyn Fn(&Path) -> PathBuf,
    allow_unsafe: bool,
) -> Result<Option<Vec<String>>, UnsafeDenyRoot> {
    let feeds_a_rule = has_other_projects || role.is_some_and(|r| is_transcript_root_deny_role(r.as_str()));
    if !feeds_a_rule || !dirs.has_config_dir() {
        return Ok(None);
    }
    relocated_root_bases(dirs, platform, canonicalize, allow_unsafe).map(Some)
}

/// The bases a relocated transcript root's `Read()` rules are built over: the raw root, then each DISTINCT realpath, so a junction, symlink or
/// 8.3 alias of the config dir or of its `projects` child is denied too. Two realpaths feed it: `projects` itself (a link planted AT it) and the
/// config dir's joined with `projects` (a link at the config dir whose `projects` does not exist yet has no realpath of its own). Glob safety is
/// asserted on the raw value and on each realpath exactly as the filesystem names it, never on a forward-slashed twin (decisions a92a0913,
/// 4719181f, e0d5fefd). Called only once `CLAUDE_CONFIG_DIR` is set, because it is the one host path these rules splice.
fn relocated_root_bases(
    dirs: &ClaudeDirs,
    platform: EnvPlatform,
    canonicalize: &dyn Fn(&Path) -> PathBuf,
    allow_unsafe: bool,
) -> Result<Vec<String>, UnsafeDenyRoot> {
    let root = dirs.projects_root_text(platform);
    let real_projects = text(&canonicalize(Path::new(&root)));
    let real_via_config_dir = join_normalized(&text(&canonicalize(&dirs.user_settings_dir())), "projects", platform);
    assert_glob_safe_root(
        "CLAUDE_CONFIG_DIR",
        &[&dirs.config_dir_text().unwrap_or_default(), &root, &real_projects, &real_via_config_dir],
        platform,
        allow_unsafe,
    )?;
    let mut seen = vec![comparison_key(&resolved_text(&root, platform), platform)];
    let mut bases = vec![root];
    for real in [real_projects, real_via_config_dir] {
        let key = comparison_key(&real, platform);
        if seen.contains(&key) {
            continue;
        }
        seen.push(key);
        bases.push(real);
    }
    Ok(bases)
}

/// `path.resolve(root)` as text, the spelling a realpath of an un-aliased root comes back in: a RELATIVE `CLAUDE_CONFIG_DIR` has no alias just
/// because its realpath is absolute. A root already absolute by the platform's text rules is left as it is, so an absolute path simulated for
/// the other platform never meets a host path API; a relative one (and, on Windows, a drive-relative `C:foo`) is resolved by the host's `resolve`.
fn resolved_text(root: &str, platform: EnvPlatform) -> String {
    let absolute = match platform {
        EnvPlatform::Posix => root.starts_with('/'),
        EnvPlatform::Windows => root.starts_with(['/', '\\']) || root.as_bytes().get(1) == Some(&b':'),
    };
    if absolute {
        root.to_owned()
    } else {
        text(&resolve(Path::new(root)))
    }
}

/// `Read()` rules for every base with `suffix`, each rule once: rule text is forward-slashed, so two bases that differ only by `\` against `/`
/// name one rule.
fn rules_over_bases(bases: &[String], suffix: &str, platform: EnvPlatform) -> Vec<String> {
    let mut rules: Vec<String> = Vec::new();
    for rule in bases.iter().flat_map(|base| claude_absolute_rules(RuleTool::Read, base, suffix, platform)) {
        if !rules.contains(&rule) {
            rules.push(rule);
        }
    }
    rules
}

/// A worker's rules against ONE other project's transcripts: its id, and its repository path's own directory name. Best-effort over a set the
/// database names: it fails open on anything unenumerated and is never a structural guarantee. Carry that limit verbatim, or this becomes the next
/// overclaimed containment doc (decision d78f8217, card 31613c1e's ruling).
pub fn other_project_transcript_deny_rules(
    bases: Option<&[String]>,
    platform: EnvPlatform,
    other_project_id: &str,
    other_repo_path: &Path,
) -> Vec<String> {
    let encoded = encode_project_dir(other_repo_path);
    let by_id = format!("*-{other_project_id}-*");
    let mut rules = vec![format!("Read(~/.claude/projects/{by_id}/**)"), format!("Read(~/.claude/projects/{encoded}/**)")];
    if let Some(bases) = bases {
        rules.extend(rules_over_bases(bases, &format!("/{by_id}/**"), platform));
        rules.extend(rules_over_bases(bases, &format!("/{encoded}/**"), platform));
    }
    rules
}

/// The role-scoped transcript deny (decisions ac90ca8e, d78f8217): the blanket root rule for a role in the blanket set, the caller's per-project
/// rules for a worker, nothing for any other role. `worker_project_rules` is inert for every role but a worker.
pub fn role_transcript_deny_rules(
    role: Option<&SessionRole>,
    bases: Option<&[String]>,
    platform: EnvPlatform,
    worker_project_rules: &[String],
) -> Vec<String> {
    let mut rules = Vec::new();
    if role.is_some_and(|r| is_transcript_root_deny_role(r.as_str())) {
        rules.extend(transcript_root_read_deny_rules(bases, platform));
    }
    if matches!(role, Some(SessionRole::Worker)) {
        rules.extend(worker_project_rules.iter().cloned());
    }
    rules
}

/// The settings directory holds every session's `--settings` file (a hook token) and `--mcp-config` file, so it is unreadable to every role.
/// The raw spelling's rules, plus the resolved real directory's when a junction or symlink makes them differ (decisions ed0757d6, f2bb9dbe).
pub fn settings_dir_read_deny_rules(
    settings_dir: &Path,
    settings_dir_real: &Path,
    platform: EnvPlatform,
    allow_unsafe: bool,
) -> Result<Vec<String>, UnsafeDenyRoot> {
    assert_glob_safe_root(
        "settings directory (under LOOM_HOME)",
        &[&text(settings_dir), &text(settings_dir_real)],
        platform,
        allow_unsafe,
    )?;
    let mut rules = claude_absolute_rules(RuleTool::Read, &text(settings_dir), "/**", platform);
    let slashed = |dir: &Path| comparison_key(&text(dir).replace('\\', "/"), platform);
    if slashed(settings_dir_real) != slashed(settings_dir) {
        rules.extend(claude_absolute_rules(RuleTool::Read, &text(settings_dir_real), "/**", platform));
    }
    Ok(rules)
}

/// The key two spellings of one path are compared by: forward slashes and case-folded on Windows, where `\` separates and the file system is
/// case-insensitive; as written on POSIX, where `\` is a filename character and `/x/we\ird` is not `/x/we/ird` (decision 86cf53d9).
fn comparison_key(path: &str, platform: EnvPlatform) -> String {
    match platform {
        EnvPlatform::Windows => path.replace('\\', "/").to_lowercase(),
        EnvPlatform::Posix => path.to_owned(),
    }
}

/// The reserved Platform project's CURRENT bound roots, read per spawn. `repo_paths` is a SET: a live or resumable Platform Lead keeps the cwd it
/// was spawned with after the project is rebound (decision 37310431).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PlatformHomePaths {
    pub repo_paths: Vec<PathBuf>,
    pub vault_path: Option<PathBuf>,
}

fn join_rel(base: &str, rel: &str) -> String {
    format!("{}/{rel}", base.trim_end_matches('/'))
}

fn home_rules(base: &str, rel: &str, kind: EntryKind, platform: EnvPlatform) -> Vec<String> {
    let suffix = if kind == EntryKind::Dir { "/**" } else { "" };
    claude_absolute_rules(RuleTool::Edit, &join_rel(base, rel), suffix, platform)
}

/// `Edit(...)` rules over the home's sensitive paths. `loom_home_real` is the home's realpath. The data registry applies to every role. The
/// instruction registry applies to a role (a session with none is exempt from all of it) that its entry does not exempt, at the real home and at
/// every rebound Platform root that entry's reader follows (decisions 37310431, 00a999e8); `canonicalize` resolves each rebound candidate, and one
/// that resolves to the real home adds nothing.
pub fn loom_home_write_deny_rules(
    loom_home_raw: &Path,
    loom_home_real: &Path,
    role: Option<&SessionRole>,
    platform_home: Option<&PlatformHomePaths>,
    canonicalize: &dyn Fn(&Path) -> PathBuf,
    platform: EnvPlatform,
    allow_unsafe: bool,
) -> Result<Vec<String>, UnsafeDenyRoot> {
    let real_home = text(loom_home_real);
    assert_glob_safe_root("LOOM_HOME", &[&text(loom_home_raw), &real_home], platform, allow_unsafe)?;
    let home = real_home.replace('\\', "/");
    let mut rules = Vec::new();
    for entry in WRITE_DENY_REGISTRY {
        union_deny(&mut rules, home_rules(&home, entry.rel, entry.kind, platform));
    }
    let Some(role) = role else { return Ok(rules) };
    for entry in INSTRUCTION_WRITE_DENY_REGISTRY.iter().filter(|e| !e.exempt_roles.contains(&role.as_str())) {
        union_deny(&mut rules, home_rules(&home, entry.rel, entry.kind, platform));
        let candidates: Vec<&Path> = match (entry.platform_root, platform_home) {
            (PlatformRoot::RepoPath, Some(p)) => p.repo_paths.iter().map(PathBuf::as_path).collect(),
            (PlatformRoot::VaultPath, Some(p)) => p.vault_path.as_deref().into_iter().collect(),
            (_, None) => Vec::new(),
        };
        for candidate in candidates.into_iter().filter(|c| !c.as_os_str().is_empty()) {
            let real = text(&canonicalize(candidate));
            if comparison_key(&real, platform) != comparison_key(&real_home, platform) {
                let rebound = real.replace('\\', "/");
                let label = if entry.platform_root == PlatformRoot::RepoPath { "Platform repo path" } else { "Platform vault path" };
                assert_glob_safe_root(label, &[&text(candidate), &real], platform, allow_unsafe)?;
                union_deny(&mut rules, home_rules(&rebound, entry.rel, entry.kind, platform));
            }
        }
    }
    Ok(rules)
}

/// Everything the deny union reads: the spawn's role, its transcript bases (resolved once, `spawn_transcript_bases`) and the paths it was resolved against.
pub struct SpawnDenyInputs<'a> {
    pub role: Option<&'a SessionRole>,
    pub transcript_bases: Option<&'a [String]>,
    pub platform: EnvPlatform,
    pub worker_project_rules: &'a [String],
    pub settings_dir: &'a Path,
    pub settings_dir_real: &'a Path,
    pub loom_home_raw: &'a Path,
    pub loom_home_real: &'a Path,
    pub platform_home: Option<&'a PlatformHomePaths>,
    pub canonicalize: &'a dyn Fn(&Path) -> PathBuf,
    /// The human-only `LOOM_ALLOW_UNSAFE_DENY_ROOTS=1`: an unsafe root is warned about instead of refused.
    pub allow_unsafe_roots: bool,
}

/// The project's own deny list with the spawn's rules unioned in, in the order the reference nests them (`host.ts` 9798-9801): the transcript
/// deny, then the settings directory, then the home. Never replaces and never reorders what `deny` already holds.
pub fn spawn_deny_list(deny: &[String], inputs: &SpawnDenyInputs<'_>) -> Result<Vec<String>, UnsafeDenyRoot> {
    let allow = inputs.allow_unsafe_roots;
    let mut out = deny.to_vec();
    union_deny(&mut out, role_transcript_deny_rules(inputs.role, inputs.transcript_bases, inputs.platform, inputs.worker_project_rules));
    union_deny(&mut out, settings_dir_read_deny_rules(inputs.settings_dir, inputs.settings_dir_real, inputs.platform, allow)?);
    union_deny(
        &mut out,
        loom_home_write_deny_rules(
            inputs.loom_home_raw,
            inputs.loom_home_real,
            inputs.role,
            inputs.platform_home,
            inputs.canonicalize,
            inputs.platform,
            allow,
        )?,
    );
    Ok(out)
}

#[cfg(test)]
mod tests;
