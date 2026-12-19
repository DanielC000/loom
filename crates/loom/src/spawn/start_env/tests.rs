use loom_contract::test_support::NO_SEALED_ROWS;
use loom_keys::{encrypt_secret, MISSING_SINCE_META};
use serde_json::json;

use super::*;
use crate::spawn::testing::{capture, Scratch};

/// A booted store over a temp home, on a runtime of its own so the sync resolver can run on THIS thread (where the log capture is).
struct Rig {
    runtime: tokio::runtime::Runtime,
    store: Store,
    home: PathBuf,
    _scratch: Scratch,
}

impl Rig {
    fn new(name: &str) -> Self {
        let scratch = Scratch::new(name);
        let home = scratch.path().join("home");
        std::fs::create_dir_all(&home).unwrap();
        let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(1).enable_all().build().unwrap();
        let store = runtime.block_on(Store::boot(&home)).unwrap();
        Self { runtime, store, home, _scratch: scratch }
    }

    fn sources(&self) -> StoreCredentialSources {
        StoreCredentialSources::new(self.store.clone(), self.runtime.handle().clone())
    }

    /// Runs one fixture statement; every value in it is a test constant or base64 text, never user input.
    fn sql(&self, statement: String) {
        self.runtime
            .block_on(self.store.call(move |conn| {
                conn.execute(&statement, [])?;
                Ok(())
            }))
            .unwrap();
    }

    fn project(&self, id: &str) {
        self.sql(format!(
            "INSERT INTO projects (id, name, repo_path, vault_path, created_at) VALUES ('{id}', '{id}', '/repo', '/vault', '2026-01-01T00:00:00.000Z')"
        ));
    }

    /// An empty `plain` stores a blob that is no envelope at all.
    fn deliver(&self, project: &str, id: &str, var: &str, plain: &str, at: &str, revoked: bool) {
        let blob = if plain.is_empty() {
            "v1:not:a:blob".to_owned()
        } else {
            encrypt_secret(plain, &NO_SEALED_ROWS, &secret_key_path(&self.home)).unwrap()
        };
        self.sql(format!(
            "INSERT INTO delivered_credentials (id, project_id, credential_env_var, secret_blob, delivered_at)
             VALUES ('{id}', '{project}', '{var}', '{blob}', '{at}')"
        ));
        if revoked {
            self.sql(format!("UPDATE delivered_credentials SET revoked_at = '2026-06-01T00:00:00.000Z' WHERE id = '{id}'"));
        }
    }

    fn resolve(&self, project: Option<&str>) -> BTreeMap<String, Secret> {
        credential_env_blocking(&self.sources(), project, &secret_key_path(&self.home), &KeyMissingLog::default())
    }

    fn undeliverable_events(&self) -> i64 {
        self.runtime
            .block_on(self.store.call(|conn| {
                Ok(conn.query_row("SELECT count(*) FROM orchestration_events WHERE kind = 'credential_undeliverable'", [], |r| r.get(0))?)
            }))
            .unwrap()
    }

    fn finish(self) {
        let Self { runtime, store, .. } = self;
        runtime.block_on(store.close());
    }
}

fn plain(env: &BTreeMap<String, Secret>) -> Vec<(String, String)> {
    env.iter().map(|(k, v)| (k.clone(), v.as_str().to_owned())).collect()
}

#[test]
fn session_env_keeps_string_entries_and_drops_the_rest_naming_only_the_key() {
    let (log, _guard) = capture();
    let env: SessionEnv = [
        ("KEEP".to_owned(), json!("kept-value")),
        ("NUM".to_owned(), json!(5)),
        ("OBJ".to_owned(), json!({"nested": "OBJ-LEAK"})),
        ("NAME=pasted-secret".to_owned(), json!(null)),
    ]
    .into_iter()
    .collect();
    let mut pairs = session_env_pairs(&env);
    pairs.sort();
    assert_eq!(pairs, [("KEEP".to_owned(), "kept-value".to_owned())]);
    let text = log.text();
    assert!(text.contains("NUM") && text.contains("OBJ") && text.contains("NAME=<…>"), "{text}");
    assert!(!text.contains("pasted-secret") && !text.contains("OBJ-LEAK") && !text.contains("kept-value"), "{text}");
}

#[test]
fn a_newline_in_a_dropped_session_env_key_cannot_forge_a_log_line() {
    let (log, _guard) = capture();
    let env: SessionEnv = [("BAD\nFORGED line".to_owned(), json!(1))].into_iter().collect();
    assert!(session_env_pairs(&env).is_empty());
    let text = log.text();
    assert!(text.contains("BAD\\nFORGED line"), "{text}");
    assert!(text.lines().all(|line| !line.starts_with("FORGED")), "{text}");
}

