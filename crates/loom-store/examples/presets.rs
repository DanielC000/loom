//! Runs a list of preset and suggestion operations (JSON on stdin) against a `Store` booted over the home named on the
//! command line, and prints one result per operation as a JSON array, in the shape the TS reference's `Db` returns.
//! `judge/tools/store-presets-compare.mjs` drives it next to the TS `Db`.
//!
//! An operation names an earlier one by index (`of`) when it needs that operation's id; an unknown id is `"missing"`.

use std::error::Error;
use std::io::Read;
use std::path::PathBuf;

use loom_store::{Adopt, Dismiss, PresetPatch, Store, Suggested};
use serde_json::{json, Value};

fn text(op: &Value, key: &str) -> String {
    op.get(key).and_then(Value::as_str).unwrap_or_default().to_owned()
}

/// The id an operation refers to: the id in an earlier result (a preset, or the suggestion a fresh suggest stored).
fn target(op: &Value, results: &[Value]) -> String {
    let earlier = op.get("of").and_then(Value::as_u64).and_then(|i| results.get(usize::try_from(i).ok()?));
    let id = earlier.and_then(|r| r.get("id").or_else(|| r.get("suggestion").and_then(|s| s.get("id")))).and_then(Value::as_str);
    id.unwrap_or("missing").to_owned()
}

fn not_pending(id: &str, status: &loom_contract::enums::SuggestionStatus) -> Value {
    json!({ "error": format!("suggestion {id} is already {}", status.as_str()) })
}

async fn run_op(store: &Store, op: &Value, results: &[Value]) -> Result<Value, Box<dyn Error>> {
    let id = target(op, results);
    Ok(match text(op, "op").as_str() {
        "create" => serde_json::to_value(store.preset_create(text(op, "label"), text(op, "prompt")).await?)?,
        "list" => serde_json::to_value(store.preset_list().await?)?,
        "get" => serde_json::to_value(store.preset_get(id).await?)?,
        "update" => {
            let patch = PresetPatch {
                label: op.get("label").and_then(Value::as_str).map(str::to_owned),
                prompt: op.get("prompt").and_then(Value::as_str).map(str::to_owned),
                position: op.get("position").and_then(Value::as_f64),
            };
            store.preset_update(id, patch).await?;
            Value::Null
        }
        "delete" => {
            store.preset_delete(id).await?;
            Value::Null
        }
        "suggest" => {
            let rationale = op.get("rationale").and_then(Value::as_str).map(str::to_owned);
            match store.suggestion_suggest(text(op, "label"), text(op, "prompt"), rationale).await? {
                Suggested::Fresh(s) => json!({ "deduped": false, "suggestion": s }),
                Suggested::Deduped { reason } => json!({ "deduped": true, "reason": reason }),
            }
        }
        "suggestions" => serde_json::to_value(store.suggestion_list().await?)?,
        "suggestion" => serde_json::to_value(store.suggestion_get(id).await?)?,
        "adopt" => match store.suggestion_adopt(id.clone()).await? {
            Adopt::Adopted(p) => serde_json::to_value(p)?,
            Adopt::NotFound => Value::Null,
            Adopt::NotPending(status) => not_pending(&id, &status),
        },
        "dismiss" => match store.suggestion_dismiss(id.clone()).await? {
            Dismiss::Done => Value::Bool(true),
            Dismiss::NotFound => Value::Bool(false),
            Dismiss::NotPending(status) => not_pending(&id, &status),
        },
        other => json!({ "error": format!("unknown op {other}") }),
    })
}

async fn run(home: PathBuf, ops: Vec<Value>) -> Result<Vec<Value>, Box<dyn Error>> {
    let store = Store::boot(&home).await?;
    let mut results: Vec<Value> = Vec::new();
    for op in &ops {
        let result = run_op(&store, op, &results).await?;
        results.push(result);
    }
    Ok(results)
}

fn main() -> Result<(), Box<dyn Error>> {
    let home = PathBuf::from(std::env::args().nth(1).ok_or("usage: presets <home> < ops.json")?);
    let mut input = String::new();
    std::io::stdin().read_to_string(&mut input)?;
    let ops: Vec<Value> = serde_json::from_str(&input)?;
    let results = tokio::runtime::Builder::new_current_thread().enable_all().build()?.block_on(run(home, ops))?;
    println!("{}", serde_json::to_string(&results)?);
    Ok(())
}
