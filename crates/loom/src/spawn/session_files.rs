//! The two files a session's spawn wrote. Who removes them, and when, is `runs::SessionRuns`.

use std::path::PathBuf;

/// The `--settings` file (it holds the hook token) and the `--mcp-config` file (it can hold the MCP token).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionFilePaths {
    pub settings: PathBuf,
    pub mcp_config: PathBuf,
}
