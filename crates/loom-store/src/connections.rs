//! The connection row: the credential store's table. The store holds ciphertext it never opens; validation, encryption and
//! every rule about which edit is allowed belong to the connections subsystem.
//!
//! TS: `listConnections` to `updateConnection` (db.ts 6520 to 6651). `provisionConnection`'s look-up-by-name then
//! create-or-rotate is two store calls here as in TS (no UNIQUE on `name`), so two concurrent provisions of one new name
//! can both create a row; the TS handlers are serialized by the event loop only between awaits, and the answer path
//! awaits, so the window exists there too (see `docs/cutover-notes.md`). The REST create has no such window: `connection_create_sealed`
//! checks the name, seals the secret and inserts in one transaction.

use loom_contract::connection::edit::CodexUsers;
pub use loom_contract::connection::ConnectionPatch;
use loom_contract::connection::ConnectionRow;
use loom_contract::enums::ConnectionAuthScheme;
use loom_contract::secret::{SealedProbe, Secret};
use rusqlite::{named_params, Connection, OptionalExtension, Row};

use crate::events::{self, EventInput};
use crate::migrate::new_id;
use crate::profiles::{self, codex_provider};
use crate::repo::{flag, in_tx, query_all, Sets};
use crate::sealed::SealedRows;
use crate::time::iso_now;
use crate::{Store, StoreError};

fn connection(r: &Row<'_>) -> rusqlite::Result<ConnectionRow> {
    let on = |col: &str| -> rusqlite::Result<bool> { Ok(r.get::<_, i64>(col)? == 1) };
    Ok(ConnectionRow {
        id: r.get("id")?,
        name: r.get("name")?,
        host: r.get("host")?,
        auth_scheme: ConnectionAuthScheme::from(r.get::<_, String>("auth_scheme")?.as_str()),
        secret_blob: r.get::<_, String>("secret_blob")?.into(),
        created_at: r.get("created_at")?,
        provider: r.get("provider")?,
        client_id: r.get("client_id")?,
        auth_url: r.get("auth_url")?,
        token_url: r.get("token_url")?,
        scopes: r.get("scopes")?,
        token_expires_at: r.get("token_expires_at")?,
        oauth_needs_reauth: on("oauth_needs_reauth")?,
        project_id: r.get("project_id")?,
        ssh_port: r.get("ssh_port")?,
        ssh_user: r.get("ssh_user")?,
        ssh_host_key_fingerprint: r.get("ssh_host_key_fingerprint")?,
        ssh_read_only: r.get::<_, i64>("ssh_read_only")? != 0,
        ssh_shell_syntax: on("ssh_shell_syntax")?,
        ssh_command_allowlist: r.get("ssh_command_allowlist")?,
        ssh_risky_patterns: r.get("ssh_risky_patterns")?,
        allow_plain_http: on("allow_plain_http")?,
        api_key_header: r.get("api_key_header")?,
    })
}

pub(crate) fn list(conn: &Connection) -> Result<Vec<ConnectionRow>, StoreError> {
    query_all(conn, "SELECT * FROM connections ORDER BY created_at, rowid", [], connection)
}

pub(crate) fn get(conn: &Connection, id: &str) -> Result<Option<ConnectionRow>, StoreError> {
    Ok(conn.query_row("SELECT * FROM connections WHERE id = ?", [id], connection).optional()?)
}

/// An exact, case-sensitive match across every scope; the caller owns what a match in another scope means.
pub(crate) fn get_by_name(conn: &Connection, name: &str) -> Result<Option<ConnectionRow>, StoreError> {
    Ok(conn.query_row("SELECT * FROM connections WHERE name = ? ORDER BY created_at, rowid LIMIT 1", [name], connection).optional()?)
}

/// What a create supplies. The secret arrives already encrypted. The oauth fields are non-secret metadata, the ssh
/// fields belong to `ssh` rows, and each omitted field takes the stored default.
#[derive(Debug, Clone)]
pub struct NewConnection {
    pub name: String,
    pub host: String,
    pub auth_scheme: ConnectionAuthScheme,
    pub secret_blob: Secret,
    pub provider: Option<String>,
    pub client_id: Option<String>,
    pub auth_url: Option<String>,
    pub token_url: Option<String>,
    pub scopes: Option<String>,
    /// `None` is a global connection.
    pub project_id: Option<String>,
    pub ssh_port: Option<i64>,
    pub ssh_user: Option<String>,
    pub ssh_host_key_fingerprint: Option<String>,
    /// `None` is read-only.
    pub ssh_read_only: Option<bool>,
    pub ssh_shell_syntax: bool,
    pub ssh_command_allowlist: Option<String>,
    pub ssh_risky_patterns: Option<String>,
    pub allow_plain_http: bool,
    pub api_key_header: Option<String>,
}

