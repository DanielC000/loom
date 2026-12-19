//! The profile row (a rig an agent runs under): reads, writes, the bundled-customization base snapshot and the two
//! retired-`operator`-role helpers.
//!
//! TS: `listProfiles` to `setProfileBaseSnapshot` (db.ts 7595 to 7696). The legacy topics-to-agents migration that
//! `profiles.mjs` checks is `migrate::structural::topics_to_agents`; resolution, validation and the bundled seed are not
//! store work. A profile is never read for its dormant `connections`/`capabilities` columns (card afe1bc90: grants live on
//! the agent).
//!
//! Deliberate differences from TS (see `docs/cutover-notes.md`): a stored `allow_delta` or `skills` that does not parse
//! is read as empty instead of throwing from the read; `skills` becomes `Some([])` (deliver none), never `None` (deliver
//! all), so a corrupt value fails closed.

use loom_contract::agent::{AgentListItem, CodexProvider, Profile};
use loom_contract::enums::{Harness, SessionRole};
use loom_contract::maybe::Maybe;
use loom_contract::profile::grant_reach::{grant_reach_event_detail, ProfileGrantReach};
use loom_contract::profile::validate::ValidProfile;
use rusqlite::{params, Connection, OptionalExtension, Row};

use crate::agents;
use crate::events::EventInput;
use crate::repo::{flag, in_tx, json_column, query_all, Sets};
use crate::{Store, StoreError};

/// NULL or empty is no provider. A non-empty value that does not parse reads as the malformed sentinel, so a spawn
/// fails closed instead of falling through to the default (billed) provider. So does a PRESENT `null` field
/// (`{"id":"x","baseUrl":null}`): TS refuses it (`p.baseUrl !== undefined`, codex-provider.ts:59), and serde alone would
/// read it as an absent field.
pub(crate) fn codex_provider(raw: Option<String>) -> Option<CodexProvider> {
    let raw = raw.filter(|s| !s.is_empty())?;
    let present_null = |v: &serde_json::Value| ["baseUrl", "connectionId"].iter().any(|k| v.get(k).is_some_and(serde_json::Value::is_null));
    let parsed = serde_json::from_str::<serde_json::Value>(&raw).ok().filter(|v| !present_null(v));
    Some(parsed.and_then(|v| serde_json::from_value::<CodexProvider>(v).ok()).unwrap_or_else(CodexProvider::malformed))
}

fn profile(r: &Row<'_>) -> rusqlite::Result<Profile> {
    let flag = |col: &str| -> rusqlite::Result<bool> { Ok(r.get::<_, Option<i64>>(col)? == Some(1)) };
    Ok(Profile {
        id: r.get("id")?,
        name: r.get("name")?,
        role: r.get::<_, Option<String>>("role")?.map(|s| SessionRole::from(s.as_str())),
        description: r.get("description")?,
        allow_delta: json_column(r.get("allow_delta")?, Vec::new),
        skills: r.get::<_, Option<String>>("skills")?.map(|s| json_column(Some(s), Vec::new)),
        model: r.get("model")?,
        icon: r.get("icon")?,
        browser_testing: flag("browser_testing")?,
        document_conversion: flag("document_conversion")?,
        vault_write: flag("vault_write")?,
        restricted_tools: flag("restricted_tools")?,
        no_commit: flag("no_commit")?,
        harness: r.get::<_, Option<String>>("harness")?.map(|s| Harness::from(s.as_str())),
        codex_provider: codex_provider(r.get("codex_provider")?),
    })
}

pub(crate) fn list(conn: &Connection) -> Result<Vec<Profile>, StoreError> {
    query_all(conn, "SELECT * FROM profiles ORDER BY name", [], profile)
}

pub(crate) fn get(conn: &Connection, id: &str) -> Result<Option<Profile>, StoreError> {
    Ok(conn.query_row("SELECT * FROM profiles WHERE id = ?", [id], profile).optional()?)
}

