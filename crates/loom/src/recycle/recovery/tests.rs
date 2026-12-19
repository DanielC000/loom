use super::*;

fn event(kind: &str, ts: &str) -> OrchestrationEvent {
    OrchestrationEvent {
        id: format!("{kind}-{ts}"),
        ts: ts.to_owned(),
        manager_session_id: "m".to_owned(),
        worker_session_id: Some("s".to_owned()),
        task_id: None,
        kind: kind.to_owned(),
        detail: None,
    }
}

/// An eligible manager with the given events: engine id captured, not dead, not superseded, three attempts allowed, not paused.
fn facts(events: &[OrchestrationEvent]) -> Facts<'_> {
    Facts {
        role: Some("manager"),
        engine_session_id: Some("e"),
        dead: false,
        events,
        superseded: false,
        max_attempts: Some(3.0),
        paused: false,
    }
}

fn died() -> Vec<OrchestrationEvent> {
    vec![event("session_died", "2026-01-01T00:00:01.000Z")]
}

#[test]
fn a_recorded_trigger_on_an_eligible_session_will_recover() {
    let events = died();
    assert!(will_recover_automatically(&facts(&events), false));
    let undelivered = [event("worker_report_undelivered", "2026-01-01T00:00:01.000Z")];
    assert!(will_recover_automatically(&facts(&undelivered), false), "the strand backstop is a trigger too");
}

#[test]
fn an_eligible_session_with_no_trigger_will_never_be_woken() {
    assert!(!will_recover_automatically(&facts(&[]), false), "an intended stop is eligible and has no trigger (decision 09b14f15)");
    assert!(!will_recover_automatically(&facts(&[event("session_resume_attempt", "2026-01-01T00:00:01.000Z")]), false));
}

#[test]
fn a_recovery_after_the_trigger_closes_the_episode_and_a_later_trigger_reopens_it() {
    let mut events = died();
    events.push(event("session_recovered", "2026-01-01T00:00:02.000Z"));
    assert!(!will_recover_automatically(&facts(&events), false));
    events.push(event("session_died", "2026-01-01T00:00:03.000Z"));
    assert!(will_recover_automatically(&facts(&events), false));
}

#[test]
fn a_trigger_and_a_recovery_in_the_same_millisecond_are_told_apart_by_position() {
    let events = [event("session_died", "2026-01-01T00:00:01.000Z"), event("session_recovered", "2026-01-01T00:00:01.000Z")];
    assert!(!will_recover_automatically(&facts(&events), false));
}

#[test]
fn the_gates_of_eligibility_each_refuse() {
    let events = died();
    let base = || facts(&events);
    assert!(!will_recover_automatically(&Facts { role: Some("run"), ..base() }, false), "a role the watchdog does not recover");
    assert!(!will_recover_automatically(&Facts { role: None, ..base() }, false));
    assert!(!will_recover_automatically(&Facts { engine_session_id: None, ..base() }, false));
    assert!(!will_recover_automatically(&Facts { engine_session_id: Some(""), ..base() }, false));
    assert!(!will_recover_automatically(&Facts { dead: true, ..base() }, false));
    assert!(!will_recover_automatically(&Facts { superseded: true, ..base() }, false));
    assert!(!will_recover_automatically(&Facts { max_attempts: Some(0.0), ..base() }, false), "recovery disabled by the project");
    assert!(!will_recover_automatically(&Facts { max_attempts: None, ..base() }, false), "the project is gone");
    assert!(will_recover_automatically(&base(), false), "control: the base is eligible");
}

#[test]
fn a_pause_refuses_unless_the_caller_ignores_it() {
    let events = died();
    let paused = Facts { paused: true, ..facts(&events) };
    assert!(!will_recover_automatically(&paused, false));
    assert!(will_recover_automatically(&paused, true), "a pause is reversible: a keep-waiting decision ignores it (decision 91ac2b79)");
}

#[test]
fn the_attempt_cap_counts_only_the_attempts_since_the_last_recovery() {
    let mut events = vec![
        event("session_resume_attempt", "2026-01-01T00:00:00.100Z"),
        event("session_resume_attempt", "2026-01-01T00:00:00.200Z"),
        event("session_resume_attempt", "2026-01-01T00:00:00.300Z"),
        event("session_recovered", "2026-01-01T00:00:00.400Z"),
        event("session_died", "2026-01-01T00:00:00.500Z"),
    ];
    assert!(will_recover_automatically(&facts(&events), false), "three attempts before the recovery do not count");
    events.extend((6..9).map(|n| event("session_resume_attempt", &format!("2026-01-01T00:00:00.{n}00Z"))));
    assert!(!will_recover_automatically(&facts(&events), false), "three attempts in this episode reach the cap");
}
