//! Delivering a human-typed credential into a session's environment, under an env-var NAME the agent chose. The agent never
//! sees the secret, but it does pick the name, so a name that could hijack a spawn (PATH, NODE_OPTIONS, a proxy or CA
//! override, ...) is refused. TS: `packages/daemon/src/keys/credentialSessionEnv.ts`.
//!
//! HONEST LIMIT (KEEP, decisions f44cc187 and 0ab1593a): the name SHAPE check is absolute, the deny list is a best-effort
//! enumeration and is always one unenumerated variable behind. Denying a name only blocks STORING a credential under it, so a
//! low-confidence addition costs nothing.
//!
//! Do not (decision records f44cc187, 0ab1593a):
//! - fold the exact `NODE_*` names into a `NODE_` prefix: `NODE_AUTH_TOKEN` is a legitimate credential name;
//! - deny `AWS_*`, `AZURE_*` or `GOOGLE_APPLICATION_CREDENTIALS`: users store them on purpose;
//! - widen the allow list into a pattern, or re-deny its names by folding them under their prefix;
//! - drop APPDATA or LOCALAPPDATA for weak evidence; the cost of keeping them is zero.

use std::collections::{BTreeMap, HashSet};
use std::fmt::Display;
use std::path::Path;
use std::sync::Mutex;

use loom_contract::dropped_key::loggable_dropped_key;
use loom_contract::secret::Secret;

use crate::envelope::decrypt_secret;
use crate::error::KeysError;
use crate::health::Health;

const RESERVED_EXACT: &[&str] = &[
    "PATH",
    "NODE_OPTIONS",
    "NODE_PATH",
    "HOME",
    "USERPROFILE",
    "PAGER",
    "CLAUDECODE",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "NODE_EXTRA_CA_CERTS",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "REQUESTS_CA_BUNDLE",
    "CURL_CA_BUNDLE",
    "NODE_TLS_REJECT_UNAUTHORIZED",
    "NODE_USE_ENV_PROXY",
    "NODE_REPL_EXTERNAL_MODULE",
    "SHELL",
    "COMSPEC",
    "SYSTEMROOT",
    "TEMP",
    "TMP",
    "TMPDIR",
    "APPDATA",
    "LOCALAPPDATA",
    "SSLKEYLOGFILE",
    "BASH_ENV",
    "ENV",
    "ZDOTDIR",
    "JAVA_TOOL_OPTIONS",
    "_JAVA_OPTIONS",
    "JDK_JAVA_OPTIONS",
    "PERL5OPT",
    "PERL5LIB",
    "RUBYOPT",
    "RUBYLIB",
    "XDG_CONFIG_HOME",
    "PATHEXT",
    "WINDIR",
    "CARGO_HTTP_CAINFO",
    "BUNDLE_SSL_CA_CERT",
];

const RESERVED_PREFIXES: &[&str] = &[
    "GIT_",
    "LOOM_",
    "PYTHON",
    "CLAUDE_",
    "LD_",
    "DYLD_",
    "ANTHROPIC_",
    "NPM_CONFIG_",
    "PIP_",
    "CODEX_",
    "OPENAI_",
    "YARN_",
    "UV_",
    "BUN_CONFIG_",
    "OPENSSL_",
];

/// The one legitimate auth-token name of a prefix-denied family. Exact names only; a sibling redirect or config name in the same
/// family stays denied by its prefix. Checked after the exact deny and before the prefix deny.
const ALLOW_EXACT: &[&str] =
    &["YARN_NPM_AUTH_TOKEN", "UV_PUBLISH_TOKEN", "UV_PUBLISH_PASSWORD", "BUN_CONFIG_TOKEN", "CODEX_GITHUB_PERSONAL_ACCESS_TOKEN"];

fn is_identifier(name: &str) -> bool {
    let mut chars = name.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_alphabetic() || c == '_') && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// A well-formed, deny-list-clear name. The one check shared by the ask-time refusal and the resolve-time backstop, so a row
/// written before the check existed is still caught.
pub fn is_valid_credential_env_var_name(name: &str) -> bool {
    if !is_identifier(name) {
        return false;
    }
    let upper = name.to_ascii_uppercase();
    if RESERVED_EXACT.contains(&upper.as_str()) {
        return false;
    }
    if ALLOW_EXACT.contains(&upper.as_str()) {
        return true;
    }
    !RESERVED_PREFIXES.iter().any(|p| upper.starts_with(p))
}