#[test]
fn a_pasted_assignment_or_a_newline_as_a_credential_name_logs_no_value_and_no_forged_line() {
    let rig = Rig::new("start-env-names");
    rig.project("p");
    rig.deliver("p", "pasted", "NAME=pasted-LEAK", "v-pasted", "2026-01-01T00:00:00.000Z", false);
    rig.deliver("p", "nl", "BAD\nFORGED line", "v-nl", "2026-01-02T00:00:00.000Z", false);
    let (log, guard) = capture();
    assert!(rig.resolve(Some("p")).is_empty());
    let text = log.text();
    assert!(text.contains("NAME=<…>") && text.contains("BAD\\nFORGED line"), "{text}");
    assert!(!text.contains("pasted-LEAK"), "{text}");
    assert!(text.lines().all(|line| !line.starts_with("FORGED")), "{text}");
    drop(guard);
    rig.finish();
}

#[test]
fn a_corrupt_newest_rotation_leaves_the_older_value_delivered() {
    let rig = Rig::new("start-env-rotation");
    rig.project("p");
    rig.deliver("p", "old", "API_TOKEN", "tok-1", "2026-01-01T00:00:00.000Z", false);
    rig.deliver("p", "new", "API_TOKEN", "", "2026-02-01T00:00:00.000Z", false);
    assert_eq!(plain(&rig.resolve(Some("p"))), [("API_TOKEN".to_owned(), "tok-1".to_owned())]);
    rig.finish();
}

#[test]
fn a_project_less_start_reads_no_credentials_even_for_an_empty_project_id() {
    let rig = Rig::new("start-env-none");
    rig.project("");
    rig.deliver("", "r1", "ZED_TOKEN", "zed-secret", "2026-01-01T00:00:00.000Z", false);
    assert!(rig.resolve(None).is_empty());
    assert!(rig.resolve(Some("")).is_empty());
    rig.project("p");
    assert!(rig.resolve(Some("p")).is_empty(), "another project's row is not this project's");
    rig.finish();
}

#[test]
fn delivered_credentials_arrive_decrypted_with_the_newest_rotation_winning() {
    let rig = Rig::new("start-env-deliver");
    rig.project("p");
    rig.deliver("p", "old", "API_TOKEN", "tok-1", "2026-01-01T00:00:00.000Z", false);
    rig.deliver("p", "new", "API_TOKEN", "tok-2", "2026-02-01T00:00:00.000Z", false);
    rig.deliver("p", "other", "OTHER_KEY", "o-secret", "2026-01-15T00:00:00.000Z", false);
    assert_eq!(
        plain(&rig.resolve(Some("p"))),
        [("API_TOKEN".to_owned(), "tok-2".to_owned()), ("OTHER_KEY".to_owned(), "o-secret".to_owned())]
    );
    rig.finish();
}

#[test]
fn a_start_on_a_host_without_the_secret_key_delivers_nothing_mints_no_key_and_delivers_again_once_it_is_restored() {
    let rig = Rig::new("start-env-no-key");
    rig.project("p");
    rig.deliver("p", "c1", "API_TOKEN", "tok-1", "2026-01-01T00:00:00.000Z", false);
    let key = secret_key_path(&rig.home);
    let original = std::fs::read(&key).unwrap();
    std::fs::remove_file(&key).unwrap();
    assert!(rig.resolve(Some("p")).is_empty());
    assert!(!key.exists(), "a start never creates the secret key");
    std::fs::write(&key, original).unwrap();
    assert_eq!(plain(&rig.resolve(Some("p"))), [("API_TOKEN".to_owned(), "tok-1".to_owned())]);
    rig.finish();
}

#[test]
fn a_revoked_credential_a_reserved_name_and_a_corrupt_blob_are_not_delivered() {
    let rig = Rig::new("start-env-drops");
    rig.project("p");
    rig.deliver("p", "ok", "GOOD_KEY", "good-secret", "2026-01-01T00:00:00.000Z", false);
    rig.deliver("p", "revoked", "REVOKED_KEY", "revoked-secret", "2026-01-02T00:00:00.000Z", true);
    rig.deliver("p", "reserved", "PATH", "path-secret", "2026-01-03T00:00:00.000Z", false);
    rig.deliver("p", "corrupt", "BROKEN_KEY", "", "2026-01-04T00:00:00.000Z", false);
    assert_eq!(plain(&rig.resolve(Some("p"))), [("GOOD_KEY".to_owned(), "good-secret".to_owned())]);
    assert_eq!(rig.undeliverable_events(), 1);
    rig.resolve(Some("p"));
    assert_eq!(rig.undeliverable_events(), 1, "a later spawn does not file the notice again");
    rig.finish();
}

