use super::*;

#[derive(Default)]
struct Recorder(Vec<Stage>);

impl Stopper for Recorder {
    async fn stop(&mut self, stage: Stage) {
        // A stage that yields before it ends is still ended before the next one starts.
        tokio::task::yield_now().await;
        self.0.push(stage);
    }
}

#[tokio::test]
async fn the_background_ends_tickers_then_recovery_then_watchers_then_nudges_then_recycler() {
    let mut recorder = Recorder::default();
    stop_in_order(&mut recorder).await;
    assert_eq!(recorder.0, [Stage::Tickers, Stage::Recovery, Stage::Watcher, Stage::RateLimit, Stage::Nudges, Stage::Recycler]);
}
