//! The ported boot steps run in the order `BOOT_ORDER` lists, against a real store, and the readiness key is the last
//! thing written.

#![allow(clippy::disallowed_methods, reason = "a test inspects and removes its own temp home synchronously")]

use std::path::{Path, PathBuf};
use std::time::Duration;

use loom::boot::{prepare, Port, Step, BOOT_ORDER};
use loom::env::{sibling_of, Env, EnvError};
use loom::wiring;
use loom_contract::config::merge_gate_state::MergeGateState;

/// A home under the target dir plus the two sibling directories the boot creates beside it. Dropping it removes all
/// three, retrying while the store's thread is still letting go of its files, and fails the test if one cannot go.
struct TempHome(PathBuf);

impl TempHome {
    fn new(tag: &str) -> Self {
        let home = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("boot-{tag}-{}", std::process::id()));
        let this = Self(home);
        this.remove();
        this
    }

    fn dirs(&self) -> [PathBuf; 3] {
        [self.0.clone(), sibling_of(&self.0, "-worktrees"), sibling_of(&self.0, "-projects")]
    }

    fn remove(&self) {
        for dir in self.dirs() {
            let mut result = std::fs::remove_dir_all(&dir);
            for _ in 0..200 {
                if result.is_ok() || !dir.exists() {
                    result = Ok(());
                    break;
                }
                std::thread::sleep(Duration::from_millis(25));
                result = std::fs::remove_dir_all(&dir);
            }
            if let Err(e) = result {
                assert!(std::thread::panicking(), "could not remove {}: {e}", dir.display());
            }
        }
    }

    fn env(&self) -> Result<Env, EnvError> {
        let home = self.0.to_string_lossy().into_owned();
        Env::from_lookup(&|name| match name {
            "LOOM_HOME" => Some(home.clone()),
            "LOOM_PORT" => Some("0".to_owned()),
            _ => None,
        })
    }
}

impl Drop for TempHome {
    fn drop(&mut self) {
        self.remove();
    }
}

fn ported_steps() -> Vec<Step> {
    BOOT_ORDER.iter().filter(|(_, port)| *port == Port::Ported).map(|(step, _)| *step).collect()
}

#[tokio::test]
async fn the_ported_steps_run_in_the_documented_order() -> Result<(), Box<dyn std::error::Error>> {
    let home = TempHome::new("order");
    let prepared = prepare(&home.env()?).await?;
    let mut expected = ported_steps();
    assert_eq!(expected.pop(), Some(Step::Serve), "serving is the last step and is what consumes the prepared boot");
    assert_eq!(prepared.trace, expected);
    assert!(home.0.join("loom.db").is_file());
    assert!(home.0.join("gateway-loopback.key").is_file());
    assert!(home.0.join("logs").is_dir());
    for sibling in &home.dirs()[1..] {
        assert!(sibling.is_dir(), "{} was not created", sibling.display());
    }
    let ignore = std::fs::read_to_string(home.0.join(".gitignore"))?;
    assert!(ignore.lines().any(|l| l == "*.key"), "{ignore:?}");
    Ok(())
}

#[tokio::test]
async fn a_second_boot_on_the_same_home_is_refused_and_writes_no_key() -> Result<(), Box<dyn std::error::Error>> {
    let home = TempHome::new("lock");
    let first = prepare(&home.env()?).await?;
    std::fs::remove_file(home.0.join("gateway-loopback.key"))?;
    assert!(prepare(&home.env()?).await.is_err());
    assert!(!home.0.join("gateway-loopback.key").exists(), "a refused boot must not signal readiness");
    drop(first);
    Ok(())
}

#[tokio::test]
async fn the_home_gitignore_is_written_before_the_key_so_a_failure_to_write_it_leaves_no_key() -> Result<(), Box<dyn std::error::Error>> {
    let home = TempHome::new("ignore");
    std::fs::create_dir_all(home.0.join(".gitignore"))?;
    assert!(prepare(&home.env()?).await.is_err());
    assert!(!home.0.join("gateway-loopback.key").exists());
    Ok(())
}

#[test]
fn every_step_is_listed_once() {
    let mut seen = Vec::new();
    for (step, _) in BOOT_ORDER {
        assert!(!seen.contains(&step), "{step:?} listed twice");
        seen.push(step);
    }
}

/// The served wiring, not a hand-built sink: a cadence PATCH over a real socket clears an owed gate.
#[tokio::test]
async fn the_daemons_wiring_clears_gate_owed_on_a_cadence_patch() -> Result<(), Box<dyn std::error::Error>> {
    use loom_contract::project::Project;
    use loom_gateway::WebDist;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let home = TempHome::new("wiring");
    let env = home.env()?;
    let prepared = prepare(&env).await?;
    let project = Project {
        id: "p1".into(),
        name: "p1".into(),
        repo_path: "/r".into(),
        vault_path: "/v".into(),
        config: serde_json::json!({}),
        created_at: "2026-01-01T00:00:00.000Z".into(),
        archived_at: None,
        reserved: false,
        reference_repos: vec![],
        no_gate_by_design: false,
        deny_globs: vec![],
        repos: vec![],
        vault_only: false,
    };
    prepared.store.project_insert(project, loom_store::Walks::new()).await?;
    let owed = MergeGateState { ungated_since_last_pass: 3, gate_owed: true, ..MergeGateState::default() };
    prepared.store.merge_gate_state_put("p1".into(), "primary".into(), owed).await?;

    let addr = prepared.listener.local_addr()?;
    let secret = std::fs::read_to_string(home.0.join("gateway-loopback.key"))?.trim().to_owned();
    let web = WebDist { serve: false, root: home.0.join("web") };
    let store = prepared.store.clone();
    let state = wiring::app_state(&env, prepared.store, prepared.secret, web, "0.0.0".into(), std::time::Instant::now());
    let shutdown = state.shutdown.clone();
    let served = tokio::spawn(loom_gateway::serve(prepared.listener, state));

    let body = r#"{"orchestration":{"mergeGate":"off","mergeGateInterval":4}}"#;
    let request = format!(
        "PATCH /api/projects/p1/config HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\nAuthorization: Bearer {secret}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    );
    let mut stream = tokio::net::TcpStream::connect(addr).await?;
    stream.write_all(request.as_bytes()).await?;
    let mut reply = String::new();
    stream.read_to_string(&mut reply).await?;
    assert!(reply.starts_with("HTTP/1.1 200"), "{reply}");

    let after = store.merge_gate_state_get("p1".into(), "primary".into()).await?;
    assert!(!after.gate_owed, "the production sink cleared it");
    assert_eq!(after.ungated_since_last_pass, 3);
    assert_eq!(after.recent.len(), 1);
    shutdown.notify_one();
    served.await??;
    Ok(())
}
