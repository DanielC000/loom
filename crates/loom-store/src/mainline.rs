//! The mainline watermark, the per-branch trust record and the landed ledgers.
//!
//! TS: `Db.resetMainlineWatermark` to `lastHumanResetTs` (db.ts 4705 to 5039) and the key helpers in
//! `git/mainline-watch.ts` (22 to 107). What this module owns is the durable state only. Deciding whether a move of the
//! mainline is trusted (`advanceMainlineWatermark`, the freeze alert, `verifyLandedAsOwnCommit`) is the caller's, and
//! reads and writes this state through the methods here.
//!
//! The rules that make this state trustworthy, and the reason each write below is one transaction:
//! - A trust record is written only by a landing, a manager checkout or a human reset (decision 2a6a292a); nothing here
//!   infers one from git.
//! - `mainline_landed_commits` is the trust walk's ledger and takes a row only from a real landing (aa7677fa).
//!   `batch_landed_worker_tips` is a separate table the walk never reads (e8d4fdc3), and is never merged into it.
//! - The gone-branch boundary is written once, in the transaction that inserts a scope's first row, and never moved
//!   (c13666c6). Ledger rows are never pruned.
//! - Every per-(project, repoKey) key family a purge removes is listed in [`PURGED_WITH_THE_WATERMARK`], so the reset, the
//!   repoint and the rebind cannot drift apart (c013e8a5).

use rusqlite::{named_params, Connection, OptionalExtension};
use serde_json::{json, Map, Value};

use crate::events::{append, NewEvent};
use crate::meta;
use crate::repo::{in_tx, query_all};
use crate::time::iso_now;
use crate::{Store, StoreError};

pub(crate) const WATERMARK_PREFIX: &str = "mainline-watermark:";
pub(crate) const BOOT_ALERT_PREFIX: &str = "mainline-boot-alerted:";
pub(crate) const DIVERT_EPISODE_PREFIX: &str = "mainline-divert-episode:";
pub(crate) const DEFER_STREAK_PREFIX: &str = "mainline-defer-streak:";
pub(crate) const FINALIZE_SKIP_PREFIX: &str = "watermark-finalize-skip:";
pub(crate) const BRANCH_TRUST_PREFIX: &str = "mainline-branch-trust:";
pub(crate) const GONE_BOUNDARY_PREFIX: &str = "gone-branch-ledger-boundary:";

/// The prefixes keyed `<prefix><projectId>:<repoKey>` that every watermark purge removes together.
const PURGED_WITH_THE_WATERMARK: [&str; 5] =
    [WATERMARK_PREFIX, BOOT_ALERT_PREFIX, DIVERT_EPISODE_PREFIX, DEFER_STREAK_PREFIX, FINALIZE_SKIP_PREFIX];

/// Every per-project meta prefix (`<prefix><projectId>:<repoKey>`) the project delete removes.
pub(crate) const KEY_FAMILIES: [&str; 7] = [
    WATERMARK_PREFIX,
    BOOT_ALERT_PREFIX,
    DIVERT_EPISODE_PREFIX,
    DEFER_STREAK_PREFIX,
    FINALIZE_SKIP_PREFIX,
    GONE_BOUNDARY_PREFIX,
    BRANCH_TRUST_PREFIX,
];

const LEDGER_WALK_CAP: usize = 50;
const RAW_EXCERPT_UTF16_UNITS: usize = 200;
const EVENT_KIND: &str = "mainline_moved_outside_loom";

pub(crate) fn scoped_key(prefix: &str, project_id: &str, repo_key: &str) -> String {
    format!("{prefix}{project_id}:{repo_key}")
}

fn branch_trust_key(project_id: &str, repo_key: &str, branch: &str) -> String {
    format!("{BRANCH_TRUST_PREFIX}{project_id}:{repo_key}:{branch}")
}

