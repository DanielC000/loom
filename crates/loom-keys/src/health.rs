//! The daemon-level "secret key missing" health state, the shell banner's signal. TS: `keys/secretKeyHealth.ts`.
//!
//! Missing means `secret.key` is absent WHILE sealed rows exist; a missing key with nothing sealed is a fresh install, never an episode.
//! The episode's onset lives in `app_meta`, so a restart neither re-raises it nor resets "missing since". Nothing here marks or deletes a
//! row: decrypt reads the key file fresh each call, so the rows deliver again the moment the original file is back.
//!
//! @decision 832463ae - never reuse the permanent per-row `credential_undeliverable` mark for a missing key, and never split `observe`
//! across two store jobs: the caller runs it inside ONE job, so two observers cannot both raise one episode.

use std::path::Path;

use loom_contract::secret_key::{KeyStoreFault, SecretKeyStore};

use crate::envelope::{decrypt_secret, secret_key_file_state, KeyFileState};

/// `app_meta` key holding the ISO time Loom first saw the key missing in the current episode.
pub const MISSING_SINCE_META: &str = "secret-key:missing-since";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Transition {
    Raised,
    Cleared,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Health {
    /// Onset of the current missing-key episode, else none.
    pub missing_since: Option<String>,
    /// What THIS observation changed; none when it changed nothing.
    pub transition: Option<Transition>,
}

impl Health {
    fn unchanged(missing_since: Option<String>) -> Self {
        Self { missing_since, transition: None }
    }
}

/// Observes the key file and updates the episode: raises it once (onset plus one log line) when the key is missing over sealed rows,
/// clears it once (one log line) when the file is back. Idempotent between transitions, so any caller may run it as often as it likes.
/// An UNREADABLE file (wrong length, I/O) changes nothing: it is not the missing-key case this signal covers.
pub fn observe(store: &dyn SecretKeyStore, key_path: &Path, now: &str) -> Result<Health, KeyStoreFault> {
    let file = secret_key_file_state(key_path);
    let onset = store.meta_get(MISSING_SINCE_META)?;
    match (file, onset) {
        (KeyFileState::Missing, onset) => observe_missing(store, onset, now),
        (KeyFileState::Present, Some(onset)) => observe_returned(store, key_path, &onset),
        (KeyFileState::Present, None) => Ok(Health::unchanged(None)),
        (KeyFileState::Unreadable(_), onset) => Ok(Health::unchanged(onset)),
    }
}

fn observe_missing(store: &dyn SecretKeyStore, onset: Option<String>, now: &str) -> Result<Health, KeyStoreFault> {
    if !store.has_sealed_secret_rows()? {
        // Nothing sealed is left to strand (or never was): not an episode. Close a stale one quietly.
        if onset.is_some() {
            store.meta_delete(MISSING_SINCE_META)?;
        }
        return Ok(Health { missing_since: None, transition: onset.map(|_| Transition::Cleared) });
    }
    if onset.is_some() {
        return Ok(Health::unchanged(onset));
    }
    store.meta_set(MISSING_SINCE_META, now)?;
    tracing::error!("{RAISED_LINE}");
    Ok(Health { missing_since: Some(now.to_owned()), transition: Some(Transition::Raised) })
}

const RAISED_LINE: &str = "[secret-key] secret.key is missing while stored secrets are sealed with it: agents start without their delivered \
     credentials and new secrets can't be saved. Put the original secret.key back in the Loom home folder; this clears by itself. (logged once per episode)";

/// The FILE is back; that is all this proves. It may be a fresh key or another machine's, so it counts what actually opens under it
/// rather than claim the secrets read again.
fn observe_returned(store: &dyn SecretKeyStore, key_path: &Path, onset: &str) -> Result<Health, KeyStoreFault> {
    store.meta_delete(MISSING_SINCE_META)?;
    let rows = store.sealed_rows().unwrap_or_default();
    let total = rows.len();
    let opened = rows.iter().filter(|row| decrypt_secret(row.blob.as_str(), key_path).is_ok()).count();
    tracing::info!("{}", cleared_line(onset, opened, total));
    Ok(Health { missing_since: None, transition: Some(Transition::Cleared) })
}

/// No re-enter instruction here: Settings -> Secret key is the one list of what needs re-entering (it excludes revoked and superseded
/// history, which this raw count includes).
fn cleared_line(onset: &str, opened: usize, total: usize) -> String {
    let unopened = total - opened;
    let tail = if unopened > 0 { format!(", {unopened} don't open.") } else { ".".to_owned() };
    format!("[secret-key] secret.key is present again (missing since {onset}): {opened} of {total} sealed secret(s) open with it{tail}")
}

#[cfg(test)]
mod tests {
    use loom_contract::secret::Secret;

    use super::*;
    use crate::testing::{encrypt_secret, temp_dir, FakeKeyStore as Fake};

    impl Fake {
        fn onset(&self) -> Option<String> {
            self.meta.borrow().get(MISSING_SINCE_META).cloned()
        }
    }

    fn sealed_under(key: &Path, plaintexts: &[&str]) -> Vec<Secret> {
        plaintexts.iter().map(|p| Secret::from(encrypt_secret(p, key).expect("seal"))).collect()
    }

    #[test]
    fn a_fresh_install_with_no_key_and_nothing_sealed_is_never_an_episode() {
        let dir = temp_dir("health-a");
        let store = Fake::default();
        let health = observe(&store, &dir.key(), "t1").expect("observe");
        assert_eq!(health, Health { missing_since: None, transition: None });
        assert!(store.meta.borrow().is_empty() && !dir.key().exists(), "nothing written, no key minted");
    }

    #[test]
    fn a_missing_key_over_sealed_rows_raises_once_and_keeps_its_onset() {
        let dir = temp_dir("health-b");
        let other = temp_dir("health-b-seal");
        let store = Fake::default();
        *store.sealed.borrow_mut() = sealed_under(&other.key(), &["one"]);
        let first = observe(&store, &dir.key(), "t1").expect("observe");
        assert_eq!(first, Health { missing_since: Some("t1".into()), transition: Some(Transition::Raised) });
        let again = observe(&store, &dir.key(), "t2").expect("observe");
        assert_eq!(again, Health { missing_since: Some("t1".into()), transition: None }, "a later observation keeps the first onset");
        assert_eq!(store.onset().as_deref(), Some("t1"));
        assert!(!dir.key().exists(), "observing never mints a key");
    }

    #[test]
    fn an_unreadable_key_keeps_the_episode_open_and_changes_nothing() {
        let dir = temp_dir("health-u");
        let other = temp_dir("health-u-seal");
        let store = Fake::default();
        *store.sealed.borrow_mut() = sealed_under(&other.key(), &["one"]);
        observe(&store, &dir.key(), "t1").expect("raise");
        std::fs::write(dir.key(), [1u8; 5]).expect("a cut-short key file");
        let health = observe(&store, &dir.key(), "t2").expect("observe");
        assert_eq!(health, Health { missing_since: Some("t1".into()), transition: None });
        assert_eq!(store.onset().as_deref(), Some("t1"));
    }

    #[test]
    fn an_unreadable_key_with_no_episode_stays_no_episode() {
        let dir = temp_dir("health-u2");
        let store = Fake::default();
        std::fs::write(dir.key(), [1u8; 5]).expect("a cut-short key file");
        assert_eq!(observe(&store, &dir.key(), "t1").expect("observe"), Health { missing_since: None, transition: None });
        assert!(store.meta.borrow().is_empty());
    }

    #[test]
    fn the_original_key_coming_back_clears_the_episode_and_the_rows_open_again() {
        let dir = temp_dir("health-d");
        let store = Fake::default();
        *store.sealed.borrow_mut() = sealed_under(&dir.key(), &["one", "two"]);
        let original = std::fs::read(dir.key()).expect("key");
        std::fs::remove_file(dir.key()).expect("lose the key");
        observe(&store, &dir.key(), "t1").expect("raise");
        std::fs::write(dir.key(), original).expect("restore");
        let health = observe(&store, &dir.key(), "t2").expect("observe");
        assert_eq!(health, Health { missing_since: None, transition: Some(Transition::Cleared) });
        assert_eq!(store.onset(), None);
        assert_eq!(observe(&store, &dir.key(), "t3").expect("observe").transition, None, "clears once");
    }

    #[test]
    fn a_second_disappearance_is_a_new_episode() {
        let dir = temp_dir("health-e");
        let store = Fake::default();
        *store.sealed.borrow_mut() = sealed_under(&dir.key(), &["one"]);
        let original = std::fs::read(dir.key()).expect("key");
        std::fs::remove_file(dir.key()).expect("lose");
        observe(&store, &dir.key(), "t1").expect("raise");
        std::fs::write(dir.key(), &original).expect("restore");
        observe(&store, &dir.key(), "t2").expect("clear");
        std::fs::remove_file(dir.key()).expect("lose again");
        let health = observe(&store, &dir.key(), "t3").expect("observe");
        assert_eq!(health, Health { missing_since: Some("t3".into()), transition: Some(Transition::Raised) });
    }

    #[test]
    fn a_wrong_key_closes_the_episode_and_counts_what_opens_without_claiming_a_read() {
        let dir = temp_dir("health-w");
        let other = temp_dir("health-w-seal");
        let store = Fake::default();
        *store.sealed.borrow_mut() = sealed_under(&other.key(), &["one", "two"]);
        observe(&store, &dir.key(), "t1").expect("raise");
        std::fs::write(dir.key(), [7u8; 32]).expect("another machine's key");
        let health = observe(&store, &dir.key(), "t2").expect("observe");
        assert_eq!(health, Health { missing_since: None, transition: Some(Transition::Cleared) });
        let line = cleared_line("t1", 0, 2);
        assert_eq!(
            line,
            "[secret-key] secret.key is present again (missing since t1): 0 of 2 sealed secret(s) open with it, 2 don't open."
        );
        assert!(!line.contains("read again"));
        assert_eq!(
            cleared_line("t1", 2, 2),
            "[secret-key] secret.key is present again (missing since t1): 2 of 2 sealed secret(s) open with it."
        );
    }

    #[test]
    fn a_stale_onset_with_nothing_sealed_is_closed_quietly() {
        let dir = temp_dir("health-g");
        let store = Fake::default();
        store.meta.borrow_mut().insert(MISSING_SINCE_META.into(), "t0".into());
        let health = observe(&store, &dir.key(), "t1").expect("observe");
        assert_eq!(health, Health { missing_since: None, transition: Some(Transition::Cleared) });
        assert_eq!(store.onset(), None);
    }

    #[test]
    fn a_failed_count_still_closes_the_episode() {
        let dir = temp_dir("health-count");
        let store = Fake::default();
        *store.sealed.borrow_mut() = sealed_under(&dir.key(), &["one"]);
        store.meta.borrow_mut().insert(MISSING_SINCE_META.into(), "t0".into());
        store.sealed_fails.set(true);
        assert_eq!(observe(&store, &dir.key(), "t1").expect("observe").transition, Some(Transition::Cleared));
        assert_eq!(store.onset(), None);
    }

    #[test]
    fn the_raise_line_is_the_reference_text_and_names_no_path() {
        assert_eq!(
            RAISED_LINE,
            "[secret-key] secret.key is missing while stored secrets are sealed with it: agents start without their delivered credentials \
             and new secrets can't be saved. Put the original secret.key back in the Loom home folder; this clears by itself. (logged once per episode)"
        );
    }

    #[test]
    fn a_failed_onset_write_is_an_error_and_raises_nothing() {
        let dir = temp_dir("health-set");
        let other = temp_dir("health-set-seal");
        let store = Fake::default();
        *store.sealed.borrow_mut() = sealed_under(&other.key(), &["one"]);
        store.set_fails.set(true);
        assert!(observe(&store, &dir.key(), "t1").is_err());
        assert_eq!(store.onset(), None);
    }
}
