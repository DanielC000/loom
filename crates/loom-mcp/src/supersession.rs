//! What a manager that a recycle is retiring is told when a fleet tool refuses it. TS: `retiredCallerMessage` and `unresolvedSettleEscalationHint`
//! (orchestration/crash-orphaned-workers.ts:249, :197; decision 92c20eb9).

use loom_store::{Store, StoreError};

/// What a predecessor stuck past its settle timeout can do about a successor that never confirmed SessionStart (decision 92c20eb9: only a human
/// hard-stop of that successor is safe, never an automatic reclaim).
pub(crate) fn unresolved_settle_escalation_hint(successor_id: &str) -> String {
    format!(
        "your successor {successor_id} has not confirmed reaching SessionStart since the settle timeout — call question_ask to ask a human to hard-stop it (POST /api/sessions/{successor_id}/stop with body {{\"mode\":\"hard\"}}, or the Sessions UI's stop action), which will trigger the existing automatic fleet-reclaim back onto you. Say in your ask that the human should do this ONLY IF your successor still shows not-ready by the time they act — if it has since become ready, stopping it would be wrong"
    )
}

/// The refusal text of a manager that has a recycle successor: who owns the fleet now, and the escalation hint when the successor is unresolved.
pub(crate) async fn retired_caller_message(store: &Store, manager_id: &str) -> Result<String, StoreError> {
    let successor = store.session_successor(manager_id.to_owned()).await?;
    let base = format!(
        "you are being retired (recycled); your successor {} owns the fleet",
        successor.as_ref().map_or("(unknown)", |s| s.id.as_str())
    );
    Ok(match store.session_unresolved_settle_successor(manager_id.to_owned()).await? {
        Some(unresolved) => format!("{base}. {}.", unresolved_settle_escalation_hint(&unresolved.id)),
        None => base,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_hint_names_the_successor_in_its_two_places_and_ends_without_a_full_stop() {
        let hint = unresolved_settle_escalation_hint("abc");
        assert_eq!(hint.matches("abc").count(), 2);
        assert!(hint.contains(r#"with body {"mode":"hard"}"#));
        assert!(hint.ends_with("stopping it would be wrong"));
    }
}