impl NewConnection {
    pub fn new(name: &str, host: &str, auth_scheme: ConnectionAuthScheme, secret_blob: &str) -> Self {
        Self {
            name: name.into(),
            host: host.into(),
            auth_scheme,
            secret_blob: secret_blob.into(),
            provider: None,
            client_id: None,
            auth_url: None,
            token_url: None,
            scopes: None,
            project_id: None,
            ssh_port: None,
            ssh_user: None,
            ssh_host_key_fingerprint: None,
            ssh_read_only: None,
            ssh_shell_syntax: false,
            ssh_command_allowlist: None,
            ssh_risky_patterns: None,
            allow_plain_http: false,
            api_key_header: None,
        }
    }
}

/// A fresh row: new id and time, no token expiry, no reauth flag.
pub(crate) fn create(conn: &Connection, new: NewConnection) -> Result<ConnectionRow, StoreError> {
    let id = new_id();
    conn.execute(
        "INSERT INTO connections (id, name, host, auth_scheme, secret_blob, created_at, provider, client_id, auth_url, token_url,
            scopes, token_expires_at, oauth_needs_reauth, project_id, ssh_port, ssh_user, ssh_host_key_fingerprint, ssh_read_only,
            ssh_shell_syntax, ssh_command_allowlist, ssh_risky_patterns, allow_plain_http, api_key_header)
         VALUES (@id, @name, @host, @scheme, @secret, @now, @provider, @client_id, @auth_url, @token_url, @scopes, NULL, 0,
            @project_id, @ssh_port, @ssh_user, @fingerprint, @read_only, @shell, @allowlist, @risky, @plain_http, @header)",
        named_params! {
            "@id": id,
            "@name": new.name,
            "@host": new.host,
            "@scheme": new.auth_scheme.as_str(),
            "@secret": new.secret_blob.as_str(),
            "@now": iso_now(),
            "@provider": new.provider,
            "@client_id": new.client_id,
            "@auth_url": new.auth_url,
            "@token_url": new.token_url,
            "@scopes": new.scopes,
            "@project_id": new.project_id,
            "@ssh_port": new.ssh_port,
            "@ssh_user": new.ssh_user,
            "@fingerprint": new.ssh_host_key_fingerprint,
            "@read_only": flag(new.ssh_read_only.unwrap_or(true)),
            "@shell": flag(new.ssh_shell_syntax),
            "@allowlist": new.ssh_command_allowlist.unwrap_or_else(|| "[]".into()),
            "@risky": new.ssh_risky_patterns.unwrap_or_else(|| "[]".into()),
            "@plain_http": flag(new.allow_plain_http),
            "@header": new.api_key_header,
        },
    )?;
    get(conn, &id)?.ok_or(StoreError::Sqlite(rusqlite::Error::QueryReturnedNoRows))
}

pub(crate) fn delete(conn: &Connection, id: &str) -> Result<(), StoreError> {
    conn.execute("DELETE FROM connections WHERE id = ?", [id])?;
    Ok(())
}

/// A fresh token set after a consent exchange or a refresh: it also clears the needs-reauth flag.
pub(crate) fn update_tokens(conn: &Connection, id: &str, secret_blob: &str, token_expires_at: Option<&str>) -> Result<(), StoreError> {
    conn.execute(
        "UPDATE connections SET secret_blob = ?, token_expires_at = ?, oauth_needs_reauth = 0 WHERE id = ?",
        rusqlite::params![secret_blob, token_expires_at, id],
    )?;
    Ok(())
}

/// Rotates an api-key or bearer secret in place. Leaves the oauth columns alone; never aim it at an oauth2 row.
pub(crate) fn update_secret(conn: &Connection, id: &str, secret_blob: &str) -> Result<(), StoreError> {
    conn.execute("UPDATE connections SET secret_blob = ? WHERE id = ?", rusqlite::params![secret_blob, id])?;
    Ok(())
}

