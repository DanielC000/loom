//! What `resolve_agent_spawn` reads from a real store: the bound profile (never under a forced-plain spawn), the fan-out exemption (only when the
//! grants check runs) and the harness default layers.

#![allow(clippy::disallowed_methods, reason = "a test makes and removes its own temp home synchronously")]

use std::path::{Path, PathBuf};

use loom::spawn::resolve::{resolve_agent_spawn, ExistingRow, GrantCheck, ResolveError};
use loom_contract::agent::Agent;
use loom_contract::config::PermissionPolicy;
use loom_contract::enums::SessionRole;
use loom_store::Store;

type TestResult<T = ()> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

struct Home(PathBuf);

impl Drop for Home {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).unwrap_or_default();
    }
}

async fn booted(tag: &str) -> TestResult<(Store, Home)> {
    let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("rs-{tag}-{}", std::process::id()));
    std::fs::remove_dir_all(&dir).unwrap_or_default();
    std::fs::create_dir_all(&dir)?;
    let home = Home(dir);
    Ok((Store::boot(&home.0).await?, home))
}

async fn sql(store: &Store, text: &'static str) -> TestResult {
    Ok(store.call(move |conn| Ok(conn.execute_batch(text)?)).await?)
}

const SEED: &str = "
INSERT INTO projects (id, name, repo_path, vault_path, created_at) VALUES ('p', 'p', '/r', '/v', '2026-01-01T00:00:00.000Z');
INSERT INTO profiles (id, name, role) VALUES ('rig-worker', 'rig', 'worker');
INSERT INTO agents (id, project_id, name, startup_prompt, profile_id) VALUES ('bound', 'p', 'bound', 'hello', 'rig-worker');
INSERT INTO agents (id, project_id, name) VALUES ('plain', 'p', 'plain');
INSERT INTO agents (id, project_id, name, connections) VALUES ('granted', 'p', 'granted', '[\"conn\"]');
";

async fn seeded(tag: &str) -> TestResult<(Store, Home)> {
    let (store, home) = booted(tag).await?;
    sql(&store, SEED).await?;
    Ok((store, home))
}

async fn agent(store: &Store, id: &str) -> TestResult<Agent> {
    Ok(store.agent_get(id.to_owned()).await?.ok_or("seeded agent is missing")?)
}

async fn resolve(
    store: &Store,
    agent: &Agent,
    explicit: Option<&SessionRole>,
    force_plain: bool,
    check: GrantCheck,
) -> Result<loom::spawn::resolve::ResolvedSpawn, ResolveError> {
    resolve_agent_spawn(store, agent, &PermissionPolicy::default(), explicit, force_plain, check).await
}

#[tokio::test]
async fn the_bound_profile_confers_its_role_and_a_forced_plain_spawn_never_reads_it() -> TestResult {
    let (store, _home) = seeded("bound").await?;
    let bound = agent(&store, "bound").await?;
    let normal = resolve(&store, &bound, None, false, GrantCheck::Enforce).await?;
    assert_eq!((normal.role, normal.startup_prompt.as_deref()), (Some(SessionRole::Worker), Some("hello")));
    let plain = resolve(&store, &bound, None, true, GrantCheck::Enforce).await?;
    assert_eq!((plain.role, plain.profile_role, plain.startup_prompt.as_deref()), (None, None, Some("hello")));
    store.close().await;
    Ok(())
}

#[tokio::test]
async fn a_profile_read_that_fails_refuses_the_spawn_and_a_forced_plain_spawn_never_makes_it() -> TestResult {
    let (store, _home) = seeded("profile-read-fails").await?;
    sql(&store, "ALTER TABLE profiles RENAME TO profiles_moved;").await?;
    let bound = agent(&store, "bound").await?;
    let refused = resolve(&store, &bound, None, false, GrantCheck::Enforce).await;
    assert!(matches!(refused, Err(ResolveError::Store(_))), "{refused:?}");
    assert_eq!(
        refused.err().map(|e| e.to_string()).as_deref(),
        Some("what the spawn resolves from could not be read, so the spawn is refused")
    );
    let plain = resolve(&store, &bound, None, true, GrantCheck::Enforce).await?;
    assert_eq!(plain.role, None, "a forced-plain spawn reads no profile, so the broken table is never reached");
    store.close().await;
    Ok(())
}

