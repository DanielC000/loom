//! The `/mcp*` auth gate (`loom_mcp::authorize`, which the gateway guard calls) over the real store, the real session registry and the real start path:
//! a session with a live process passes, and a stopped, starting, archived or unknown one is refused with the one 401 a bad token gets.

use std::collections::HashMap;

use loom_mcp::{authorize, Denied, SessionLiveness, StaticTokens, TokenCheck};

use super::*;
use crate::mcp_liveness::McpLiveness;

/// Every token verifies, so the liveness half of the gate is judged alone.
struct AnyToken;

impl TokenCheck for AnyToken {
    fn verify(&self, _: &str, _: &str) -> bool {
        true
    }
}

fn liveness(rig: &Rig, fixed: Option<Arc<StaticTokens>>) -> McpLiveness {
    McpLiveness::new(rig.svc.inner.start.registry().clone(), fixed)
}

fn header(token: &str) -> Option<String> {
    Some(format!("Bearer {token}"))
}

/// Resumes the seeded session `s1` and answers the MCP token its spawn carried.
async fn live_s1(rig: &Rig) -> String {
    seed(rig, row(rig, "s1", Some("worker"))).await;
    rig.svc.resume("s1", human()).await.unwrap();
    spawned_token(rig, 0)
}

#[tokio::test]
async fn a_session_with_a_live_process_and_its_own_token_passes_the_gate() {
    let rig = rig("gate-live").await;
    let token = live_s1(&rig).await;
    let caller = authorize(&rig.store, &rig.tokens, &liveness(&rig, None), "s1", header(&token).as_deref()).await.expect("served");
    assert_eq!((caller.session_id(), caller.project_id()), ("s1", "p"));
    let wrong = authorize(&rig.store, &rig.tokens, &liveness(&rig, None), "s1", header("not-it").as_deref()).await;
    assert!(matches!(wrong, Err(Denied::Unauthorized)), "the control: a live session still needs its own token, {wrong:?}");
}

/// The reference keeps the entry of an exited session with `alive:false` (decision 280b1e44), so a token that still verifies is refused by the
/// liveness check alone: the token check here answers yes for everyone.
#[tokio::test]
async fn a_stopped_session_whose_token_still_verifies_is_refused_by_liveness_alone() {
    let rig = rig("gate-stopped").await;
    live_s1(&rig).await;
    let lv = liveness(&rig, None);
    assert!(
        authorize(&rig.store, &AnyToken, &lv, "s1", header("any").as_deref()).await.is_ok(),
        "the control: alive, the same call is served"
    );
    rig.backend.fake.handle(0).expect("the spawn").exit(0);
    until("the registry to stop answering for the session", || !lv.is_reachable("s1")).await;
    let refused = authorize(&rig.store, &AnyToken, &lv, "s1", header("any").as_deref()).await;
    assert!(matches!(refused, Err(Denied::Unauthorized)), "{refused:?}");
}

#[tokio::test]
async fn a_session_in_its_exit_window_is_refused_while_the_registry_still_holds_the_id() {
    let rig = rig("gate-exit-window").await;
    live_s1(&rig).await;
    let lv = liveness(&rig, None);
    let window = rig.exit_gate.lock().await;
    rig.backend.fake.handle(0).expect("the spawn").exit(0);
    until("the exit write to be in flight", || rig.exits_entered.load(Ordering::SeqCst) == 1).await;
    let held = rig.svc.inner.start.registry().is_live_or_starting("s1");
    let reachable = lv.is_reachable("s1");
    let refused = authorize(&rig.store, &AnyToken, &lv, "s1", header("any").as_deref()).await;
    drop(window);
    assert!(held, "the control: the id is still held, so only liveness can refuse");
    assert!(!reachable);
    assert!(matches!(refused, Err(Denied::Unauthorized)), "{refused:?}");
}

#[tokio::test]
async fn an_unknown_session_is_refused_as_unauthorized_not_as_unknown() {
    let rig = rig("gate-unknown").await;
    let refused = authorize(&rig.store, &AnyToken, &liveness(&rig, None), "ghost", header("any").as_deref()).await;
    assert!(matches!(refused, Err(Denied::Unauthorized)), "{refused:?}");
}