pub(crate) fn mark_needs_reauth(conn: &Connection, id: &str) -> Result<(), StoreError> {
    conn.execute("UPDATE connections SET oauth_needs_reauth = 1 WHERE id = ?", [id])?;
    Ok(())
}

/// An `ssh` row's usage config; the two JSON strings arrive already validated.
pub(crate) fn update_ssh_config(
    conn: &Connection,
    id: &str,
    read_only: bool,
    command_allowlist: &str,
    risky_patterns: &str,
) -> Result<(), StoreError> {
    conn.execute(
        "UPDATE connections SET ssh_read_only = ?, ssh_command_allowlist = ?, ssh_risky_patterns = ? WHERE id = ?",
        rusqlite::params![flag(read_only), command_allowlist, risky_patterns, id],
    )?;
    Ok(())
}

/// The owner edit writes the whitelist `ConnectionPatch` names; the connections subsystem validates it before this runs.
pub(crate) fn update(conn: &Connection, id: &str, patch: &ConnectionPatch) -> Result<(), StoreError> {
    let mut sets = Sets::default();
    sets.set_opt("name", patch.name.clone())
        .set_opt("host", patch.host.clone())
        .set_opt("auth_scheme", patch.auth_scheme.as_ref().map(|s| s.as_str().to_owned()))
        .set_opt("secret_blob", patch.secret_blob.as_ref().map(|s| s.as_str().to_owned()))
        .set_opt("allow_plain_http", patch.allow_plain_http.map(flag))
        .set_maybe("api_key_header", patch.api_key_header.clone())
        .set_opt("ssh_port", patch.ssh_port)
        .set_opt("ssh_user", patch.ssh_user.clone())
        .set_opt("ssh_host_key_fingerprint", patch.ssh_host_key_fingerprint.clone())
        .set_opt("ssh_read_only", patch.ssh_read_only.map(flag))
        .set_opt("ssh_shell_syntax", patch.ssh_shell_syntax.map(flag))
        .set_opt("ssh_command_allowlist", patch.ssh_command_allowlist.clone())
        .set_opt("ssh_risky_patterns", patch.ssh_risky_patterns.clone());
    sets.run(conn, "connections", id)?;
    Ok(())
}

/// The ids a credential answer provisioned a connection for. An id may name a connection revoked since; the caller intersects.
pub(crate) fn auto_provisioned_ids(conn: &Connection) -> Result<Vec<String>, StoreError> {
    query_all(conn, "SELECT DISTINCT provision_connection_id AS id FROM questions WHERE provision_connection_id IS NOT NULL", [], |r| {
        r.get("id")
    })
}

/// The answer of a create that checks the name, seals the secret and inserts in one transaction.
#[derive(Debug)]
pub enum CreateOutcome<E> {
    NameTaken,
    SealFailed(E),
    Created(Box<ConnectionRow>),
}

/// The name check, the sealing and the insert are one transaction, so no other write can land between the check and the insert. The name is
/// judged first (a taken name is refused before the key file is touched), as the reference does. `new.secret_blob` is replaced by what `seal` returns.
/// `seal` is handed the sealed-row probe over this transaction, so the answer cannot go stale before the insert. @decision 6ad95cfe
fn create_if_name_free<E>(
    conn: &Connection,
    mut new: NewConnection,
    seal: impl FnOnce(&dyn SealedProbe) -> Result<Secret, E>,
) -> Result<CreateOutcome<E>, StoreError> {
    in_tx(conn, |tx| {
        if get_by_name(tx, &new.name)?.is_some() {
            return Ok(CreateOutcome::NameTaken);
        }
        match seal(&SealedRows(tx)) {
            Err(fault) => Ok(CreateOutcome::SealFailed(fault)),
            Ok(sealed) => {
                new.secret_blob = sealed;
                create(tx, new).map(|row| CreateOutcome::Created(Box::new(row)))
            }
        }
    })
}

/// What an edit decided: the columns to write (none when nothing changed) and the audit event to append in the same transaction.
#[derive(Debug, Default)]
pub struct ConnectionEditPlan {
    pub patch: Option<ConnectionPatch>,
    pub event: Option<EventInput>,
}

/// The id of the oldest connection holding exactly this name, read inside the edit's transaction.
pub type NameOwner<'a> = dyn Fn(&str) -> Result<Option<String>, StoreError> + 'a;

/// The profiles and resumable sessions whose codex provider names this connection id, read inside the edit's transaction.
pub type CodexUsersOf<'a> = dyn Fn(&str) -> Result<CodexUsers, StoreError> + 'a;

