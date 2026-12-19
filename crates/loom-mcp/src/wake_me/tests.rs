use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use loom_store::{millis_from_iso, EventInput};
use serde_json::json;

use super::*;
use crate::supersession::unresolved_settle_escalation_hint;

const NOW: i64 = 1_800_000_000_000;

fn request(value: Value) -> WakeArgs {
    serde_json::from_value(value).unwrap()
}

fn refused(value: Value) -> String {
    plan(&request(value), NOW).unwrap_err()
}

#[test]
fn a_note_or_its_alias_is_required_and_the_note_wins_when_both_are_given() {
    let need = "note (or reason) is required (it's the message you'll be re-prompted with on wake)";
    assert_eq!(refused(json!({ "delaySeconds": 60 })), need);
    assert_eq!(refused(json!({ "delaySeconds": 60, "note": "  \u{feff}\n " })), need);
    assert_eq!(plan(&request(json!({ "delaySeconds": 60, "reason": " r " })), NOW).unwrap().note, "r");
    assert_eq!(plan(&request(json!({ "delaySeconds": 60, "note": "n", "reason": "r" })), NOW).unwrap().note, "n");
    assert_eq!(
        refused(json!({ "delaySeconds": 60, "note": "", "reason": "r" })),
        need,
        "an empty note is a note: `??` falls through only on absence"
    );
}

#[test]
fn exactly_one_of_a_delay_or_an_instant_is_required() {
    let one = "provide exactly one of delaySeconds/minutes or wakeAt";
    assert_eq!(refused(json!({ "note": "n" })), one);
    assert_eq!(refused(json!({ "note": "n", "delaySeconds": 60, "wakeAt": "2027-01-15T08:01:00.000Z" })), one);
    assert_eq!(refused(json!({ "note": "n", "minutes": 1, "wakeAt": "2027-01-15T08:01:00.000Z" })), one);
}

#[test]
fn the_explicit_delay_wins_over_minutes_and_minutes_is_sixty_times_that() {
    let at = |v: Value| plan(&request(v), NOW).unwrap().wake_at_ms;
    assert_eq!(at(json!({ "note": "n", "delaySeconds": 90 })), NOW + 90_000);
    assert_eq!(at(json!({ "note": "n", "minutes": 2 })), NOW + 120_000);
    assert_eq!(at(json!({ "note": "n", "delaySeconds": 90, "minutes": 2 })), NOW + 90_000);
}

#[test]
fn the_window_is_thirty_seconds_to_a_day_inclusive_of_both_ends() {
    let min = "wake must be at least 30s out (use it to wait, not to poll)";
    let max = "wake must be within 86400s (~24h); for longer cadences use a schedule";
    assert_eq!(refused(json!({ "note": "n", "delaySeconds": 29.999 })), min);
    let planned = |seconds: u32| plan(&request(json!({ "note": "n", "delaySeconds": seconds })), NOW);
    assert_eq!(planned(30), Ok(Planned { wake_at_ms: NOW + 30_000, note: "n".to_owned() }));
    assert_eq!(planned(86_400), Ok(Planned { wake_at_ms: NOW + 86_400_000, note: "n".to_owned() }));
    assert_eq!(refused(json!({ "note": "n", "delaySeconds": 86_400.001 })), max);
    assert_eq!(refused(json!({ "note": "n", "delaySeconds": -5 })), min);
}

#[test]
fn a_delay_that_is_not_a_finite_number_is_refused() {
    assert_eq!(refused(json!({ "note": "n", "minutes": 1e308 })), "delaySeconds/minutes must be a number");
}

#[test]
fn an_instant_is_read_as_iso_and_held_to_the_same_window() {
    let at = |text: &str| plan(&request(json!({ "note": "n", "wakeAt": text })), NOW);
    assert_eq!(refused(json!({ "note": "n", "wakeAt": "tomorrow" })), "wakeAt must be a valid ISO timestamp");
    let in_a_minute = iso_from_millis(NOW + 60_000);
    assert_eq!(at(&in_a_minute).unwrap().wake_at_ms, NOW + 60_000);
    assert_eq!(at(&iso_from_millis(NOW - 3_600_000)).unwrap_err(), "wake must be at least 30s out (use it to wait, not to poll)");
}

