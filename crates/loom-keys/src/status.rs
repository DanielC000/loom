//! Settings -> Secret key: the status read and the deliberate, human-only "start a fresh key". TS: `keys/secretKeyStatus.ts`.
//! Both are reached only from loopback REST (`GET /api/secret-key`, `POST /api/secret-key/fresh`); no MCP router registers either, and
//! neither route is on a trust-tier allowlist.
//!
//! @decision 6ad95cfe - a fresh key never deletes or rewrites a sealed row; "re-enter" is DERIVED (fails to decrypt under the current key),
//! never a stored flag; nothing here returns a resolved path or any ciphertext.

use std::collections::HashMap;
use std::path::Path;

use loom_contract::secret_key::{
    KeyState, KeyStoreFault, RowKind, SealedKind, SealedRow, SecretKeyRowStatus, SecretKeyStatus, SecretKeyStore,
};

use crate::envelope::{create_fresh_key, decrypt_secret, secret_key_file_state, KeyFileState};
use crate::health::observe;

/// The key file as the owner should read it: never the resolved host path (it names the user's profile).
pub const DISPLAY_PATH: &str = "<LOOM_HOME>/secret.key";
/// `app_meta` key holding the ISO time the owner last started a fresh key.
pub const FRESH_KEY_STARTED_META: &str = "secret-key:fresh-started-at";
/// The phrase the owner types to confirm; the route re-checks it server-side.
pub const FRESH_KEY_CONFIRM_PHRASE: &str = "start a fresh key";

const SHORT_ID: usize = 8;

fn short(id: &str) -> String {
    id.chars().take(SHORT_ID).collect()
}

fn row_name(row: &SealedRow) -> String {
    if !row.name.is_empty() {
        return row.name.clone();
    }
    match row.kind {
        SealedKind::Question => format!("credential request {}", short(&row.id)),
        _ => short(&row.id),
    }
}

/// Reads the key file state and every sealed row, deriving `reenter` per row. Also observes the missing-key episode, so every read raises or
/// clears it live: idempotent bookkeeping, safe on a GET. Never fails for a bad key; only a store fault is an error.
pub fn read_status(store: &dyn SecretKeyStore, key_path: &Path, now: &str) -> Result<SecretKeyStatus, KeyStoreFault> {
    let health = observe(store, key_path, now)?;
    let file = secret_key_file_state(key_path);
    let sealed = store.sealed_rows()?;
    // A delivered credential needs re-entering only while it is the EFFECTIVE row for its env var: a superseded or revoked one is never
    // delivered again, so flagging it would be noise that never clears.
    let effective = store.effective_delivered_ids()?;
    let mut project_names: HashMap<String, Option<String>> = HashMap::new();
    let mut rows = Vec::with_capacity(sealed.len());
    for r in &sealed {
        let project_name = match r.project_id.as_deref().filter(|id| !id.is_empty()) {
            None => None,
            Some(id) => match project_names.get(id) {
                Some(known) => known.clone(),
                None => {
                    let name = store.project_name(id)?;
                    project_names.insert(id.to_owned(), name.clone());
                    name
                }
            },
        };
        // The "will need re-entering" predicate, shipped on the row so the UI's pre-fresh-key counts and the post-fresh-key `reenter` flags can
        // never disagree (a rotated env var's superseded row is never counted).
        let reenterable = match r.kind {
            SealedKind::Connection | SealedKind::Webhook | SealedKind::Companion => true,
            SealedKind::Delivered => effective.contains(&r.id),
            SealedKind::Question => false,
        };
        // Sealed under a different key (or damaged): either way it must be saved again.
        let reenter = file == KeyFileState::Present && reenterable && decrypt_secret(r.blob.as_str(), key_path).is_err();
        rows.push(SecretKeyRowStatus {
            kind: match r.kind {
                SealedKind::Connection => RowKind::Connection,
                SealedKind::Webhook => RowKind::Webhook,
                SealedKind::Companion => RowKind::Companion,
                SealedKind::Delivered | SealedKind::Question => RowKind::Delivered,
            },
            id: r.id.clone(),
            name: row_name(r),
            project_id: r.project_id.clone(),
            project_name,
            revoked: r.revoked,
            reenterable,
            reenter,
        });
    }
    let (state, reason) = match &file {
        KeyFileState::Present => (KeyState::Present, None),
        KeyFileState::Missing => (KeyState::Missing, None),
        KeyFileState::Unreadable(error) => (KeyState::Unreadable, Some(error.to_string())),
    };
    Ok(SecretKeyStatus {
        state,
        reason,
        file: DISPLAY_PATH,
        checked_at: now.to_owned(),
        fresh_key_started_at: store.meta_get(FRESH_KEY_STARTED_META)?,
        missing_since: if file == KeyFileState::Missing { health.missing_since } else { None },
        rows,
        can_start_fresh: file == KeyFileState::Missing && store.has_sealed_secret_rows()?,
    })
}