/// What an edit's planner may read, inside the edit's own transaction.
pub struct EditReads<'a> {
    pub name_owner: &'a NameOwner<'a>,
    pub codex_users: &'a CodexUsersOf<'a>,
    pub sealed: &'a dyn SealedProbe,
}

fn codex_users(conn: &Connection, id: &str) -> Result<CodexUsers, StoreError> {
    let names = |cp: &loom_contract::agent::CodexProvider| cp.connection_id.as_deref() == Some(id);
    let profiles = profiles::list(conn)?.into_iter().filter_map(|p| p.codex_provider.filter(names).map(|cp| (p.name, cp))).collect();
    let pinned = query_all(
        conn,
        "SELECT id, codex_provider FROM sessions WHERE codex_provider IS NOT NULL AND archived_at IS NULL AND resumability != 'dead'",
        [],
        |r| Ok((r.get::<_, String>("id")?, r.get::<_, Option<String>>("codex_provider")?)),
    )?;
    let sessions = pinned.into_iter().filter_map(|(sid, raw)| codex_provider(raw).filter(names).map(|cp| (sid, cp))).collect();
    Ok(CodexUsers { profiles, sessions })
}

pub(crate) fn edit<E>(
    conn: &Connection,
    id: &str,
    plan: impl FnOnce(Option<&ConnectionRow>, &EditReads<'_>) -> Result<ConnectionEditPlan, E>,
) -> Result<Result<ConnectionRow, E>, StoreError> {
    in_tx(conn, |tx| {
        let row = get(tx, id)?;
        let owner_of = |name: &str| get_by_name(tx, name).map(|found| found.map(|r| r.id));
        let users_of = |connection_id: &str| codex_users(tx, connection_id);
        let reads = EditReads { name_owner: &owner_of, codex_users: &users_of, sealed: &SealedRows(tx) };
        let planned = match plan(row.as_ref(), &reads) {
            Ok(planned) => planned,
            Err(refused) => return Ok(Err(refused)),
        };
        if let Some(patch) = &planned.patch {
            update(tx, id, patch)?;
        }
        if let Some(event) = &planned.event {
            events::append(tx, &event.as_new())?;
        }
        let after = get(tx, id)?.ok_or(StoreError::Sqlite(rusqlite::Error::QueryReturnedNoRows))?;
        Ok(Ok(after))
    })
}

impl Store {
    /// One transaction: read the row, let `plan` judge the edit against it, then write the patch and append the audit event. A refused
    /// plan writes nothing and comes back as the planner's own error; a store failure rolls everything back.
    pub async fn connection_edit<E: Send + 'static>(
        &self,
        id: String,
        plan: impl FnOnce(Option<&ConnectionRow>, &EditReads<'_>) -> Result<ConnectionEditPlan, E> + Send + 'static,
    ) -> Result<Result<ConnectionRow, E>, StoreError> {
        self.call(move |conn| edit(conn, &id, plan)).await
    }

    /// Creates a connection unless its exact name is taken, sealing the secret inside the same transaction. `seal` runs on the store thread.
    pub async fn connection_create_sealed<E: Send + 'static>(
        &self,
        new: NewConnection,
        seal: impl FnOnce(&dyn SealedProbe) -> Result<Secret, E> + Send + 'static,
    ) -> Result<CreateOutcome<E>, StoreError> {
        self.call(move |conn| create_if_name_free(conn, new, seal)).await
    }

    pub async fn connection_auto_provisioned_ids(&self) -> Result<Vec<String>, StoreError> {
        self.call(auto_provisioned_ids).await
    }

    pub async fn connections_list(&self) -> Result<Vec<ConnectionRow>, StoreError> {
        self.call(list).await
    }

    pub async fn connection_get(&self, id: String) -> Result<Option<ConnectionRow>, StoreError> {
        self.call(move |conn| get(conn, &id)).await
    }

    pub async fn connection_get_by_name(&self, name: String) -> Result<Option<ConnectionRow>, StoreError> {
        self.call(move |conn| get_by_name(conn, &name)).await
    }

    pub async fn connection_create(&self, new: NewConnection) -> Result<ConnectionRow, StoreError> {
        self.call(move |conn| create(conn, new)).await
    }

    pub async fn connection_delete(&self, id: String) -> Result<(), StoreError> {
        self.call(move |conn| delete(conn, &id)).await
    }

    pub async fn connection_update_tokens(
        &self,
        id: String,
        secret_blob: String,
        token_expires_at: Option<String>,
    ) -> Result<(), StoreError> {
        self.call(move |conn| update_tokens(conn, &id, &secret_blob, token_expires_at.as_deref())).await
    }

    pub async fn connection_update_secret(&self, id: String, secret_blob: String) -> Result<(), StoreError> {
        self.call(move |conn| update_secret(conn, &id, &secret_blob)).await
    }

    pub async fn connection_mark_needs_reauth(&self, id: String) -> Result<(), StoreError> {
        self.call(move |conn| mark_needs_reauth(conn, &id)).await
    }

    pub async fn connection_update_ssh_config(
        &self,
        id: String,
        read_only: bool,
        command_allowlist: String,
        risky_patterns: String,
    ) -> Result<(), StoreError> {
        self.call(move |conn| update_ssh_config(conn, &id, read_only, &command_allowlist, &risky_patterns)).await
    }

    pub async fn connection_update(&self, id: String, patch: ConnectionPatch) -> Result<(), StoreError> {
        self.call(move |conn| update(conn, &id, &patch)).await
    }
}

