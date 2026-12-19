//! What the deny union reads from a real store: the other live projects for a worker, and the platform home's roots with the cwds of the platform
//! sessions that can still resume.

#![allow(clippy::disallowed_methods, reason = "a test makes and removes its own temp home synchronously")]

use std::path::{Path, PathBuf};

use loom::spawn::world::{read_spawn_world, OtherProject};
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
    let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("sw-{tag}-{}", std::process::id()));
    std::fs::remove_dir_all(&dir).unwrap_or_default();
    std::fs::create_dir_all(&dir)?;
    let home = Home(dir);
    Ok((Store::boot(&home.0).await?, home))
}

async fn sql(store: &Store, text: &'static str) -> TestResult {
    Ok(store.call(move |conn| Ok(conn.execute_batch(text)?)).await?)
}

const SEED: &str = "
INSERT INTO projects (id, name, repo_path, vault_path, created_at) VALUES ('me', 'me', '/repo/me', '/vault/me', '2026-01-01T00:00:00.000Z');
INSERT INTO projects (id, name, repo_path, vault_path, created_at) VALUES ('them', 'them', '/repo/them', '/vault/them', '2026-01-01T00:00:00.000Z');
INSERT INTO projects (id, name, repo_path, vault_path, created_at, reserved) VALUES ('home', 'Loom Platform', '/repo/platform', '/vault/platform', '2026-01-01T00:00:00.000Z', 1);
INSERT INTO projects (id, name, repo_path, vault_path, created_at, archived_at) VALUES ('old', 'old', '/repo/old', '/vault/old', '2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z');
INSERT INTO agents (id, project_id, name) VALUES ('lead', 'home', 'lead');
";

const SESSIONS: &str = "
INSERT INTO sessions (id, project_id, agent_id, role, cwd, resumability, created_at, last_activity) VALUES
  ('s-rebound', 'home', 'lead', 'platform', '/old/cwd', 'resumable', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
  ('s-same', 'home', 'lead', 'platform', '/repo/platform', 'resumable', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
  ('s-dead', 'home', 'lead', 'platform', '/dead/cwd', 'dead', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
INSERT INTO sessions (id, project_id, agent_id, role, cwd, resumability, created_at, last_activity, archived_at) VALUES
  ('s-archived', 'home', 'lead', 'platform', '/archived/cwd', 'resumable', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z');
";

#[tokio::test]
async fn a_worker_reads_every_other_live_project_including_a_reserved_home_and_never_an_archived_one() -> TestResult {
    let (store, _home) = booted("worker").await?;
    sql(&store, SEED).await?;
    let world = read_spawn_world(&store, Some(&SessionRole::Worker), Some("me")).await?;
    let mut ids: Vec<&str> = world.other_projects.iter().map(|p| p.id.as_str()).collect();
    ids.sort_unstable();
    assert_eq!(ids, ["home", "them"]);
    assert!(world.other_projects.contains(&OtherProject { id: "them".to_owned(), repo_path: PathBuf::from("/repo/them") }));
    store.close().await;
    Ok(())
}

#[tokio::test]
async fn any_other_role_or_a_missing_project_reads_no_other_projects() -> TestResult {
    let (store, _home) = booted("others").await?;
    sql(&store, SEED).await?;
    for (role, project) in [
        (Some(SessionRole::Manager), Some("me")),
        (None, Some("me")),
        (Some(SessionRole::Worker), None),
        (Some(SessionRole::Worker), Some("")),
    ] {
        let world = read_spawn_world(&store, role.as_ref(), project).await?;
        assert!(world.other_projects.is_empty(), "{role:?} {project:?}");
    }
    store.close().await;
    Ok(())
}

#[tokio::test]
async fn the_world_carries_the_role_it_was_read_for() -> TestResult {
    let (store, _home) = booted("role").await?;
    for role in [Some(SessionRole::Worker), Some(SessionRole::Manager), None] {
        let world = read_spawn_world(&store, role.as_ref(), Some("me")).await?;
        assert_eq!(world.role, role);
    }
    store.close().await;
    Ok(())
}

#[tokio::test]
async fn the_world_carries_the_project_it_was_read_for_and_an_empty_id_is_none() -> TestResult {
    let (store, _home) = booted("project").await?;
    for (project, expected) in [(Some("me"), Some("me")), (Some(""), None), (None, None)] {
        for role in [Some(SessionRole::Worker), Some(SessionRole::Manager), None] {
            let world = read_spawn_world(&store, role.as_ref(), project).await?;
            assert_eq!(world.project_id.as_deref(), expected, "{role:?} {project:?}");
        }
    }
    store.close().await;
    Ok(())
}

#[tokio::test]
async fn with_no_platform_home_there_are_no_platform_paths() -> TestResult {
    let (store, _home) = booted("nohome").await?;
    let world = read_spawn_world(&store, Some(&SessionRole::Worker), Some("me")).await?;
    assert!(world.platform_home.repo_paths.is_empty() && world.platform_home.vault_path.is_none());
    store.close().await;
    Ok(())
}

#[tokio::test]
async fn the_platform_home_roots_are_its_repo_path_then_every_resumable_session_cwd_once() -> TestResult {
    let (store, _home) = booted("platform").await?;
    sql(&store, SEED).await?;
    sql(&store, SESSIONS).await?;
    let world = read_spawn_world(&store, Some(&SessionRole::Manager), Some("me")).await?;
    let paths: Vec<&Path> = world.platform_home.repo_paths.iter().map(PathBuf::as_path).collect();
    assert_eq!(paths.first(), Some(&Path::new("/repo/platform")), "the project's own path comes first");
    let mut rest: Vec<&Path> = paths[1..].to_vec();
    rest.sort_unstable();
    assert_eq!(rest, [Path::new("/old/cwd")], "a dead or archived session's cwd and a repeated one are not listed");
    assert_eq!(world.platform_home.vault_path.as_deref(), Some(Path::new("/vault/platform")));
    store.close().await;
    Ok(())
}
