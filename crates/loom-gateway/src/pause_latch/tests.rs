use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use super::{PauseLatch, GLOBAL_SCOPE};

#[test]
fn a_new_latch_pauses_nothing() {
    let latch = PauseLatch::new();
    assert_eq!(latch.paused_scopes(), Vec::<String>::new());
    assert!(!latch.is_paused("m1"));
    assert!(!latch.is_globally_paused());
}

#[test]
fn a_kill_latches_the_global_pause_and_counts_one_epoch_and_no_pause_or_resume_counts() {
    let latch = PauseLatch::new();
    assert_eq!(latch.kill_epoch(), 0);
    latch.pause(GLOBAL_SCOPE);
    latch.resume(GLOBAL_SCOPE);
    assert_eq!(latch.kill_epoch(), 0, "a plain pause and resume are no kill");
    latch.kill();
    assert!(latch.is_globally_paused());
    assert_eq!(latch.kill_epoch(), 1);
    latch.resume(GLOBAL_SCOPE);
    assert_eq!(latch.kill_epoch(), 1, "lifting the pause does not undo the kill");
    latch.kill();
    latch.kill();
    assert_eq!(latch.kill_epoch(), 3, "every kill is its own epoch");
    assert_eq!(latch.paused_scopes(), [GLOBAL_SCOPE], "and the scope is held once");
}

#[test]
fn a_kill_tells_the_listener_once_in_order_with_the_pause() {
    let latch = PauseLatch::new();
    let seen = Arc::new(AtomicUsize::new(0));
    latch.set_on_change({
        let seen = Arc::clone(&seen);
        move || {
            seen.fetch_add(1, Ordering::SeqCst);
        }
    });
    latch.kill();
    assert_eq!(seen.load(Ordering::SeqCst), 1, "the status frame goes out for the kill's pause");
}

#[test]
fn pausing_twice_keeps_one_entry_in_the_order_the_scopes_were_first_paused() {
    let latch = PauseLatch::new();
    for scope in ["m2", GLOBAL_SCOPE, "m2", "m1", GLOBAL_SCOPE] {
        latch.pause(scope);
    }
    assert_eq!(latch.paused_scopes(), ["m2", "global", "m1"]);
}

#[test]
fn the_global_scope_pauses_every_manager_and_a_manager_scope_only_that_manager() {
    let latch = PauseLatch::new();
    latch.pause("m1");
    assert!(latch.is_paused("m1"), "the manager's own scope pauses it");
    assert!(!latch.is_paused("m2"), "one manager's scope never pauses another");
    latch.pause(GLOBAL_SCOPE);
    assert!(latch.is_paused("m2"), "the global scope pauses a manager that has no scope of its own");
}

#[test]
fn a_manager_scope_is_not_the_global_pause() {
    let latch = PauseLatch::new();
    latch.pause("m1");
    assert!(!latch.is_globally_paused(), "a manager's own pause never reads as the global one");
    latch.pause(GLOBAL_SCOPE);
    assert!(latch.is_globally_paused());
}

#[test]
fn resuming_drops_only_that_scope_and_a_scope_that_was_never_paused_changes_nothing() {
    let latch = PauseLatch::new();
    for scope in [GLOBAL_SCOPE, "m1", "m2"] {
        latch.pause(scope);
    }
    latch.resume("m1");
    latch.resume("never-paused");
    assert_eq!(latch.paused_scopes(), ["global", "m2"]);
    latch.resume(GLOBAL_SCOPE);
    assert!(!latch.is_paused("m1"), "m1 was resumed and the global scope is gone");
    assert!(latch.is_paused("m2"), "m2's own scope is still held");
}