#[cfg(test)]
mod tests {
    use loom_contract::maybe::Maybe;

    use super::*;
    use crate::testing::{booted, insert_project, insert_row, mem, race, seed_session};

    fn api_key_row(name: &str) -> NewConnection {
        NewConnection::new(name, "api.example.com", ConnectionAuthScheme::ApiKey, "cipher")
    }

    #[test]
    fn a_created_row_has_the_stored_defaults_and_reads_back() {
        let conn = mem();
        let row = create(&conn, api_key_row("gh")).unwrap();
        assert_eq!((row.name.as_str(), row.auth_scheme.clone(), row.secret_blob.as_str()), ("gh", ConnectionAuthScheme::ApiKey, "cipher"));
        assert_eq!((row.oauth_needs_reauth, row.token_expires_at.clone(), row.project_id.clone()), (false, None, None));
        assert_eq!((row.ssh_read_only, row.ssh_shell_syntax, row.allow_plain_http), (true, false, false));
        assert_eq!((row.ssh_command_allowlist.as_str(), row.ssh_risky_patterns.as_str()), ("[]", "[]"));
        assert_eq!(get(&conn, &row.id).unwrap(), Some(row));
    }

    #[test]
    fn a_formatted_row_request_or_patch_never_contains_the_secret_bytes() {
        let conn = mem();
        let new = NewConnection::new("s", "h", ConnectionAuthScheme::ApiKey, "CIPHER-5d1");
        let patch = ConnectionPatch { secret_blob: Some("CIPHER-5d1".into()), ..Default::default() };
        let row = create(&conn, new.clone()).unwrap();
        let shown = format!("{new:?} {row:?} {patch:?}");
        assert!(!shown.contains("CIPHER-5d1") && shown.contains("<redacted>"), "{shown}");
    }

    #[test]
    fn an_ssh_row_keeps_its_own_fields() {
        let conn = mem();
        insert_project(&conn, "p");
        let mut new = NewConnection::new("box", "10.0.0.1", ConnectionAuthScheme::Ssh, "k");
        new.project_id = Some("p".into());
        new.ssh_port = Some(2222);
        new.ssh_user = Some("deploy".into());
        new.ssh_host_key_fingerprint = Some("SHA256:abc".into());
        new.ssh_read_only = Some(false);
        new.ssh_shell_syntax = true;
        new.ssh_command_allowlist = Some("[\"ls\"]".into());
        new.api_key_header = Some("X-Key".into());
        new.allow_plain_http = true;
        let row = create(&conn, new).unwrap();
        assert_eq!(
            (row.ssh_port, row.ssh_user.as_deref(), row.ssh_read_only, row.ssh_shell_syntax),
            (Some(2222), Some("deploy"), false, true)
        );
        assert_eq!(
            (row.project_id.as_deref(), row.ssh_command_allowlist.as_str(), row.api_key_header.as_deref(), row.allow_plain_http),
            (Some("p"), "[\"ls\"]", Some("X-Key"), true)
        );
    }