/// Every field is destructured by name with no `..`, so a field added to `Profile` fails the build here instead of never
/// reaching its column (decision 4dfa3c04: the same guarantee TS gets from `satisfies Record<keyof Profile, unknown>`).
pub(crate) fn insert(conn: &Connection, p: &Profile) -> Result<(), StoreError> {
    let Profile {
        id,
        name,
        role,
        description,
        allow_delta,
        skills,
        model,
        icon,
        browser_testing,
        document_conversion,
        vault_write,
        restricted_tools,
        no_commit,
        harness,
        codex_provider,
    } = p;
    conn.execute(
        "INSERT INTO profiles (id, name, role, description, allow_delta, skills, model, icon, browser_testing,
                               document_conversion, vault_write, restricted_tools, no_commit, harness, codex_provider)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params![
            id,
            name,
            role.as_ref().map(SessionRole::as_str),
            description,
            serde_json::to_string(allow_delta)?,
            skills.as_ref().map(serde_json::to_string).transpose()?,
            model,
            icon,
            flag(*browser_testing),
            flag(*document_conversion),
            flag(*vault_write),
            flag(*restricted_tools),
            flag(*no_commit),
            harness.as_ref().map(Harness::as_str),
            codex_provider.as_ref().map(serde_json::to_string).transpose()?,
        ],
    )?;
    Ok(())
}

/// A partial edit: an absent field keeps its stored value; `Maybe::Null` clears a nullable one.
#[derive(Debug, Default, Clone)]
pub struct ProfilePatch {
    pub name: Option<String>,
    pub role: Maybe<SessionRole>,
    pub description: Option<String>,
    pub allow_delta: Option<Vec<String>>,
    pub skills: Maybe<Vec<String>>,
    pub model: Maybe<String>,
    pub icon: Maybe<String>,
    pub browser_testing: Option<bool>,
    pub document_conversion: Option<bool>,
    pub vault_write: Option<bool>,
    pub restricted_tools: Option<bool>,
    pub no_commit: Option<bool>,
    pub harness: Maybe<Harness>,
    pub codex_provider: Maybe<CodexProvider>,
}

/// Destructured without `..` for the same reason as `insert`.
pub(crate) fn update(conn: &Connection, id: &str, patch: &ProfilePatch) -> Result<(), StoreError> {
    let ProfilePatch {
        name,
        role,
        description,
        allow_delta,
        skills,
        model,
        icon,
        browser_testing,
        document_conversion,
        vault_write,
        restricted_tools,
        no_commit,
        harness,
        codex_provider,
    } = patch;
    let mut sets = Sets::default();
    sets.set_opt("name", name.clone())
        .set_maybe("role", role.clone().map(|r| r.as_str().to_owned()))
        .set_opt("description", description.clone())
        .set_maybe("model", model.clone())
        .set_maybe("icon", icon.clone())
        .set_opt("browser_testing", browser_testing.map(flag))
        .set_opt("document_conversion", document_conversion.map(flag))
        .set_opt("vault_write", vault_write.map(flag))
        .set_opt("restricted_tools", restricted_tools.map(flag))
        .set_opt("no_commit", no_commit.map(flag))
        .set_maybe("harness", harness.clone().map(|h| h.as_str().to_owned()));
    if let Some(d) = allow_delta {
        sets.set("allow_delta", serde_json::to_string(d)?);
    }
    sets.set_maybe("skills", maybe_json(skills)?).set_maybe("codex_provider", maybe_json(codex_provider)?);
    sets.run(conn, "profiles", id)?;
    Ok(())
}

fn maybe_json<T: serde::Serialize>(m: &Maybe<T>) -> Result<Maybe<String>, StoreError> {
    Ok(match m {
        Maybe::Absent => Maybe::Absent,
        Maybe::Null => Maybe::Null,
        Maybe::Value(v) => Maybe::Value(serde_json::to_string(v)?),
    })
}