/// The ask-time refusal text, built from the same two lists the check reads so the two cannot disagree.
pub fn describe_reserved_env_var_names() -> String {
    let mut exact = RESERVED_EXACT.to_vec();
    exact.sort_unstable();
    format!("must not be {} or start with {}", exact.join("/"), RESERVED_PREFIXES.join("/"))
}

/// One un-revoked delivered credential. `id` is a `delivered_credentials` row id.
#[derive(Debug, Clone)]
pub struct CredentialSource {
    pub id: String,
    pub credential_env_var: String,
    pub secret_blob: Secret,
    pub delivered_at: String,
}

/// The store side of `resolve_credential_session_env`.
pub trait CredentialSourceStore {
    type Error: Display;

    /// The project's un-provisioned, not-revoked credentials with a declared env var, oldest delivered first.
    fn list_sources(&self, project_id: &str) -> Result<Vec<CredentialSource>, Self::Error>;

    /// Marks the row undeliverable and appends the `credential_undeliverable` audit event (reason `reserved-name`) in ONE
    /// transaction, so a failed append never leaves a marked row with no trail. True only the first time for a row.
    fn mark_undeliverable_and_audit(&self, source: &CredentialSource, project_id: &str) -> Result<bool, Self::Error>;

    /// Observes the secret-key health state in ONE store job (see `health::observe`).
    /// The failure is only ever logged, so it is its path-free text.
    fn observe_key_health(&self, key_path: &Path) -> Result<Health, String>;
}

/// Which (episode, project) pairs already logged their dropped-rows line. Holds the CURRENT episode's pairs only (emptied when the
/// observed onset changes), so it stays bounded by the project count. Owned by the daemon wiring and injected, where the reference
/// keeps module globals: same behaviour, and a test gets a fresh one. TS `keyMissingLogged`/`keyMissingEpisode`.
#[derive(Debug, Default)]
pub struct KeyMissingLog(Mutex<LoggedEpisode>);

#[derive(Debug, Default)]
struct LoggedEpisode {
    onset: Option<String>,
    logged: HashSet<String>,
}

/// What the resolver learned from observing the health state.
enum Observed {
    Failed,
    Since(Option<String>),
}

impl KeyMissingLog {
    /// Follows the observed onset (emptying the latch when it changes), then says whether the dropped-rows line is due: always when the
    /// observation failed (nothing to latch on), else once per (onset, project) and never outside an episode. Only a call with
    /// `dropped` rows spends the latch.
    fn take_turn(&self, observed: &Observed, project_id: &str, dropped: bool) -> bool {
        let Observed::Since(since) = observed else { return true };
        let Ok(mut state) = self.0.lock() else { return true };
        if state.onset != *since {
            state.logged.clear();
            state.onset.clone_from(since);
        }
        match since {
            Some(onset) if dropped => state.logged.insert(format!("{onset}:{project_id}")),
            _ => false,
        }
    }
}

/// `{ENV_VAR: plaintext}` for a spawn's environment. Fails closed at every layer and never blocks a spawn: a failed read yields
/// nothing for the project, a reserved or malformed name or an undecryptable blob drops only its own row, and each is logged.
/// Rows arrive oldest first, so a rotated key (the same name asked twice) has its newest delivery win. Blocking (reads the key
/// file): call it off the async runtime.
///
/// Once per call that read rows, it also observes the daemon-level secret-key health state (best effort, never blocks the spawn) and
/// logs the missing-key drops as ONE line per (episode, project). TS `resolveCredentialSessionEnv`, credentialSessionEnv.ts:141.
pub fn resolve_credential_session_env<S: CredentialSourceStore>(
    store: &S,
    project_id: &str,
    key_path: &Path,
    key_missing: &KeyMissingLog,
) -> BTreeMap<String, Secret> {
    let resolved = resolve_rows(store, project_id, key_path);
    if resolved.rows_read > 0 {
        let observed = match store.observe_key_health(key_path) {
            Ok(health) => Observed::Since(health.missing_since),
            Err(e) => {
                tracing::error!(project_id, "[credential-session-env] failed to record the secret-key health state: {e}");
                Observed::Failed
            }
        };
        let missing = resolved.key_missing_vars();
        if key_missing.take_turn(&observed, project_id, !missing.is_empty()) && !missing.is_empty() {
            log_key_missing_drops(project_id, &missing);
        }
    }
    resolved.env
}

