//! The loom-tasks MCP router: the only crate that depends on `rmcp`.

#![cfg_attr(test, allow(clippy::disallowed_methods, reason = "unit tests make and read their own temp files and spawn their own helpers"))]

mod auth;
mod handler;
mod tasks;

pub use auth::{authorize, bearer_token, Denied, McpCaller, StaticTokens, TokenCheck};
pub use handler::task_service;