/// An agent that still names the profile resolves to the plain backstop. The reach that widening can grant is the
/// caller's to record (decision be447b3f), not done here.
pub(crate) fn delete(conn: &Connection, id: &str) -> Result<(), StoreError> {
    conn.execute("DELETE FROM profiles WHERE id = ?", [id])?;
    Ok(())
}

fn delete_reading_agents(conn: &Connection, id: &str, read_agents: bool) -> Result<Vec<AgentListItem>, StoreError> {
    in_tx(conn, |tx| {
        let agents = if read_agents { agents::list_all(tx)? } else { Vec::new() };
        delete(tx, id)?;
        Ok(agents)
    })
}

/// The shipped definition at the last sync, raw JSON; null when unset. Kept off the `Profile` shape on purpose.
pub(crate) fn base_snapshot(conn: &Connection, id: &str) -> Result<Option<String>, StoreError> {
    Ok(conn.query_row("SELECT base_snapshot FROM profiles WHERE id = ?", [id], |r| r.get(0)).optional()?.flatten())
}

pub(crate) fn set_base_snapshot(conn: &Connection, id: &str, snapshot: Option<&str>) -> Result<(), StoreError> {
    conn.execute("UPDATE profiles SET base_snapshot = ? WHERE id = ?", params![snapshot, id])?;
    Ok(())
}

/// Card 7f6c1cbb: the `operator` role was retired, so its stored session rows read as plain. Rows changed.
pub(crate) fn retire_operator_session_roles(conn: &Connection) -> Result<usize, StoreError> {
    Ok(conn.execute("UPDATE sessions SET role = NULL WHERE role = 'operator'", [])?)
}

/// Ids of profiles still carrying the retired `operator` role (a raw column read: it is no longer a valid role).
pub(crate) fn ids_with_retired_operator_role(conn: &Connection) -> Result<Vec<String>, StoreError> {
    query_all(conn, "SELECT id FROM profiles WHERE role = 'operator'", [], |r| r.get(0))
}

fn nullable<T>(value: Option<T>) -> Maybe<T> {
    value.map_or(Maybe::Null, Maybe::Value)
}

/// The write a validated profile makes. Every field is destructured by name with no `..`, so a field added to `ValidProfile` fails the build here
/// instead of never being saved. A `None` harness leaves the stored one alone (the reference's `undefined`); every other `None` clears.
impl From<&ValidProfile> for ProfilePatch {
    fn from(valid: &ValidProfile) -> Self {
        let ValidProfile {
            name,
            role,
            description,
            allow_delta,
            skills,
            model,
            icon,
            browser_testing,
            document_conversion,
            vault_write,
            restricted_tools,
            no_commit,
            harness,
            codex_provider,
        } = valid.clone();
        Self {
            name: Some(name),
            role: nullable(role),
            description: Some(description),
            allow_delta: Some(allow_delta),
            skills: nullable(skills),
            model: nullable(model),
            icon: nullable(icon),
            browser_testing: Some(browser_testing),
            document_conversion: Some(document_conversion),
            vault_write: Some(vault_write),
            restricted_tools: Some(restricted_tools),
            no_commit: Some(no_commit),
            harness: harness.map_or(Maybe::Absent, Maybe::Value),
            codex_provider: nullable(codex_provider),
        }
    }
}

/// The `profile_grant_reach` audit row of a widening profile write.
pub fn profile_reach_event(profile_id: &str, profile_name: &str, source: &str, reach: &ProfileGrantReach) -> EventInput {
    EventInput {
        kind: "profile_grant_reach".into(),
        detail: grant_reach_event_detail(profile_id, profile_name, source, reach),
        ..EventInput::default()
    }
}

impl Store {
    /// Files the `profile_grant_reach` audit row for a widening write. Best effort: a failed append never fails a save that is already persisted.
    pub async fn profile_reach_event_file(&self, profile_id: &str, profile_name: &str, source: &str, reach: &ProfileGrantReach) {
        let event = profile_reach_event(profile_id, profile_name, source, reach);
        if let Err(e) = self.event_append(event).await {
            tracing::warn!(error = %e, profile = profile_id, "the profile grant reach event was not recorded");
        }
    }

