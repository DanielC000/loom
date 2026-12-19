use std::time::Duration;

use super::*;

/// Waits until `n` actors hold or wait on `predecessor`; the bound only turns a missing waiter into a failed assertion.
pub(crate) async fn wait_for_actors(lineages: &Lineages, predecessor: &str, n: usize) {
    let reached = tokio::time::timeout(Duration::from_secs(10), async {
        while lineages.actors(predecessor) < n {
            tokio::task::yield_now().await;
        }
    })
    .await;
    assert!(reached.is_ok(), "expected {n} actors on the lineage of {predecessor}, found {}", lineages.actors(predecessor));
}

#[tokio::test]
async fn a_second_actor_of_one_lineage_waits_for_the_first() {
    let lineages = Lineages::default();
    let first = lineages.hold("p").await;
    let second = tokio::spawn({
        let lineages = lineages.clone();
        async move {
            let _held = lineages.hold("p").await;
        }
    });
    wait_for_actors(&lineages, "p", 2).await;
    assert!(!second.is_finished(), "the second actor must be waiting while the first holds the lineage");
    drop(first);
    second.await.unwrap();
    assert_eq!(lineages.actors("p"), 0, "a released lineage has no actor left");
}

#[tokio::test]
async fn another_lineage_is_never_blocked() {
    let lineages = Lineages::default();
    let _first = lineages.hold("p").await;
    let other = tokio::time::timeout(Duration::from_secs(10), lineages.hold("q")).await;
    assert!(other.is_ok(), "a different predecessor's lineage must be free while p is held");
}