#[tokio::test]
async fn the_harness_layers_are_read_after_the_grants_check_so_a_failed_read_cannot_mask_a_refusal() -> TestResult {
    let (store, _home) = seeded("harness-read-fails").await?;
    sql(&store, "ALTER TABLE platform_config RENAME TO platform_config_moved;").await?;
    let granted = agent(&store, "granted").await?;
    let refused = resolve(&store, &granted, Some(&SessionRole::Worker), false, GrantCheck::Enforce).await;
    assert!(matches!(refused, Err(ResolveError::GrantCarryover(_))), "{refused:?}");
    let unreadable = resolve(&store, &granted, Some(&SessionRole::Worker), false, GrantCheck::ExistingRow(ExistingRow::Resume)).await;
    assert!(
        matches!(unreadable, Err(ResolveError::Store(_))),
        "the harness read does fail once the check no longer refuses: {unreadable:?}"
    );
    store.close().await;
    Ok(())
}

#[tokio::test]
async fn an_agent_whose_profile_row_is_gone_resolves_as_profile_less() -> TestResult {
    let (store, _home) = seeded("gone").await?;
    sql(&store, "UPDATE agents SET profile_id = 'missing' WHERE id = 'bound';").await?;
    let spawn = resolve(&store, &agent(&store, "bound").await?, None, false, GrantCheck::Enforce).await?;
    assert_eq!(spawn.role, None);
    store.close().await;
    Ok(())
}

#[tokio::test]
async fn the_fanout_exemption_is_read_from_the_store_and_only_when_the_check_runs() -> TestResult {
    let (store, _home) = seeded("fanout").await?;
    let granted = agent(&store, "granted").await?;
    let worker = SessionRole::Worker;
    let refused = resolve(&store, &granted, Some(&worker), false, GrantCheck::Enforce).await;
    assert!(matches!(refused, Err(ResolveError::GrantCarryover(text)) if text.contains("human-set connections")));
    store
        .meta_set(
            "profile_credential_grants_fanout_exempt".to_owned(),
            r#"{"v":1,"agents":{"granted":{"connections":["conn"],"capabilities":[]}}}"#.to_owned(),
        )
        .await?;
    let minted = resolve(&store, &granted, Some(&worker), false, GrantCheck::Enforce).await?;
    assert_eq!(minted.role, Some(SessionRole::Worker));
    store.meta_set("profile_credential_grants_fanout_exempt".to_owned(), "{broken".to_owned()).await?;
    assert!(
        matches!(resolve(&store, &granted, Some(&worker), false, GrantCheck::Enforce).await, Err(ResolveError::GrantCarryover(_))),
        "a corrupt record is no exemption"
    );
    let skipped = resolve(&store, &granted, Some(&worker), false, GrantCheck::ExistingRow(ExistingRow::Resume)).await?;
    assert_eq!(skipped.role, Some(SessionRole::Worker));
    store.close().await;
    Ok(())
}

#[tokio::test]
async fn the_default_harness_comes_from_the_project_over_the_platform_and_codex_is_refused() -> TestResult {
    let (store, _home) = seeded("harness").await?;
    let bound = agent(&store, "bound").await?;
    assert!(resolve(&store, &bound, None, false, GrantCheck::Enforce).await?.harness.is_none());
    sql(
        &store,
        "INSERT INTO platform_config (id, override_json, updated_at) VALUES (1, '{\"harness\":{\"default\":\"codex\"}}', '2026-01-01T00:00:00.000Z');",
    )
    .await?;
    assert!(
        matches!(resolve(&store, &bound, None, false, GrantCheck::Enforce).await, Err(ResolveError::CodexNotSupported)),
        "the platform layer applies"
    );
    sql(&store, "UPDATE projects SET config_json = '{\"harness\":{\"default\":\"claude\"}}' WHERE id = 'p';").await?;
    assert!(
        resolve(&store, &bound, None, false, GrantCheck::Enforce).await?.harness.is_none(),
        "the project layer wins over the platform's"
    );
    sql(&store, "UPDATE projects SET config_json = '{}' WHERE id = 'p';").await?;
    let plain = agent(&store, "plain").await?;
    assert!(resolve(&store, &plain, None, false, GrantCheck::Enforce).await?.harness.is_none(), "a role-less spawn takes no default");
    store.close().await;
    Ok(())
}

#[tokio::test]
async fn a_profile_that_sets_a_harness_keeps_it_over_a_codex_default() -> TestResult {
    let (store, _home) = seeded("own-harness").await?;
    sql(
        &store,
        "INSERT INTO platform_config (id, override_json, updated_at) VALUES (1, '{\"harness\":{\"default\":\"codex\"}}', '2026-01-01T00:00:00.000Z');
         UPDATE profiles SET harness = 'claude' WHERE id = 'rig-worker';",
    )
    .await?;
    let spawn = resolve(&store, &agent(&store, "bound").await?, None, false, GrantCheck::Enforce).await?;
    assert_eq!(spawn.harness.as_ref().map(loom_contract::enums::Harness::as_str), Some("claude"));
    assert_eq!(spawn.harness_default_skipped, None);
    store.close().await;
    Ok(())
}
