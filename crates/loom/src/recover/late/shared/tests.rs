use super::*;

fn fleet(kind: &str, detail: Value) -> OrchestrationEvent {
    OrchestrationEvent {
        id: "e".into(),
        ts: "2026-01-01T00:00:00.000Z".into(),
        manager_session_id: "pred".into(),
        worker_session_id: None,
        task_id: None,
        kind: kind.into(),
        detail: Some(detail),
    }
}

#[test]
fn only_a_peer_frame_is_labelled_as_inherited_and_the_original_text_follows_it_untouched() {
    let peer = "[loom:from-manager · project:x]\nbody";
    let labelled = carried_text(peer, "deadbeef0123");
    assert!(labelled.starts_with("[loom:inherited-by-recycle · predecessor:deadbeef]\n"), "{labelled}");
    assert!(labelled.ends_with(&format!("Read it accordingly.\n\n{peer}")), "{labelled}");
    for plain in ["[loom:from-manager]\nbody", "[loom:from-manager · no newline after]", "plain text", "[loom:from-manager · a]b\n"] {
        assert_eq!(carried_text(plain, "deadbeef0123"), plain, "{plain:?} is not a peer frame");
    }
}

#[test]
fn a_possible_duplicate_tag_stays_first_when_a_peer_frame_is_labelled() {
    let tagged = "[loom:possible-duplicate root:0a1b2c3d] [loom:from-manager · p]\nbody";
    let labelled = carried_text(tagged, "deadbeef0123");
    assert!(
        labelled.starts_with("[loom:possible-duplicate root:0a1b2c3d] [loom:inherited-by-recycle · predecessor:deadbeef]\n"),
        "{labelled}"
    );
    assert!(labelled.ends_with("[loom:from-manager · p]\nbody"));
}

#[test]
fn the_peer_frame_bracket_ends_at_the_first_closing_bracket() {
    assert!(is_peer_frame("[loom:from-manager · a]\nx"));
    assert!(!is_peer_frame("[loom:from-manager · a]b]\nx"), "a bracket not followed by a newline is not the frame's end");
}

#[test]
fn a_completion_is_found_only_by_its_kind_and_the_dead_successor_it_names() {
    let events = [fleet("recycle_fleet_recovered", json!({"deadSuccessorId": "f1"}))];
    assert!(completed(&events, "recycle_fleet_recovered", "f1"));
    assert!(!completed(&events, "recycle_fleet_recovered", "f2"));
    assert!(!completed(&events, "recycle_split_lineage_consolidated", "f1"));
}
