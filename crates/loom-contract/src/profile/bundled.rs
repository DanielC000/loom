//! The bundled profile catalogue: the rigs Loom ships. TS: `profiles/seed.ts` `BUNDLED_PROFILES`, `bundledProfileByName`.
//!
//! This is the ONE definition. The boot seed (card 004abb12) and every customization read import `bundled_profiles()` and
//! `bundled_profile_by_name`; nothing may copy the entries. `tests/bundled_profiles.json` is generated from the reference copy of
//! `seed.ts` (`tests/gen-bundled-profiles.mjs`) and the test beside it pins this table to it byte for byte.
//!
//! A profile carries no prompt: `description` is a UI blurb. A profile is matched to its bundled entry by NAME, so a REST-created
//! profile with a bundled name counts as bundled and a renamed one does not.

use serde_json::{json, Map, Value};

use crate::agent::Profile;
use crate::enums::SessionRole;

/// One shipped rig. The fields a catalogue entry never sets (`allowDelta` empty, `skills` all, `model` none, the other flags off) are not
/// stored: the three flags below are the only ones any entry turns on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BundledProfile {
    pub name: &'static str,
    pub role: Option<&'static str>,
    pub description: &'static str,
    pub icon: Option<&'static str>,
    pub browser_testing: bool,
    pub no_commit: bool,
    pub restricted_tools: bool,
}

impl BundledProfile {
    /// `JSON.stringify` of the TS entry, which is what the base snapshot column holds after a seed, a reset or an adopt: the keys the entry
    /// sets, in the entry's order. A flag the entry leaves off is absent, not `false`.
    pub fn snapshot_json(&self) -> String {
        let mut entry = Map::new();
        entry.insert("name".into(), json!(self.name));
        entry.insert("role".into(), json!(self.role));
        entry.insert("description".into(), json!(self.description));
        entry.insert("allowDelta".into(), json!([]));
        entry.insert("skills".into(), Value::Null);
        entry.insert("model".into(), Value::Null);
        entry.insert("icon".into(), json!(self.icon));
        for (key, on) in
            [("browserTesting", self.browser_testing), ("noCommit", self.no_commit), ("restrictedTools", self.restricted_tools)]
        {
            if on {
                entry.insert(key.into(), Value::Bool(true));
            }
        }
        Value::Object(entry).to_string()
    }

    /// The stored row this entry seeds under `id`.
    pub fn into_profile(self, id: String) -> Profile {
        Profile {
            id,
            name: self.name.to_owned(),
            role: self.role.map(SessionRole::from),
            description: self.description.to_owned(),
            allow_delta: Vec::new(),
            skills: None,
            model: None,
            icon: self.icon.map(str::to_owned),
            browser_testing: self.browser_testing,
            document_conversion: false,
            vault_write: false,
            restricted_tools: self.restricted_tools,
            no_commit: self.no_commit,
            harness: None,
            codex_provider: None,
        }
    }
}

const fn rig(name: &'static str, role: Option<&'static str>, description: &'static str, icon: Option<&'static str>) -> BundledProfile {
    BundledProfile { name, role, description, icon, browser_testing: false, no_commit: false, restricted_tools: false }
}