const KEY_MISSING_SHOWN: usize = 10;

fn key_missing_drops_line(project_id: &str, names: &[String]) -> String {
    let shown = names.iter().take(KEY_MISSING_SHOWN).map(|n| format!("{n:?}")).collect::<Vec<_>>().join(", ");
    let more = if names.len() > KEY_MISSING_SHOWN { format!(" and {} more", names.len() - KEY_MISSING_SHOWN) } else { String::new() };
    format!(
        "[credential-session-env] {} credential(s) for project {project_id} undeliverable: secret key missing (secret.key not found) \
         — dropped, not delivered: {shown}{more}. Logged once per project per episode; every spawn drops them until the key is back.",
        names.len()
    )
}

fn log_key_missing_drops(project_id: &str, names: &[String]) {
    tracing::error!(project_id, "{}", key_missing_drops_line(project_id, names));
}

/// Why a row whose name was valid still delivered nothing. A missing key is not an auth failure: the rows are fine and deliverable
/// again once the original `secret.key` is restored. Primary 4893d7f5.
#[derive(Debug, PartialEq, Eq)]
enum DecryptDrop {
    SecretKeyMissing,
    Undecryptable,
}

/// `error` is printed as its `Display`, which names no key path. @decision 6ad95cfe
fn undecryptable_line(shown: &str, row_id: &str, error: &KeysError) -> String {
    format!("[credential-session-env] failed to decrypt stored credential for {shown:?} (delivered credential {row_id}): {error} - dropped, not delivered.")
}

/// A missing key is not logged per row: the resolver names them all in one line per (episode, project).
fn drop_for_decrypt_failure(project_id: &str, shown: &str, row_id: &str, error: &KeysError) -> DecryptDrop {
    if matches!(error, KeysError::SecretKeyMissing) {
        return DecryptDrop::SecretKeyMissing;
    }
    tracing::error!(project_id, "{}", undecryptable_line(shown, row_id, error));
    DecryptDrop::Undecryptable
}

struct Resolved {
    env: BTreeMap<String, Secret>,
    /// (row id, shown name, why) of every row whose valid name still delivered nothing.
    drops: Vec<(String, String, DecryptDrop)>,
    rows_read: usize,
}

impl Resolved {
    fn key_missing_vars(&self) -> Vec<String> {
        self.drops.iter().filter(|(_, _, why)| *why == DecryptDrop::SecretKeyMissing).map(|(_, name, _)| name.clone()).collect()
    }
}

