//! The marker that boot reconcile's merge settlement withheld finalizing for one (project, repo key): its stored mainline watermark is unreadable, or
//! names a branch ref that no longer resolves. TS: `recordWatermarkFinalizeSkip`, `clearWatermarkFinalizeSkip`, `listPendingWatermarkFinalizeSkips`
//! (db.ts 6208 to 6242). One `app_meta` row per pair, not a blob: `watermark-finalize-skip:<project>:<repo key>`.
//!
//! The nudge is claimed by the caller through `Store::meta_compare_and_set` on the `raw` text a pending read returned.
//! @decision 1d9674c9: never reuse the mainline boot-alert marker for this cause, and purge this key wherever a mainline watermark is purged (`clear`).

use rusqlite::Connection;
use serde::Serialize;

use crate::meta_blob::str_field;
use crate::repo::{in_tx, json_or_null};
use crate::time::iso_now;
use crate::{meta, Store, StoreError};

const PREFIX: &str = "watermark-finalize-skip:";

fn key(project_id: &str, repo_key: &str) -> String {
    format!("{PREFIX}{project_id}:{repo_key}")
}

/// Which of the two fail-closed checks is withholding the finalize.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub enum SkipCause {
    #[serde(rename = "unreadable")]
    Unreadable,
    #[serde(rename = "ref-unresolvable")]
    RefUnresolvable,
}

impl SkipCause {
    fn parse(text: &str) -> Option<Self> {
        match text {
            "unreadable" => Some(Self::Unreadable),
            "ref-unresolvable" => Some(Self::RefUnresolvable),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WatermarkFinalizeSkip {
    pub cause: SkipCause,
    /// The branch the caller named, for either cause; absent when it named none.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    pub detected_at: String,
    pub nudged_at: Option<String>,
}

/// A marker not yet nudged (a missing or empty `nudgedAt`), with the row text a compare-and-set must be given.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PendingSkip {
    pub repo_key: String,
    pub key: String,
    pub raw: String,
    pub marker: WatermarkFinalizeSkip,
}

/// `parseWatermarkFinalizeSkipMarker`: anything that is not a marker of the stored shape reads as absent.
fn parse(raw: &str) -> Option<WatermarkFinalizeSkip> {
    let row = json_or_null(Some(raw.to_owned()));
    Some(WatermarkFinalizeSkip {
        cause: SkipCause::parse(row.get("cause")?.as_str()?)?,
        branch: str_field(&row, "branch"),
        detected_at: str_field(&row, "detectedAt")?,
        nudged_at: str_field(&row, "nudgedAt"),
    })
}

fn write(conn: &Connection, key: &str, marker: &WatermarkFinalizeSkip) -> Result<(), StoreError> {
    meta::set(conn, key, &serde_json::to_string(marker)?)
}

fn read(conn: &Connection, key: &str) -> Result<Option<WatermarkFinalizeSkip>, StoreError> {
    Ok(meta::get(conn, key)?.as_deref().and_then(parse))
}

/// What a sighting does to the stored marker: the marker as it should stand, whether it was created by this sighting, and whether the row needs writing.
/// An existing marker keeps its `detected_at` and `nudged_at`: only `cause` and `branch` may change between boots, and that never re-arms the one-shot
/// nudge.
pub(crate) fn upsert(
    existing: Option<WatermarkFinalizeSkip>,
    cause: SkipCause,
    branch: Option<String>,
    now: &str,
) -> (WatermarkFinalizeSkip, bool, bool) {
    match existing {
        None => (WatermarkFinalizeSkip { cause, branch, detected_at: now.to_owned(), nudged_at: None }, true, true),
        Some(existing) if existing.cause == cause && existing.branch == branch => (existing, false, false),
        Some(existing) => (WatermarkFinalizeSkip { cause, branch, ..existing }, false, true),
    }
}

/// `is_new` is true only for the call that created the marker since the last clear, so exactly one caller files the durable event for the episode.
/// (The reference answers the same flag but relies on its single thread for the exactly-once.)
pub(crate) fn record(
    conn: &Connection,
    project_id: &str,
    repo_key: &str,
    cause: SkipCause,
    branch: Option<&str>,
) -> Result<(WatermarkFinalizeSkip, bool), StoreError> {
    let key = key(project_id, repo_key);
    in_tx(conn, |tx| {
        let (marker, is_new, changed) = upsert(read(tx, &key)?, cause, branch.map(str::to_owned), &iso_now());
        if changed {
            write(tx, &key, &marker)?;
        }
        Ok((marker, is_new))
    })
}

/// The re-arm. A no-op when absent.
pub(crate) fn clear(conn: &Connection, project_id: &str, repo_key: &str) -> Result<(), StoreError> {
    meta::delete(conn, &key(project_id, repo_key))
}

pub(crate) fn list_pending(conn: &Connection, project_id: &str) -> Result<Vec<PendingSkip>, StoreError> {
    let prefix = format!("{PREFIX}{project_id}:");
    Ok(meta::list_by_prefix(conn, &prefix)?
        .into_iter()
        .filter_map(|(key, raw)| {
            let marker = parse(&raw).filter(|m| m.nudged_at.as_deref().is_none_or(str::is_empty))?;
            Some(PendingSkip { repo_key: key[prefix.len()..].to_owned(), key, raw, marker })
        })
        .collect())
}

impl Store {
    /// See [`record`]: the marker and whether this call created it.
    pub async fn watermark_skip_record(
        &self,
        project_id: String,
        repo_key: String,
        cause: SkipCause,
        branch: Option<String>,
    ) -> Result<(WatermarkFinalizeSkip, bool), StoreError> {
        self.call(move |conn| record(conn, &project_id, &repo_key, cause, branch.as_deref())).await
    }

    pub async fn watermark_skip_clear(&self, project_id: String, repo_key: String) -> Result<(), StoreError> {
        self.call(move |conn| clear(conn, &project_id, &repo_key)).await
    }

    /// Every marker of the project not yet nudged.
    pub async fn watermark_skips_pending(&self, project_id: String) -> Result<Vec<PendingSkip>, StoreError> {
        self.call(move |conn| list_pending(conn, &project_id)).await
    }
}

#[cfg(test)]
mod tests;
