//! A downstream crate must be able to name every type the public question API takes: the cancel's `CancelledBy` and an answer's `AnsweredVia`.

#![allow(clippy::disallowed_methods, reason = "a test inspects and removes its own temp home synchronously")]

use std::path::PathBuf;

use loom_store::{Answer, AnsweredVia, CancelledBy, Store, Transition};

struct TempHome(PathBuf);

impl Drop for TempHome {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).unwrap_or_default();
    }
}

#[tokio::test]
async fn the_cancel_and_answer_argument_types_are_nameable_outside_the_crate() -> Result<(), Box<dyn std::error::Error>> {
    let dir = std::path::Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("api-names-{}", std::process::id()));
    std::fs::remove_dir_all(&dir).unwrap_or_default();
    std::fs::create_dir_all(&dir)?;
    let home = TempHome(dir);
    let store = Store::boot(&home.0).await?;
    for by in [CancelledBy::Agent, CancelledBy::Human] {
        assert_eq!(store.question_cancel("absent".into(), None, by).await?, Transition::Missing);
    }
    let answer = Answer { answered_via: Some(AnsweredVia::Human), ..Answer::default() };
    assert!(store.question_answer("absent".into(), answer).await?.is_none());
    store.close().await;
    Ok(())
}