fn resolve_rows<S: CredentialSourceStore>(store: &S, project_id: &str, key_path: &Path) -> Resolved {
    let mut env = BTreeMap::new();
    let mut drops = Vec::new();
    let rows = match store.list_sources(project_id) {
        Ok(rows) => rows,
        Err(e) => {
            tracing::error!(
                project_id,
                "[credential-session-env] failed to read credential rows: {e} - no credentials delivered this spawn."
            );
            return Resolved { env, drops, rows_read: 0 };
        }
    };
    let rows_read = rows.len();
    for row in rows {
        let name = &row.credential_env_var;
        let shown = loggable_dropped_key(name);
        if !is_valid_credential_env_var_name(name) {
            match store.mark_undeliverable_and_audit(&row, project_id) {
                Ok(true) => tracing::error!(
                    project_id,
                    "[credential-session-env] refusing to deliver reserved/invalid env-var name {shown:?} (delivered credential {}) - dropped, not delivered. (logged once)",
                    row.id
                ),
                Ok(false) => {}
                Err(e) => tracing::error!(
                    project_id,
                    "[credential-session-env] failed to record the undeliverable notice for {shown:?} (delivered credential {}): {e}",
                    row.id
                ),
            }
            continue;
        }
        match decrypt_secret(row.secret_blob.as_str(), key_path) {
            Ok(plain) => {
                env.insert(name.clone(), plain);
            }
            Err(e) => {
                let why = drop_for_decrypt_failure(project_id, &shown, &row.id, &e);
                drops.push((row.id.clone(), shown.to_string(), why));
            }
        }
    }
    Resolved { env, drops, rows_read }
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use super::*;
    use crate::testing::encrypt_secret;
    use crate::testing::{temp_dir, vectors};

    #[test]
    fn every_probe_name_gets_the_reference_verdict() {
        let v = vectors();
        let rows = v["envNames"].as_array().map(Vec::as_slice).unwrap_or_default();
        assert!(rows.len() > 250);
        for r in rows {
            let name = r["name"].as_str().unwrap_or_default();
            assert_eq!(is_valid_credential_env_var_name(name), r["valid"].as_bool().unwrap_or_default(), "{name:?}");
        }
    }

    #[test]
    fn the_lists_equal_the_reference_lists() {
        let v = vectors();
        let list = |key: &str| -> Vec<String> {
            v["envLists"][key].as_array().map(|a| a.iter().filter_map(|s| s.as_str().map(str::to_owned)).collect()).unwrap_or_default()
        };
        assert_eq!(RESERVED_EXACT.to_vec(), list("exact"));
        assert_eq!(RESERVED_PREFIXES.to_vec(), list("prefixes"));
        assert_eq!(ALLOW_EXACT.to_vec(), list("allow"));
        assert_eq!(describe_reserved_env_var_names(), v["envDescribe"].as_str().unwrap_or_default());
    }

    #[test]
    fn the_owner_rulings_hold() {
        for ok in [
            "NODE_AUTH_TOKEN",
            "AWS_ACCESS_KEY_ID",
            "AZURE_CLIENT_SECRET",
            "GOOGLE_APPLICATION_CREDENTIALS",
            "YARN_NPM_AUTH_TOKEN",
            "CODEX_GITHUB_PERSONAL_ACCESS_TOKEN",
            "MYAPP_OPENAI_KEY",
            "yarn_npm_auth_token",
        ] {
            assert!(is_valid_credential_env_var_name(ok), "{ok}");
        }
        for bad in [
            "UV_INDEX_URL",
            "YARN_NPM_REGISTRY_SERVER",
            "CODEX_HOME",
            "OPENAI_API_KEY",
            "NODE_OPTIONS",
            "APPDATA",
            "LocalAppData",
            "comspec",
            "path",
            "git_dir",
            "pythonpath",
        ] {
            assert!(!is_valid_credential_env_var_name(bad), "{bad}");
        }
    }

    #[test]
    fn the_name_shape_is_absolute() {
        for bad in ["", "1A", "A-B", "A B", "A.B", "é", "A=B", "A\0B", "A\n"] {
            assert!(!is_valid_credential_env_var_name(bad), "{bad:?}");
        }
        assert!(is_valid_credential_env_var_name("_X") && is_valid_credential_env_var_name("a1_b2"));
    }

    struct FakeStore {
        rows: Vec<CredentialSource>,
        list_fails: bool,
        mark_fails: bool,
        marked: RefCell<Vec<String>>,
        /// What the health observation reports as the episode onset.
        missing_since: RefCell<Option<String>>,
        health_fails: bool,
        observations: std::cell::Cell<usize>,
    }

    fn resolve_credential_session_env(s: &FakeStore, project: &str, key: &Path) -> BTreeMap<String, Secret> {
        super::resolve_credential_session_env(s, project, key, &KeyMissingLog::default())
    }

    fn resolve_reporting_drops(s: &FakeStore, project: &str, key: &Path) -> (BTreeMap<String, Secret>, Vec<(String, DecryptDrop)>) {
        let r = resolve_rows(s, project, key);
        (r.env, r.drops.into_iter().map(|(id, _, why)| (id, why)).collect())
    }

    impl CredentialSourceStore for FakeStore {
        type Error = String;
        fn list_sources(&self, _: &str) -> Result<Vec<CredentialSource>, String> {
            if self.list_fails {
                return Err("db down".into());
            }
            Ok(self.rows.clone())
        }
        fn mark_undeliverable_and_audit(&self, source: &CredentialSource, _: &str) -> Result<bool, String> {
            if self.mark_fails {
                return Err("audit failed".into());
            }
            let first = !self.marked.borrow().contains(&source.id);
            self.marked.borrow_mut().push(source.id.clone());
            Ok(first)
        }
        fn observe_key_health(&self, _: &Path) -> Result<Health, String> {
            self.observations.set(self.observations.get() + 1);
            if self.health_fails {
                return Err("meta write failed".into());
            }
            Ok(Health { missing_since: self.missing_since.borrow().clone(), transition: None })
        }
    }

    fn source(id: &str, var: &str, blob: &str) -> CredentialSource {
        CredentialSource { id: id.into(), credential_env_var: var.into(), secret_blob: blob.into(), delivered_at: "t".into() }
    }

    fn store(rows: Vec<CredentialSource>) -> FakeStore {
        FakeStore {
            rows,
            list_fails: false,
            mark_fails: false,
            marked: RefCell::new(vec![]),
            missing_since: RefCell::new(None),
            health_fails: false,
            observations: std::cell::Cell::new(0),
        }
    }

    fn get(env: &BTreeMap<String, Secret>, k: &str) -> Option<String> {
        env.get(k).map(|s| s.as_str().to_owned())
    }

    #[test]
    fn valid_rows_are_decrypted_into_the_env_and_the_newest_of_a_name_wins() {
        let dir = temp_dir("env-ok");
        let key = dir.key();
        let rows = vec![
            source("1", "MYAPP_KEY", &encrypt_secret("old", &key).expect("e")),
            source("2", "OTHER", &encrypt_secret("other", &key).expect("e")),
            source("3", "MYAPP_KEY", &encrypt_secret("new", &key).expect("e")),
        ];
        let env = resolve_credential_session_env(&store(rows), "p", &key);
        assert_eq!((get(&env, "MYAPP_KEY"), get(&env, "OTHER"), env.len()), (Some("new".into()), Some("other".into()), 2));
    }

    #[test]
    fn names_that_clobber_a_js_object_are_delivered_unlike_the_reference() {
        let dir = temp_dir("env-proto");
        let key = dir.key();
        let rows = ["__proto__", "constructor", "toString"].map(|n| source(n, n, &encrypt_secret(&format!("v-{n}"), &key).expect("e")));
        let env = resolve_credential_session_env(&store(rows.to_vec()), "p", &key);
        for n in ["__proto__", "constructor", "toString"] {
            assert_eq!(get(&env, n), Some(format!("v-{n}")), "{n}");
        }
    }

    #[test]
    fn a_reserved_name_is_dropped_and_marked_once_without_blocking_its_siblings() {
        let dir = temp_dir("env-reserved");
        let key = dir.key();
        let rows = vec![
            source("1", "PATH", &encrypt_secret("evil", &key).expect("e")),
            source("2", "GOOD", &encrypt_secret("fine", &key).expect("e")),
        ];
        let s = store(rows);
        let first = resolve_credential_session_env(&s, "p", &key);
        let second = resolve_credential_session_env(&s, "p", &key);
        assert_eq!((get(&first, "GOOD"), get(&first, "PATH")), (Some("fine".into()), None));
        assert_eq!(second.len(), 1);
        assert_eq!(s.marked.borrow().as_slice(), ["1", "1"], "asked each time; the store answers true only the first time");
    }

    #[test]
    fn a_failed_audit_write_still_drops_the_row_and_still_delivers_siblings() {
        let dir = temp_dir("env-audit-fail");
        let key = dir.key();
        let mut s = store(vec![
            source("1", "HOME", &encrypt_secret("x", &key).expect("e")),
            source("2", "GOOD", &encrypt_secret("fine", &key).expect("e")),
        ]);
        s.mark_fails = true;
        let env = resolve_credential_session_env(&s, "p", &key);
        assert_eq!((get(&env, "GOOD"), get(&env, "HOME")), (Some("fine".into()), None));
    }

    #[test]
    fn an_undecryptable_blob_drops_only_its_own_row() {
        let dir = temp_dir("env-corrupt");
        let key = dir.key();
        let good = encrypt_secret("fine", &key).expect("e");
        let rows =
            vec![source("1", "BAD", "not-an-envelope"), source("2", "TAMPERED", &good.replace("v1:", "v1:A")), source("3", "GOOD", &good)];
        let env = resolve_credential_session_env(&store(rows), "p", &key);
        assert_eq!((get(&env, "GOOD"), env.len()), (Some("fine".into()), 1));
    }

    #[test]
    fn a_missing_secret_key_drops_every_row_as_key_missing_creates_no_key_and_redelivers_once_restored() {
        let dir = temp_dir("env-key-missing");
        let key = dir.key();
        let rows = vec![
            source("1", "FIRST", &encrypt_secret("one", &key).expect("e")),
            source("2", "BAD", "not-an-envelope"),
            source("3", "SECOND", &encrypt_secret("two", &key).expect("e")),
        ];
        let original = std::fs::read(&key).expect("the key the rows were sealed under");
        std::fs::remove_file(&key).expect("a host restored without secret.key");
        let s = store(rows);
        let (env, drops) = resolve_reporting_drops(&s, "p", &key);
        assert!(env.is_empty());
        assert_eq!(
            drops,
            vec![
                ("1".to_owned(), DecryptDrop::SecretKeyMissing),
                ("2".to_owned(), DecryptDrop::Undecryptable),
                ("3".to_owned(), DecryptDrop::SecretKeyMissing),
            ],
            "a malformed blob is refused before the key is read, so it stays an ordinary decrypt failure"
        );
        assert!(!key.exists(), "nothing minted a replacement key");
        std::fs::write(&key, original).expect("restore the original key bytes");
        let (env, drops) = resolve_reporting_drops(&s, "p", &key);
        assert_eq!((get(&env, "FIRST"), get(&env, "SECOND"), env.len()), (Some("one".into()), Some("two".into()), 2));
        assert_eq!(drops, vec![("2".to_owned(), DecryptDrop::Undecryptable)]);
    }

    #[test]
    fn the_drop_line_for_a_real_key_file_failure_names_no_path_and_the_row_is_still_dropped() {
        let dir = temp_dir("env-drop-line");
        let key = dir.key();
        let blob = encrypt_secret("hunter2", &key).expect("e");
        for (what, plant) in [("wrong length", vec![1u8; 5]), ("a directory", Vec::new())] {
            std::fs::remove_file(&key).or_else(|_| std::fs::remove_dir(&key)).expect("clear the key path");
            if plant.is_empty() {
                std::fs::create_dir(&key).expect("directory at the key path");
            } else {
                std::fs::write(&key, plant).expect("short key");
            }
            let error = crate::decrypt_secret(&blob, &key).expect_err(what);
            let line = undecryptable_line("MYAPP_KEY", "row-1", &error);
            let name = dir.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            assert!(!line.contains(&name) && !line.contains(&*dir.to_string_lossy()), "{what}: {line}");
            let (env, drops) = resolve_reporting_drops(&store(vec![source("row-1", "MYAPP_KEY", &blob)]), "p", &key);
            assert_eq!((env.len(), drops), (0, vec![("row-1".to_owned(), DecryptDrop::Undecryptable)]), "{what}");
        }
    }

    #[test]
    fn a_wrong_key_is_an_auth_failure_not_a_missing_key() {
        let dir = temp_dir("env-wrong-key");
        let key = dir.key();
        let blob = encrypt_secret("x", &key).expect("e");
        std::fs::write(&key, [9u8; 32]).expect("another key");
        let (env, drops) = resolve_reporting_drops(&store(vec![source("1", "A", &blob)]), "p", &key);
        assert_eq!((env.len(), drops), (0, vec![("1".to_owned(), DecryptDrop::Undecryptable)]));
    }

    #[test]
    fn a_failed_read_delivers_nothing_and_does_not_panic() {
        let dir = temp_dir("env-read-fail");
        let key = dir.key();
        let mut s = store(vec![source("1", "GOOD", &encrypt_secret("fine", &key).expect("e"))]);
        s.list_fails = true;
        assert!(resolve_credential_session_env(&s, "p", &key).is_empty());
    }

    #[test]
    fn the_delivered_env_never_prints_a_secret() {
        let dir = temp_dir("env-debug");
        let key = dir.key();
        let env =
            resolve_credential_session_env(&store(vec![source("1", "GOOD", &encrypt_secret("hunter2", &key).expect("e"))]), "p", &key);
        assert!(!format!("{env:?}").contains("hunter2"));
    }

    fn observed(since: Option<&str>) -> Observed {
        Observed::Since(since.map(str::to_owned))
    }

    #[test]
    fn the_dropped_rows_line_is_due_once_per_episode_and_project() {
        let log = KeyMissingLog::default();
        assert!(log.take_turn(&observed(Some("t1")), "a", true), "first drop of the episode for a");
        assert!(!log.take_turn(&observed(Some("t1")), "a", true), "the same episode and project again");
        assert!(log.take_turn(&observed(Some("t1")), "b", true), "another project of the same episode");
        assert!(!log.take_turn(&observed(Some("t1")), "a", true), "b did not reset a");
        assert!(log.take_turn(&observed(Some("t2")), "a", true), "a new onset starts a new episode");
        assert!(!log.take_turn(&observed(Some("t2")), "a", true));
    }

    #[test]
    fn a_call_with_no_dropped_rows_does_not_spend_the_latch() {
        let log = KeyMissingLog::default();
        assert!(!log.take_turn(&observed(Some("t1")), "a", false));
        assert!(log.take_turn(&observed(Some("t1")), "a", true), "the drop that follows is still the first of the episode");
    }

    #[test]
    fn ending_the_episode_empties_the_latch_so_the_next_episode_logs_again() {
        let log = KeyMissingLog::default();
        assert!(log.take_turn(&observed(Some("t1")), "a", true));
        assert!(!log.take_turn(&observed(None), "a", false), "outside an episode nothing is due");
        assert!(log.take_turn(&observed(Some("t1")), "a", true), "the same onset after a gap is a fresh episode to the latch");
    }

    #[test]
    fn a_failed_observation_leaves_the_line_unlatched_every_time() {
        let log = KeyMissingLog::default();
        for _ in 0..3 {
            assert!(log.take_turn(&Observed::Failed, "a", true));
        }
    }

    #[test]
    fn the_dropped_rows_line_names_ten_variables_and_counts_the_rest() {
        let names: Vec<String> = (1..=12).map(|i| format!("V{i}")).collect();
        let line = key_missing_drops_line("proj", &names);
        assert!(line.starts_with("[credential-session-env] 12 credential(s) for project proj undeliverable: secret key missing (secret.key not found) — dropped, not delivered: \"V1\", "), "{line}");
        assert!(
            line.ends_with("\"V10\" and 2 more. Logged once per project per episode; every spawn drops them until the key is back."),
            "{line}"
        );
        assert!(!line.contains("V11"));
        let few = key_missing_drops_line("proj", &names[..2]);
        assert!(few.contains("dropped, not delivered: \"V1\", \"V2\". Logged once"), "{few}");
    }

    #[test]
    fn the_health_state_is_observed_once_per_resolve_that_read_rows_and_never_for_an_empty_or_failed_read() {
        let dir = temp_dir("env-observe");
        let key = dir.key();
        let blob = encrypt_secret("x", &key).expect("e");
        let s = store(vec![source("1", "A", &blob), source("2", "B", &blob)]);
        resolve_credential_session_env(&s, "p", &key);
        assert_eq!(s.observations.get(), 1, "once per resolve, not once per row");
        let empty = store(vec![]);
        resolve_credential_session_env(&empty, "p", &key);
        assert_eq!(empty.observations.get(), 0, "no rows read, nothing observed");
        let mut failed = store(vec![source("1", "A", &blob)]);
        failed.list_fails = true;
        resolve_credential_session_env(&failed, "p", &key);
        assert_eq!(failed.observations.get(), 0);
    }

    #[test]
    fn a_failed_observation_never_blocks_the_spawn_or_the_delivery() {
        let dir = temp_dir("env-observe-fail");
        let key = dir.key();
        let mut s = store(vec![source("1", "A", &encrypt_secret("ok", &key).expect("e"))]);
        s.health_fails = true;
        assert_eq!(get(&resolve_credential_session_env(&s, "p", &key), "A"), Some("ok".into()));
        assert_eq!(s.observations.get(), 1);
    }

    #[test]
    fn a_missing_key_never_marks_a_row_or_creates_a_key() {
        let dir = temp_dir("env-no-mark");
        let key = dir.key();
        let blob = encrypt_secret("x", &key).expect("e");
        std::fs::remove_file(&key).expect("restored host without the key");
        let s = store(vec![source("1", "A", &blob)]);
        *s.missing_since.borrow_mut() = Some("t1".into());
        let log = KeyMissingLog::default();
        super::resolve_credential_session_env(&s, "p", &key, &log);
        super::resolve_credential_session_env(&s, "p", &key, &log);
        assert!(s.marked.borrow().is_empty(), "the permanent undeliverable mark is never used for a missing key");
        assert!(!key.exists());
        assert_eq!(log.0.lock().expect("lock").logged.len(), 1, "one (episode, project) pair latched across two resolves");
    }
}
