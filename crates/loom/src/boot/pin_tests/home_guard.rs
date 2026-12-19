//! The home guard that runtime code asserts (card 300fcdd7) is the pin the boot took: a swap after the boot refuses it, an unswapped home passes it, a
//! store opened in another home is refused by its opened-file compare, and once the store is closed it refuses as a released pin, never as a swap.
#![allow(clippy::disallowed_methods, reason = "the assertions are blocking fs checks; a test calls them straight on its own thread")]

use loom_store::{BootGuard, GuardRefused, HomeAssert, StoreError};

use super::*;
use crate::home_guard::HomeGuard;
use crate::real_home;

const STAGE: &str = "a runtime write";

pub(super) fn refusal(refused: &GuardRefused) -> &RealHomeRefused {
    refused.0.downcast_ref::<RealHomeRefused>().unwrap_or_else(|| unreachable!("refused with something else: {refused}"))
}

/// A swapped home must be refused as `kind` at `STAGE` and must stop the shutdown marker, like a refusal of the boot.
fn assert_swap_refused(guard: &HomeGuard, progress: &BootProgress, kind: RefusalKind) {
    assert!(!progress.home_refused(), "premise: nothing had refused before the assertion");
    let Err(refused) = HomeAssert::assert(guard, STAGE) else { unreachable!("a swapped home passed the shared guard") };
    let refusal = refusal(&refused);
    assert_eq!((refusal.kind, refusal.stage), (kind, Some(STAGE)), "{refused}");
    assert!(progress.home_refused(), "a swap found at runtime must stop the shutdown marker");
}

#[tokio::test]
async fn an_unswapped_home_passes_the_shared_guard_as_a_concrete_type_and_as_the_trait_the_gateway_holds() {
    let Some(scene) = scene("hg-pass") else { return };
    let progress = BootProgress::default();
    let prepared = booted(&scene, &progress).await;
    assert!(prepared.home_guard.assert(STAGE).is_ok());
    let held: Arc<dyn HomeAssert> = Arc::new(prepared.home_guard.clone());
    assert!(held.assert(STAGE).is_ok());
    assert!(!progress.home_refused());
    prepared.store.close().await;
}

async fn swapped_after_boot(name: &str, to_protected: bool) {
    let Some(scene) = scene(name) else { return };
    let (to, kind) = if to_protected {
        (scene.scratch.0.join("real"), RefusalKind::RealHome)
    } else {
        (scene.scratch.0.join("t2"), RefusalKind::HomeMoved)
    };
    let progress = BootProgress::default();
    let prepared = booted(&scene, &progress).await;
    assert!(swap_now(&scene, &to), "the link does not reach the other home: this test proved nothing");
    assert_swap_refused(&prepared.home_guard, &progress, kind);
    prepared.store.close().await;
}

#[tokio::test]
async fn a_swap_to_another_plain_home_after_the_boot_refuses_the_shared_guard() {
    swapped_after_boot("hg-plain", false).await;
}

#[tokio::test]
async fn a_swap_to_the_protected_home_after_the_boot_refuses_the_shared_guard() {
    swapped_after_boot("hg-protected", true).await;
}

/// The held lock file is moved into another plain home and the path retargeted there: the real-home predicate and the lock compare both pass, so only the
/// pin the boot took refuses. A pin taken NOW would be the other home's and pass (mutant m8190).
#[tokio::test]
async fn a_held_lock_moved_along_with_a_retargeted_home_refuses_the_shared_guard_by_the_boots_pin() {
    let Some(scene) = scene("hg-carry") else { return };
    let lock = crate::boot::tests::LOCK;
    let progress = BootProgress::default();
    let prepared = booted(&scene, &progress).await;
    let moved = std::fs::rename(scene.claimed.join(lock), scene.t2_home.join(lock)).is_ok();
    assert!(
        moved && swap_now(&scene, &scene.scratch.0.join("t2")),
        "the lock was not moved or the link does not reach it: this test proved nothing"
    );
    assert!(real_home::check(&scene.env).is_ok(), "premise: the real-home predicate passes, so it is not what refuses");
    assert_swap_refused(&prepared.home_guard, &progress, RefusalKind::HomeMoved);
    prepared.store.close().await;
}

