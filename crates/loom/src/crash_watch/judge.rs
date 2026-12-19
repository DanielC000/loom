//! What one tick makes of one candidate's events: pure, so every ordering rule is a plain test. TS: the body of `CrashRecoveryWatcher.tick` up to its
//! `processState` split (orchestration/crash-recovery-watcher.ts:398-447).
//! @decision bcdea586 — "already resolved" compares ARRAY POSITION, never `ts` text: the pty-exit handler and a tick can land on the same millisecond,
//! and a text `>=` read that tie as resolved and silently skipped a genuine recovery.
//! @decision 8d661ee4 — the events arrive in log order and attempts and abandonment are counted by POSITION after the last `session_recovered` too (TS
//! compares `ts` text): a clock that steps back cannot make an attempt of this episode read as one of the last, so the cap cannot be outrun.

use loom_contract::event::OrchestrationEvent;
use loom_store::{millis_from_iso, open_episode};

use crate::recycle::TRIGGERS;

/// What the tick does next with a candidate that has a recorded trigger.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Verdict {
    /// A recovery was recorded at or after the latest trigger: the episode is closed.
    Resolved,
    /// Live and past the stability window: the episode is recovered and the counter resets.
    Recovered { attempts: usize },
    /// Live and still inside the window, or still starting: nothing to do yet.
    Wait,
    /// Exited with an unrecovered death.
    Down { attempts: usize, abandoned: bool, trigger: String },
}

pub(super) fn judge(events: &[OrchestrationEvent], process_state: &str, now_ms: i64, stability_ms: i64) -> Option<Verdict> {
    if !events.iter().any(|e| TRIGGERS.contains(&e.kind.as_str())) {
        return None;
    }
    let Some(episode) = open_episode(events) else { return Some(Verdict::Resolved) };
    let trigger = episode.iter().rfind(|e| TRIGGERS.contains(&e.kind.as_str()))?;
    let attempts: Vec<&OrchestrationEvent> = episode.iter().filter(|e| e.kind == "session_resume_attempt").collect();
    Some(match process_state {
        "live" => {
            // The latest of the last attempt and the death, so an EXTERNAL resume that left no attempt event re-arms as well.
            let reference = attempts.last().map_or(trigger.ts.as_str(), |attempt| attempt.ts.as_str());
            match millis_from_iso(reference) {
                Some(at) if now_ms - at >= stability_ms => Verdict::Recovered { attempts: attempts.len() },
                _ => Verdict::Wait,
            }
        }
        "exited" => Verdict::Down {
            attempts: attempts.len(),
            abandoned: episode.iter().any(|e| e.kind == "session_recovery_abandoned"),
            trigger: trigger.kind.clone(),
        },
        _ => Verdict::Wait,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(kind: &str, ts: &str) -> OrchestrationEvent {
        OrchestrationEvent {
            id: format!("{kind}@{ts}"),
            ts: ts.to_owned(),
            manager_session_id: "m".to_owned(),
            worker_session_id: Some("w".to_owned()),
            task_id: None,
            kind: kind.to_owned(),
            detail: None,
        }
    }

    const T0: &str = "2026-01-01T00:00:00.000Z";
    const T1: &str = "2026-01-01T00:00:01.000Z";
    const T9: &str = "2026-01-01T00:09:00.000Z";

    #[test]
    fn no_trigger_means_no_candidate() {
        assert_eq!(judge(&[at("session_resume_attempt", T0)], "exited", 0, 1), None);
    }

    #[test]
    fn a_recovery_in_the_same_millisecond_as_the_trigger_but_after_it_in_the_log_resolves_it() {
        let events = [at("session_died", T0), at("session_recovered", T0)];
        assert_eq!(judge(&events, "exited", 0, 1), Some(Verdict::Resolved));
    }

    #[test]
    fn a_trigger_after_the_recovery_in_the_log_opens_a_new_episode_even_at_the_same_millisecond() {
        let events = [at("session_recovered", T0), at("session_died", T0)];
        assert_eq!(
            judge(&events, "exited", 0, 1),
            Some(Verdict::Down { attempts: 0, abandoned: false, trigger: "session_died".to_owned() })
        );
    }

    #[test]
    fn attempts_and_abandonment_count_from_the_last_recovery_only() {
        let events = [
            at("session_died", T0),
            at("session_resume_attempt", T0),
            at("session_recovery_abandoned", T0),
            at("session_recovered", T1),
            at("session_died", T1),
            at("session_resume_attempt", T9),
        ];
        assert_eq!(
            judge(&events, "exited", 0, 1),
            Some(Verdict::Down { attempts: 1, abandoned: false, trigger: "session_died".to_owned() })
        );
    }

    #[test]
    fn an_attempt_counts_by_its_place_in_the_log_even_when_the_clock_stepped_back_or_tied() {
        let events = [
            at("session_died", T9),
            at("session_resume_attempt", T9),
            at("session_recovered", T9),
            at("session_died", T9),
            at("session_resume_attempt", T9),
            at("session_resume_attempt", T0),
        ];
        assert_eq!(
            judge(&events, "exited", 0, 1),
            Some(Verdict::Down { attempts: 2, abandoned: false, trigger: "session_died".to_owned() }),
            "an attempt stamped before or at the recovery, but filed after it, is this episode's"
        );
    }

    #[test]
    fn a_live_session_is_recovered_only_once_it_has_stayed_up_since_its_last_attempt() {
        let events = [at("session_died", T0), at("session_resume_attempt", T1)];
        let attempt_ms = millis_from_iso(T1).unwrap_or_default();
        assert_eq!(judge(&events, "live", attempt_ms + 999, 1_000), Some(Verdict::Wait));
        assert_eq!(judge(&events, "live", attempt_ms + 1_000, 1_000), Some(Verdict::Recovered { attempts: 1 }));
    }

    #[test]
    fn a_live_session_with_no_attempt_is_timed_from_its_death() {
        let events = [at("session_died", T0)];
        let death_ms = millis_from_iso(T0).unwrap_or_default();
        assert_eq!(judge(&events, "live", death_ms + 1_000, 1_000), Some(Verdict::Recovered { attempts: 0 }));
    }

    #[test]
    fn a_starting_session_settles_on_a_later_tick() {
        assert_eq!(judge(&[at("worker_report_undelivered", T0)], "starting", 0, 1), Some(Verdict::Wait));
    }
}