#[test]
fn the_listener_runs_after_every_pause_and_resume_and_sees_the_state_they_left() {
    let latch = Arc::new(PauseLatch::new());
    let seen = Arc::new(Mutex::new(Vec::new()));
    let (reader, sink) = (Arc::clone(&latch), Arc::clone(&seen));
    latch.set_on_change(move || sink.lock().unwrap().push(reader.paused_scopes()));
    latch.pause("m1");
    latch.pause("m1");
    latch.resume("m1");
    latch.resume("m1");
    let seen = seen.lock().unwrap();
    assert_eq!(
        *seen,
        [vec!["m1".to_owned()], vec!["m1".to_owned()], vec![], vec![]],
        "one call per mutation, each after it, even a no-op one"
    );
}

#[test]
fn a_panicking_listener_neither_breaks_the_call_nor_undoes_it() {
    let latch = PauseLatch::new();
    let calls = Arc::new(AtomicUsize::new(0));
    let counted = Arc::clone(&calls);
    latch.set_on_change(move || {
        counted.fetch_add(1, Ordering::SeqCst);
        panic!("a listener that throws");
    });
    latch.pause("m1");
    assert!(latch.is_paused("m1"), "the pause stands");
    latch.resume("m1");
    assert!(!latch.is_paused("m1"), "and so does the resume");
    assert_eq!(calls.load(Ordering::SeqCst), 2, "the listener is still called on the next mutation");
}

/// Writer A pauses and parks inside its listener after taking its snapshot; writer B resumes meanwhile. B's frame must not leave before A's, or the last
/// frame a socket sees names a state the latch no longer holds.
#[test]
fn frames_leave_in_the_order_the_changes_were_made_when_a_second_writer_runs_while_the_first_is_in_its_listener() {
    let latch = Arc::new(PauseLatch::new());
    let frames = Arc::new(Mutex::new(Vec::<Vec<String>>::new()));
    let (parked, parked_seen) = std::sync::mpsc::channel::<()>();
    let (release, released) = std::sync::mpsc::channel::<()>();
    let (reader, sink, first_call) = (Arc::clone(&latch), Arc::clone(&frames), AtomicUsize::new(0));
    let released = Mutex::new(released);
    latch.set_on_change(move || {
        let snapshot = reader.paused_scopes();
        if first_call.fetch_add(1, Ordering::SeqCst) == 0 {
            parked.send(()).expect("the test waits for the parked signal");
            released.lock().unwrap().recv().expect("the test releases the parked writer");
        }
        sink.lock().unwrap().push(snapshot);
    });
    let first = {
        let latch = Arc::clone(&latch);
        std::thread::spawn(move || latch.pause("a"))
    };
    parked_seen.recv_timeout(std::time::Duration::from_secs(30)).expect("the first writer reached its listener within 30 s");
    let (finished, second_finished) = std::sync::mpsc::channel::<()>();
    let second = {
        let latch = Arc::clone(&latch);
        std::thread::spawn(move || {
            latch.resume("a");
            let _ = finished.send(());
        })
    };
    // Without the sequencing the second writer finishes here, while the first is parked; with it, it waits for the release below.
    let _ = second_finished.recv_timeout(std::time::Duration::from_millis(200));
    release.send(()).expect("the parked writer is waiting");
    first.join().expect("the first writer");
    second.join().expect("the second writer");
    assert_eq!(latch.paused_scopes(), Vec::<String>::new(), "the resume came last");
    let frames = frames.lock().unwrap();
    assert_eq!(frames.last(), Some(&latch.paused_scopes()), "the last frame sent is the latch's final state: {frames:?}");
}

#[test]
fn a_later_listener_replaces_the_earlier_one() {
    let latch = PauseLatch::new();
    let first = Arc::new(AtomicUsize::new(0));
    let second = Arc::new(AtomicUsize::new(0));
    let (a, b) = (Arc::clone(&first), Arc::clone(&second));
    latch.set_on_change(move || {
        a.fetch_add(1, Ordering::SeqCst);
    });
    latch.set_on_change(move || {
        b.fetch_add(1, Ordering::SeqCst);
    });
    latch.pause("m1");
    assert_eq!((first.load(Ordering::SeqCst), second.load(Ordering::SeqCst)), (0, 1));
}
