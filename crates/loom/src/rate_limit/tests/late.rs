//! A parked session whose first tick comes only after `until + grace` (daemon down, host asleep) is resumed, not bailed, and a LATE resume re-bases the
//! deadline so the resumed turn gets its own window. Ported from primary's `rate-limit-watcher-late-resume.mjs`, cases 1 to 9 (the setter's own case 8 is a
//! store test in `session_limits/tests.rs`), on an injected clock. The TS test counts calls to the setter; this port reads what the setter writes (the
//! deadline) and what the resume event reports (`late`), since a call that changed nothing is indistinguishable from none.
//! @decision 39df0ffa — see `docs/decisions/39df0ffa-rate-limit-deadline-floor-and-late-resume.md`.

use serde_json::Value;

use super::deadline::{at, iso, ms_of, Episode, H, MIN};
use super::*;

fn grace_ms(ep: &Episode) -> i64 {
    ep.cfg.deadline_after_reset_ms.0 as i64
}

fn late_events(details: &[Value]) -> usize {
    details.iter().filter(|detail| detail["late"] == json!(true)).count()
}

/// Cases 1 and 3: a first tick after the deadline resumes, re-bases to `now + grace`, and a hung turn bails only at the new deadline (absolute instants).
#[tokio::test]
async fn c1_a_late_first_tick_resumes_and_rebases_the_deadline_and_c3_a_hung_turn_bails_only_at_the_new_one() {
    let ep = Episode::new("late-1", Value::Null).await;
    ep.plant("a").await;
    ep.cap("a", Some(at(H)), at(0)).await;
    let first = ep.state("a").await;
    let late = ms_of(first.deadline.as_deref().unwrap()) + 5 * MIN;
    assert_eq!(
        ep.tick(late).await,
        TickReport { resumed: vec!["a".to_owned()], ..TickReport::default() },
        "late first tick: resumed, not bailed"
    );
    let after = ep.state("a").await;
    assert!(!after.bailed && after.until.is_none());
    assert_eq!(after.deadline, Some(iso(late + grace_ms(&ep))), "deadline re-based to now + deadlineAfterResetMs");
    assert_eq!(ep.resumed_details("a").await, [json!({ "late": true, "deadline": iso(late + grace_ms(&ep)) })]);

    ep.fx.host.busy(&["a"]);
    for lag in [MIN, 2 * MIN, grace_ms(&ep) - 1000] {
        assert_eq!(ep.tick(late + lag).await, TickReport::default(), "hung-busy at late + {lag}ms is not bailed");
        assert!(!ep.state("a").await.bailed);
    }
    assert_eq!(ep.tick(late + grace_ms(&ep) + 1000).await.bailed, ["a"], "hung-busy at late + grace + 1s: bailed (fail closed)");
    let bailed = ep.state("a").await;
    assert!(bailed.bailed && bailed.deadline.is_none());
}

/// The re-base is one of the steps that run BEFORE the park is cleared: one that fails leaves the park (and the held turn it stands for) for the next
/// tick. Done after the clear, the same failure would leave no park for the next tick to find.
#[tokio::test]
async fn a_failed_rebase_leaves_the_park_in_place_so_the_next_tick_resumes_it() {
    let ep = Episode::new("late-fail", Value::Null).await;
    ep.plant("r").await;
    ep.cap("r", Some(at(H)), at(0)).await;
    let late = ms_of(ep.state("r").await.deadline.as_deref().unwrap()) + 5 * MIN;
    ep.fx.store.call(|conn| Ok(conn.execute_batch(NO_REBASE)?)).await.unwrap();
    assert_eq!(ep.tick(late).await, TickReport::default(), "the step failed, so nothing was resumed or bailed");
    assert!(ep.state("r").await.until.is_some(), "the park is still there");
    assert_eq!(ep.resumed(), 0);
    assert!(events(&ep.fx.store, "rate_limit_resumed").await.is_empty());
    ep.fx.store.call(|conn| Ok(conn.execute_batch("DROP TRIGGER no_rebase;")?)).await.unwrap();
    assert_eq!(ep.tick(late + MIN).await.resumed, ["r"], "the next tick finds the park and resumes it");
    assert_eq!(ep.state("r").await.deadline, Some(iso(late + MIN + grace_ms(&ep))));
}