/// A store opened while the home path led to the other home and checked after it led home again: the guard's path assertion passes, so only its
/// opened-file compare refuses (mutant m8192 drops it).
async fn opened_through_the_guard(shape: Shape, name: &str, swap: bool) {
    let Some(scene) = shape.scene(name) else { return };
    let progress = BootProgress::default();
    let lock = HomeLock::acquire(&scene.env.home).await.unwrap_or_else(|e| unreachable!("{e}"));
    let refused_progress = progress.clone();
    let pin = real_home::claim_and_pin(&scene.env, &lock, Arc::new(move || refused_progress.mark_home_refused()))
        .unwrap_or_else(|e| unreachable!("{e}"));
    let clearance = progress.mark_home_cleared(pin);
    let guard = HomeGuard::new(&scene.env, &progress);
    let (swap_after, (back_before, fallback_before)) = STORE_STAGES;
    let (hook, aba) = away_and_back(&scene.x, shape.moves(&scene), swap_after, (back_before, fallback_before));
    let hook = Arc::new(hook);
    let (open_hook, check_hook) = (hook.clone(), hook);
    let at_open: Arc<BootGuard> = Arc::new(move |stage| {
        if swap {
            open_hook(Moment::After, stage);
        }
        Ok(())
    });
    let opened: Arc<loom_store::OpenedCheck> = Arc::new(move |stage, db| {
        if swap {
            check_hook(Moment::Before, stage);
        }
        HomeAssert::assert_opened(&guard, stage, db)
    });
    let booted = Store::boot_locked_guarded(lock, at_open, Arc::new(|| true), opened).await;
    if swap {
        assert!(
            aba.away.load(Ordering::SeqCst) && aba.back.load(Ordering::SeqCst),
            "the home path did not go away and back: this test proved nothing"
        );
        let Err(StoreError::Refused(refused)) = booted else { unreachable!("a handle opened in the other home passed the shared guard") };
        let refusal = refusal(&refused);
        assert_eq!((refusal.kind, refusal.stage), (RefusalKind::HomeMoved, Some(back_before)), "{refused}");
        assert!(progress.home_refused());
    } else {
        let store = booted.unwrap_or_else(|e| unreachable!("a plain home was refused by the shared guard: {e}"));
        assert!(!progress.home_refused());
        store.close().await;
    }
    drop(clearance);
}

#[tokio::test]
async fn a_store_opened_in_a_plain_home_passes_the_shared_guards_opened_check() {
    opened_through_the_guard(Shape::Link, "hg-opened-ok", false).await;
}

#[tokio::test]
async fn a_store_opened_in_another_home_while_the_link_was_away_is_refused_by_the_shared_guards_opened_check() {
    opened_through_the_guard(Shape::Link, "hg-opened-link", true).await;
}

#[cfg(unix)]
#[tokio::test]
async fn a_store_opened_while_the_directories_were_renamed_is_refused_by_the_shared_guards_opened_check() {
    opened_through_the_guard(Shape::Rename, "hg-opened-rename", true).await;
}

/// The store's close released the pin: a runtime write after it is refused as `PinReleased` and must not pass (mutants m8191, m8194). It must not mark the
/// home refused either (mutant m8193): defensive, since nothing reads the flag after the close today (the stop marker is written before it and
/// `marker_verdict` refuses on the empty slot), but `home_refused` keeps meaning "a real swap was seen".
#[tokio::test]
async fn a_write_after_the_store_closed_is_refused_as_a_released_pin_and_does_not_mark_the_home_refused() {
    let Some(scene) = scene("hg-closed") else { return };
    let progress = BootProgress::default();
    let prepared = booted(&scene, &progress).await;
    let guard = prepared.home_guard.clone();
    assert!(guard.assert(STAGE).is_ok(), "the control: the same guard passes while the store is open");
    prepared.store.close().await;
    let Err(refused) = HomeAssert::assert(&guard, STAGE) else { unreachable!("the guard passed after the store closed") };
    let refusal = refusal(&refused);
    assert_eq!((refusal.kind, refusal.stage), (RefusalKind::PinReleased, Some(STAGE)), "{refused}");
    assert!(!progress.home_refused(), "a write after the close marked the home refused");
}

/// The same for a handle checked after the close (`assert_opened` shares the empty-slot arm with `assert`): a database opened in the claimed home, as a
/// pass would accept it while the pin was held, is refused as released and does not mark the home refused.
#[tokio::test]
async fn an_opened_handle_checked_after_the_store_closed_is_refused_as_a_released_pin_and_does_not_mark_the_home_refused() {
    let Some(scene) = scene("hg-closed-opened") else { return };
    let progress = BootProgress::default();
    let prepared = booted(&scene, &progress).await;
    let guard = prepared.home_guard.clone();
    let db = loom_sqlite_handle::TestDb::open(&scene.claimed.join("loom.db")).unwrap_or_else(|e| unreachable!("{e}"));
    assert!(guard.assert_opened(STAGE, &db.opened()).is_ok(), "the control: the same handle passes while the store is open");
    drop(db);
    prepared.store.close().await;
    let db = loom_sqlite_handle::TestDb::open(&scene.claimed.join("loom.db")).unwrap_or_else(|e| unreachable!("{e}"));
    let Err(refused) = guard.assert_opened(STAGE, &db.opened()) else { unreachable!("a handle passed the guard after the store closed") };
    let refusal = refusal(&refused);
    assert_eq!((refusal.kind, refusal.stage), (RefusalKind::PinReleased, Some(STAGE)), "{refused}");
    assert!(!progress.home_refused(), "a handle checked after the close marked the home refused");
}