    #[test]
    fn only_an_explicit_zero_is_read_write_and_only_an_explicit_one_allows_plain_http() {
        let conn = mem();
        insert_row(&conn, "connections", &[("id", "c"), ("auth_scheme", "ssh"), ("ssh_read_only", "2"), ("allow_plain_http", "2")]);
        let row = get(&conn, "c").unwrap().unwrap();
        assert_eq!((row.ssh_read_only, row.allow_plain_http), (true, false));
        conn.execute("UPDATE connections SET ssh_read_only = 0, allow_plain_http = 1", []).unwrap();
        let row = get(&conn, "c").unwrap().unwrap();
        assert_eq!((row.ssh_read_only, row.allow_plain_http), (false, true));
    }

    #[test]
    fn name_lookup_is_exact_case_sensitive_and_takes_the_oldest_row() {
        let conn = mem();
        let first = create(&conn, api_key_row("Gh")).unwrap();
        create(&conn, api_key_row("Gh")).unwrap();
        assert_eq!(get_by_name(&conn, "Gh").unwrap().map(|r| r.id), Some(first.id));
        assert_eq!(get_by_name(&conn, "gh").unwrap(), None);
        assert_eq!(list(&conn).unwrap().len(), 2);
    }

    #[test]
    fn token_updates_clear_the_reauth_flag_and_a_secret_rotation_leaves_the_oauth_columns() {
        let conn = mem();
        let row = create(&conn, NewConnection::new("g", "h", ConnectionAuthScheme::Oauth2, "c0")).unwrap();
        mark_needs_reauth(&conn, &row.id).unwrap();
        update_secret(&conn, &row.id, "c1").unwrap();
        let after = get(&conn, &row.id).unwrap().unwrap();
        assert_eq!((after.secret_blob.as_str(), after.oauth_needs_reauth), ("c1", true));
        update_tokens(&conn, &row.id, "c2", Some("2030-01-01T00:00:00.000Z")).unwrap();
        let after = get(&conn, &row.id).unwrap().unwrap();
        assert_eq!(
            (after.secret_blob.as_str(), after.oauth_needs_reauth, after.token_expires_at.as_deref()),
            ("c2", false, Some("2030-01-01T00:00:00.000Z"))
        );
        update_tokens(&conn, &row.id, "c3", None).unwrap();
        assert_eq!(get(&conn, &row.id).unwrap().unwrap().token_expires_at, None);
    }

    #[test]
    fn the_owner_edit_writes_named_fields_only_and_null_resets_the_header() {
        let conn = mem();
        let mut new = api_key_row("a");
        new.api_key_header = Some("X-Old".into());
        let row = create(&conn, new).unwrap();
        update(&conn, &row.id, &ConnectionPatch::default()).unwrap();
        assert_eq!(get(&conn, &row.id).unwrap(), Some(row.clone()));

        let patch = ConnectionPatch {
            name: Some("b".into()),
            auth_scheme: Some(ConnectionAuthScheme::Bearer),
            allow_plain_http: Some(true),
            ssh_read_only: Some(false),
            api_key_header: Maybe::Null,
            ..Default::default()
        };
        update(&conn, &row.id, &patch).unwrap();
        let got = get(&conn, &row.id).unwrap().unwrap();
        assert_eq!(
            (got.name.as_str(), got.auth_scheme.clone(), got.allow_plain_http, got.ssh_read_only, got.api_key_header.clone()),
            ("b", ConnectionAuthScheme::Bearer, true, false, None)
        );
        assert_eq!(
            (got.host.as_str(), got.secret_blob.as_str(), got.created_at.as_str()),
            (row.host.as_str(), "cipher", row.created_at.as_str())
        );

        update_ssh_config(&conn, &row.id, true, "[\"a\"]", "[\"b\"]").unwrap();
        let got = get(&conn, &row.id).unwrap().unwrap();
        assert_eq!((got.ssh_read_only, got.ssh_command_allowlist.as_str(), got.ssh_risky_patterns.as_str()), (true, "[\"a\"]", "[\"b\"]"));
        delete(&conn, &row.id).unwrap();
        delete(&conn, &row.id).unwrap();
        assert_eq!(get(&conn, &row.id).unwrap(), None);
    }

    fn rename_plan(name: &str) -> ConnectionEditPlan {
        ConnectionEditPlan {
            patch: Some(ConnectionPatch { name: Some(name.into()), ..Default::default() }),
            event: Some(EventInput {
                kind: "connection_updated".into(),
                detail: serde_json::json!({ "fields": ["name"] }),
                ..Default::default()
            }),
        }
    }