/// Case 2: the grace the re-base uses is the configured one.
#[tokio::test]
async fn c2_the_rebase_uses_the_configured_grace() {
    let ep = Episode::new("late-2", json!({ "deadlineAfterResetMs": 7 * MIN })).await;
    assert_eq!(grace_ms(&ep), 7 * MIN, "precondition: the config resolves to 7 minutes");
    ep.plant("b").await;
    ep.cap("b", Some(at(H)), at(0)).await;
    let late = ms_of(ep.state("b").await.deadline.as_deref().unwrap()) + 5 * MIN;
    assert_eq!(ep.tick(late).await.resumed, ["b"]);
    let after = ep.state("b").await;
    assert!(!after.bailed);
    assert_eq!(after.deadline, Some(iso(late + 7 * MIN)));
}

/// Case 4: an on-time resume leaves the deadline byte for byte as it was.
#[tokio::test]
async fn c4_an_on_time_resume_leaves_the_deadline_untouched() {
    let ep = Episode::new("late-4", Value::Null).await;
    ep.plant("c").await;
    ep.cap("c", Some(at(H)), at(0)).await;
    let before = ep.state("c").await;
    assert_eq!(ep.tick(ms_of(before.until.as_deref().unwrap()) + 1000).await.resumed, ["c"]);
    assert_eq!(ep.state("c").await.deadline, before.deadline);
    assert_eq!(ep.resumed_details("c").await, [json!({ "late": false, "deadline": before.deadline })]);
}

/// Case 5: the backstop. A park whose reset is still ahead and whose deadline has passed (a legacy row) still bails.
#[tokio::test]
async fn c5_a_deadline_passed_with_the_reset_still_ahead_still_bails() {
    let ep = Episode::new("late-5", Value::Null).await;
    Seed::live("d", Some(&iso(at(5 * H))), Some(&iso(at(H)))).plant(&ep.fx.store).await;
    ep.fx.host.live(&["d"]);
    assert_eq!(ep.tick(at(2 * H)).await.bailed, ["d"]);
    assert!(ep.state("d").await.bailed && ep.resumed() == 0);
}

/// Case 6: a late resume followed by an idle turn ends the episode. The resume is stamped on the injected clock, as the TS test does: the watcher's own
/// stamp is real time, and an idle session whose stamp predates its cap is, by the unfinished-resume rule, closed without a replay.
#[tokio::test]
async fn c6_a_late_resume_then_an_idle_turn_ends_the_episode() {
    let ep = Episode::new("late-6", Value::Null).await;
    ep.plant("a6").await;
    ep.cap("a6", Some(at(H)), at(0)).await;
    let late = ms_of(ep.state("a6").await.deadline.as_deref().unwrap()) + 5 * MIN;
    ep.tick(late).await;
    ep.stamp("a6", late).await;
    assert_eq!(ep.tick(late + 1000).await.recovered, ["a6"]);
    let ended = ep.state("a6").await;
    assert!(ended.deadline.is_none() && !ended.bailed, "the deadline is cleared, not bailed");
}

/// Case 7: a late resume whose turn re-caps quickly reaches the loop-breaker bail at `maxRecaps`; the deadline is re-based once across the whole cycle.
#[tokio::test]
async fn c7_a_late_resume_that_re_caps_quickly_reaches_the_loop_breaker_bail_with_one_rebase() {
    let ep = Episode::new("late-7", Value::Null).await;
    ep.plant("f").await;
    ep.cap("f", Some(at(H)), at(0)).await;
    let late = ms_of(ep.state("f").await.deadline.as_deref().unwrap()) + 5 * MIN;
    assert_eq!(ep.tick(late).await.resumed, ["f"]);
    ep.stamp("f", late).await;
    let mut now = late;
    let mut bailed_at_cap = 0;
    for n in 1..=5 {
        now += MIN;
        ep.cap("f", None, now).await;
        bailed_at_cap = n;
        if ep.state("f").await.bailed {
            break;
        }
        now = ms_of(ep.state("f").await.until.as_deref().unwrap()) + 1000;
        assert_eq!(ep.tick(now).await.resumed, ["f"]);
        ep.stamp("f", now).await;
    }
    assert!(ep.state("f").await.bailed);
    assert_eq!(bailed_at_cap, ep.cfg.loop_breaker_max_recaps.0 as usize, "bailed by the loop breaker, not an endless cycle");
    assert_eq!(late_events(&ep.resumed_details("f").await), 1, "re-based only once across the whole cycle");
    assert_eq!(events(&ep.fx.store, "rate_limit_bailed").await[0].detail.as_ref().unwrap()["reason"], "loop_breaker");
}