/// Why a fresh key was refused. `code` is the stable REST code; `error` is path-free.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FreshRefusal {
    pub code: &'static str,
    pub error: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FreshOutcome {
    Started(Box<SecretKeyStatus>),
    Refused(FreshRefusal),
}

fn refused(code: &'static str, error: impl Into<String>) -> FreshOutcome {
    FreshOutcome::Refused(FreshRefusal { code, error: error.into() })
}

/// Starts a fresh key. Refuses unless the typed phrase matches, the key file is MISSING (a present or unreadable file is never replaced) and
/// sealed rows exist (with none, the next save creates the key as usual). Deletes nothing: the old rows stay and read as "re-enter".
pub fn start_fresh_key(
    store: &dyn SecretKeyStore,
    confirm: Option<&str>,
    key_path: &Path,
    now: &str,
) -> Result<FreshOutcome, KeyStoreFault> {
    if confirm != Some(FRESH_KEY_CONFIRM_PHRASE) {
        return Ok(refused("CONFIRM_MISMATCH", format!("type \"{FRESH_KEY_CONFIRM_PHRASE}\" to confirm")));
    }
    match secret_key_file_state(key_path) {
        KeyFileState::Present => return Ok(refused("KEY_PRESENT", "the secret key file is present; there is nothing to replace")),
        KeyFileState::Unreadable(error) => {
            return Ok(refused(
                "KEY_UNREADABLE",
                format!("{error} Move it aside yourself before starting a fresh key; Loom never overwrites it."),
            ));
        }
        KeyFileState::Missing => {}
    }
    if !store.has_sealed_secret_rows()? {
        return Ok(refused("NOTHING_SEALED", "no secrets are stored yet; the next save creates the key"));
    }
    if let Err(error) = create_fresh_key(key_path) {
        return Ok(refused("WRITE_FAILED", error.to_string()));
    }
    store.meta_set(FRESH_KEY_STARTED_META, now)?;
    let status = read_status(store, key_path, now)?;
    let flagged = status.rows.iter().filter(|r| r.reenter).count();
    tracing::info!(
        "[secret-key] a fresh secret key was started by the owner; {} sealed row(s) kept, {flagged} flagged re-enter (none deleted).",
        status.rows.len()
    );
    Ok(FreshOutcome::Started(Box::new(status)))
}

#[cfg(test)]
mod tests {
    use loom_contract::secret::Secret;

    use super::*;
    use crate::health::MISSING_SINCE_META;
    use crate::testing::{encrypt_secret, temp_dir, FakeKeyStore};

    const NOW: &str = "2026-12-10T10:00:00.000Z";

    fn row(kind: SealedKind, id: &str, name: &str, project: Option<&str>, blob: &str, revoked: bool) -> SealedRow {
        SealedRow { kind, id: id.into(), name: name.into(), project_id: project.map(str::to_owned), blob: Secret::from(blob), revoked }
    }

    fn sealed_under(key: &Path, plain: &str) -> String {
        encrypt_secret(plain, key).expect("seal")
    }

