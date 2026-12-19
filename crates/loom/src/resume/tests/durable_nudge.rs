//! The production nudge sink over the real resume service and registry (card 8d661ee4): a manager's nudge waits for its MCP and a platform's does not,
//! the live entry is keyed by the record's root id, a stop ends the parked waits, and a recycle carry excludes a nudge being queued.

use std::sync::Arc;
use std::time::Duration;

use loom_contract::event::OrchestrationEvent;
use tokio::sync::Notify;

use super::unpark::manager;
use super::*;
use crate::nudge::{Dispatch, DurableNudges, Nudge, NudgeKind, Nudges, Pause, MCP_ROUTER};
use crate::queue_gate;
use crate::recover::late::shared::record_root;

const BOUND: Duration = Duration::from_secs(30);

async fn live_manager(rig: &Rig) {
    manager(rig).await;
    rig.svc.resume("m1", ResumeOpts::default()).await.unwrap();
}

fn sink(rig: &Rig) -> DurableNudges {
    DurableNudges::new(rig.store.clone(), rig.svc.inner.start.registry().clone()).with_bound(BOUND)
}

fn nudge(role: &str) -> Nudge {
    Nudge {
        session_id: "m1".to_owned(),
        role: Some(role.to_owned()),
        text: "[loom:auto-recovered] carry on".to_owned(),
        task_id: Some("t1".to_owned()),
        kind: NudgeKind::Warning,
    }
}

async fn held(rig: &Rig) -> Vec<OrchestrationEvent> {
    rig.store.queued_messages_unresolved_for_worker("m1".to_owned()).await.unwrap()
}

#[tokio::test]
async fn a_manager_nudge_is_recorded_once_its_mcp_is_seen_and_its_entry_is_keyed_by_the_records_root() {
    let rig = rig("durable-nudge-manager").await;
    live_manager(&rig).await;
    let sink = sink(&rig);
    let receipt = sink.send(nudge("manager"));
    rig.svc.inner.start.registry().note_mcp_request("m1", MCP_ROUTER);
    assert_eq!(receipt.dispatched().await, Dispatch::Dispatched);
    let records = held(&rig).await;
    assert_eq!(records.len(), 1, "{records:?}");
    let detail = records[0].detail.clone().unwrap();
    assert_eq!(
        (detail["kind"].as_str(), detail["sender"].as_str(), detail["rootMsgId"] == detail["msgId"]),
        (Some("warning"), Some("system"), true)
    );
    assert_eq!(records[0].task_id.as_deref(), Some("t1"));
    let queued = rig.svc.inner.start.registry().get("m1").unwrap().flush_pending().await.unwrap();
    assert_eq!(queued.len(), 1, "the entry sits on the live queue");
    assert!(queued[0].is_durable(), "a delivered entry resolves its record");
    assert_eq!(
        Some(queued[0].logical_id.as_str()),
        record_root(&records[0]),
        "the recycle carry finds the record by the entry's logical id"
    );
    assert!(sink.stop(Duration::from_secs(5)).await);
}

#[tokio::test]
async fn a_platform_nudge_does_not_wait_for_an_mcp_that_is_never_seen() {
    let rig = rig("durable-nudge-platform").await;
    live_manager(&rig).await;
    let sink = sink(&rig).with_bound(Duration::from_secs(600));
    let receipt = sink.send(nudge("platform"));
    let sent = tokio::time::timeout(Duration::from_secs(20), receipt.dispatched()).await;
    assert_eq!(sent.expect("a platform nudge is not parked for an MCP it never mounts"), Dispatch::Dispatched);
    assert_eq!(held(&rig).await.len(), 1);
    assert!(sink.stop(Duration::from_secs(5)).await);
}

#[tokio::test]
async fn a_stop_ends_a_nudge_parked_for_its_mcp_and_leaves_no_record_behind() {
    let rig = rig("durable-nudge-stop").await;
    live_manager(&rig).await;
    let sink = sink(&rig);
    let parked = sink.send(nudge("manager"));
    assert!(sink.stop(Duration::from_secs(5)).await, "a parked wait is cancelled, not waited out");
    assert_eq!(parked.dispatched().await, Dispatch::NotDispatched);
    assert!(held(&rig).await.is_empty(), "nothing was recorded for the parked nudge");
    assert_eq!(sink.send(nudge("platform")).dispatched().await, Dispatch::NotDispatched, "a stopped sink takes nothing");
    assert!(held(&rig).await.is_empty());
}

