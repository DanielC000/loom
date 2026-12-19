//! The durable `skill_permission_frontmatter_warning` event of a spawn's skill scan, with its dedupe baselines. TS:
//! `handleSkillPermissionFrontmatterWarning` (service.ts:14829-14905), decisions 015fdb23 and 22813c50. The event's detail and the two `app_meta` keys
//! carry the reference's shapes (an errno that is text or null, an `mtimeMs` that is a float), so a baseline survives a restart onto this port, with
//! two exceptions that cannot match: a Node error CODE (`"EACCES"`) has no portable name here, so an incomplete entry's errno is the OS error number;
//! and the sort of names is by code point, where the reference sorts by locale.

use loom_contract::enums::SessionRole;
use loom_contract::number::js_number_text;
use loom_skills::inject::comparison_key;
use loom_store::{EventInput, Store, StoreError};
use serde_json::{json, Value};

use crate::spawn::skill_scan::{IncompleteEntry, ScanResult, Truncation, SCOPE};

const EVENT_KIND: &str = "skill_permission_frontmatter_warning";

/// The session the warning is about, as the caller read it.
pub struct WarnedSession<'a> {
    pub id: &'a str,
    pub parent_session_id: Option<&'a str>,
    pub task_id: Option<&'a str>,
    pub cwd: &'a str,
    pub role: Option<&'a SessionRole>,
}

fn quoted(text: &str) -> String {
    Value::String(text.to_owned()).to_string()
}

fn optional_text(text: Option<&str>) -> String {
    text.map_or_else(|| "null".to_owned(), quoted)
}

/// `JSON.stringify` of the incomplete entries, sorted by name then errno (a missing one first, as `?? ""` puts it).
fn incomplete_key(entries: &[IncompleteEntry]) -> String {
    let mut sorted: Vec<&IncompleteEntry> = entries.iter().collect();
    sorted.sort_by(|a, b| {
        (a.name.as_deref().unwrap_or(""), a.errno.as_deref().unwrap_or(""))
            .cmp(&(b.name.as_deref().unwrap_or(""), b.errno.as_deref().unwrap_or("")))
    });
    let items: Vec<String> = sorted
        .iter()
        .map(|entry| format!(r#"{{"name":{},"errno":{}}}"#, optional_text(entry.name.as_deref()), optional_text(entry.errno.as_deref())))
        .collect();
    format!("[{}]", items.join(","))
}

/// `JSON.stringify` of the findings and truncations the baseline compares: the findings by name and content hash, the truncations by cap with their
/// skipped count, size and `mtimeMs`, so a file that keeps changing past the cap keeps alerting.
fn findings_key(scan: &ScanResult) -> String {
    let mut findings: Vec<(&str, &str)> = scan.findings.iter().map(|f| (f.name.as_str(), f.content_hash.as_str())).collect();
    findings.sort_by_key(|(name, _)| *name);
    let findings: Vec<String> =
        findings.iter().map(|(name, hash)| format!(r#"{{"name":{},"hash":{}}}"#, quoted(name), quoted(hash))).collect();
    let mut truncated: Vec<(&'static str, String)> = scan
        .truncated
        .iter()
        .map(|truncation| match truncation {
            Truncation::Entries { names, skipped } => {
                let mut names = names.clone();
                names.sort();
                let names: Vec<String> = names.iter().map(|name| quoted(name)).collect();
                (
                    "entries",
                    format!(r#"{{"cap":"entries","names":[{}],"skippedCount":{skipped},"size":null,"mtimeMs":null}}"#, names.join(",")),
                )
            }
            Truncation::ReadBytes { name, size, mtime_ms } => (
                "readBytes",
                format!(
                    r#"{{"cap":"readBytes","names":[{}],"skippedCount":null,"size":{size},"mtimeMs":{}}}"#,
                    quoted(name),
                    mtime_ms.map_or_else(|| "null".to_owned(), js_number_text)
                ),
            ),
        })
        .collect();
    truncated.sort_by_key(|(cap, _)| *cap);
    let truncated: Vec<String> = truncated.into_iter().map(|(_, entry)| entry).collect();
    format!(r#"{{"findings":[{}],"truncated":[{}]}}"#, findings.join(","), truncated.join(","))
}

fn truncated_detail(truncation: &Truncation) -> Value {
    match truncation {
        Truncation::Entries { names, skipped } => json!({ "cap": "entries", "names": names, "skippedCount": skipped }),
        Truncation::ReadBytes { name, size, mtime_ms } => {
            let mut detail = json!({ "cap": "readBytes", "names": [name], "size": size });
            if let Some(number) = mtime_ms.and_then(serde_json::Number::from_f64) {
                detail["mtimeMs"] = Value::Number(number);
            }
            detail
        }
    }
}

/// Files the warning for one scan, unless there is nothing to report. For an `assistant` (the one role whose warning reaches the owner) a repeat of
/// what it already reported is marked `isRepeat`, which suppresses the owner push, and a clean scan clears both baselines.
pub async fn file_skill_warning(store: &Store, session: &WarnedSession<'_>, scan: &ScanResult) -> Result<(), StoreError> {
    let has_something = !scan.findings.is_empty() || !scan.truncated.is_empty() || scan.incomplete();
    let assistant = session.role == Some(&SessionRole::Assistant);
    let mut is_repeat = false;
    if assistant && !session.cwd.is_empty() {
        let key = comparison_key(session.cwd);
        let (findings_meta, incomplete_meta) = (format!("skill-perm-warn-last:{key}"), format!("skill-perm-incomplete-last:{key}"));
        if !has_something {
            store.meta_delete(findings_meta).await?;
            store.meta_delete(incomplete_meta).await?;
            return Ok(());
        }
        if scan.incomplete() {
            let current = incomplete_key(&scan.incomplete_entries);
            let repeat = store.meta_get(incomplete_meta.clone()).await?.as_deref() == Some(current.as_str());
            if !repeat {
                store.meta_set(incomplete_meta, current).await?;
            }
            is_repeat = repeat && scan.findings.is_empty() && scan.truncated.is_empty();
        } else {
            store.meta_delete(incomplete_meta).await?;
            let current = findings_key(scan);
            is_repeat = store.meta_get(findings_meta.clone()).await?.as_deref() == Some(current.as_str());
            if !is_repeat {
                store.meta_set(findings_meta, current).await?;
            }
        }
    } else if !has_something {
        return Ok(());
    }
    let mut detail = json!({
        "role": session.role.and_then(|role| serde_json::to_value(role).ok()).unwrap_or(Value::Null),
        "scope": SCOPE,
        "findings": scan.findings.iter().map(|f| json!({ "name": f.name, "fields": f.fields })).collect::<Vec<_>>(),
    });
    if !scan.truncated.is_empty() {
        detail["truncated"] = Value::Array(scan.truncated.iter().map(truncated_detail).collect());
    }
    if scan.incomplete() {
        detail["incomplete"] = Value::Bool(true);
        detail["incompleteEntries"] =
            json!(scan.incomplete_entries.iter().map(|e| json!({ "name": e.name, "errno": e.errno })).collect::<Vec<_>>());
    }
    if assistant {
        detail["isRepeat"] = Value::Bool(is_repeat);
    }
    store
        .event_append(EventInput {
            manager_session_id: session.parent_session_id.unwrap_or(session.id).to_owned(),
            kind: EVENT_KIND.to_owned(),
            detail,
            worker_session_id: Some(session.id.to_owned()),
            task_id: session.task_id.map(str::to_owned),
        })
        .await?;
    Ok(())
}
