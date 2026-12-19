//! The spawn prepare step: `prepare` is the closure `start_with` runs to trust the working directory, deliver skills, write the session's settings
//! and mcp-config files and build the environment; `world` is what its deny union reads from the database; the rest are its pieces. TS: `createPty`
//! (pty/host.ts), `claude-settings.ts`, `claude-config.ts`, `mcp-config-gc.ts`. Nothing here is wired to a spawn, a hook or the boot yet
//! (docs/cutover-notes.md).

pub mod attribution;
pub mod canonical_root;
pub mod claim;
pub mod claude_bin;
pub mod claude_version;
pub mod grants;
pub mod hook_consumer;
pub mod hook_lane;
pub mod kickoff;
pub mod mcp_servers;
pub mod node_code;
pub mod prepare;
pub mod resolve;
pub mod run_end;
pub mod runs;
pub mod session_files;
pub mod settings_gc;
pub mod skill_scan;
pub mod skill_warning;
pub mod sources;
pub mod spawn_log;
pub mod start_env;
pub mod start_input;
#[cfg(test)]
pub(crate) mod testing;
pub mod trust_pause;
pub mod world;