#[tokio::test]
async fn a_nudge_to_a_session_that_is_not_running_is_recorded_and_answers_recorded() {
    let rig = rig("durable-nudge-down").await;
    manager(&rig).await;
    let sink = sink(&rig);
    assert_eq!(
        sink.send(nudge("manager")).dispatched().await,
        Dispatch::Recorded,
        "no live queue took it, but the record is written: the nudge is taken over (its replay is card 920f5f0c's)"
    );
    assert_eq!(held(&rig).await.len(), 1, "the record is still written");
    assert!(sink.stop(Duration::from_secs(5)).await);
}

/// Neither half happened: no live queue, and the record insert is refused. The nudge is lost unless the caller keeps it, so it must NOT be taken over.
#[tokio::test]
async fn a_nudge_to_a_session_that_is_not_running_whose_record_cannot_be_written_answers_not_dispatched() {
    let rig = rig("durable-nudge-down-no-record").await;
    manager(&rig).await;
    rig.store
        .call(|conn| {
            Ok(conn.execute_batch(
                "CREATE TRIGGER no_queued_record BEFORE INSERT ON orchestration_events WHEN NEW.kind = 'session_message_queued' BEGIN SELECT RAISE(ABORT, 'no'); END;",
            )?)
        })
        .await
        .unwrap();
    let sink = sink(&rig);
    assert_eq!(
        sink.send(nudge("manager")).dispatched().await,
        Dispatch::NotDispatched,
        "no live queue and no record: nothing took it over"
    );
    assert!(held(&rig).await.is_empty());
    assert!(sink.stop(Duration::from_secs(5)).await);
}

#[tokio::test]
async fn a_carry_waits_while_a_delivery_sits_between_its_enqueue_and_its_record() {
    let rig = rig("durable-nudge-span").await;
    live_manager(&rig).await;
    let (reached, release) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
    let pause: Pause = {
        let (reached, release) = (Arc::clone(&reached), Arc::clone(&release));
        Arc::new(move || {
            let (reached, release) = (Arc::clone(&reached), Arc::clone(&release));
            Box::pin(async move {
                reached.notify_one();
                release.notified().await;
            })
        })
    };
    let sink = sink(&rig).pausing_between_enqueue_and_record(pause);
    let receipt = sink.send(nudge("platform"));
    reached.notified().await;
    let mut carrying = Box::pin(queue_gate::carry());
    assert!(
        tokio::time::timeout(Duration::from_millis(300), &mut carrying).await.is_err(),
        "a carry waits for the delivery that has queued its entry and not yet written its record"
    );
    release.notify_one();
    drop(tokio::time::timeout(Duration::from_secs(20), carrying).await.expect("the delivery ended and the carry took the gate"));
    assert_eq!(receipt.dispatched().await, Dispatch::Dispatched);
    assert_eq!(held(&rig).await.len(), 1);
    assert!(sink.stop(Duration::from_secs(5)).await);
}

#[tokio::test]
async fn control_characters_never_reach_the_queue_or_the_record_but_line_breaks_and_tabs_do() {
    let rig = rig("durable-nudge-controls").await;
    live_manager(&rig).await;
    let sink = sink(&rig);
    let dirty = Nudge { text: "a\u{1b}[2Jb\r\nc\td\u{0}e".to_owned(), ..nudge("platform") };
    assert_eq!(sink.send(dirty).dispatched().await, Dispatch::Dispatched);
    let queued = rig.svc.inner.start.registry().get("m1").unwrap().flush_pending().await.unwrap();
    assert_eq!(queued[0].text, "a[2Jb\nc\tde");
    assert_eq!(held(&rig).await[0].detail.clone().unwrap()["text"].as_str(), Some("a[2Jb\nc\tde"));
    assert!(sink.stop(Duration::from_secs(5)).await);
}

#[tokio::test]
async fn a_nudge_waits_for_a_recycle_carry_that_holds_the_queue_and_goes_through_once_it_lets_go() {
    let rig = rig("durable-nudge-carry").await;
    live_manager(&rig).await;
    let sink = sink(&rig);
    let carrying = queue_gate::carry().await;
    let mut receipt = Box::pin(sink.send(nudge("platform")).dispatched());
    assert!(
        tokio::time::timeout(Duration::from_millis(300), &mut receipt).await.is_err(),
        "a nudge is not queued while a carry holds the queue"
    );
    assert!(held(&rig).await.is_empty(), "no record is written under a carry");
    drop(carrying);
    assert_eq!(tokio::time::timeout(Duration::from_secs(20), receipt).await.expect("the carry let go"), Dispatch::Dispatched);
    assert_eq!(held(&rig).await.len(), 1);
    assert!(sink.stop(Duration::from_secs(5)).await);
}
