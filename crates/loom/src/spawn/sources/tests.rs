use std::ffi::OsString;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};

use loom_contract::test_support::NO_SEALED_ROWS;
use loom_keys::encrypt_secret;
use serde_json::json;

use super::*;
use crate::spawn::claude_version::STOP_BOUND;
use crate::spawn::start_env::secret_key_path;
use crate::spawn::testing::{fixture, is_alive, started_pid, Scratch};

#[tokio::test]
async fn a_hook_assets_directory_is_remembered_once_found_and_looked_for_again_until_then() {
    let cell = OnceCell::new();
    let calls = AtomicUsize::new(0);
    let find = |answer: Option<&'static str>| {
        calls.fetch_add(1, Ordering::SeqCst);
        async move { answer.map(PathBuf::from) }
    };
    assert_eq!(found_once(&cell, || find(None)).await, None);
    assert_eq!(found_once(&cell, || find(None)).await, None);
    assert_eq!(calls.load(Ordering::SeqCst), 2, "an absent directory is retried");
    assert_eq!(found_once(&cell, || find(Some("assets"))).await, Some(PathBuf::from("assets")));
    assert_eq!(found_once(&cell, || find(Some("other"))).await, Some(PathBuf::from("assets")));
    assert_eq!(calls.load(Ordering::SeqCst), 3, "a found directory is not looked for again");
}

/// A real executable that prints a version for `--version`: a `.cmd` on Windows, a shell script elsewhere.
fn version_script(dir: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        let file = dir.join("claude.cmd");
        std::fs::write(&file, "@echo claude 3.4.5 (Claude Code)\r\n").unwrap();
        file
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let file = dir.join("claude");
        std::fs::write(&file, "#!/bin/sh\necho 'claude 3.4.5 (Claude Code)'\n").unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
        file
    }
}

/// Sources over a booted home of the scratch's own, with `LOOM_CLAUDE_BIN` naming `bin`.
async fn sources_running(scratch: &Scratch, bin: &Path) -> (SpawnSources, Store) {
    let home = scratch.path().join("home");
    std::fs::create_dir_all(&home).unwrap();
    let vars =
        [(OsString::from("LOOM_HOME"), home.clone().into_os_string()), (OsString::from("LOOM_CLAUDE_BIN"), bin.as_os_str().to_owned())];
    let store = Store::boot(&home).await.unwrap();
    (SpawnSources::new(&Env::from_vars(vars, None).unwrap(), &store), store)
}

#[tokio::test]
async fn the_boot_prewarm_returns_before_the_probe_ends_and_a_stop_ends_the_probe_and_its_child() {
    let scratch = Scratch::new("sources-prewarm-stop");
    let hang = fixture(&scratch, "hang");
    let (sources, store) = sources_running(&scratch, &hang).await;
    let task = sources.start_prewarm();
    let pid = started_pid(&hang).await;
    assert!(is_alive(pid), "start_prewarm waited for the probe, or the probe is not the one the task started");
    // Well under the probe's own 8 s timeout, so a stop that does not cancel can only wait out this bound.
    let bound = std::time::Duration::from_secs(3);
    let stopped = std::time::Instant::now();
    task.stop(bound).await;
    assert!(stopped.elapsed() < bound, "the stop waited out its bound instead of cancelling the probe");
    assert!(!is_alive(pid), "the stop returned with the probe's child still in the process table");
    assert_eq!(sources.version().get(), None);
    drop(sources);
    store.close().await;
}

#[tokio::test]
async fn a_stop_with_a_finished_prewarm_returns_at_once_and_the_version_stays_cached() {
    let scratch = Scratch::new("sources-prewarm-done");
    let (sources, store) = sources_running(&scratch, &fixture(&scratch, "ok")).await;
    let task = sources.start_prewarm();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    while sources.version().get().is_none() {
        assert!(std::time::Instant::now() < deadline, "the prewarm never filled the cache");
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    task.stop(STOP_BOUND).await;
    assert_eq!(sources.version().get(), Some("2.1.7".to_owned()));
    drop(sources);
    store.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn resolve_composes_the_executable_version_session_env_and_credentials_of_this_spawn() {
    let scratch = Scratch::new("sources-resolve");
    let home = scratch.path().join("home");
    let bin_dir = scratch.path().join("bin");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::create_dir_all(&bin_dir).unwrap();
    let script = version_script(&bin_dir);
    let named = script.clone().into_os_string();
    let env =
        Env::from_vars([(OsString::from("LOOM_HOME"), home.clone().into_os_string()), (OsString::from("LOOM_CLAUDE_BIN"), named)], None)
            .unwrap();
    let store = Store::boot(&home).await.unwrap();
    let blob = encrypt_secret("cred-secret", &NO_SEALED_ROWS, &secret_key_path(&home)).unwrap();
    store
        .call(move |conn| {
            conn.execute(
                "INSERT INTO projects (id, name, repo_path, vault_path, created_at) VALUES ('p', 'p', '/r', '/v', '2026-01-01T00:00:00.000Z')",
                [],
            )?;
            conn.execute(
                "INSERT INTO delivered_credentials (id, project_id, credential_env_var, secret_blob, delivered_at)
                 VALUES ('r1', 'p', 'API_TOKEN', ?1, '2026-01-01T00:00:00.000Z')",
                [blob],
            )?;
            Ok(())
        })
        .await
        .unwrap();
    let sources = SpawnSources::new(&env, &store);
    let session_env: SessionEnv = [("KEEP".to_owned(), json!("kept")), ("NUM".to_owned(), json!(5))].into_iter().collect();

    let cold = sources.resolve(Some("p"), &session_env).await;
    assert_eq!(cold.claude_bin, Some(script.clone()));
    assert_eq!(cold.claude_version, None, "resolve never probes");
    assert_eq!(cold.session_env, [("KEEP".to_owned(), "kept".to_owned())]);
    assert_eq!(cold.credential_env.get("API_TOKEN").map(Secret::as_str), Some("cred-secret"));
    assert!(sources.resolve(None, &session_env).await.credential_env.is_empty());

    sources.prewarm_version().await;
    assert_eq!(sources.resolve(Some("p"), &session_env).await.claude_version, Some("3.4.5".to_owned()));
    drop(sources);
    store.close().await;
}
