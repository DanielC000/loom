use std::sync::Mutex;

use loom_contract::enums::SessionRole;
use serde_json::json;

use super::*;

/// A recycler that records what it was asked and answers from a script.
struct Recorder {
    asked: Mutex<Vec<(String, String)>>,
    answer: Result<RecycledManager, RecycleRefusal>,
}

impl Recorder {
    fn ok() -> Self {
        Self {
            asked: Mutex::default(),
            answer: Ok(RecycledManager { new_manager_session_id: "new-1".to_owned(), gen: 3, halted_steps: None }),
        }
    }

    fn halted(steps: &[&str]) -> Self {
        let halted_steps = Some(steps.iter().map(|s| (*s).to_owned()).collect());
        Self { asked: Mutex::default(), answer: Ok(RecycledManager { new_manager_session_id: "new-1".to_owned(), gen: 3, halted_steps }) }
    }

    fn refusing(message: &str, barred: bool) -> Self {
        Self { asked: Mutex::default(), answer: Err(RecycleRefusal { message: message.to_owned(), barred }) }
    }

    fn asked(&self) -> Vec<(String, String)> {
        self.asked.lock().unwrap().clone()
    }
}

impl ManagerRecycler for Recorder {
    fn recycle_manager(&self, manager_session_id: String, handoff: String) -> RecycleFuture {
        self.asked.lock().unwrap().push((manager_session_id, handoff));
        let answer = self.answer.clone();
        Box::pin(async move { answer })
    }

    fn reattempt_manager(&self, _: String, _: String) -> ReattemptFuture {
        Box::pin(async { Err(RecycleRefusal { message: "not asked".to_owned(), barred: false }) })
    }
}

fn manager() -> McpCaller {
    McpCaller::checked("mgr-1", "p", Some(SessionRole::Manager))
}

async fn call(recycler: &Recorder, raw: Value) -> Result<ToolOutput, McpError> {
    recycle_me(recycler, &manager(), raw.as_object().cloned()).await
}

fn text(out: ToolOutput) -> Value {
    match out {
        ToolOutput::Text(t) => serde_json::from_str(&t).unwrap(),
        ToolOutput::Error(t) => panic!("a tool error: {t}"),
    }
}

#[tokio::test]
async fn the_caller_is_the_session_recycled_and_the_answer_names_the_successor() {
    let recycler = Recorder::ok();
    let out = text(call(&recycler, json!({ "continuationPrompt": "go on" })).await.unwrap());
    assert_eq!(out, json!({ "newManagerSessionId": "new-1", "gen": 3 }));
    assert_eq!(recycler.asked(), [("mgr-1".to_owned(), "go on".to_owned())]);
}

#[tokio::test]
async fn a_halted_recycle_answers_with_the_successor_halted_and_the_failed_steps() {
    let recycler = Recorder::halted(&["wakes", "pendingQueueCarry"]);
    let out = text(call(&recycler, json!({ "continuationPrompt": "go on" })).await.unwrap());
    assert_eq!(out, json!({ "newManagerSessionId": "new-1", "gen": 3, "halted": true, "failedSteps": ["wakes", "pendingQueueCarry"] }));
}

#[tokio::test]
async fn only_a_manager_may_recycle_and_nothing_is_asked_of_the_recycler_for_anyone_else() {
    let recycler = Recorder::ok();
    for role in [Some(SessionRole::Worker), Some(SessionRole::Platform), None] {
        let who = McpCaller::checked("s", "p", role.clone());
        let raw = json!({ "continuationPrompt": "x" }).as_object().cloned();
        assert!(recycle_me(&recycler, &who, raw).await.is_err(), "{role:?}");
    }
    assert!(recycler.asked().is_empty());
}

#[tokio::test]
async fn the_alias_is_taken_when_the_canonical_name_is_absent_and_the_canonical_wins_when_both_are_given() {
    let recycler = Recorder::ok();
    call(&recycler, json!({ "handoffSummary": "from alias" })).await.unwrap();
    call(&recycler, json!({ "continuationPrompt": "canonical", "handoffSummary": "alias" })).await.unwrap();
    let handoffs: Vec<String> = recycler.asked().into_iter().map(|(_, h)| h).collect();
    assert_eq!(handoffs, ["from alias", "canonical"]);
}

#[tokio::test]
async fn no_handoff_and_an_empty_one_are_refused_before_the_recycler_is_asked() {
    let recycler = Recorder::ok();
    let required = json!({ "error": "continuationPrompt (or handoffSummary) is required" });
    assert_eq!(text(call(&recycler, json!({})).await.unwrap()), required);
    assert_eq!(text(call(&recycler, json!({ "continuationPrompt": "" })).await.unwrap()), required);
    assert_eq!(
        text(call(&recycler, json!({ "continuationPrompt": "", "handoffSummary": "alias" })).await.unwrap()),
        required,
        "an empty canonical wins"
    );
    assert!(recycler.asked().is_empty());
}

#[tokio::test]
async fn json_null_on_either_optional_field_and_an_unknown_key_are_refused() {
    let recycler = Recorder::ok();
    for bad in [
        json!({ "continuationPrompt": null }),
        json!({ "handoffSummary": null }),
        json!({ "continuationPrompt": "x", "handoffSummary": null }),
        json!({ "other": 1 }),
    ] {
        assert!(call(&recycler, bad.clone()).await.is_err(), "{bad}");
    }
    assert!(recycler.asked().is_empty());
}

#[tokio::test]
async fn a_refusal_is_the_error_text_and_a_barred_project_gets_the_actionable_wording() {
    let plain = Recorder::refusing("this manager has already been recycled — its successor is live", false);
    assert_eq!(
        text(call(&plain, json!({ "continuationPrompt": "x" })).await.unwrap()),
        json!({ "error": "this manager has already been recycled — its successor is live" })
    );
    let barred = Recorder::refusing("refusing to start a manager session: X", true);
    let answer = text(call(&barred, json!({ "continuationPrompt": "x" })).await.unwrap());
    let expected = "refusing to start a manager session: X — this project is barred for manager sessions (a reserved/system project, or its repoPath is the workspace home or an ancestor of it); recycling will keep being refused until a human rebinds the project's repoPath or un-reserves it. You are NOT closed and remain fully live. If your live workers can be safely stopped/handed off, consider end_me once that's done; otherwise escalate this to the human/Platform Lead.";
    assert_eq!(answer, json!({ "error": expected }));
    let error = answer["error"].as_str().unwrap();
    assert!(error.contains("You are NOT closed and remain fully live."), "{error}");
}