    #[test]
    fn rows_carry_the_reference_names_kinds_order_and_a_derived_reenter() {
        let dir = temp_dir("status-rows");
        let other = temp_dir("status-rows-other");
        let ours = sealed_under(&dir.key(), "a");
        let theirs = sealed_under(&other.key(), "b");
        let store = FakeKeyStore::default();
        *store.listed.borrow_mut() = Some(vec![
            row(SealedKind::Connection, "conn-1", "conn", None, &ours, false),
            row(SealedKind::Webhook, "hook-1", "hook", None, &theirs, false),
            row(SealedKind::Companion, "0123456789abcdef", "", None, &theirs, false),
            row(SealedKind::Delivered, "eff-1", "EFFECTIVE", Some("p1"), &theirs, false),
            row(SealedKind::Delivered, "old-1", "SUPERSEDED", Some("p1"), &theirs, false),
            row(SealedKind::Delivered, "rev-1", "REVOKED", Some("p1"), &theirs, true),
            row(SealedKind::Question, "abcdefghijkl", "", Some("gone"), &theirs, false),
            row(SealedKind::Question, "q-named", "ASKED", None, &theirs, false),
        ]);
        store.effective.borrow_mut().insert("eff-1".into());
        store.projects.borrow_mut().insert("p1".into(), "Project One".into());
        let status = read_status(&store, &dir.key(), NOW).expect("status");
        let seen: Vec<_> =
            status.rows.iter().map(|r| (r.kind, r.name.as_str(), r.project_name.as_deref(), r.revoked, r.reenterable, r.reenter)).collect();
        assert_eq!(
            seen,
            vec![
                (RowKind::Connection, "conn", None, false, true, false),
                (RowKind::Webhook, "hook", None, false, true, true),
                (RowKind::Companion, "01234567", None, false, true, true),
                (RowKind::Delivered, "EFFECTIVE", Some("Project One"), false, true, true),
                (RowKind::Delivered, "SUPERSEDED", Some("Project One"), false, false, false),
                (RowKind::Delivered, "REVOKED", Some("Project One"), true, false, false),
                (RowKind::Delivered, "credential request abcdefgh", None, false, false, false),
                (RowKind::Delivered, "ASKED", None, false, false, false),
            ]
        );
        assert_eq!((status.state, status.can_start_fresh, status.missing_since), (KeyState::Present, false, None));
    }

    #[test]
    fn a_missing_key_reports_the_onset_offers_a_fresh_key_and_flags_nothing() {
        let dir = temp_dir("status-missing");
        let other = temp_dir("status-missing-other");
        let store = FakeKeyStore::default();
        store.sealed.borrow_mut().push(Secret::from(sealed_under(&other.key(), "x")));
        let status = read_status(&store, &dir.key(), NOW).expect("status");
        assert_eq!(status.state, KeyState::Missing);
        assert_eq!(status.missing_since.as_deref(), Some(NOW), "the read raised the episode, so it names its onset");
        assert!(status.can_start_fresh);
        assert!(status.rows.iter().all(|r| !r.reenter), "reenter is only ever true while the key is present");
        assert_eq!(store.meta.borrow().get(MISSING_SINCE_META).map(String::as_str), Some(NOW));
    }

    #[test]
    fn a_missing_key_with_nothing_sealed_is_not_offered_a_fresh_key() {
        let dir = temp_dir("status-empty");
        let status = read_status(&FakeKeyStore::default(), &dir.key(), NOW).expect("status");
        assert_eq!((status.state, status.can_start_fresh, status.missing_since), (KeyState::Missing, false, None));
    }

    #[test]
    fn an_unreadable_key_gives_a_path_free_reason_and_the_fixed_display_path() {
        let dir = temp_dir("status-unreadable");
        std::fs::write(dir.key(), [1u8; 5]).expect("cut-short key");
        let status = read_status(&FakeKeyStore::default(), &dir.key(), NOW).expect("status");
        assert_eq!(status.state, KeyState::Unreadable);
        let json = serde_json::to_string(&status).expect("json");
        let home = dir.to_string_lossy().into_owned();
        assert!(
            !json.contains(&home) && !json.contains(&*dir.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()),
            "{json}"
        );
        assert!(json.contains("\"file\":\"<LOOM_HOME>/secret.key\""));
        assert_eq!(status.reason.as_deref(), Some("The secret key file is the wrong length (expected 32 bytes). It may be cut short or not Loom's key; put the original secret.key back."));
    }

    #[test]
    fn the_json_has_the_reference_keys_in_the_reference_order() {
        let dir = temp_dir("status-json");
        let store = FakeKeyStore::default();
        *store.listed.borrow_mut() = Some(vec![row(SealedKind::Connection, "c", "n", Some("p"), &sealed_under(&dir.key(), "a"), false)]);
        store.projects.borrow_mut().insert("p".into(), "P".into());
        store.meta.borrow_mut().insert(FRESH_KEY_STARTED_META.into(), "t0".into());
        let json = serde_json::to_string(&read_status(&store, &dir.key(), NOW).expect("status")).expect("json");
        assert_eq!(
            json,
            "{\"state\":\"present\",\"reason\":null,\"file\":\"<LOOM_HOME>/secret.key\",\"checkedAt\":\"2026-12-10T10:00:00.000Z\",\
             \"freshKeyStartedAt\":\"t0\",\"missingSince\":null,\"rows\":[{\"kind\":\"connection\",\"id\":\"c\",\"name\":\"n\",\"projectId\":\"p\",\
             \"projectName\":\"P\",\"revoked\":false,\"reenterable\":true,\"reenter\":false}],\"canStartFresh\":false}"
        );
    }