/// Each literal is `new Date(text).getTime()` in Node 22.
#[test]
fn every_iso_form_with_an_explicit_zone_reads_as_node_reads_it() {
    for (text, ms) in [
        ("2027-01-15T08:01:00Z", 1_800_000_060_000.0),
        ("2027-01-15T08:01:00z", 1_800_000_060_000.0),
        ("2027-01-15t08:01:00Z", 1_800_000_060_000.0),
        ("2027-01-15t08:01:00z", 1_800_000_060_000.0),
        ("2027-01-15 08:01:00Z", 1_800_000_060_000.0),
        ("2027-01-15 08:01:00z", 1_800_000_060_000.0),
        ("2027-01-15 08:01Z", 1_800_000_060_000.0),
        ("2027-01-15 08:01:00+01:00", 1_799_996_460_000.0),
        ("2027-01-15 08:01:00+0100", 1_799_996_460_000.0),
        ("2027-01-15T08:01:00+0100", 1_799_996_460_000.0),
        ("2027-01-15T08:01+0100", 1_799_996_460_000.0),
        ("2027-01-15T08:01:00-0530", 1_800_019_860_000.0),
        ("2027-01-15T08:01:00.5Z", 1_800_000_060_500.0),
        ("2027-01-15 08:01:00.123456+0100", 1_799_996_460_123.0),
        ("2027-01-15t08:01:00.250-05:30", 1_800_019_860_250.0),
        ("2027-01-15", 1_799_971_200_000.0),
    ] {
        assert_eq!(parse_wake_at(text), Some(ms), "{text}");
    }
    assert_eq!(plan(&request(json!({ "note": "n", "wakeAt": "2027-01-15 08:01:00z" })), NOW).unwrap().wake_at_ms, NOW + 60_000);
}

/// Node reads the first group as host-local time and the second as a date through its legacy parser, or not at all; this port reads neither.
#[test]
fn a_wake_at_with_no_zone_or_in_a_non_iso_form_is_refused_with_the_iso_message() {
    for text in [
        "2027-01-15T08:01:00",
        "2027-01-15 08:01:00",
        "2027-01-15T08:01:00.5",
        "Sat, 12 Dec 2026 10:00:00 GMT",
        "December 12, 2026",
        "2027-01-15T08:01:00GMT",
        "2027-01-15T08:01:00UTC",
        "2027-01-15T08:01:00 Z",
        "2027-01-15T08:01:00 +01:00",
        "2027-01-15T08:01:00+01",
        "2027-01-15T08:01:00+24:00",
        "2027-01-15T08:01:00+0160",
        "2027-01-15 08:01:00.Z",
        "",
    ] {
        assert_eq!(refused(json!({ "note": "n", "wakeAt": text })), "wakeAt must be a valid ISO timestamp", "{text:?}");
    }
}

struct World {
    store: Store,
    dir: PathBuf,
    session: String,
    project: String,
}