/// Case 9, the review's probe: a first tick 30 seconds BEFORE the deadline is late, resumes, and the resumed turn is not bailed within a tick or two.
#[tokio::test]
async fn c9_a_first_tick_thirty_seconds_before_the_deadline_is_late_and_its_turn_is_not_bailed_early() {
    let ep = Episode::new("late-9-probe", Value::Null).await;
    ep.plant("p").await;
    ep.cap("p", Some(at(H)), at(0)).await;
    let probe = ms_of(ep.state("p").await.deadline.as_deref().unwrap()) - 30_000;
    assert_eq!(ep.tick(probe).await.resumed, ["p"], "resumed, not bailed");
    assert_eq!(ep.resumed_details("p").await[0]["late"], json!(true));
    ep.fx.host.busy(&["p"]);
    for lag in [MIN, 2 * MIN] {
        assert_eq!(ep.tick(probe + lag).await, TickReport::default());
        assert!(!ep.state("p").await.bailed, "busy {lag}ms after the resume is not bailed");
    }
    assert_eq!(ep.tick(probe + grace_ms(&ep) + 1000).await.bailed, ["p"], "bailed only past the new deadline");
}

/// Case 9, the edges of the threshold: remaining below one grace minus one tick is late, at exactly that is not (strict).
#[tokio::test]
async fn c9_the_late_threshold_is_one_grace_minus_one_tick_and_strict() {
    for (tag, lag, late) in [("exact-tick", MIN, false), ("one-second", 1000, false), ("tick-plus-one-second", MIN + 1000, true)] {
        let ep = Episode::new(&format!("late-9-{tag}"), Value::Null).await;
        ep.plant("q").await;
        ep.cap("q", Some(at(H)), at(0)).await;
        let parked = ep.state("q").await;
        let now = ms_of(parked.until.as_deref().unwrap()) + lag;
        assert_eq!(ep.tick(now).await.resumed, ["q"], "{tag}");
        let detail = ep.resumed_details("q").await.remove(0);
        assert_eq!(detail["late"], json!(late), "{tag}");
        let expected = if late { Some(iso(now + grace_ms(&ep))) } else { parked.deadline };
        assert_eq!(ep.state("q").await.deadline, expected, "{tag}: the deadline is re-based exactly when late");
        assert_eq!(detail["deadline"].as_str(), expected.as_deref(), "{tag}");
    }
}

/// Case 9, the cadence: the tick is the watcher's own, not a constant. With a five minute tick, one tick of lag is still on time.
#[tokio::test]
async fn c9_the_tick_interval_is_the_watchers_own() {
    let ep = Episode::new("late-9-five", Value::Null).await;
    ep.plant("w").await;
    ep.cap("w", Some(at(H)), at(0)).await;
    let parked = ep.state("w").await;
    let now = ms_of(parked.until.as_deref().unwrap()) + 5 * MIN;
    let watcher = ep.fx.watcher_every(std::time::Duration::from_secs(300));
    assert_eq!(watcher.tick(now as f64).await.unwrap().resumed, ["w"]);
    assert_eq!(ep.resumed_details("w").await[0]["late"], json!(false));
    assert_eq!(ep.state("w").await.deadline, parked.deadline);
}

/// The resume the watcher finishes (the park is gone, no resume was stamped since the cap) replays nothing, so no turn needs a recovery window: the
/// deadline is not re-based, near or far, and the episode simply ends. TS has no such path.
#[tokio::test]
async fn a_finished_resume_replays_nothing_and_ends_the_episode_whatever_the_deadline() {
    for (tag, deadline_ms) in [("near", NOW_MS as i64 + 10 * MIN), ("far", NOW_MS as i64 + H)] {
        let fx = Fixture::new(&format!("finish-{tag}")).await;
        let deadline = iso(deadline_ms);
        Seed::live("w1", None, Some(&deadline)).plant(&fx.store).await;
        fx.host.live(&["w1"]);
        fx.store.session_set_loop_breaker_state("w1".to_owned(), Some(PAST.to_owned()), 1).await.unwrap();
        let report = fx.watcher().tick(NOW_MS).await.unwrap();
        assert_eq!(report, TickReport { recovered: vec!["w1".to_owned()], ..TickReport::default() }, "{tag}");
        assert_eq!(row(&fx.store, "w1").await.rate_limit_deadline, None, "{tag}: the episode is over, the deadline was never re-based");
        assert!(fx.host.resumed.lock().unwrap().is_empty(), "{tag}");
        assert!(events(&fx.store, "rate_limit_resumed").await.is_empty(), "{tag}");
        assert_eq!(events(&fx.store, "rate_limit_recovered").await.len(), 1, "{tag}");
    }
}

const NO_REBASE: &str =
    "CREATE TRIGGER no_rebase BEFORE UPDATE OF rate_limit_deadline ON sessions BEGIN SELECT RAISE(ABORT, 'no rebase'); END;";
