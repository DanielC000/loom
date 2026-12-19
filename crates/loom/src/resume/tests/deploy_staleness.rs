//! The deploy-staleness notice on a fresh start: only a manager reads and carries it, and a read that fails never fails the start.

use std::sync::atomic::Ordering;

use loom_gateway::StartKind;
use loom_session::SessionHandle;

use super::*;
use crate::deploy_staleness::tests::Fixed;
use crate::deploy_staleness::{render_note, DeployStaleness, Measured, StalenessReadFailed, DEPLOY_STALENESS_NOT_MEASURED_NOTICE};

const WHERE_THINGS_LIVE: &str = "## Where things live (this project's absolute paths)\n";

fn stale() -> DeployStaleness {
    DeployStaleness::Measured(Measured {
        stale: true,
        commits_behind: 2,
        mainline_head_sha: "a".repeat(40),
        mainline_head_date: "2026-12-12T10:00:00+00:00".to_owned(),
        dist_ahead_of_process: false,
        built_sha: "b".repeat(40),
    })
}

pub(super) fn live(rig: &Rig, id: &str) -> SessionHandle {
    rig.svc.inner.start.registry().get(id).expect("the started session is live")
}

pub(super) async fn first_turn(rig: &Rig, id: &str) -> String {
    live(rig, id).mark_ready().await.unwrap();
    let child = rig.backend.fake.handle(0).expect("the child was spawned");
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
    let mut written: Vec<Vec<u8>> = Vec::new();
    while written.len() < 4 && tokio::time::Instant::now() < deadline {
        written.extend(child.written());
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    String::from_utf8_lossy(&written[1]).into_owned()
}

async fn manager_prompt(name: &str, source: &Arc<Fixed>) -> String {
    let rig = rig_with(name, &[], false, source.clone()).await;
    let started = rig.svc.start("a", StartKind::Manager).await.unwrap();
    first_turn(&rig, &started.id).await
}

#[tokio::test]
async fn a_stale_daemon_opens_a_manager_prompt_with_the_notice_before_the_where_things_live_block() {
    let source = Arc::new(Fixed::new(Ok(stale()), false));
    let prompt = manager_prompt("stale-manager", &source).await;
    assert!(prompt.starts_with(&format!("{}\n\n{WHERE_THINGS_LIVE}", render_note(&stale()))), "{prompt}");
    assert_eq!(source.reads.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn a_read_that_fails_starts_the_manager_with_the_not_measured_notice() {
    let source = Arc::new(Fixed::new(Err(StalenessReadFailed("slow".to_owned())), false));
    let prompt = manager_prompt("unmeasured-manager", &source).await;
    assert!(prompt.starts_with(&format!("{DEPLOY_STALENESS_NOT_MEASURED_NOTICE}\n\n{WHERE_THINGS_LIVE}")), "{prompt}");
}

#[tokio::test]
async fn a_read_that_fails_on_a_packaged_install_starts_the_manager_with_no_notice() {
    let source = Arc::new(Fixed::new(Err(StalenessReadFailed("slow".to_owned())), true));
    let prompt = manager_prompt("packaged-manager", &source).await;
    assert!(prompt.starts_with(WHERE_THINGS_LIVE), "{prompt}");
}

#[tokio::test]
async fn a_start_that_is_not_a_manager_never_reads_staleness() {
    let source = Arc::new(Fixed::new(Ok(stale()), false));
    let rig = rig_with("plain-no-read", &[], false, source.clone()).await;
    let started = rig.svc.start("a", StartKind::Plain).await.unwrap();
    live(&rig, &started.id);
    assert_eq!(source.reads.load(Ordering::SeqCst), 0);
}