impl Drop for World {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

async fn world() -> World {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let dir = std::env::temp_dir().join(format!("loom-mcp-wake-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst)));
    std::fs::create_dir_all(&dir).unwrap();
    let slice = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../judge/fixtures/slice");
    std::fs::copy(slice.join("loom.db"), dir.join("loom.db")).unwrap();
    let ids: Value = serde_json::from_str(&std::fs::read_to_string(slice.join("ids.json")).unwrap()).unwrap();
    let text = |key: &str| ids[key].as_str().unwrap().to_owned();
    World { store: Store::boot(&dir).await.unwrap(), dir, session: text("alphaSessionId"), project: text("alphaProjectId") }
}

impl World {
    async fn call(&self, role: SessionRole, arguments: Value) -> Value {
        let who = McpCaller::checked(&self.session, &self.project, Some(role));
        let Value::Object(map) = arguments else { panic!("arguments must be an object") };
        match wake_me(&self.store, &who, Some(map)).await.unwrap() {
            ToolOutput::Text(text) => serde_json::from_str(&text).unwrap(),
            ToolOutput::Error(text) => panic!("a tool error: {text}"),
        }
    }

    async fn exec(&self, sql: String) {
        self.store.call(move |c| Ok(c.execute_batch(&sql)?)).await.unwrap();
    }

    async fn wake_events(&self) -> Vec<Value> {
        let session = self.session.clone();
        let rows: Vec<String> = self
            .store
            .call(move |c| {
                let mut s = c.prepare(
                    "SELECT detail_json FROM orchestration_events WHERE kind = 'wake_scheduled' AND manager_session_id = ?1 ORDER BY seq",
                )?;
                let rows = s.query_map([session], |r| r.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
                Ok(rows)
            })
            .await
            .unwrap();
        rows.iter().map(|r| serde_json::from_str(r).unwrap()).collect()
    }

    /// A recycle successor of the session, not yet ready.
    async fn recycle(&self) {
        self.exec(format!(
            "INSERT INTO sessions (id, project_id, agent_id, cwd, created_at, last_activity, process_state, role, recycled_from)
             SELECT 'successor-1', project_id, agent_id, cwd, 't', 't', 'live', 'manager', id FROM sessions WHERE id = '{}';",
            self.session
        ))
        .await;
    }
}

#[tokio::test]
async fn a_wake_is_stored_with_its_event_and_answered_with_the_instant_and_the_server_clock() {
    let w = world().await;
    let out = w.call(SessionRole::Manager, json!({ "delaySeconds": 120, "note": "  check the build  " })).await;
    let keys: Vec<&String> = out.as_object().unwrap().keys().collect();
    assert_eq!(keys, ["wakeId", "wakeAt", "wakeAtLocal", "now", "nowLocal"]);
    let wake = w.store.wake_get(out["wakeId"].as_str().unwrap().to_owned()).await.unwrap().unwrap();
    assert_eq!((wake.session_id.as_str(), wake.note.as_str(), wake.route), (w.session.as_str(), "check the build", None));
    assert_eq!(wake.wake_at, out["wakeAt"]);
    let gap = millis_from_iso(&wake.wake_at).unwrap() - millis_from_iso(out["now"].as_str().unwrap()).unwrap();
    assert!((119_000..=121_000).contains(&gap), "{gap}");
    let events = w.wake_events().await;
    assert_eq!(events.len(), 1);
    assert_eq!((&events[0]["wakeId"], &events[0]["wakeAt"]), (&out["wakeId"], &out["wakeAt"]));
}

#[tokio::test]
async fn a_refusal_carries_the_server_clock_and_writes_nothing() {
    let w = world().await;
    let out = w.call(SessionRole::Manager, json!({ "wakeAt": iso_from_millis(now_ms() - 3_600_000), "note": "late" })).await;
    assert_eq!(out["error"], "wake must be at least 30s out (use it to wait, not to poll)");
    assert!(out["now"].is_string() && out["nowLocal"].is_string(), "{out}");
    assert!(w.wake_events().await.is_empty());
}

#[tokio::test]
async fn the_eleventh_pending_wake_of_a_session_is_refused_and_leaves_ten() {
    let w = world().await;
    for n in 0..MAX_PENDING_PER_SESSION {
        let out = w.call(SessionRole::Manager, json!({ "delaySeconds": 3600, "note": format!("wake {n}") })).await;
        assert!(out["wakeId"].is_string(), "{out}");
    }
    let out = w.call(SessionRole::Manager, json!({ "delaySeconds": 3600, "note": "one too many" })).await;
    assert_eq!(out["error"], "too many pending wakes (max 10); cancel one first");
    assert_eq!(w.wake_events().await.len(), 10);
}

#[tokio::test]
async fn a_manager_with_a_recycle_successor_is_refused_with_the_retired_message_and_schedules_nothing() {
    let w = world().await;
    w.recycle().await;
    let out = w.call(SessionRole::Manager, json!({ "delaySeconds": 3600, "note": "into a dying predecessor" })).await;
    assert_eq!(out["error"], "you are being retired (recycled); your successor successor-1 owns the fleet");
    assert!(out["now"].is_string() && out["nowLocal"].is_string(), "{out}");
    assert!(w.wake_events().await.is_empty());
}

#[tokio::test]
async fn the_refusal_is_for_the_manager_role_only() {
    let w = world().await;
    w.recycle().await;
    let out = w.call(SessionRole::Worker, json!({ "delaySeconds": 3600, "note": "a worker is not covered" })).await;
    assert!(out["wakeId"].is_string(), "{out}");
}

#[tokio::test]
async fn a_predecessor_whose_successor_never_confirmed_start_is_told_the_one_way_out() {
    let w = world().await;
    w.recycle().await;
    let event = EventInput {
        manager_session_id: w.session.clone(),
        kind: "recycle_fleet_unresolved".to_owned(),
        detail: json!({ "deadSuccessorId": "successor-1", "oldStillLive": true, "reason": "timeout", "halted": false }),
        worker_session_id: None,
        task_id: None,
    };
    w.store.event_append(event).await.unwrap();
    let out = w.call(SessionRole::Manager, json!({ "delaySeconds": 3600, "note": "x" })).await;
    let expected = format!(
        "you are being retired (recycled); your successor successor-1 owns the fleet. {}.",
        unresolved_settle_escalation_hint("successor-1")
    );
    assert_eq!(out["error"], expected);
}

#[tokio::test]
async fn a_null_for_any_optional_argument_is_invalid_params_like_the_reference_schema_and_schedules_nothing() {
    let w = world().await;
    let who = McpCaller::checked(&w.session, &w.project, Some(SessionRole::Manager));
    for field in ["delaySeconds", "minutes", "wakeAt", "note", "reason"] {
        let mut arguments = json!({ "delaySeconds": 3600, "note": "n" });
        arguments[field] = Value::Null;
        let Value::Object(map) = arguments else { panic!() };
        let code = wake_me(&w.store, &who, Some(map)).await.err().map(|error| error.code);
        assert_eq!(code, Some(McpError::invalid_params("", None).code), "{field}");
        let rows = w.store.wake_list_for_session(w.session.clone()).await.unwrap();
        assert_eq!(rows, Vec::<WakeRow>::new(), "{field}");
    }
    assert!(w.wake_events().await.is_empty());
}

#[tokio::test]
async fn an_unknown_argument_is_a_schema_error_and_nothing_runs() {
    let w = world().await;
    let who = McpCaller::checked(&w.session, &w.project, Some(SessionRole::Manager));
    let Value::Object(map) = json!({ "delaySeconds": 60, "note": "n", "notes": "typo" }) else { panic!() };
    assert!(wake_me(&w.store, &who, Some(map)).await.is_err());
    assert!(w.wake_events().await.is_empty());
}
