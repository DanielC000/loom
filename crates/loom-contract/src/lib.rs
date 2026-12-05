//! Wire types and pure rules shared by every layer. No I/O, no async.

pub mod agent;
pub mod config;
pub mod connection;
pub mod control_chars;
pub mod enums;
pub mod error;
pub mod event;
pub mod ids;
pub mod keys;
pub mod maybe;
pub mod mcp_call;
pub mod memory;
pub mod number;
pub mod project;
pub mod secret;
pub mod session;
pub mod task;
pub mod worktree_keys;