/// 40 to 64 lowercase hex characters: a SHA-1 or SHA-256 object id.
fn is_object_id(s: &str) -> bool {
    (40..=64).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Watermark {
    pub branch: String,
    pub sha: String,
}

impl Watermark {
    fn to_json(&self) -> Value {
        json!({"branch": self.branch, "sha": self.sha})
    }
}

/// `None` for anything that is not `{branch: string, sha: object id}`.
fn parse_watermark(raw: &str) -> Option<Watermark> {
    let v: Value = serde_json::from_str(raw).ok()?;
    let sha = v.get("sha")?.as_str().filter(|s| is_object_id(s))?;
    Some(Watermark { branch: v.get("branch")?.as_str()?.to_string(), sha: sha.to_string() })
}

/// What a purge found, for the event that records it.
pub(crate) struct Found {
    pub had_anything: bool,
    previous: Option<Watermark>,
    previous_raw: Option<String>,
    pub(crate) unread: Option<Value>,
}

fn truthy(v: &Value) -> bool {
    match v {
        Value::Null | Value::Bool(false) => false,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// An alert marker nobody has been nudged about yet: truthy and without a string `nudgedAt`.
fn unread_marker(raw: Option<&str>) -> Option<Value> {
    let marker: Value = serde_json::from_str(raw.filter(|s| !s.is_empty())?).ok()?;
    let nudged = marker.get("nudgedAt").is_some_and(Value::is_string);
    (truthy(&marker) && !nudged).then_some(marker)
}

/// Reads what a purge for this scope would discard, deleting nothing.
pub(crate) fn read_state(conn: &Connection, project_id: &str, repo_key: &str) -> Result<Found, StoreError> {
    let raw_watermark = meta::get(conn, &scoped_key(WATERMARK_PREFIX, project_id, repo_key))?;
    let raw_marker = meta::get(conn, &scoped_key(BOOT_ALERT_PREFIX, project_id, repo_key))?;
    let previous = raw_watermark.as_deref().and_then(parse_watermark);
    let previous_raw = raw_watermark.as_deref().filter(|_| previous.is_none()).map(excerpt);
    Ok(Found {
        had_anything: raw_watermark.is_some() || raw_marker.is_some(),
        previous,
        previous_raw,
        unread: unread_marker(raw_marker.as_deref()),
    })
}

/// The first 200 UTF-16 code units, as JavaScript's `slice(0, 200)` counts them.
fn excerpt(raw: &str) -> String {
    let units: Vec<u16> = raw.encode_utf16().take(RAW_EXCERPT_UTF16_UNITS).collect();
    String::from_utf16_lossy(&units)
}

pub(crate) fn delete_state(conn: &Connection, project_id: &str, repo_key: &str) -> Result<(), StoreError> {
    for prefix in PURGED_WITH_THE_WATERMARK {
        meta::delete(conn, &scoped_key(prefix, project_id, repo_key))?;
    }
    Ok(())
}

fn purge_state(conn: &Connection, project_id: &str, repo_key: &str) -> Result<Found, StoreError> {
    let found = read_state(conn, project_id, repo_key)?;
    delete_state(conn, project_id, repo_key)?;
    Ok(found)
}

/// Deletes the per-branch trust records of one scope. `LIKE` is escaped so a `_` or `%` in an id is literal.
pub(crate) fn delete_branch_trust(conn: &Connection, project_id: &str, repo_key: &str) -> Result<(), StoreError> {
    for (key, _) in meta::list_by_prefix(conn, &format!("{BRANCH_TRUST_PREFIX}{project_id}:{repo_key}:"))? {
        meta::delete(conn, &key)?;
    }
    Ok(())
}

/// `{branch, from, to, evidence, suspectShas}` of a discarded alert, each only when the marker had it.
pub(crate) fn discarded_alert(unread: &Value) -> Value {
    let mut out = Map::new();
    for field in ["branch", "from", "to", "evidence", "suspectShas"] {
        if let Some(v) = unread.get(field) {
            out.insert(field.into(), v.clone());
        }
    }
    Value::Object(out)
}

/// Adds the keys every reset event shares, in the order the TS event carries them.
fn with_discarded(detail: &mut Map<String, Value>, found: &Found) {
    if let Some(p) = &found.previous {
        detail.insert("previousWatermark".into(), p.to_json());
    }
    if let Some(raw) = &found.previous_raw {
        detail.insert("previousWatermarkRaw".into(), json!(raw));
    }
    if let Some(unread) = &found.unread {
        detail.insert("discardedAlert".into(), discarded_alert(unread));
    }
}

pub(crate) fn branch_trust(conn: &Connection, project_id: &str, repo_key: &str, branch: &str) -> Result<Option<String>, StoreError> {
    Ok(meta::get(conn, &branch_trust_key(project_id, repo_key, branch))?.filter(|sha| is_object_id(sha)))
}

pub(crate) fn set_branch_trust(conn: &Connection, project_id: &str, repo_key: &str, branch: &str, sha: &str) -> Result<(), StoreError> {
    meta::set(conn, &branch_trust_key(project_id, repo_key, branch), sha)
}

/// The human reset: discards the watermark and its alert state, optionally adopting `adopt` as the branch's trust.
/// False when there was nothing to reset and nothing to adopt.
pub(crate) fn reset(conn: &Connection, project_id: &str, repo_key: &str, adopt: Option<&Watermark>) -> Result<bool, StoreError> {
    in_tx(conn, |tx| {
        let found = purge_state(tx, project_id, repo_key)?;
        if let Some(a) = adopt {
            set_branch_trust(tx, project_id, repo_key, &a.branch, &a.sha)?;
        }
        if !found.had_anything && adopt.is_none() {
            return Ok(false);
        }
        let reason = if found.unread.is_some() {
            "mainline watermark reset by a human; an unread mainline alert was discarded by the reset"
        } else {
            "mainline watermark reset by a human"
        };
        let mut detail = Map::new();
        detail.insert("projectId".into(), json!(project_id));
        detail.insert("repoKey".into(), json!(repo_key));
        detail.insert("source".into(), json!("human-reset"));
        detail.insert("severity".into(), json!(if found.unread.is_some() { "high" } else { "low" }));
        detail.insert("reset".into(), json!(true));
        detail.insert("reason".into(), json!(reason));
        with_discarded(&mut detail, &found);
        if let Some(a) = adopt {
            detail.insert("adoptedTrust".into(), a.to_json());
        }
        append(tx, &NewEvent { manager_session_id: "", kind: EVENT_KIND, detail: Value::Object(detail), ..Default::default() })?;
        Ok(true)
    })
}

/// A manager checkout's success: the watermark and the branch trust are stamped to `to`, as one transaction with the
/// event that records the move.
pub(crate) fn repoint(
    conn: &Connection,
    project_id: &str,
    repo_key: &str,
    to: &Watermark,
    actor_session_id: &str,
) -> Result<(), StoreError> {
    in_tx(conn, |tx| {
        let found = purge_state(tx, project_id, repo_key)?;
        meta::set(tx, &scoped_key(WATERMARK_PREFIX, project_id, repo_key), &to.to_json().to_string())?;
        set_branch_trust(tx, project_id, repo_key, &to.branch, &to.sha)?;
        let mut detail = Map::new();
        detail.insert("projectId".into(), json!(project_id));
        detail.insert("repoKey".into(), json!(repo_key));
        detail.insert("source".into(), json!("manager-checkout"));
        detail.insert("severity".into(), json!("low"));
        detail.insert("reset".into(), json!(true));
        detail.insert(
            "reason".into(),
            json!(format!("mainline watermark re-pointed to \"{}\" by a manager-initiated project_checkout_branch", to.branch)),
        );
        detail.insert("newWatermark".into(), to.to_json());
        with_discarded(&mut detail, &found);
        append(
            tx,
            &NewEvent { manager_session_id: actor_session_id, kind: EVENT_KIND, detail: Value::Object(detail), ..Default::default() },
        )?;
        Ok(())
    })
}

/// Records a real landing on the trust ledger and, for a scope's first row, seeds the gone-branch boundary with that
/// row's base. Both or neither: a seed that fails takes the row with it.
pub(crate) fn record_landed_commit(conn: &Connection, row: &LandedCommit<'_>) -> Result<(), StoreError> {
    in_tx(conn, |tx| {
        let had_prior = tx
            .query_row(
                "SELECT 1 FROM mainline_landed_commits WHERE project_id = ? AND repo_key = ? LIMIT 1",
                [row.project_id, row.repo_key],
                |_| Ok(()),
            )
            .optional()?
            .is_some();
        tx.execute(
            "INSERT INTO mainline_landed_commits (project_id, repo_key, branch, tip, base, landed_at, worker_landed_tip, worker_branch)
             VALUES (@project, @repo, @branch, @tip, @base, @at, @worker_tip, @worker_branch)",
            named_params! {
                "@project": row.project_id, "@repo": row.repo_key, "@branch": row.branch, "@tip": row.tip, "@base": row.base,
                "@at": iso_now(), "@worker_tip": row.worker_landed_tip, "@worker_branch": row.worker_branch,
            },
        )?;
        let key = scoped_key(GONE_BOUNDARY_PREFIX, row.project_id, row.repo_key);
        if !had_prior && meta::get(tx, &key)?.is_none() {
            meta::set(tx, &key, row.base)?;
        }
        Ok(())
    })
}

pub(crate) struct LandedCommit<'a> {
    pub project_id: &'a str,
    pub repo_key: &'a str,
    pub branch: &'a str,
    pub tip: &'a str,
    pub base: &'a str,
    pub worker_landed_tip: Option<&'a str>,
    pub worker_branch: Option<&'a str>,
}

pub(crate) fn record_batch_landed_worker_tip(
    conn: &Connection,
    project_id: &str,
    repo_key: &str,
    worker_branch: &str,
    worker_landed_tip: &str,
    landed_sha: &str,
) -> Result<(), StoreError> {
    conn.execute(
        "INSERT INTO batch_landed_worker_tips (project_id, repo_key, worker_branch, worker_landed_tip, landed_sha, landed_at)
         VALUES (?, ?, ?, ?, ?, ?)",
        [project_id, repo_key, worker_branch, worker_landed_tip, landed_sha, &iso_now()],
    )?;
    Ok(())
}

/// The one value every row agrees on, or `None` for no rows or any disagreement (fail closed: nothing makes these
/// columns unique, so a conflict is not guessed at).
fn single_agreed(values: impl IntoIterator<Item = String>) -> Option<String> {
    let mut distinct: Vec<String> = Vec::new();
    for v in values {
        if !distinct.contains(&v) {
            distinct.push(v);
        }
    }
    (distinct.len() == 1).then(|| distinct.remove(0))
}

fn strings(conn: &Connection, sql: &str, params: &[&str]) -> Result<Vec<String>, StoreError> {
    query_all(conn, sql, rusqlite::params_from_iter(params), |r| r.get::<_, String>(0))
}

/// The worker tip stamped on the landing commit `tip` (decision 5958c149). Matched on the tip only, never on the
/// ledger's `branch` column, which holds the mainline branch.
pub(crate) fn verified_landed_tip(conn: &Connection, project_id: &str, repo_key: &str, tip: &str) -> Result<Option<String>, StoreError> {
    let values = strings(
        conn,
        "SELECT worker_landed_tip FROM mainline_landed_commits WHERE project_id = ? AND repo_key = ? AND tip = ? AND worker_landed_tip IS NOT NULL",
        &[project_id, repo_key, tip],
    )?;
    Ok(single_agreed(values))
}

/// The landing commit of a solo landing of `worker_branch` at `worker_tip` (e8d4fdc3: both together, never the tip alone).
pub(crate) fn landed_commit_by_worker_tip(
    conn: &Connection,
    project_id: &str,
    repo_key: &str,
    worker_branch: &str,
    worker_tip: &str,
) -> Result<Option<String>, StoreError> {
    let values = strings(
        conn,
        "SELECT tip FROM mainline_landed_commits WHERE project_id = ? AND repo_key = ? AND worker_branch = ? AND worker_landed_tip = ?",
        &[project_id, repo_key, worker_branch, worker_tip],
    )?;
    Ok(single_agreed(values))
}

pub(crate) fn batch_landed_worker_tip(
    conn: &Connection,
    project_id: &str,
    repo_key: &str,
    worker_branch: &str,
    worker_tip: &str,
) -> Result<Option<String>, StoreError> {
    let values = strings(
        conn,
        "SELECT landed_sha FROM batch_landed_worker_tips WHERE project_id = ? AND repo_key = ? AND worker_branch = ? AND worker_landed_tip = ?",
        &[project_id, repo_key, worker_branch, worker_tip],
    )?;
    Ok(single_agreed(values))
}

/// Both ledgers for one (branch, tip): they must agree, and a disagreement answers `None`.
pub(crate) fn landed_commit_for_worker_tip(
    conn: &Connection,
    project_id: &str,
    repo_key: &str,
    worker_branch: &str,
    worker_tip: &str,
) -> Result<Option<String>, StoreError> {
    let solo = landed_commit_by_worker_tip(conn, project_id, repo_key, worker_branch, worker_tip)?;
    let batch = batch_landed_worker_tip(conn, project_id, repo_key, worker_branch, worker_tip)?;
    Ok(match (solo, batch) {
        (Some(s), Some(b)) => (s == b).then_some(s),
        (s, b) => s.or(b),
    })
}

/// Whether either ledger has a landing for `worker_branch`, without needing its tip.
pub(crate) fn has_any_for_branch(conn: &Connection, project_id: &str, repo_key: &str, worker_branch: &str) -> Result<bool, StoreError> {
    let solo = conn
        .query_row(
            "SELECT 1 FROM mainline_landed_commits WHERE project_id = ? AND repo_key = ? AND worker_branch = ? AND worker_landed_tip IS NOT NULL LIMIT 1",
            [project_id, repo_key, worker_branch],
            |_| Ok(()),
        )
        .optional()?;
    if solo.is_some() {
        return Ok(true);
    }
    let batch = conn
        .query_row(
            "SELECT 1 FROM batch_landed_worker_tips WHERE project_id = ? AND repo_key = ? AND worker_branch = ? LIMIT 1",
            [project_id, repo_key, worker_branch],
            |_| Ok(()),
        )
        .optional()?;
    Ok(batch.is_some())
}

/// The most recent landing of `worker_branch` in either ledger, with no tip needed (it still answers once the branch
/// is gone). The solo ledger wins an exact `landed_at` tie.
pub(crate) fn landed_commit_by_worker_branch(
    conn: &Connection,
    project_id: &str,
    repo_key: &str,
    worker_branch: &str,
) -> Result<Option<String>, StoreError> {
    let latest = |sql: &str| -> Result<Option<(String, String)>, StoreError> {
        Ok(conn.query_row(sql, [project_id, repo_key, worker_branch], |r| Ok((r.get(0)?, r.get(1)?))).optional()?)
    };
    let solo = latest(
        "SELECT tip, landed_at FROM mainline_landed_commits WHERE project_id = ? AND repo_key = ? AND worker_branch = ? AND worker_landed_tip IS NOT NULL ORDER BY landed_at DESC, id DESC LIMIT 1",
    )?;
    let batch = latest(
        "SELECT landed_sha, landed_at FROM batch_landed_worker_tips WHERE project_id = ? AND repo_key = ? AND worker_branch = ? ORDER BY landed_at DESC, id DESC LIMIT 1",
    )?;
    Ok(match (solo, batch) {
        (Some((tip, at)), Some((batch_tip, batch_at))) => Some(if at >= batch_at { tip } else { batch_tip }),
        (Some((tip, _)), None) => Some(tip),
        (None, batch) => batch.map(|(tip, _)| tip),
    })
}

/// A pure ledger walk from `from_tip` back to `to_trust` along `base` links, never a git call. Fails closed past
/// [`LEDGER_WALK_CAP`] hops and on the first tip with no row, which is what a forged commit has.
pub(crate) fn ledger_reachable(
    conn: &Connection,
    project_id: &str,
    repo_key: &str,
    branch: &str,
    from_tip: &str,
    to_trust: &str,
) -> Result<bool, StoreError> {
    let mut current = from_tip.to_string();
    for _ in 0..=LEDGER_WALK_CAP {
        if current == to_trust {
            return Ok(true);
        }
        let base = conn
            .query_row(
                "SELECT base FROM mainline_landed_commits WHERE project_id = ? AND repo_key = ? AND branch = ? AND tip = ?",
                [project_id, repo_key, branch, &current],
                |r| r.get::<_, String>(0),
            )
            .optional()?;
        match base {
            Some(b) => current = b,
            None => return Ok(false),
        }
    }
    Ok(false)
}

/// The gone-branch boundary: the stored one, else the oldest row's base, written once and fixed from then on.
pub(crate) fn gone_boundary(conn: &Connection, project_id: &str, repo_key: &str) -> Result<Option<String>, StoreError> {
    in_tx(conn, |tx| {
        let key = scoped_key(GONE_BOUNDARY_PREFIX, project_id, repo_key);
        if let Some(stored) = meta::get(tx, &key)? {
            return Ok(Some(stored));
        }
        let oldest = tx
            .query_row(
                "SELECT base FROM mainline_landed_commits WHERE project_id = ? AND repo_key = ? ORDER BY id ASC LIMIT 1",
                [project_id, repo_key],
                |r| r.get::<_, String>(0),
            )
            .optional()?;
        if let Some(base) = &oldest {
            meta::set(tx, &key, base)?;
        }
        Ok(oldest)
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LedgerRow {
    pub base: String,
    pub tip: String,
}

/// The ledger rows, any branch, among `tips`. The caller bounds `tips`.
pub(crate) fn gone_rows_by_tips(
    conn: &Connection,
    project_id: &str,
    repo_key: &str,
    tips: &[String],
) -> Result<Vec<LedgerRow>, StoreError> {
    if tips.is_empty() {
        return Ok(Vec::new());
    }
    let marks = vec!["?"; tips.len()].join(",");
    let params = [project_id, repo_key].into_iter().chain(tips.iter().map(String::as_str));
    query_all(
        conn,
        &format!("SELECT base, tip FROM mainline_landed_commits WHERE project_id = ? AND repo_key = ? AND tip IN ({marks})"),
        rusqlite::params_from_iter(params),
        |r| Ok(LedgerRow { base: r.get(0)?, tip: r.get(1)? }),
    )
}

/// The highest ledger id of the scope, which only grows (AUTOINCREMENT), so a larger value always means a new landing.
pub(crate) fn gone_max_row_id(conn: &Connection, project_id: &str, repo_key: &str) -> Result<Option<i64>, StoreError> {
    Ok(conn.query_row(
        "SELECT MAX(id) FROM mainline_landed_commits WHERE project_id = ? AND repo_key = ?",
        [project_id, repo_key],
        |r| r.get::<_, Option<i64>>(0),
    )?)
}

/// Whether `repo_key` names a repo of the project (`primary` always does).
pub fn project_has_repo_key(project: &loom_contract::project::Project, repo_key: &str) -> bool {
    repo_key == "primary" || project.repos.iter().any(|r| r.get("key").and_then(Value::as_str) == Some(repo_key))
}

/// `mainline_moved_outside_loom` events of one scope and one `source`, newer than `since_ts`, matching `extra`
/// (JSON path, value) pairs. The source of every dedupe below.
fn event_exists(
    conn: &Connection,
    project_id: &str,
    repo_key: &str,
    source: &str,
    since_ts: Option<&str>,
    extra: &[(&str, &str)],
) -> Result<bool, StoreError> {
    let mut sql = String::from(
        "SELECT 1 FROM orchestration_events WHERE kind = 'mainline_moved_outside_loom'
           AND json_extract(detail_json,'$.projectId') = ? AND json_extract(detail_json,'$.repoKey') = ?
           AND json_extract(detail_json,'$.source') = ?",
    );
    let mut params: Vec<&str> = vec![project_id, repo_key, source];
    for (path, value) in extra {
        sql.push_str(&format!(" AND json_extract(detail_json,'$.{path}') = ?"));
        params.push(value);
    }
    sql.push_str(" AND ts >= ? LIMIT 1");
    params.push(since_ts.unwrap_or(""));
    Ok(conn.query_row(&sql, rusqlite::params_from_iter(params), |_| Ok(())).optional()?.is_some())
}

/// A manager-checkout precheck refusal already filed for this exact (branch, from, to) since `since_ts` (2a6a292a).
pub(crate) fn has_manager_checkout_refusal(
    conn: &Connection,
    project_id: &str,
    repo_key: &str,
    branch: &str,
    from: &str,
    to: &str,
    since_ts: Option<&str>,
) -> Result<bool, StoreError> {
    event_exists(conn, project_id, repo_key, "manager-checkout-precheck", since_ts, &[("branch", branch), ("from", from), ("to", to)])
}

/// A landing trust freeze already filed from `from`. Keyed on `from` alone, never `to`: each later landing mints a new
/// `to`, so an exact pair would re-alert on every landing (aa7677fa).
pub(crate) fn has_landing_trust_freeze(
    conn: &Connection,
    project_id: &str,
    repo_key: &str,
    branch: &str,
    from: &str,
    since_ts: Option<&str>,
) -> Result<bool, StoreError> {
    event_exists(conn, project_id, repo_key, "landing-trust-freeze", since_ts, &[("branch", branch), ("from", from)])
}

/// The divert dedupe (c013e8a5): the same (branch, from, to) blocked by the same occupant, in the live episode, whose
/// evidence names `branch-diverted`. Looks at the 10 newest candidates.
#[allow(clippy::too_many_arguments, reason = "the dedupe key is exactly these eight values")]
pub(crate) fn has_divert_event(
    conn: &Connection,
    project_id: &str,
    repo_key: &str,
    from: &str,
    to: &str,
    branch: &str,
    blocked_by_from: &str,
    blocked_by_to: &str,
    since_ts: Option<&str>,
) -> Result<bool, StoreError> {
    let rows = strings(
        conn,
        "SELECT detail_json FROM orchestration_events WHERE kind = 'mainline_moved_outside_loom'
           AND json_extract(detail_json,'$.projectId') = ? AND json_extract(detail_json,'$.repoKey') = ?
           AND json_extract(detail_json,'$.from') = ? AND json_extract(detail_json,'$.to') = ?
           AND json_extract(detail_json,'$.branch') = ?
           AND json_extract(detail_json,'$.blockedBy.from') = ? AND json_extract(detail_json,'$.blockedBy.to') = ?
           AND ts >= ?
         ORDER BY seq DESC LIMIT 10",
        &[project_id, repo_key, from, to, branch, blocked_by_from, blocked_by_to, since_ts.unwrap_or("")],
    )?;
    Ok(rows.iter().any(|json| {
        serde_json::from_str::<Value>(json)
            .ok()
            .and_then(|d| d.get("evidence").and_then(Value::as_array).map(|e| e.iter().any(|v| v == "branch-diverted")))
            .unwrap_or(false)
    }))
}

/// The `ts` of the last human reset of the scope.
pub(crate) fn last_human_reset_ts(conn: &Connection, project_id: &str, repo_key: &str) -> Result<Option<String>, StoreError> {
    Ok(conn
        .query_row(
            "SELECT ts FROM orchestration_events WHERE kind = 'mainline_moved_outside_loom'
               AND json_extract(detail_json,'$.projectId') = ? AND json_extract(detail_json,'$.repoKey') = ?
               AND json_extract(detail_json,'$.source') = 'human-reset'
             ORDER BY seq DESC LIMIT 1",
            [project_id, repo_key],
            |r| r.get::<_, String>(0),
        )
        .optional()?)
}

impl Store {
    pub async fn mainline_watermark_reset(
        &self,
        project_id: String,
        repo_key: String,
        adopt: Option<Watermark>,
    ) -> Result<bool, StoreError> {
        self.call(move |conn| reset(conn, &project_id, &repo_key, adopt.as_ref())).await
    }

    pub async fn mainline_watermark_repoint(
        &self,
        project_id: String,
        repo_key: String,
        to: Watermark,
        actor_session_id: String,
    ) -> Result<(), StoreError> {
        self.call(move |conn| repoint(conn, &project_id, &repo_key, &to, &actor_session_id)).await
    }

    pub async fn mainline_branch_trust(&self, project_id: String, repo_key: String, branch: String) -> Result<Option<String>, StoreError> {
        self.call(move |conn| branch_trust(conn, &project_id, &repo_key, &branch)).await
    }

    pub async fn mainline_set_branch_trust(
        &self,
        project_id: String,
        repo_key: String,
        branch: String,
        sha: String,
    ) -> Result<(), StoreError> {
        self.call(move |conn| set_branch_trust(conn, &project_id, &repo_key, &branch, &sha)).await
    }

    pub async fn mainline_record_landed_commit(&self, row: OwnedLandedCommit) -> Result<(), StoreError> {
        self.call(move |conn| {
            record_landed_commit(
                conn,
                &LandedCommit {
                    project_id: &row.project_id,
                    repo_key: &row.repo_key,
                    branch: &row.branch,
                    tip: &row.tip,
                    base: &row.base,
                    worker_landed_tip: row.worker_landed_tip.as_deref(),
                    worker_branch: row.worker_branch.as_deref(),
                },
            )
        })
        .await
    }

    pub async fn mainline_record_batch_landed_worker_tip(
        &self,
        project_id: String,
        repo_key: String,
        worker_branch: String,
        worker_landed_tip: String,
        landed_sha: String,
    ) -> Result<(), StoreError> {
        self.call(move |conn| record_batch_landed_worker_tip(conn, &project_id, &repo_key, &worker_branch, &worker_landed_tip, &landed_sha))
            .await
    }

    pub async fn mainline_verified_landed_tip(
        &self,
        project_id: String,
        repo_key: String,
        tip: String,
    ) -> Result<Option<String>, StoreError> {
        self.call(move |conn| verified_landed_tip(conn, &project_id, &repo_key, &tip)).await
    }

    pub async fn mainline_landed_commit_for_worker_tip(
        &self,
        project_id: String,
        repo_key: String,
        worker_branch: String,
        worker_tip: String,
    ) -> Result<Option<String>, StoreError> {
        self.call(move |conn| landed_commit_for_worker_tip(conn, &project_id, &repo_key, &worker_branch, &worker_tip)).await
    }

    pub async fn mainline_has_any_for_branch(
        &self,
        project_id: String,
        repo_key: String,
        worker_branch: String,
    ) -> Result<bool, StoreError> {
        self.call(move |conn| has_any_for_branch(conn, &project_id, &repo_key, &worker_branch)).await
    }

    pub async fn mainline_landed_commit_by_worker_branch(
        &self,
        project_id: String,
        repo_key: String,
        worker_branch: String,
    ) -> Result<Option<String>, StoreError> {
        self.call(move |conn| landed_commit_by_worker_branch(conn, &project_id, &repo_key, &worker_branch)).await
    }

    pub async fn mainline_ledger_reachable(
        &self,
        project_id: String,
        repo_key: String,
        branch: String,
        from_tip: String,
        to_trust: String,
    ) -> Result<bool, StoreError> {
        self.call(move |conn| ledger_reachable(conn, &project_id, &repo_key, &branch, &from_tip, &to_trust)).await
    }

    pub async fn mainline_gone_boundary(&self, project_id: String, repo_key: String) -> Result<Option<String>, StoreError> {
        self.call(move |conn| gone_boundary(conn, &project_id, &repo_key)).await
    }

    pub async fn mainline_gone_rows_by_tips(
        &self,
        project_id: String,
        repo_key: String,
        tips: Vec<String>,
    ) -> Result<Vec<LedgerRow>, StoreError> {
        self.call(move |conn| gone_rows_by_tips(conn, &project_id, &repo_key, &tips)).await
    }

    pub async fn mainline_gone_max_row_id(&self, project_id: String, repo_key: String) -> Result<Option<i64>, StoreError> {
        self.call(move |conn| gone_max_row_id(conn, &project_id, &repo_key)).await
    }

    pub async fn mainline_has_manager_checkout_refusal(
        &self,
        project_id: String,
        repo_key: String,
        branch: String,
        from: String,
        to: String,
        since_ts: Option<String>,
    ) -> Result<bool, StoreError> {
        self.call(move |conn| has_manager_checkout_refusal(conn, &project_id, &repo_key, &branch, &from, &to, since_ts.as_deref())).await
    }

    pub async fn mainline_has_landing_trust_freeze(
        &self,
        project_id: String,
        repo_key: String,
        branch: String,
        from: String,
        since_ts: Option<String>,
    ) -> Result<bool, StoreError> {
        self.call(move |conn| has_landing_trust_freeze(conn, &project_id, &repo_key, &branch, &from, since_ts.as_deref())).await
    }

    #[allow(clippy::too_many_arguments, reason = "the dedupe key is exactly these eight values")]
    pub async fn mainline_has_divert_event(
        &self,
        project_id: String,
        repo_key: String,
        from: String,
        to: String,
        branch: String,
        blocked_by_from: String,
        blocked_by_to: String,
        since_ts: Option<String>,
    ) -> Result<bool, StoreError> {
        self.call(move |conn| {
            has_divert_event(conn, &project_id, &repo_key, &from, &to, &branch, &blocked_by_from, &blocked_by_to, since_ts.as_deref())
        })
        .await
    }

    pub async fn mainline_last_human_reset_ts(&self, project_id: String, repo_key: String) -> Result<Option<String>, StoreError> {
        self.call(move |conn| last_human_reset_ts(conn, &project_id, &repo_key)).await
    }
}

/// [`LandedCommit`] with owned fields, for the async call.
pub struct OwnedLandedCommit {
    pub project_id: String,
    pub repo_key: String,
    pub branch: String,
    pub tip: String,
    pub base: String,
    pub worker_landed_tip: Option<String>,
    pub worker_branch: Option<String>,
}

#[cfg(test)]
mod tests;