#[tokio::test]
async fn an_archived_session_is_refused_even_when_its_row_and_its_token_remain() {
    let rig = rig("gate-archived").await;
    live_s1(&rig).await;
    let lv = liveness(&rig, None);
    rig.backend.fake.handle(0).expect("the spawn").exit(0);
    until("the registry to forget the id", || !rig.svc.inner.start.registry().is_live_or_starting("s1")).await;
    rig.store.session_archive("s1".to_owned(), Some("2026-02-02T00:00:00.000Z".to_owned())).await.unwrap();
    assert!(
        rig.store.session_get("s1".to_owned()).await.unwrap().is_some_and(|row| row.archived_at.is_some()),
        "the control: the row is archived"
    );
    let refused = authorize(&rig.store, &AnyToken, &lv, "s1", header("any").as_deref()).await;
    assert!(matches!(refused, Err(Denied::Unauthorized)), "{refused:?}");
}

/// A claude that is still being spawned has no live process yet: the registry holds the id as starting, which is not reachable.
#[tokio::test]
async fn a_session_whose_spawn_is_still_in_flight_is_refused_and_is_served_once_live() {
    let rig = rig("gate-starting").await;
    seed(&rig, row(&rig, "s1", Some("worker"))).await;
    let lv = liveness(&rig, None);
    rig.backend.hold();
    let start = tokio::spawn({
        let svc = rig.svc.clone();
        async move { svc.resume("s1", human()).await }
    });
    until("the spawn to be in flight", || spawns_entered(&rig) == 1).await;
    let held = rig.svc.inner.start.registry().is_live_or_starting("s1");
    let reachable = lv.is_reachable("s1");
    let refused = authorize(&rig.store, &AnyToken, &lv, "s1", header("any").as_deref()).await;
    // Released before any assertion: a failing one must not leave the held spawn blocking the test runtime's shutdown.
    rig.backend.open();
    start.await.unwrap().unwrap();
    assert!(held, "the control: the registry holds the id as starting");
    assert!(!reachable);
    assert!(matches!(refused, Err(Denied::Unauthorized)), "{refused:?}");
    assert!(authorize(&rig.store, &AnyToken, &lv, "s1", header("any").as_deref()).await.is_ok(), "live, the same call is served");
}

/// The caller learns nothing about which half refused.
#[tokio::test]
async fn a_bad_token_and_a_dead_process_are_refused_with_the_same_answer() {
    let rig = rig("gate-same-401").await;
    let token = live_s1(&rig).await;
    let lv = liveness(&rig, None);
    let bad_token = authorize(&rig.store, &rig.tokens, &lv, "s1", header("not-it").as_deref()).await.expect_err("refused");
    rig.backend.fake.handle(0).expect("the spawn").exit(0);
    until("the registry to stop answering", || !lv.is_reachable("s1")).await;
    let dead = authorize(&rig.store, &AnyToken, &lv, "s1", header(&token).as_deref()).await.expect_err("refused");
    assert_eq!((format!("{bad_token:?}"), bad_token.to_string()), (format!("{dead:?}"), dead.to_string()));
    assert!(matches!(dead, Denied::Unauthorized));
}

#[tokio::test]
async fn the_judges_fixed_table_makes_a_seeded_session_reachable_and_nothing_else() {
    let rig = rig("gate-fixed").await;
    let fixed = Arc::new(StaticTokens::new(HashMap::from([("seeded".to_owned(), "t".to_owned())])));
    let with_table = liveness(&rig, Some(Arc::clone(&fixed)));
    assert!(with_table.is_reachable("seeded"), "an entry of the table is reachable with no process");
    assert!(!with_table.is_reachable("other"), "an id the table does not hold is not");
    assert!(!liveness(&rig, None).is_reachable("seeded"), "the control: with no table (production) the same id is refused");
    live_s1(&rig).await;
    assert!(with_table.is_reachable("s1"), "a live session is reachable beside the table");
}