#[test]
fn no_log_line_and_no_debug_carries_a_credential_value() {
    let rig = Rig::new("start-env-secrecy");
    rig.project("p");
    rig.deliver("p", "ok", "GOOD_KEY", "good-LEAK", "2026-01-01T00:00:00.000Z", false);
    rig.deliver("p", "reserved", "PATH", "path-LEAK", "2026-01-02T00:00:00.000Z", false);
    rig.deliver("p", "corrupt", "BROKEN_KEY", "", "2026-01-03T00:00:00.000Z", false);
    let (log, guard) = capture();
    let env = rig.resolve(Some("p"));
    let printed = format!("{env:?} {:?} {:?}", rig.sources().list_sources("p").unwrap(), env.get("GOOD_KEY"));
    let text = log.text();
    assert!(text.contains("PATH") && text.contains("BROKEN_KEY"), "the drops are logged by name: {text}");
    for leak in ["good-LEAK", "path-LEAK", "v1:not:a:blob"] {
        assert!(!text.contains(leak) && !printed.contains(leak), "{leak} reached a log or a Debug: {text} {printed}");
    }
    drop(guard);
    rig.finish();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_async_entry_resolves_on_a_blocking_thread() {
    let scratch = Scratch::new("start-env-async");
    let home = scratch.path().join("home");
    std::fs::create_dir_all(&home).unwrap();
    let store = Store::boot(&home).await.unwrap();
    store
        .call(|conn| {
            conn.execute(
                "INSERT INTO projects (id, name, repo_path, vault_path, created_at) VALUES ('p', 'p', '/r', '/v', '2026-01-01T00:00:00.000Z')",
                [],
            )?;
            Ok(())
        })
        .await
        .unwrap();
    let blob = encrypt_secret("async-secret", &NO_SEALED_ROWS, &secret_key_path(&home)).unwrap();
    store
        .call(move |conn| {
            conn.execute(
                "INSERT INTO delivered_credentials (id, project_id, credential_env_var, secret_blob, delivered_at)
                 VALUES ('r1', 'p', 'ASYNC_KEY', ?1, '2026-01-01T00:00:00.000Z')",
                [blob],
            )?;
            Ok(())
        })
        .await
        .unwrap();
    let log = Arc::new(KeyMissingLog::default());
    assert_eq!(
        plain(&resolve_credential_env(&store, &home, Some("p"), log.clone()).await),
        [("ASYNC_KEY".to_owned(), "async-secret".to_owned())]
    );
    assert!(resolve_credential_env(&store, &home, None, log).await.is_empty());
    store.close().await;
}

#[test]
fn a_lost_key_raises_one_episode_through_the_real_resolver_logs_the_drop_once_and_a_restored_key_clears_it() {
    let (captured, _guard) = capture();
    let rig = Rig::new("start-env-health");
    rig.project("p");
    rig.deliver("p", "r1", "FIRST", "one", "2026-01-01T00:00:00.000Z", false);
    rig.deliver("p", "r2", "SECOND", "two", "2026-01-02T00:00:00.000Z", false);
    let key = secret_key_path(&rig.home);
    let original = std::fs::read(&key).unwrap();
    let log = KeyMissingLog::default();
    let onset = || rig.runtime.block_on(rig.store.meta_get(MISSING_SINCE_META.to_owned())).unwrap();
    let resolve = || credential_env_blocking(&rig.sources(), Some("p"), &key, &log);

    assert_eq!(resolve().len(), 2, "with the key present both rows deliver");
    assert_eq!(onset(), None);
    std::fs::remove_file(&key).unwrap();
    for _ in 0..3 {
        assert!(resolve().is_empty(), "no row delivers without the key");
    }
    let raised = onset().expect("the resolve raised the episode");
    assert_eq!(onset().as_deref(), Some(raised.as_str()));
    assert_eq!(rig.undeliverable_events(), 0, "a missing key writes no credential_undeliverable event");
    assert!(!key.exists(), "nothing minted a replacement key");
    let text = captured.text();
    assert_eq!(text.matches("2 credential(s) for project p undeliverable: secret key missing").count(), 1, "{text}");
    assert!(!text.contains(&*rig.home.to_string_lossy()), "no log line names the home: {text}");

    std::fs::write(&key, original).unwrap();
    let back = resolve();
    assert_eq!(back.len(), 2, "the same rows deliver again with no de-provisioning step");
    assert_eq!(onset(), None, "the returned file cleared the episode");
    rig.finish();
}