    pub async fn profiles_list(&self) -> Result<Vec<Profile>, StoreError> {
        self.call(list).await
    }

    pub async fn profile_get(&self, id: String) -> Result<Option<Profile>, StoreError> {
        self.call(move |conn| get(conn, &id)).await
    }

    pub async fn profile_insert(&self, profile: Profile) -> Result<(), StoreError> {
        self.call(move |conn| insert(conn, &profile)).await
    }

    pub async fn profile_update(&self, id: String, patch: ProfilePatch) -> Result<(), StoreError> {
        self.call(move |conn| update(conn, &id, &patch)).await
    }

    pub async fn profile_delete(&self, id: String) -> Result<(), StoreError> {
        self.call(move |conn| delete(conn, &id)).await
    }

    /// Deletes the profile and returns every agent as it was just before, read in the same transaction: the agents a delete's reach is
    /// computed from cannot change between the read and the write. A read fault rolls the delete back. `read_agents: false` skips the read.
    pub async fn profile_delete_reading_agents(&self, id: String, read_agents: bool) -> Result<Vec<AgentListItem>, StoreError> {
        self.call(move |conn| delete_reading_agents(conn, &id, read_agents)).await
    }

    pub async fn profile_base_snapshot(&self, id: String) -> Result<Option<String>, StoreError> {
        self.call(move |conn| base_snapshot(conn, &id)).await
    }

    pub async fn profile_set_base_snapshot(&self, id: String, snapshot: Option<String>) -> Result<(), StoreError> {
        self.call(move |conn| set_base_snapshot(conn, &id, snapshot.as_deref())).await
    }

    pub async fn retire_operator_session_roles(&self) -> Result<usize, StoreError> {
        self.call(retire_operator_session_roles).await
    }

