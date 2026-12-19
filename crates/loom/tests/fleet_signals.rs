//! The hub-backed recorder signals reach a connected fleet socket: `session_changed` becomes the session delta and `questions_inbox_changed` the
//! contentless `questions` frame. A wait is on a delivered frame.

#![allow(clippy::disallowed_methods, reason = "a test makes and removes its own temp home synchronously")]

use std::path::Path;
use std::time::Duration;

use loom::fleet_signals::{close_store, FleetSignals};
use loom::session_recorder::RecorderSignals;
use loom_gateway::{Connection, FleetHub, SessionFeed};
use loom_store::Store;
use serde_json::{json, Value};
use tokio::runtime::Handle;
use tokio::time::timeout;

const BOUND: Duration = Duration::from_secs(30);
const SHORT: Duration = Duration::from_millis(5);

struct Home(std::path::PathBuf);

impl Drop for Home {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).unwrap_or_default();
    }
}

#[tokio::test]
async fn a_session_change_and_an_inbox_change_reach_a_connected_socket_as_their_frames() -> Result<(), Box<dyn std::error::Error>> {
    let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("fs-{}", std::process::id()));
    std::fs::remove_dir_all(&dir).unwrap_or_default();
    std::fs::create_dir_all(&dir)?;
    let home = Home(dir);
    let store = Store::boot(&home.0).await?;
    let hub = FleetHub::new();
    let signals = FleetSignals::new(hub.clone(), SessionFeed::with_interval(hub.clone(), store.clone(), Handle::current(), SHORT));
    let mut socket = hub.connect().ok_or("under the connection cap")?;
    assert_eq!(next(&mut socket).await?, json!({ "t": "hello", "v": 1 }));
    signals.questions_inbox_changed("s");
    assert_eq!(next(&mut socket).await?, json!({ "t": "questions" }));
    signals.session_changed("no-such-session");
    assert_eq!(next(&mut socket).await?, json!({ "t": "session:remove", "id": "no-such-session" }));
    assert!(close_store(std::sync::Arc::new(signals), store, BOUND).await, "the store closed after the feed ended");
    Ok(())
}

/// A batch still waiting on its timer holds the store through the sleeping task; the teardown must end it or the store never closes.
#[tokio::test]
async fn a_batch_waiting_on_its_timer_does_not_keep_the_store_open_past_the_teardown() -> Result<(), Box<dyn std::error::Error>> {
    let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("fs-timer-{}", std::process::id()));
    std::fs::remove_dir_all(&dir).unwrap_or_default();
    std::fs::create_dir_all(&dir)?;
    let home = Home(dir);
    let store = Store::boot(&home.0).await?;
    let hub = FleetHub::new();
    let feed = SessionFeed::with_interval(hub.clone(), store.clone(), Handle::current(), Duration::from_secs(3600));
    let signals = FleetSignals::new(hub.clone(), feed);
    let mut socket = hub.connect().ok_or("under the connection cap")?;
    assert_eq!(next(&mut socket).await?, json!({ "t": "hello", "v": 1 }));
    signals.session_changed("pending");
    assert!(close_store(std::sync::Arc::new(signals), store, BOUND).await, "the pending batch was dropped and the store closed");
    Ok(())
}

async fn next(socket: &mut Connection) -> Result<Value, Box<dyn std::error::Error>> {
    let frame = timeout(BOUND, socket.frames.recv()).await?.ok_or("the hub is alive")?;
    Ok(serde_json::from_str(&frame)?)
}
