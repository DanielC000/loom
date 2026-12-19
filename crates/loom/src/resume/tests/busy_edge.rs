//! A resumed session's busy column belongs to its own turns: the crash residue is cleared before the start, never after it (`@decision b96529d1`).

use std::sync::mpsc;
use std::time::Duration;

use loom_session::{Kind, Queued};

use super::*;

#[tokio::test]
async fn a_row_a_crash_left_busy_reads_idle_after_its_resume_until_a_turn_starts() {
    let rig = rig("busy-resume-clear").await;
    seed(&rig, row(&rig, "s1", Some("worker"))).await;
    assert!(get(&rig, "s1").await.busy, "the crash left the row mid-turn");
    rig.svc.resume("s1", human()).await.unwrap();
    assert!(!get(&rig, "s1").await.busy);
}

/// The turn starts while the resume is still between its launch and its bookkeeping: the writer is held, and a dead row makes the bookkeeping's
/// first write (the resumability stamp) queue ahead of the edge, so every later write of the resume lands behind the turn's rising edge. A busy
/// clear written there would read the whole turn as idle.
#[tokio::test]
async fn a_turn_that_starts_before_the_resume_has_finished_its_bookkeeping_reads_busy() {
    let rig = rig("busy-resume-race").await;
    let mut dead = row(&rig, "s1", Some("worker"));
    dead.resumability = "dead".to_owned();
    seed(&rig, dead).await;
    rig.backend.hold();
    let (entered_tx, entered_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel::<()>();
    let drive = async {
        until("the spawn to be entered", || rig.backend.args.lock().unwrap().len() == 1).await;
        let store = rig.store.clone();
        let holder = tokio::spawn(async move {
            store
                .call(move |_| {
                    let _ = entered_tx.send(());
                    let _ = release_rx.recv();
                    Ok(())
                })
                .await
        });
        tokio::task::spawn_blocking(move || entered_rx.recv_timeout(Duration::from_secs(20))).await.unwrap().unwrap();
        rig.backend.open();
        let registry = rig.svc.inner.start.registry().clone();
        until("the resumed actor to be adopted", || registry.get("s1").is_some()).await;
        let handle = registry.get("s1").unwrap();
        handle.mark_ready().await.unwrap();
        handle.enqueue(Queued::new("go", Kind::Agent), false).await.unwrap();
        release_tx.send(()).unwrap();
        holder.await.unwrap().unwrap();
    };
    let (resumed, ()) = tokio::join!(rig.svc.resume("s1", human()), drive);
    resumed.unwrap();
    assert!(get(&rig, "s1").await.busy, "the resume's bookkeeping did not clear the turn that started during it");
}
