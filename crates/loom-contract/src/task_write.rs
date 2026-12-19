//! What the tasks write path takes and answers: a patch, the provenance of a merged stamp and a deferred item's status.

use serde_json::Value;

use crate::maybe::Maybe;
use crate::number::JsNumber;
use crate::task::Task;

/// Where a merged stamp that did not come from a real landing came from (record 494332aa). A stamp written by a real landing
/// has no source, so the NULL marker is not a variant: a backfilled value cannot be written without one of these.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StampSource {
    /// The whole stamp came from a read-time scan.
    Backfill,
    /// The sha came from a real landing and only the verification tier was scan-filled.
    BackfillVerification,
}

impl StampSource {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Backfill => "backfill",
            Self::BackfillVerification => "backfill-verification",
        }
    }
}

/// A merged stamp as a read-time scan fills it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BackfilledStamp {
    pub merged_sha: Option<String>,
    pub merged_repo_key: Option<String>,
    pub merged_date: Option<String>,
    pub merged_verification: Option<String>,
    pub source: StampSource,
}

/// The ways a read-time scan may rewrite a card's stamp, none of them touching `updatedAt` or `version`. A backfilled value always
/// carries its source; the two marker-free writes only ever remove scan output. Only a definitive negative scan may ask for either
/// (record 494332aa), and that decision is the caller's.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StampRewrite {
    Backfilled(BackfilledStamp),
    /// The scan proved the card never landed: the whole stamp and the marker go.
    Dropped,
    /// Only the verification tier was scan-filled and the scan now disowns it: the landing's sha, repo and date stay.
    TierDropped {
        merged_sha: String,
        merged_repo_key: Option<String>,
        merged_date: Option<String>,
    },
}

/// What a read-time git scan found for one card's landing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MergedScan {
    pub sha: String,
    pub repo_key: Option<String>,
    pub date: String,
    pub verification: Option<String>,
}

/// A scan result a card's stamp may follow. Only a DEFINITIVE negative (a readable, complete scan that saw no landing) may
/// ask to drop a read-time stamp; a scan that merely could not see one is not a result and is never passed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StampScan {
    Found(MergedScan),
    DefinitiveNegative,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StampOutcome {
    NoTask,
    /// The guard refused to touch the stored stamp, or it already matched.
    Unchanged,
    Written,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeferredItemStatus {
    Open,
    Acknowledged,
    Declined,
}

impl DeferredItemStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Acknowledged => "acknowledged",
            Self::Declined => "declined",
        }
    }
}

/// The fields `updateTask` can change; an absent field keeps its stored value, `null` clears a nullable one. `title` and `body`
/// are the only content, so only they advance `version`.
#[derive(Debug, Clone, Default)]
pub struct TaskPatch {
    pub title: Option<String>,
    pub body: Option<String>,
    pub column_key: Option<String>,
    pub position: Option<JsNumber>,
    pub priority: Option<String>,
    pub held: Option<bool>,
    pub deferred: Option<bool>,
    pub held_by: Maybe<String>,
    pub held_request_id: Maybe<String>,
    pub repo_key: Maybe<String>,
    /// Naming it at all (a value or `null`) is a real landing write and clears the stamp's provenance marker.
    pub merged_sha: Maybe<String>,
    pub merged_repo_key: Maybe<String>,
    pub merged_date: Maybe<String>,
    pub merged_verification: Maybe<String>,
    /// The blockers behind the deferral alias: `Value` replaces them, `null` or an empty list clears them.
    pub deferred_until_task_id: Maybe<Vec<String>>,
    pub deferred_stuck: Option<bool>,
    pub deferred_at: Maybe<String>,
    pub deferred_reason: Maybe<String>,
    pub deferred_until_event: Maybe<Value>,
    pub parent_id: Maybe<String>,
}

impl TaskPatch {
    pub fn touches_content(&self) -> bool {
        self.title.is_some() || self.body.is_some()
    }
}

/// The answer of a version-guarded task update.
#[derive(Debug, Clone)]
pub enum CheckedUpdate {
    /// Written; the card as it now reads, and whether the caller must signal the Request inbox: its title or column changed AND a
    /// Request row names the card (TS signals only when such a row exists).
    Applied {
        task: Box<Task>,
        questions_signal: bool,
    },
    /// The base version is not the stored one, or none was given; nothing written. The card as it reads now.
    Stale(Box<Task>),
    NotFound,
}

/// The answer of a deferred-item status change.
#[derive(Debug, Clone, PartialEq)]
pub enum ItemChange {
    /// The item as it now reads.
    Updated(Value),
    NoSuchItem(String),
    NoTask,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::task::EdgeKind;

    #[test]
    fn the_enums_print_the_text_the_columns_store() {
        assert_eq!((StampSource::Backfill.as_str(), StampSource::BackfillVerification.as_str()), ("backfill", "backfill-verification"));
        assert_eq!(
            [DeferredItemStatus::Open, DeferredItemStatus::Acknowledged, DeferredItemStatus::Declined].map(DeferredItemStatus::as_str),
            ["open", "acknowledged", "declined"]
        );
        for kind in [EdgeKind::Blocks, EdgeKind::DiscoveredFrom, EdgeKind::Related] {
            assert_eq!(EdgeKind::parse(kind.as_str()), Some(kind));
        }
        assert_eq!(EdgeKind::parse("blocked-by"), None);
    }

    #[test]
    fn only_a_title_or_body_counts_as_content() {
        assert!(!TaskPatch::default().touches_content());
        assert!(!TaskPatch { priority: Some("p1".into()), column_key: Some("x".into()), ..TaskPatch::default() }.touches_content());
        assert!(TaskPatch { title: Some(String::new()), ..TaskPatch::default() }.touches_content());
        assert!(TaskPatch { body: Some(String::new()), ..TaskPatch::default() }.touches_content());
    }

    #[test]
    fn a_patch_field_over_a_stored_value_keeps_clears_or_replaces_it() {
        let stored = || Some("old".to_owned());
        assert_eq!(Maybe::<String>::Absent.apply(stored()), stored());
        assert_eq!(Maybe::<String>::Null.apply(stored()), None);
        assert_eq!(Maybe::Value("new".to_owned()).apply(stored()), Some("new".to_owned()));
    }
}