    fn event_count(conn: &Connection) -> i64 {
        conn.query_row("SELECT COUNT(*) FROM orchestration_events WHERE kind = 'connection_updated'", [], |r| r.get(0)).unwrap()
    }

    #[test]
    fn an_edit_writes_the_patch_and_its_audit_event_together_and_returns_the_row_after() {
        let conn = mem();
        let row = create(&conn, api_key_row("a")).unwrap();
        let after = edit::<()>(&conn, &row.id, |found, _| {
            assert_eq!(found.map(|r| r.name.as_str()), Some("a"));
            Ok(rename_plan("b"))
        })
        .unwrap()
        .unwrap();
        assert_eq!((after.name.as_str(), event_count(&conn)), ("b", 1));
    }

    #[test]
    fn a_refused_plan_writes_neither_the_row_nor_an_event() {
        let conn = mem();
        let row = create(&conn, api_key_row("a")).unwrap();
        let refused = edit(&conn, &row.id, |_, _| Err::<ConnectionEditPlan, _>("no")).unwrap();
        assert_eq!(refused.unwrap_err(), "no");
        assert_eq!((get(&conn, &row.id).unwrap().unwrap().name, event_count(&conn)), ("a".to_owned(), 0));
    }

    #[test]
    fn a_plan_without_a_patch_still_audits_and_one_without_an_event_does_not() {
        let conn = mem();
        let row = create(&conn, api_key_row("a")).unwrap();
        edit::<()>(&conn, &row.id, |_, _| Ok(ConnectionEditPlan { patch: None, event: rename_plan("x").event })).unwrap().unwrap();
        edit::<()>(&conn, &row.id, |_, _| Ok(ConnectionEditPlan { patch: rename_plan("y").patch, event: None })).unwrap().unwrap();
        assert_eq!((get(&conn, &row.id).unwrap().unwrap().name, event_count(&conn)), ("y".to_owned(), 1));
    }

    #[test]
    fn a_failing_event_append_rolls_the_patch_back() {
        let conn = mem();
        let row = create(&conn, api_key_row("a")).unwrap();
        conn.execute("DROP TABLE orchestration_events", []).unwrap();
        let outcome = edit::<()>(&conn, &row.id, |_, _| Ok(rename_plan("b")));
        assert!(outcome.is_err());
        assert_eq!(get(&conn, &row.id).unwrap().unwrap().name, "a");
    }

    #[test]
    fn the_planner_sees_a_missing_row_and_looks_names_up_inside_the_transaction() {
        let conn = mem();
        let other = create(&conn, api_key_row("taken")).unwrap();
        let seen = edit::<()>(&conn, "ghost", |found, owner| {
            assert!(found.is_none());
            assert_eq!((owner.name_owner)("taken").unwrap(), Some(other.id.clone()));
            assert_eq!((owner.name_owner)("Taken").unwrap(), None);
            Err(())
        })
        .unwrap();
        assert!(seen.is_err());
    }

    #[test]
    fn auto_provisioned_ids_are_the_distinct_provisioned_connection_ids() {
        let conn = mem();
        assert!(auto_provisioned_ids(&conn).unwrap().is_empty());
        conn.execute_batch("PRAGMA foreign_keys = OFF").unwrap();
        insert_row(&conn, "questions", &[("id", "q1"), ("provision_connection_id", "c1")]);
        insert_row(&conn, "questions", &[("id", "q2"), ("provision_connection_id", "c1")]);
        insert_row(&conn, "questions", &[("id", "q3")]);
        assert_eq!(auto_provisioned_ids(&conn).unwrap(), ["c1"]);
    }
    fn sealed_new(name: &str) -> NewConnection {
        NewConnection::new(name, "h.example.com", ConnectionAuthScheme::ApiKey, "")
    }

    #[tokio::test]
    async fn concurrent_creates_of_one_name_make_one_row_because_the_check_and_the_insert_are_one_transaction() {
        let (store, _home) = booted("conn-create-race").await;
        let outcomes = race(12, |_| store.connection_create_sealed(sealed_new("same"), |_| Ok::<_, ()>(Secret::from("SEALED")))).await;
        let created = outcomes.iter().filter(|o| matches!(o.as_ref().unwrap(), CreateOutcome::Created(_))).count();
        let taken = outcomes.iter().filter(|o| matches!(o.as_ref().unwrap(), CreateOutcome::NameTaken)).count();
        assert_eq!((created, taken), (1, 11));
        let rows = store.connections_list().await.unwrap();
        assert_eq!((rows.len(), rows[0].secret_blob.as_str()), (1, "SEALED"));
    }