const NO_CLEAR: &str =
    "CREATE TRIGGER no_clear BEFORE UPDATE OF rate_limited_until ON sessions BEGIN SELECT RAISE(ABORT, 'no clear'); END;";

async fn first_episode(store: &Store) -> loom_contract::session::Session {
    store.session_rate_limit_episodes().await.unwrap().remove(0)
}

/// A human lift (the park and the deadline cleared, the session resumed) that lands between the tick's snapshot of the row and the re-base: the episode
/// is over, so the re-base writes nothing (a NULL deadline stays NULL) and the busy turn the human resumed is never bailed on a deadline re-armed here.
#[tokio::test]
async fn a_human_lift_between_the_snapshot_and_the_rebase_is_not_re_armed_and_a_busy_tick_does_not_bail() {
    let ep = Episode::new("late-lift", Value::Null).await;
    ep.plant("l").await;
    ep.cap("l", Some(at(H)), at(0)).await;
    let late = ms_of(ep.state("l").await.deadline.as_deref().unwrap()) + 5 * MIN;
    let snapshot = first_episode(&ep.fx.store).await;
    ep.fx.store.session_clear_rate_limit("l".to_owned()).await.unwrap();
    let mut report = TickReport::default();
    ep.fx.watcher().step(&snapshot, late as f64, &mut report).await.unwrap();
    let after = ep.state("l").await;
    assert_eq!((after.until, after.deadline, after.bailed), (None, None, false), "no deadline was re-armed over the cleared episode");
    assert_eq!(ep.resumed_details("l").await, [json!({ "late": true, "deadline": null })], "the event says the re-base stored nothing");
    ep.fx.host.busy(&["l"]);
    assert_eq!(ep.tick(late + 2 * H).await, TickReport::default(), "a later busy tick finds no episode, so it bails nothing");
    assert!(!ep.state("l").await.bailed);
}

/// The re-base lands but the park clear fails: the park survives, so the next tick resumes it. The second tick is spaced one tick and a second after the
/// first (a tick's own time adds to the interval), which is late AGAIN: the deadline is re-based a second time, and only ever upward (the setter is
/// max()-only). Pinned as it is, not as the tidier "one re-base".
#[tokio::test]
async fn a_rebase_that_lands_before_a_failed_park_clear_leaves_the_park_and_the_next_tick_resumes_and_rebases_again() {
    let ep = Episode::new("late-clear-fails", Value::Null).await;
    ep.plant("c").await;
    ep.cap("c", Some(at(H)), at(0)).await;
    let late = ms_of(ep.state("c").await.deadline.as_deref().unwrap()) + 5 * MIN;
    ep.fx.store.call(|conn| Ok(conn.execute_batch(NO_CLEAR)?)).await.unwrap();
    assert_eq!(ep.tick(late).await, TickReport::default(), "the clear failed, so nothing was resumed");
    let parked = ep.state("c").await;
    assert!(parked.until.is_some(), "the park survives");
    assert_eq!(parked.deadline, Some(iso(late + grace_ms(&ep))), "the re-base had already landed");
    assert_eq!(ep.resumed(), 0);
    ep.fx.store.call(|conn| Ok(conn.execute_batch("DROP TRIGGER no_clear;")?)).await.unwrap();
    let next = late + MIN + 1000;
    assert_eq!(ep.tick(next).await.resumed, ["c"], "the next tick resumes the surviving park");
    assert_eq!(ep.state("c").await.deadline, Some(iso(next + grace_ms(&ep))), "re-based again, upward only");
    assert_eq!(ep.resumed_details("c").await, [json!({ "late": true, "deadline": iso(next + grace_ms(&ep)) })]);
}

/// The review's probe: a grace shorter than the tick makes `grace - tick` negative. The floor of one millisecond is what keeps a first tick only ten
/// seconds after the deadline late (without it nothing is late until the deadline is over a whole tick behind).
#[tokio::test]
async fn a_grace_shorter_than_the_tick_still_rebases_a_first_tick_ten_seconds_after_the_deadline() {
    let ep = Episode::new("late-short-grace", json!({ "deadlineAfterResetMs": 30_000 })).await;
    assert_eq!(grace_ms(&ep), 30_000);
    ep.plant("g").await;
    ep.cap("g", Some(at(H)), at(0)).await;
    let now = ms_of(ep.state("g").await.deadline.as_deref().unwrap()) + 10_000;
    assert_eq!(ep.tick(now).await.resumed, ["g"]);
    assert_eq!(ep.state("g").await.deadline, Some(iso(now + 30_000)));
    assert_eq!(ep.resumed_details("g").await, [json!({ "late": true, "deadline": iso(now + 30_000) })]);
}
