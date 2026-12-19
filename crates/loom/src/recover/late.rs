//! The late halves of the two recycle reconciles: they finish the lineages the early, DB-only phases (`settle`, `halted`) decided, now that sessions can be
//! resumed. TS: `finishReconcilingRecycleSettles` and `finishReconcilingHaltedRecycleSuccessors` (sessions/service.ts:18893, :19052), called at index.ts:1904
//! and :1920, BEFORE the crash recovery, because they fill the two sets it filters on.
//! @decision 08c81809 — the ORDER is load-bearing: the sets must be complete before the crash recovery reads them, so this runs as stage 1 of the same task.
//! See `docs/decisions/e004f55a-late-recycle-reconciles.md`.

mod halted;
mod settle;
pub(crate) mod shared;

use std::collections::HashSet;
use std::sync::Arc;

use loom_gateway::ControlFuture;
use loom_store::Store;
use tokio_util::sync::CancellationToken;

use super::{HaltedEarly, SettleEarly};
use crate::nudge::Nudges;
use crate::resume::{ResumeError, ResumeOpts, ResumeService};

/// Resuming one session, with or without the human's `allowSuperseded` override. This is not the fleet resumer: the late phases need BOTH modes, the plain
/// one keeping the refusal of a retired or recycled session.
pub trait LateResumer: Send + Sync {
    fn resume(&self, session_id: &str, allow_superseded: bool) -> ControlFuture<Result<(), ResumeError>>;
}

impl LateResumer for ResumeService {
    fn resume(&self, session_id: &str, allow_superseded: bool) -> ControlFuture<Result<(), ResumeError>> {
        let (service, id) = (self.clone(), session_id.to_owned());
        Box::pin(async move { service.resume(&id, ResumeOpts { allow_superseded, ..ResumeOpts::default() }).await.map(|_| ()) })
    }
}

/// What the early phases decided.
#[derive(Debug, Default)]
pub struct ReconcileEarly {
    pub settle: SettleEarly,
    pub halted: HaltedEarly,
}

impl ReconcileEarly {
    pub fn is_empty(&self) -> bool {
        let (s, h) = (&self.settle, &self.halted);
        s.recovered.is_empty()
            && s.deferred.is_empty()
            && s.stranded.is_empty()
            && h.recovered.is_empty()
            && h.pending_resolution.is_empty()
            && h.consolidated.is_empty()
    }
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct SettleReport {
    pub recovered: Vec<String>,
    pub stranded: Vec<String>,
    pub confirmed_live: Vec<String>,
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct HaltedReport {
    pub recovered: Vec<String>,
    pub consolidated: Vec<String>,
    /// Successors whose open alert is left open: the ready observer is not ported (see the decision record).
    pub pending_resolution: Vec<String>,
}

/// The two sets the crash recovery filters on, and what each phase did. `retired` holds successor ids, written before the first step that changes the lineage (for the deferred
/// settle branch that is right after the predecessor resumed, since a successor that stays the owner is never retired), so the exclusion holds even when
/// the phase throws partway; `consolidated` holds predecessor ids.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Finished {
    pub retired: HashSet<String>,
    pub consolidated: HashSet<String>,
    pub settle: SettleReport,
    pub halted: HaltedReport,
}

/// The first stage of the recovery task: finishes the early phases' lineages and answers the sets stage 2 needs.
pub trait FinishReconciles: Send + Sync {
    /// `cancel` ends it between rows; a row it did not reach keeps its marker for the next boot.
    fn finish(&self, early: ReconcileEarly, cancel: CancellationToken) -> ControlFuture<Finished>;
}

pub(super) struct Cx<'a, R, N> {
    pub store: &'a Store,
    pub resumer: &'a R,
    pub sink: &'a N,
    pub cancel: &'a CancellationToken,
}

pub struct LateReconcile<R, N> {
    store: Store,
    resumer: Arc<R>,
    sink: Arc<N>,
}

impl<R, N> LateReconcile<R, N> {
    pub fn new(store: Store, resumer: Arc<R>, sink: Arc<N>) -> Self {
        Self { store, resumer, sink }
    }
}

impl<R: LateResumer + 'static, N: Nudges + 'static> FinishReconciles for LateReconcile<R, N> {
    fn finish(&self, early: ReconcileEarly, cancel: CancellationToken) -> ControlFuture<Finished> {
        let (store, resumer, sink) = (self.store.clone(), Arc::clone(&self.resumer), Arc::clone(&self.sink));
        Box::pin(async move {
            let cx = Cx { store: &store, resumer: &*resumer, sink: &*sink, cancel: &cancel };
            let mut finished = Finished::default();
            settle::finish(&cx, early.settle, &mut finished).await;
            halted::finish(&cx, early.halted, &mut finished).await;
            finished
        })
    }
}
