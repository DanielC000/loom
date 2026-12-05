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

use std::collections::BTreeMap;
use std::fmt::Display;
use std::path::Path;

use loom_contract::secret::Secret;

use crate::envelope::decrypt_secret;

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
}

/// `{ENV_VAR: plaintext}` for a spawn's environment. Fails closed at every layer and never blocks a spawn: a failed read yields
/// nothing for the project, a reserved or malformed name or an undecryptable blob drops only its own row, and each is logged.
/// Rows arrive oldest first, so a rotated key (the same name asked twice) has its newest delivery win. Blocking (reads the key
/// file): call it off the async runtime.
pub fn resolve_credential_session_env<S: CredentialSourceStore>(store: &S, project_id: &str, key_path: &Path) -> BTreeMap<String, Secret> {
    let mut env = BTreeMap::new();
    let rows = match store.list_sources(project_id) {
        Ok(rows) => rows,
        Err(e) => {
            tracing::error!(
                project_id,
                "[credential-session-env] failed to read credential rows: {e} - no credentials delivered this spawn."
            );
            return env;
        }
    };
    for row in rows {
        let name = &row.credential_env_var;
        if !is_valid_credential_env_var_name(name) {
            match store.mark_undeliverable_and_audit(&row, project_id) {
                Ok(true) => tracing::error!(
                    project_id,
                    "[credential-session-env] refusing to deliver reserved/invalid env-var name {name:?} (delivered credential {}) - dropped, not delivered. (logged once)",
                    row.id
                ),
                Ok(false) => {}
                Err(e) => tracing::error!(
                    project_id,
                    "[credential-session-env] failed to record the undeliverable notice for {name:?} (delivered credential {}): {e}",
                    row.id
                ),
            }
            continue;
        }
        match decrypt_secret(row.secret_blob.as_str(), key_path) {
            Ok(plain) => {
                env.insert(name.clone(), plain);
            }
            Err(e) => tracing::error!(
                project_id,
                "[credential-session-env] failed to decrypt stored credential for {name:?} (delivered credential {}): {e} - dropped, not delivered.",
                row.id
            ),
        }
    }
    env
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use super::*;
    use crate::envelope::encrypt_secret;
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
    }

    fn source(id: &str, var: &str, blob: &str) -> CredentialSource {
        CredentialSource { id: id.into(), credential_env_var: var.into(), secret_blob: blob.into(), delivered_at: "t".into() }
    }

    fn store(rows: Vec<CredentialSource>) -> FakeStore {
        FakeStore { rows, list_fails: false, mark_fails: false, marked: RefCell::new(vec![]) }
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
}