const BUNDLED: [BundledProfile; 14] = [
    rig(
        "Orchestrator",
        Some("manager"),
        "Lead-orchestrator rig: runs as a manager with the loom-orchestration tools — plans board work, spawns and reviews workers, merges their branches. The agent supplies the project specifics.",
        None,
    ),
    rig(
        "Planning & Triage",
        None,
        "Plain rig (no orchestration role) for triaging incoming work into clear, well-scoped board tasks, each with a sharp definition of done.",
        None,
    ),
    rig(
        "Dev",
        Some("worker"),
        "Worker rig: implements one assigned board task on an isolated worktree branch — small, focused change, build/tests, then report.",
        None,
    ),
    rig(
        "Bugfix",
        Some("worker"),
        "Worker rig for bug work: reproduce, fix, and verify on a worktree branch, with a regression check, then report.",
        None,
    ),
    BundledProfile {
        browser_testing: true,
        ..rig(
            "QA Tester",
            Some("worker"),
            "Browser-testing worker rig: drives its OWN isolated headless browser (a per-session Playwright MCP) to exercise the running app end-to-end — navigate, click, fill, assert — on a worktree branch, then report. One of the bundled rigs with browser automation enabled (alongside Web Designer).",
            Some("🧪"),
        )
    },
    BundledProfile {
        browser_testing: true,
        ..rig(
            "Web Designer",
            Some("worker"),
            "Browser-capable frontend worker rig: implements UI/frontend work on a worktree branch and drives its OWN isolated headless browser (a per-session Playwright MCP) to see the running app and iterate on the design — navigate, click, inspect, screenshot — then report. Mirrors QA Tester's browser rig for design/build work (invoke the web-design skill by name).",
            Some("🎨"),
        )
    },
    BundledProfile {
        no_commit: true,
        ..rig(
            "Code Reviewer",
            Some("worker"),
            "Read-only reviewer rig: reviews an assigned change on an isolated worktree branch and reports findings WITHOUT committing — its correct contract is 0 files changed. Declared no-commit (noCommit), so reporting done with no commit auto-retires the session and frees the manager's concurrency slot (no manual stop), and the forgot-to-commit guard is suppressed. The no-commit analog of the browser-capable QA Tester / Web Designer rigs.",
            Some("🧐"),
        )
    },
    BundledProfile {
        no_commit: true,
        ..rig(
            "Docs & Vault",
            Some("worker"),
            "No-commit worker rig for vault-only and pure-analysis work: writes its deliverable as a vault note or report rather than a code change, so reporting done with 0 files changed is its correct contract. Declared no-commit (noCommit), like Code Reviewer, so the session auto-retires cleanly and the forgot-to-commit warning is suppressed.",
            Some("📚"),
        )
    },
    rig("Content Strategy", None, "Plain rig for content and strategy work, grounded in the project's vault notes.", None),
    BundledProfile {
        restricted_tools: true,
        ..rig(
            "Companion",
            Some("assistant"),
            "Companion rig: a long-lived, chat-reachable assistant a single user talks to over a chat channel (e.g. Telegram). The default spawn target for the 'New companion' flow. Ships with restricted tools (restrictedTools) — raw shell + host-writes withdrawn — because a companion is driven by untrusted inbound chat; widen it deliberately by turning that off. Seeded as a template only; provision a companion from it to create a live session.",
            Some("💬"),
        )
    },
    rig(
        "Setup Assistant",
        Some("setup"),
        "Platform operator rig: the user-facing workspace operator that helps a human stand up and maintain their setup — creating, configuring, and archiving projects, defining agents and profiles, and seeding the first board work — over a curated, fail-closed surface (no elevated or outward capability).",
        Some("🧭"),
    ),
    rig(
        "Workspace Auditor",
        Some("workspace-auditor"),
        "Workspace Auditor rig: the on-demand, read-mostly, SUGGEST-ONLY reviewer of the user's OWN workspace. Scans the user's recent session transcripts for vague/ambiguous instructions in their own agent prompts and skills, and recurring prompts worth saving as presets — filing improvement suggestions as board cards on the user's home and emitting preset suggestions, never auto-applying. Reviews the user's own workspace for their benefit.",
        Some("🔬"),
    ),
    rig(
        "Platform-lead",
        Some("platform"),
        "Platform-lead rig: runs with the loom-platform tools to stand up and configure projects + agents so the orchestration queue has well-formed work to drain.",
        Some("🛰️"),
    ),
    rig(
        "Platform-audit",
        Some("auditor"),
        "Platform-audit rig: the scheduled, read-and-file-only transcript reviewer. Scans recent session transcripts across projects for Loom bugs, agent friction, and vague skill/prompt instructions, and files structured findings onto the Platform backlog. Lower-privilege than the Lead by design (it reads untrusted content).",
        Some("🔎"),
    ),
];

/// Every bundled rig, in the reference's order.
pub fn bundled_profiles() -> &'static [BundledProfile] {
    &BUNDLED
}

/// The shipped definition for a bundled name; `None` for a user-made or renamed-away name.
pub fn bundled_profile_by_name(name: &str) -> Option<&'static BundledProfile> {
    BUNDLED.iter().find(|b| b.name == name)
}

#[cfg(test)]
mod tests;
