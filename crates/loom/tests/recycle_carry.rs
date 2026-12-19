//! The manager recycle's ownership transfer and pending-queue carry over a real store and a fake mailbox (card 1a3ce834).
//! Each check names the decision it pins; the in-memory queue is a fake because the real one is the session actor's.

#![allow(clippy::disallowed_methods, reason = "a test removes its own temp home synchronously")]

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use loom::cap_queue::CapQueue;
use loom::env::{sibling_of, Env};
use loom::recycle::{carry_back, ownership_transfer, pending_queue_carry, Mailbox, Put, Step};
use loom::stopping::BootProgress;
use loom_session::{Kind, Queued, SessionError, SystemClock};
use loom_store::{NewNudge, Resolution, Store};

type Res<T = ()> = Result<T, Box<dyn std::error::Error>>;
const TS: &str = "2026-01-01T00:00:00.000Z";
const BASE: &str = "PRAGMA foreign_keys = OFF;
    INSERT INTO projects (id, name, repo_path, vault_path, created_at) VALUES ('p', 'p', '/r', '/v', '2026-01-01T00:00:00.000Z');
    INSERT INTO agents (id, project_id, name) VALUES ('a', 'p', 'a');";

struct TempHome(PathBuf);

impl TempHome {
    fn new(tag: &str) -> Self {
        let home = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("carry-{tag}-{}", std::process::id()));
        let this = Self(home);
        this.remove();
        this
    }

    fn remove(&self) {
        for dir in [self.0.clone(), sibling_of(&self.0, "-worktrees"), sibling_of(&self.0, "-projects")] {
            for _ in 0..200 {
                if std::fs::remove_dir_all(&dir).is_ok() || !dir.exists() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
        }
    }

    fn env(&self) -> Result<Env, loom::env::EnvError> {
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

async fn world(tag: &str, sql: &str) -> Res<(TempHome, Store)> {
    let home = TempHome::new(tag);
    let prepared = loom::boot::prepare(&home.env()?, &BootProgress::default()).await?;
    let store = prepared.store.clone();
    drop(prepared);
    let sql = format!("{BASE} {sql}");
    store.call(move |conn| Ok(conn.execute_batch(&sql)?)).await?;
    Ok((home, store))
}

fn session(id: &str, set: &[(&str, &str)]) -> String {
    let mut cols = vec![
        ("id", id),
        ("project_id", "p"),
        ("agent_id", "a"),
        ("cwd", "/gone"),
        ("process_state", "exited"),
        ("created_at", TS),
        ("last_activity", TS),
    ];
    cols.retain(|(name, _)| !set.iter().any(|(s, _)| s == name));
    cols.extend_from_slice(set);
    let names: Vec<&str> = cols.iter().map(|(n, _)| *n).collect();
    let values: Vec<String> = cols.iter().map(|(_, v)| format!("'{}'", v.replace('\'', "''"))).collect();
    format!("INSERT INTO sessions ({}) VALUES ({});", names.join(", "), values.join(", "))
}

async fn parent_of(store: &Store, id: &str) -> Res<Option<String>> {
    Ok(store.session_get(id.to_owned()).await?.and_then(|s| s.parent_session_id))
}

async fn unresolved_texts(store: &Store, session: &str) -> Res<Vec<String>> {
    let rows = store.queued_messages_unresolved_for_worker(session.to_owned()).await?;
    Ok(rows.iter().filter_map(|r| r.detail.as_ref()?.get("text")?.as_str().map(str::to_owned)).collect())
}

async fn nudge(store: &Store, recipient: &str, text: &str) -> Res {
    store.queued_message_record(NewNudge { recipient: recipient.to_owned(), text: text.to_owned() }).await?;
    Ok(())
}

/// What is recorded during a flush: the store, the recipient, and each message's text and whether its entry is in the flushed queue.
type Late = (Store, String, Vec<(String, bool)>);

/// A mailbox that holds a scripted queue, counts its flushes, can fail them, and can refuse what it is given.
#[derive(Default)]
struct Fake {
    queue: Mutex<Vec<Queued>>,
    flushes: AtomicUsize,
    flush_failures: AtomicUsize,
    refuse_puts: bool,
    /// The session hands a put message straight to its engine, so the message's own delivery callback never runs (decision 2ca18433).
    hand_off: bool,
    puts: Mutex<Vec<(String, Option<u64>)>>,
    /// Whether each put message carried its delivery marker.
    put_durable: Mutex<Vec<bool>>,
    /// Durable messages recorded while the flush is under way (once): the store, their recipient, and each one's text and whether its entry is in the
    /// flushed queue too (a record-only one is not).
    interleave: Mutex<Option<Late>>,
    /// A held message handed off by someone else while the flush is under way (once): the store and the message id.
    resolve_on_flush: Mutex<Option<(Store, String)>>,
}

fn held<T>(lock: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    lock.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

impl Fake {
    fn holding(messages: Vec<Queued>) -> Self {
        Self { queue: Mutex::new(messages), ..Self::default() }
    }

    fn puts(&self) -> Vec<(String, Option<u64>)> {
        held(&self.puts).clone()
    }
}

impl Mailbox for Fake {
    async fn flush(&self) -> Result<Vec<Queued>, SessionError> {
        self.flushes.fetch_add(1, Ordering::SeqCst);
        if self.flush_failures.load(Ordering::SeqCst) > 0 {
            self.flush_failures.fetch_sub(1, Ordering::SeqCst);
            return Err(SessionError::ActorGone);
        }
        let late = held(&self.interleave).take();
        if let Some((store, recipient, messages)) = late {
            for (text, with_entry) in messages {
                let nudge = NewNudge { recipient: recipient.clone(), text: text.clone() };
                let id = store.queued_message_record(nudge).await.map_err(|_| SessionError::ActorGone)?;
                if with_entry {
                    let mut entry = agent_message(&text).on_deliver(|| {});
                    entry.logical_id = id;
                    held(&self.queue).push(entry);
                }
            }
        }
        let resolving = held(&self.resolve_on_flush).take();
        if let Some((store, msg_id)) = resolving {
            let handed_off = Resolution { sender: "system".to_owned(), recipient: Some("old".to_owned()), reason: None };
            store.queued_message_resolve(msg_id, handed_off).await.map_err(|_| SessionError::ActorGone)?;
        }
        Ok(std::mem::take(&mut *held(&self.queue)))
    }

    async fn put(&self, message: Queued) -> Put {
        held(&self.put_durable).push(message.is_durable());
        held(&self.puts).push((message.text.clone(), message.minted_at_gen));
        match (self.refuse_puts, self.hand_off) {
            (true, _) => Put::Refused,
            (false, true) => Put::HandedOff,
            (false, false) => Put::Queued,
        }
    }
}

fn agent_message(text: &str) -> Queued {
    Queued::new(text, Kind::Agent).from_sender("w1")
}

#[tokio::test]
async fn the_live_workers_and_the_other_steps_move_onto_the_successor() -> Res {
    let sql = [
        session("old", &[("role", "manager")]),
        session("fresh", &[("role", "manager")]),
        session("w", &[("parent_session_id", "old"), ("process_state", "live"), ("role", "worker")]),
        session("gone", &[("parent_session_id", "old"), ("role", "worker")]),
    ]
    .join(" ");
    let (_home, store) = world("transfer", &sql).await?;
    let queue = Mutex::new(CapQueue::new(Arc::new(SystemClock), None));
    let transfer = ownership_transfer(&store, &queue, "old", "fresh").await;
    assert!(transfer.failed.is_empty(), "{:?}", transfer.failed);
    assert_eq!(transfer.reparented_workers, 1, "only the LIVE worker moves");
    assert_eq!(parent_of(&store, "w").await?.as_deref(), Some("fresh"));
    assert_eq!(parent_of(&store, "gone").await?.as_deref(), Some("old"), "an exited worker stays with its manager");
    Ok(())
}

#[tokio::test]
async fn a_transfer_step_that_fails_is_named_and_never_stops_the_others() -> Res {
    let sql = [session("old", &[("role", "manager")]), session("fresh", &[("role", "manager")])].join(" ");
    let (_home, store) = world("transfer-fail", &sql).await?;
    store.call(|conn| Ok(conn.execute_batch("DROP TABLE wakes")?)).await?;
    let queue = Mutex::new(CapQueue::new(Arc::new(SystemClock), None));
    let transfer = ownership_transfer(&store, &queue, "old", "fresh").await;
    assert_eq!(transfer.failed, [Step::Wakes], "the wake step fails twice and is named; the other seven ran");
    Ok(())
}

#[tokio::test]
async fn a_stale_context_nudge_is_resolved_and_never_carried_while_other_records_move() -> Res {
    let sql = [session("old", &[("role", "manager")]), session("fresh", &[("role", "manager")])].join(" ");
    let (_home, store) = world("stale", &sql).await?;
    nudge(&store, "old", "worker w1 reported done").await?;
    nudge(&store, "old", "[loom:context] you are at 80% of your context").await?;
    nudge(&store, "old", "[loom:possible-duplicate root:0a1b2c3d] [loom:context-emergency:redirect] wrap up now").await?;
    let (old_box, fresh_box) = (Fake::default(), Fake::default());
    let carried = pending_queue_carry(&store, &old_box, &fresh_box, "old", "fresh", false).await;
    assert!(!carried.failed && carried.failed_refs.is_empty(), "{carried:?}");
    assert_eq!(unresolved_texts(&store, "fresh").await?, ["worker w1 reported done"], "only the ordinary record is re-minted");
    assert_eq!(
        unresolved_texts(&store, "old").await?.len(),
        2,
        "a stale record with no flushed entry is only left out of the carry and stays unresolved (TS ~19505-19508)"
    );
    Ok(())
}

#[tokio::test]
async fn a_stale_durable_entry_in_the_live_queue_resolves_its_record() -> Res {
    let sql = [session("old", &[("role", "manager")]), session("fresh", &[("role", "manager")])].join(" ");
    let (_home, store) = world("stale-durable", &sql).await?;
    let id = store
        .queued_message_record(NewNudge { recipient: "old".to_owned(), text: "[loom:context] you are at 80% of your context".to_owned() })
        .await?;
    let mut entry = agent_message("[loom:context] you are at 80% of your context").on_deliver(|| {});
    entry.logical_id = id;
    let (old_box, fresh_box) = (Fake::holding(vec![entry]), Fake::default());
    let carried = pending_queue_carry(&store, &old_box, &fresh_box, "old", "fresh", false).await;
    assert!(!carried.failed, "{carried:?}");
    assert!(unresolved_texts(&store, "old").await?.is_empty(), "the flushed stale entry's record is resolved");
    assert!(unresolved_texts(&store, "fresh").await?.is_empty() && fresh_box.puts().is_empty(), "and nothing of it is carried");
    Ok(())
}

#[tokio::test]
async fn a_durable_message_whose_remint_failed_goes_back_to_the_live_predecessor_with_its_delivery_marker() -> Res {
    let sql = [session("old", &[("role", "manager")]), session("fresh", &[("role", "manager")])].join(" ");
    let (_home, store) = world("remint-fails", &sql).await?;
    let id = store.queued_message_record(NewNudge { recipient: "old".to_owned(), text: "a worker report".to_owned() }).await?;
    let mut entry = agent_message("a worker report").on_deliver(|| {});
    entry.logical_id = id.clone();
    store
        .call(|conn| {
            Ok(conn.execute_batch(
                "CREATE TRIGGER no_remint BEFORE INSERT ON orchestration_events WHEN NEW.worker_session_id = 'fresh' BEGIN SELECT RAISE(ABORT, 'refused'); END;",
            )?)
        })
        .await?;
    let (old_box, fresh_box) = (Fake::holding(vec![entry]), Fake::default());
    let carried = pending_queue_carry(&store, &old_box, &fresh_box, "old", "fresh", false).await;
    assert_eq!(carried.failed_refs, [id], "{carried:?}");
    assert_eq!(
        old_box.puts().iter().map(|(text, _)| text.as_str()).collect::<Vec<_>>(),
        ["a worker report"],
        "re-armed on the live predecessor"
    );
    assert_eq!(*held(&old_box.put_durable), [true], "with its delivery marker, so its delivery still resolves the record");
    assert!(fresh_box.puts().is_empty());
    assert_eq!(unresolved_texts(&store, "old").await?, ["a worker report"], "the record stays unresolved where it lives");
    Ok(())
}

#[tokio::test]
async fn a_durable_message_recorded_between_the_read_and_the_flush_is_carried() -> Res {
    let sql = [session("old", &[("role", "manager")]), session("fresh", &[("role", "manager")])].join(" ");
    let (_home, store) = world("interleave", &sql).await?;
    nudge(&store, "old", "read before the flush").await?;
    let old_box = Fake::default();
    // S is a stale context nudge recorded during the flush with no entry in the queue; S2 is one with its entry (decision 248abf9b).
    let late = vec![
        ("recorded during the flush".to_owned(), true),
        ("[loom:context] S, record only".to_owned(), false),
        ("[loom:context] S2, entry too".to_owned(), true),
    ];
    *held(&old_box.interleave) = Some((store.clone(), "old".to_owned(), late));
    let fresh_box = Fake::default();
    let carried = pending_queue_carry(&store, &old_box, &fresh_box, "old", "fresh", false).await;
    assert!(!carried.failed, "{carried:?}");
    let mut moved = unresolved_texts(&store, "fresh").await?;
    moved.sort();
    assert_eq!(
        moved,
        ["read before the flush", "recorded during the flush"],
        "the late record is re-read and carried, not dropped; a stale one found by the re-read is never carried"
    );
    assert_eq!(
        unresolved_texts(&store, "old").await?,
        ["[loom:context] S, record only"],
        "S with no entry stays unresolved like a first-read one; S2 with its entry is superseded like a first-read one"
    );
    assert!(old_box.puts().is_empty(), "nothing needed re-arming");
    Ok(())
}

#[tokio::test]
async fn a_record_resolved_between_the_read_and_the_re_mint_is_not_carried_and_is_reported() -> Res {
    let sql = [session("old", &[("role", "manager")]), session("fresh", &[("role", "manager")])].join(" ");
    let (_home, store) = world("resolved-meanwhile", &sql).await?;
    let id = store.queued_message_record(NewNudge { recipient: "old".to_owned(), text: "delivered meanwhile".to_owned() }).await?;
    let old_box = Fake::default();
    *held(&old_box.resolve_on_flush) = Some((store.clone(), id.clone()));
    let fresh_box = Fake::default();
    let carried = pending_queue_carry(&store, &old_box, &fresh_box, "old", "fresh", false).await;
    assert_eq!((carried.failed, carried.failed_refs), (true, vec![id]), "reported as not carried");
    assert!(unresolved_texts(&store, "fresh").await?.is_empty(), "a successor's copy of a delivered message would be delivered twice");
    Ok(())
}

#[tokio::test]
async fn a_durable_entry_with_no_record_even_after_the_re_read_is_re_armed_on_the_predecessor_and_reported() -> Res {
    let sql = [session("old", &[("role", "manager")]), session("fresh", &[("role", "manager")])].join(" ");
    let (_home, store) = world("no-record", &sql).await?;
    let mut entry = agent_message("orphan").on_deliver(|| {});
    entry.logical_id = "no-such-root".to_owned();
    let (old_box, fresh_box) = (Fake::holding(vec![entry]), Fake::default());
    let carried = pending_queue_carry(&store, &old_box, &fresh_box, "old", "fresh", false).await;
    assert_eq!((carried.failed, carried.failed_refs), (true, vec!["no-such-root".to_owned()]), "the step reports it");
    assert_eq!(old_box.puts().iter().map(|(text, _)| text.as_str()).collect::<Vec<_>>(), ["orphan"], "re-armed on the predecessor");
    assert_eq!(*held(&old_box.put_durable), [true], "with its delivery marker");
    assert!(fresh_box.puts().is_empty());
    Ok(())
}

#[tokio::test]
async fn a_handed_off_re_arm_resolves_the_durable_record_itself() -> Res {
    let sql = [session("old", &[("role", "manager")]), session("fresh", &[("role", "manager")])].join(" ");
    let (_home, store) = world("handed-off", &sql).await?;
    let id = store.queued_message_record(NewNudge { recipient: "old".to_owned(), text: "a worker report".to_owned() }).await?;
    let mut entry = agent_message("a worker report").on_deliver(|| {});
    entry.logical_id = id.clone();
    store
        .call(|conn| {
            Ok(conn.execute_batch(
                "CREATE TRIGGER no_remint BEFORE INSERT ON orchestration_events WHEN NEW.worker_session_id = 'fresh' BEGIN SELECT RAISE(ABORT, 'refused'); END;",
            )?)
        })
        .await?;
    let old_box = Fake { hand_off: true, ..Fake::holding(vec![entry]) };
    let carried = pending_queue_carry(&store, &old_box, &Fake::default(), "old", "fresh", false).await;
    assert_eq!(carried.failed_refs, std::slice::from_ref(&id), "{carried:?}");
    assert_eq!(old_box.puts().len(), 1, "re-armed on the live predecessor");
    assert!(
        unresolved_texts(&store, "old").await?.is_empty(),
        "a hand-off never fires the delivery callback, so the carry resolves the record (decision 2ca18433, card 0075e20b)"
    );
    assert!(store.queued_message_delivered_at(id).await?.is_some(), "as a delivery, not as a supersession");
    Ok(())
}

#[tokio::test]
async fn the_hand_back_re_mints_the_dead_successors_unresolved_records_onto_the_predecessor_with_no_stale_purge() -> Res {
    let sql = [session("old", &[("role", "manager")]), session("fresh", &[("role", "manager")])].join(" ");
    let (_home, store) = world("hand-back", &sql).await?;
    nudge(&store, "fresh", "worker w1 reported done").await?;
    nudge(&store, "fresh", "[loom:context] you are at 80% of your context").await?;
    let left_behind = carry_back(&store, &Fake::default(), &Fake::default(), "fresh", "old").await?;
    assert!(left_behind.is_empty(), "{left_behind:?}");
    let mut back = unresolved_texts(&store, "old").await?;
    back.sort();
    assert_eq!(
        back,
        ["[loom:context] you are at 80% of your context", "worker w1 reported done"],
        "TS's hand-back calls the carry directly: the successor's own context nudge comes back too"
    );
    assert!(unresolved_texts(&store, "fresh").await?.is_empty(), "the successor's copies are superseded");
    Ok(())
}

#[tokio::test]
async fn a_stale_context_nudge_still_in_the_live_queue_is_dropped_and_the_others_are_carried() -> Res {
    let sql = [session("old", &[("role", "manager")]), session("fresh", &[("role", "manager")])].join(" ");
    let (_home, store) = world("stale-live", &sql).await?;
    let queued = vec![agent_message("a worker report"), agent_message("[loom:context] you are at 80% of your context")];
    let (old_box, fresh_box) = (Fake::holding(queued), Fake::default());
    let carried = pending_queue_carry(&store, &old_box, &fresh_box, "old", "fresh", false).await;
    assert!(!carried.failed, "{carried:?}");
    assert_eq!(fresh_box.puts().iter().map(|(text, _)| text.as_str()).collect::<Vec<_>>(), ["a worker report"]);
    Ok(())
}

#[tokio::test]
async fn nothing_is_read_flushed_or_carried_while_the_workers_step_failed() -> Res {
    let sql = [session("old", &[("role", "manager")]), session("fresh", &[("role", "manager")])].join(" ");
    let (_home, store) = world("workers-failed", &sql).await?;
    nudge(&store, "old", "a worker report").await?;
    let (old_box, fresh_box) = (Fake::holding(vec![agent_message("live one")]), Fake::default());
    let carried = pending_queue_carry(&store, &old_box, &fresh_box, "old", "fresh", true).await;
    assert!(!carried.failed, "skipping is not a failure of the step");
    assert_eq!(old_box.flushes.load(Ordering::SeqCst), 0, "the predecessor's queue is not touched");
    assert!(fresh_box.puts().is_empty());
    assert_eq!(unresolved_texts(&store, "old").await?, ["a worker report"], "the record stays with the predecessor");
    assert!(unresolved_texts(&store, "fresh").await?.is_empty());
    Ok(())
}

#[tokio::test]
async fn a_flush_that_succeeded_is_never_run_again() -> Res {
    let sql = [session("old", &[("role", "manager")]), session("fresh", &[("role", "manager")])].join(" ");
    let (_home, store) = world("flush-once", &sql).await?;
    let (old_box, fresh_box) = (Fake::holding(vec![agent_message("one"), agent_message("two")]), Fake::default());
    let carried = pending_queue_carry(&store, &old_box, &fresh_box, "old", "fresh", false).await;
    assert!(!carried.failed, "{carried:?}");
    assert_eq!(old_box.flushes.load(Ordering::SeqCst), 1, "a second flush drains an empty queue and would hide a lost carry");
    assert_eq!(fresh_box.puts().iter().map(|(text, _)| text.as_str()).collect::<Vec<_>>(), ["one", "two"], "oldest first");
    Ok(())
}

#[tokio::test]
async fn a_flush_that_failed_is_retried_once_and_a_second_failure_fails_the_step() -> Res {
    let sql = [session("old", &[("role", "manager")]), session("fresh", &[("role", "manager")])].join(" ");
    let (_home, store) = world("flush-retry", &sql).await?;
    let once = Fake::holding(vec![agent_message("kept")]);
    once.flush_failures.store(1, Ordering::SeqCst);
    let fresh_box = Fake::default();
    let carried = pending_queue_carry(&store, &once, &fresh_box, "old", "fresh", false).await;
    assert!(!carried.failed, "the retry succeeded: {carried:?}");
    assert_eq!(once.flushes.load(Ordering::SeqCst), 2);
    assert_eq!(fresh_box.puts().len(), 1);
    let twice = Fake::holding(vec![agent_message("never read")]);
    twice.flush_failures.store(2, Ordering::SeqCst);
    let carried = pending_queue_carry(&store, &twice, &Fake::default(), "old", "fresh", false).await;
    assert!(carried.failed && carried.failed_refs.is_empty(), "a hard failure names the step with no per-message refs: {carried:?}");
    assert_eq!(twice.flushes.load(Ordering::SeqCst), 2, "one retry, not more");
    Ok(())
}

#[tokio::test]
async fn a_carried_message_drops_its_mint_generation_and_a_durable_one_is_left_to_its_record() -> Res {
    let sql = [session("old", &[("role", "manager")]), session("fresh", &[("role", "manager")])].join(" ");
    let (_home, store) = world("minted", &sql).await?;
    let mut stamped = agent_message("stamped");
    stamped.minted_at_gen = Some(41);
    stamped.minted_at_wall_ms = Some(1_700_000_000_000);
    let id = store.queued_message_record(NewNudge { recipient: "old".to_owned(), text: "durable one".to_owned() }).await?;
    let mut durable = agent_message("durable one").on_deliver(|| {});
    durable.logical_id = id;
    let (old_box, fresh_box) = (Fake::holding(vec![stamped, durable]), Fake::default());
    let carried = pending_queue_carry(&store, &old_box, &fresh_box, "old", "fresh", false).await;
    assert!(!carried.failed, "{carried:?}");
    assert_eq!(
        fresh_box.puts(),
        [("stamped".to_owned(), None)],
        "the predecessor's generation counts nothing on the successor; the durable entry is not re-queued"
    );
    Ok(())
}

#[tokio::test]
async fn a_message_the_successor_refuses_goes_back_to_the_predecessor_and_is_reported() -> Res {
    let sql = [session("old", &[("role", "manager")]), session("fresh", &[("role", "manager")])].join(" ");
    let (_home, store) = world("refused", &sql).await?;
    let mut message = agent_message("will bounce");
    message.logical_id = "root-1".to_owned();
    let old_box = Fake::holding(vec![message]);
    let fresh_box = Fake { refuse_puts: true, ..Fake::default() };
    let carried = pending_queue_carry(&store, &old_box, &fresh_box, "old", "fresh", false).await;
    assert!(carried.failed);
    assert_eq!(carried.failed_refs, ["root-1"]);
    assert_eq!(old_box.puts().iter().map(|(text, _)| text.as_str()).collect::<Vec<_>>(), ["will bounce"], "re-armed where it came from");
    Ok(())
}

/// Cards 1a3ce834 obligations 4 and 6, 8d661ee4: a nudge between its record and its entry (it holds the queue gate) is never straddled by a carry, in
/// either direction of the carry.
#[tokio::test]
async fn a_carry_waits_for_a_nudge_that_is_between_its_record_and_its_entry() -> Res {
    let sql = [session("old", &[("role", "manager")]), session("fresh", &[("role", "manager")])].join(" ");
    let (_home, store) = world("gate", &sql).await?;
    let producing = loom::queue_gate::producer().await;
    let (old_box, fresh_box) = (Fake::default(), Fake::default());
    let mut forward = Box::pin(pending_queue_carry(&store, &old_box, &fresh_box, "old", "fresh", false));
    assert!(tokio::time::timeout(Duration::from_millis(300), &mut forward).await.is_err(), "the carry waits for the producer");
    let (dead_box, predecessor_box) = (Fake::default(), Fake::default());
    let mut back = Box::pin(carry_back(&store, &dead_box, &predecessor_box, "fresh", "old"));
    assert!(tokio::time::timeout(Duration::from_millis(300), &mut back).await.is_err(), "so does the carry back");
    drop(producing);
    let carried = tokio::time::timeout(Duration::from_secs(20), forward).await?;
    assert!(!carried.failed, "{carried:?}");
    assert!(tokio::time::timeout(Duration::from_secs(20), back).await??.is_empty());
    Ok(())
}