    fn refusal(outcome: Result<FreshOutcome, KeyStoreFault>) -> (&'static str, String) {
        match outcome.expect("no store fault") {
            FreshOutcome::Refused(r) => (r.code, r.error),
            FreshOutcome::Started(_) => unreachable!("expected a refusal"),
        }
    }

    #[test]
    fn a_fresh_key_refuses_in_the_reference_order_with_the_reference_texts() {
        let dir = temp_dir("fresh-refusals");
        let other = temp_dir("fresh-refusals-other");
        let store = FakeKeyStore::default();
        let key = dir.key();
        assert_eq!(
            refusal(start_fresh_key(&store, None, &key, NOW)),
            ("CONFIRM_MISMATCH", "type \"start a fresh key\" to confirm".to_owned())
        );
        assert_eq!(refusal(start_fresh_key(&store, Some("Start a fresh key"), &key, NOW)).0, "CONFIRM_MISMATCH");
        assert_eq!(
            refusal(start_fresh_key(&store, Some(FRESH_KEY_CONFIRM_PHRASE), &key, NOW)),
            ("NOTHING_SEALED", "no secrets are stored yet; the next save creates the key".to_owned())
        );
        assert!(!key.exists(), "a refusal creates no key");
        store.sealed.borrow_mut().push(Secret::from(sealed_under(&other.key(), "x")));
        std::fs::write(&key, [1u8; 5]).expect("short key");
        let (code, error) = refusal(start_fresh_key(&store, Some(FRESH_KEY_CONFIRM_PHRASE), &key, NOW));
        assert_eq!(code, "KEY_UNREADABLE");
        assert!(error.ends_with(" Move it aside yourself before starting a fresh key; Loom never overwrites it."), "{error}");
        assert_eq!(std::fs::read(&key).expect("key"), vec![1u8; 5], "an unreadable file is never overwritten");
        std::fs::write(&key, [2u8; 32]).expect("key");
        assert_eq!(
            refusal(start_fresh_key(&store, Some(FRESH_KEY_CONFIRM_PHRASE), &key, NOW)),
            ("KEY_PRESENT", "the secret key file is present; there is nothing to replace".to_owned())
        );
        assert!(store.meta.borrow().get(FRESH_KEY_STARTED_META).is_none(), "no refusal stamps the start time");
    }

    #[test]
    fn a_fresh_key_keeps_every_row_stamps_only_its_own_meta_and_flags_the_dead_ones() {
        let dir = temp_dir("fresh-ok");
        let old = temp_dir("fresh-ok-old");
        let store = FakeKeyStore::default();
        store.sealed.borrow_mut().extend([Secret::from(sealed_under(&old.key(), "a")), Secret::from(sealed_under(&old.key(), "b"))]);
        let key = dir.key();
        let FreshOutcome::Started(status) = start_fresh_key(&store, Some(FRESH_KEY_CONFIRM_PHRASE), &key, NOW).expect("no fault") else {
            unreachable!("expected a fresh key");
        };
        assert_eq!(std::fs::read(&key).expect("key").len(), 32);
        assert_eq!((status.state, status.rows.len(), status.rows.iter().filter(|r| r.reenter).count()), (KeyState::Present, 2, 2));
        assert_eq!(status.fresh_key_started_at.as_deref(), Some(NOW));
        assert_eq!(store.sealed.borrow().len(), 2, "no sealed row was deleted or rewritten");
        let mut meta: Vec<_> = store.meta.borrow().keys().cloned().collect();
        meta.sort();
        assert_eq!(meta, vec![FRESH_KEY_STARTED_META.to_owned()], "only the fresh-key stamp, and no episode left open");
        assert_eq!(refusal(start_fresh_key(&store, Some(FRESH_KEY_CONFIRM_PHRASE), &key, NOW)).0, "KEY_PRESENT");
    }

    #[test]
    fn a_failed_stamp_is_a_store_fault_not_a_refusal() {
        let dir = temp_dir("fresh-fault");
        let other = temp_dir("fresh-fault-other");
        let store = FakeKeyStore::default();
        store.sealed.borrow_mut().push(Secret::from(sealed_under(&other.key(), "x")));
        store.set_fails.set(true);
        assert!(start_fresh_key(&store, Some(FRESH_KEY_CONFIRM_PHRASE), &dir.key(), NOW).is_err());
    }
}
