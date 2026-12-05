//! The composition root: reads the environment once, runs the boot sequence, serves the gateway.

use std::path::Path;
use std::time::Instant;

use anyhow::{Context, Result};
use loom::env::Env;
use loom::{boot, discover, wiring};
use loom_gateway::WebDist;
use tracing_subscriber::fmt::writer::MakeWriterExt;

#[tokio::main]
async fn main() -> Result<()> {
    let started = Instant::now();
    // Node's console: warnings and errors on stderr, everything else on stdout (the judge reads the listener lines from stdout).
    tracing_subscriber::fmt().with_writer(std::io::stderr.with_max_level(tracing::Level::WARN).or_else(std::io::stdout)).init();
    let env = Env::read()?;
    let prepared = boot::prepare(&env).await?;
    let addr = prepared.listener.local_addr().context("reading the bound address")?;
    tracing::info!(%addr, gate_cap = prepared.config.orchestration.max_concurrent_gates.0, "listening");
    let web_root = discover::web_dist(&env).await;
    let web = WebDist { serve: web_serves(&web_root).await, root: web_root };
    let state = wiring::app_state(&env, prepared.store, prepared.secret, web, discover::version(&env).await, started);
    loom_gateway::serve_with_remote(prepared.listener, state, prepared.config.remote_access).await.context("serving")
}

/// The viewport is served only when its shell was there at boot.
async fn web_serves(root: &Path) -> bool {
    tokio::fs::try_exists(root.join("index.html")).await.unwrap_or(false)
}