    #[tokio::test]
    async fn a_taken_name_is_refused_before_the_seal_runs_and_a_seal_fault_stores_nothing() {
        let (store, _home) = booted("conn-create-seal").await;
        let broken = store.connection_create_sealed(sealed_new("a"), |_| Err::<Secret, _>("no key")).await.unwrap();
        assert!(matches!(broken, CreateOutcome::SealFailed("no key")), "{broken:?}");
        assert!(store.connections_list().await.unwrap().is_empty(), "a seal fault stores nothing");
        store.connection_create_sealed(sealed_new("a"), |_| Ok::<_, ()>(Secret::from("S"))).await.unwrap();
        let ran = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let flag = ran.clone();
        let again = store
            .connection_create_sealed(sealed_new("a"), move |_| {
                flag.store(true, std::sync::atomic::Ordering::SeqCst);
                Err::<Secret, _>("no key")
            })
            .await
            .unwrap();
        assert!(matches!(again, CreateOutcome::NameTaken), "{again:?}");
        assert!(!ran.load(std::sync::atomic::Ordering::SeqCst), "the key file is not touched for a taken name");
    }

    #[tokio::test]
    async fn the_seal_and_the_edit_planner_are_handed_a_probe_that_sees_the_rows_sealed_so_far() {
        let (store, _home) = booted("conn-create-probe").await;
        let asked = |first: bool| {
            move |probe: &dyn SealedProbe| {
                Ok::<_, ()>(Secret::from(if probe.has_sealed_secret_rows().unwrap() == first { "ok" } else { "WRONG" }))
            }
        };
        let empty = store.connection_create_sealed(sealed_new("first"), asked(false)).await.unwrap();
        assert!(matches!(&empty, CreateOutcome::Created(row) if row.secret_blob.as_str() == "ok"), "{empty:?}");
        let second = store.connection_create_sealed(sealed_new("second"), asked(true)).await.unwrap();
        assert!(matches!(&second, CreateOutcome::Created(row) if row.secret_blob.as_str() == "ok"), "{second:?}");
        let id = store.connection_get_by_name("first".into()).await.unwrap().unwrap().id;
        let seen = store
            .connection_edit(id, |_, reads| {
                assert!(reads.sealed.has_sealed_secret_rows().unwrap());
                Ok::<_, ()>(ConnectionEditPlan::default())
            })
            .await
            .unwrap();
        assert!(seen.is_ok());
    }

    #[test]
    fn codex_users_are_the_profiles_and_the_live_unarchived_sessions_pinned_to_the_connection() {
        let conn = mem();
        conn.execute_batch("PRAGMA foreign_keys = OFF").unwrap();
        let bound = |id: &str| format!(r#"{{"id":"x","baseUrl":"https://h","connectionId":"{id}"}}"#);
        insert_row(&conn, "profiles", &[("id", "p1"), ("name", "zed"), ("codex_provider", &bound("c1"))]);
        insert_row(&conn, "profiles", &[("id", "p2"), ("name", "ann"), ("codex_provider", &bound("c1"))]);
        insert_row(&conn, "profiles", &[("id", "p3"), ("name", "other"), ("codex_provider", &bound("c2"))]);
        insert_row(&conn, "profiles", &[("id", "p4"), ("name", "plain")]);
        seed_session(&conn, "live", &[("codex_provider", &bound("c1")), ("resumability", "resumable")]);
        seed_session(&conn, "dead", &[("codex_provider", &bound("c1")), ("resumability", "dead")]);
        seed_session(&conn, "gone", &[("codex_provider", &bound("c1")), ("archived_at", "2026-01-01T00:00:00.000Z")]);
        seed_session(&conn, "elsewhere", &[("codex_provider", &bound("c2"))]);
        seed_session(&conn, "malformed", &[("codex_provider", "oops")]);
        let users = codex_users(&conn, "c1").unwrap();
        assert_eq!(users.profiles.iter().map(|(n, _)| n.as_str()).collect::<Vec<_>>(), ["ann", "zed"]);
        assert_eq!(users.sessions.iter().map(|(id, _)| id.as_str()).collect::<Vec<_>>(), ["live"]);
        assert_eq!(codex_users(&conn, "none").unwrap(), CodexUsers::default());
    }
}