    pub async fn profile_ids_with_retired_operator_role(&self) -> Result<Vec<String>, StoreError> {
        self.call(ids_with_retired_operator_role).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::{insert_agent_row, insert_project, insert_row, mem};

    fn full() -> Profile {
        Profile {
            id: "p1".into(),
            name: "Builder".into(),
            role: Some(SessionRole::Worker),
            description: "d".into(),
            allow_delta: vec!["Bash(ls)".into()],
            skills: Some(vec![]),
            model: Some("m".into()),
            icon: Some("i".into()),
            browser_testing: true,
            document_conversion: false,
            vault_write: true,
            restricted_tools: true,
            no_commit: false,
            harness: Some(Harness::Codex),
            codex_provider: Some(CodexProvider { id: "x".into(), base_url: Some("https://h".into()), connection_id: None }),
        }
    }

    fn plain(id: &str, name: &str) -> Profile {
        Profile {
            id: id.into(),
            name: name.into(),
            role: None,
            description: String::new(),
            allow_delta: vec![],
            skills: None,
            model: None,
            icon: None,
            browser_testing: false,
            document_conversion: false,
            vault_write: false,
            restricted_tools: false,
            no_commit: false,
            harness: None,
            codex_provider: None,
        }
    }

    #[test]
    fn a_valid_profile_patches_every_flag_and_leaves_an_unset_harness_alone() {
        let valid = ValidProfile {
            name: "N".into(),
            role: Some(SessionRole::Worker),
            description: "d".into(),
            allow_delta: vec![],
            skills: None,
            model: None,
            icon: None,
            browser_testing: true,
            document_conversion: true,
            vault_write: true,
            restricted_tools: true,
            no_commit: true,
            harness: None,
            codex_provider: None,
        };
        let patch = ProfilePatch::from(&valid);
        assert_eq!(
            (patch.browser_testing, patch.document_conversion, patch.vault_write, patch.restricted_tools, patch.no_commit),
            (Some(true), Some(true), Some(true), Some(true), Some(true))
        );
        assert_eq!((patch.harness, patch.skills, patch.codex_provider), (Maybe::Absent, Maybe::Null, Maybe::Null));
        let codex = ProfilePatch::from(&ValidProfile { harness: Some(Harness::Codex), ..valid });
        assert_eq!(codex.harness, Maybe::Value(Harness::Codex));
    }

    #[test]
    fn a_profile_round_trips_and_skills_none_differs_from_an_empty_list() {
        let conn = mem();
        insert(&conn, &full()).unwrap();
        insert(&conn, &plain("p2", "Plain")).unwrap();
        assert_eq!(get(&conn, "p1").unwrap(), Some(full()));
        assert_eq!(get(&conn, "p2").unwrap().unwrap().skills, None);
        assert_eq!(get(&conn, "nope").unwrap(), None);
        let names: Vec<_> = list(&conn).unwrap().into_iter().map(|p| p.name).collect();
        assert_eq!(names, ["Builder", "Plain"]);
    }

    #[test]
    fn an_update_writes_only_the_named_fields_and_null_clears_each_nullable_one() {
        let conn = mem();
        insert(&conn, &full()).unwrap();
        update(&conn, "p1", &ProfilePatch::default()).unwrap();
        assert_eq!(get(&conn, "p1").unwrap(), Some(full()));

        let patch = ProfilePatch {
            name: Some("Renamed".into()),
            browser_testing: Some(false),
            skills: Maybe::Value(vec!["a".into()]),
            role: Maybe::Null,
            model: Maybe::Null,
            icon: Maybe::Null,
            harness: Maybe::Null,
            codex_provider: Maybe::Null,
            ..Default::default()
        };
        update(&conn, "p1", &patch).unwrap();
        let got = get(&conn, "p1").unwrap().unwrap();
        assert_eq!((got.name.as_str(), got.browser_testing, got.skills), ("Renamed", false, Some(vec!["a".to_owned()])));
        assert_eq!((got.role, got.model, got.icon, got.harness, got.codex_provider), (None, None, None, None, None));
        assert!(got.vault_write && got.restricted_tools, "untouched flags stay");

        update(&conn, "p1", &ProfilePatch { skills: Maybe::Null, ..Default::default() }).unwrap();
        assert_eq!(get(&conn, "p1").unwrap().unwrap().skills, None);
    }

    #[test]
    fn unreadable_stored_json_fails_closed_and_never_fails_the_read() {
        let conn = mem();
        insert_row(&conn, "profiles", &[("id", "p"), ("name", "n"), ("allow_delta", "{"), ("skills", "oops"), ("codex_provider", "oops")]);
        let got = get(&conn, "p").unwrap().unwrap();
        assert_eq!(got.allow_delta, Vec::<String>::new());
        assert_eq!(got.skills, Some(vec![]), "deliver none, not all");
        assert_eq!(got.codex_provider, Some(CodexProvider::malformed()));
        conn.execute("UPDATE profiles SET codex_provider = '' WHERE id = 'p'", []).unwrap();
        assert_eq!(get(&conn, "p").unwrap().unwrap().codex_provider, None);
    }

    #[test]
    fn a_present_null_provider_field_is_malformed_not_absent() {
        let conn = mem();
        insert_row(&conn, "profiles", &[("id", "p"), ("name", "n")]);
        for (raw, want_malformed) in [
            (r#"{"id":"openai","baseUrl":null}"#, true),
            (r#"{"id":"x","connectionId":null}"#, true),
            (r#"{"id":"openai"}"#, false),
            (r#"{"id":"x","baseUrl":"https://h","connectionId":"c"}"#, false),
        ] {
            conn.execute("UPDATE profiles SET codex_provider = ?", [raw]).unwrap();
            let got = get(&conn, "p").unwrap().unwrap().codex_provider.unwrap();
            assert_eq!(got == CodexProvider::malformed(), want_malformed, "{raw}");
        }
    }

    #[test]
    fn a_planted_provider_with_an_extra_key_loses_it_and_a_wrong_typed_member_is_malformed() {
        let conn = mem();
        insert_row(&conn, "profiles", &[("id", "p"), ("name", "n")]);
        for (raw, want) in [
            (r#"{"id":"acme","extra":1}"#, CodexProvider { id: "acme".into(), base_url: None, connection_id: None }),
            (r#"{"id":"acme","baseUrl":5}"#, CodexProvider::malformed()),
            (r#"{"id":5}"#, CodexProvider::malformed()),
        ] {
            conn.execute("UPDATE profiles SET codex_provider = ?", [raw]).unwrap();
            assert_eq!(get(&conn, "p").unwrap().unwrap().codex_provider, Some(want), "{raw}");
        }
    }

    #[test]
    fn a_delete_reading_the_agents_returns_them_as_they_were_and_skips_the_read_when_not_asked() {
        let conn = mem();
        insert(&conn, &plain("p", "n")).unwrap();
        insert_project(&conn, "proj");
        insert_agent_row(&conn, "proj", "a");
        insert(&conn, &plain("q", "m")).unwrap();
        assert!(delete_reading_agents(&conn, "q", false).unwrap().is_empty());
        assert!(get(&conn, "q").unwrap().is_none());
        assert_eq!(delete_reading_agents(&conn, "p", true).unwrap().len(), 1);
        assert!(get(&conn, "p").unwrap().is_none());
    }

    #[test]
    fn an_unknown_role_and_harness_are_kept_verbatim() {
        let conn = mem();
        insert_row(&conn, "profiles", &[("id", "p"), ("name", "n"), ("role", "operator"), ("harness", "gemini")]);
        let got = get(&conn, "p").unwrap().unwrap();
        assert_eq!((got.role, got.harness), (Some(SessionRole::Other("operator".into())), Some(Harness::Other("gemini".into()))));
        assert_eq!(ids_with_retired_operator_role(&conn).unwrap(), ["p"]);
    }

    #[test]
    fn delete_keeps_agents_that_name_the_profile_and_the_base_snapshot_stays_off_the_shape() {
        let conn = mem();
        insert(&conn, &plain("p", "n")).unwrap();
        insert_project(&conn, "proj");
        insert_agent_row(&conn, "proj", "a");
        conn.execute("UPDATE agents SET profile_id = 'p'", []).unwrap();
        assert_eq!(base_snapshot(&conn, "p").unwrap(), None);
        set_base_snapshot(&conn, "p", Some("{\"name\":\"n\"}")).unwrap();
        assert_eq!(base_snapshot(&conn, "p").unwrap().as_deref(), Some("{\"name\":\"n\"}"));
        set_base_snapshot(&conn, "p", None).unwrap();
        assert_eq!(base_snapshot(&conn, "p").unwrap(), None);
        assert_eq!(base_snapshot(&conn, "ghost").unwrap(), None);
        delete(&conn, "p").unwrap();
        delete(&conn, "p").unwrap();
        assert_eq!(get(&conn, "p").unwrap(), None);
        assert_eq!(crate::agents::get(&conn, "a").unwrap().unwrap().profile_id.as_deref(), Some("p"));
    }

    #[test]
    fn retiring_the_operator_role_demotes_session_rows_to_plain_and_counts_them() {
        let conn = mem();
        insert_project(&conn, "p");
        insert_agent_row(&conn, "p", "a");
        for (id, role) in [("s1", "operator"), ("s2", "operator"), ("s3", "worker")] {
            insert_row(&conn, "sessions", &[("id", id), ("project_id", "p"), ("agent_id", "a"), ("role", role)]);
        }
        assert_eq!(retire_operator_session_roles(&conn).unwrap(), 2);
        assert_eq!(retire_operator_session_roles(&conn).unwrap(), 0);
    }
}
