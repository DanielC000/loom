//! The log lines a spawn's env assembly owes, rendered from [`SpawnEnvNotes`] (key names only, never a value). TS: `buildSpawnEnv`, host.ts 5240-5285.
//!
//! The two "silently scrubbed" lines are once per daemon PROCESS, a fact every spawn would repeat (decisions c8eeda93, 6a94d4f0). The latch
//! lives in a value the daemon owns for its lifetime, not in a global, so a test gets a fresh one.

use std::sync::atomic::{AtomicBool, Ordering};

use crate::env::SpawnEnvNotes;

#[derive(Debug, Default)]
pub struct SpawnEnvWarnings {
    anthropic_scrub_logged: AtomicBool,
    openai_scrub_logged: AtomicBool,
}

fn names(keys: &[String]) -> String {
    keys.join(", ")
}

impl SpawnEnvWarnings {
    /// The lines for one spawn at `cwd`, in the reference's order. Each once-per-process line is produced by the first spawn that has something to
    /// report and never again; the per-spawn lines repeat on every spawn.
    pub fn lines(&self, notes: &SpawnEnvNotes, cwd: &str) -> Vec<String> {
        let mut out = Vec::new();
        if !notes.session_anthropic.is_empty() {
            out.push(format!(
                "[pty] cwd={cwd} project sessionEnv sets {} — this session will NOT use the subscription login (per-token billing and/or a rerouted endpoint)",
                names(&notes.session_anthropic)
            ));
        }
        if !notes.passed_anthropic.is_empty() {
            out.push(format!(
                "[pty] cwd={cwd} LOOM_PASS_ANTHROPIC_ENV=1 — forwarding the daemon's own {} into this session (per-token billing and/or a rerouted endpoint)",
                names(&notes.passed_anthropic)
            ));
        }
        if !notes.scrubbed_anthropic.is_empty() && !self.anthropic_scrub_logged.swap(true, Ordering::Relaxed) {
            out.push(format!(
                "[pty] not forwarding the daemon's inherited {} into sessions (subscription login stays in force); set LOOM_PASS_ANTHROPIC_ENV=1 to forward them, or use the project's sessionEnv for a per-project gateway (logged once per daemon process)",
                names(&notes.scrubbed_anthropic)
            ));
        }
        if !notes.session_openai.is_empty() {
            out.push(format!(
                "[pty] cwd={cwd} project sessionEnv sets {} — this codex session may bill per token and/or use another endpoint instead of the ChatGPT login",
                names(&notes.session_openai)
            ));
        }
        if !notes.passed_openai.is_empty() {
            out.push(format!(
                "[pty] cwd={cwd} LOOM_PASS_OPENAI_ENV=1 — forwarding the daemon's own {} into this codex session (per-token billing and/or a rerouted endpoint)",
                names(&notes.passed_openai)
            ));
        }
        if !notes.scrubbed_openai.is_empty() && !self.openai_scrub_logged.swap(true, Ordering::Relaxed) {
            out.push(format!(
                "[pty] not forwarding the daemon's inherited {} into codex sessions (the ChatGPT login in CODEX_HOME stays in force); set LOOM_PASS_OPENAI_ENV=1 to forward them, or use the project's sessionEnv (logged once per daemon process)",
                names(&notes.scrubbed_openai)
            ));
        }
        for key in &notes.dropped_claude_config_dir {
            out.push(format!(
                "[pty] cwd={cwd} dropping sessionEnv key \"{key}\" — a per-project CLAUDE_CONFIG_DIR override is refused; set it in the daemon's own environment instead"
            ));
        }
        for key in &notes.dropped_human_only_opt_in {
            out.push(format!(
                "[pty] cwd={cwd} dropping sessionEnv key \"{key}\" — a human-only daemon-launch opt-in is never forwarded into an agent session"
            ));
        }
        for key in &notes.dropped_invalid_session_env {
            out.push(format!(
                "[pty] cwd={cwd} dropping sessionEnv entry {key:?} — it is not an environment entry a child process can carry"
            ));
        }
        out
    }
}

#[cfg(test)]
mod tests;
