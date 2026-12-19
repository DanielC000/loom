//! Owner-added capability definitions (the two built-in capabilities are not rows). The registry validates and dedupes
//! before it writes; `slug` is also UNIQUE in the schema, so a duplicate create is a database error.
//!
//! TS: `listCapabilityDefs` to `updateCapabilityDefPassEnv` (db.ts 6657 to 6699).

use loom_contract::connection::CapabilityDefRow;
use rusqlite::{params, Connection, OptionalExtension, Row};

use crate::migrate::new_id;
use crate::repo::{flag, json_column, query_all};
use crate::time::iso_now;
use crate::{Store, StoreError};

fn def(r: &Row<'_>) -> rusqlite::Result<CapabilityDefRow> {
    let on = |col: &str| -> rusqlite::Result<bool> { Ok(r.get::<_, Option<i64>>(col)? == Some(1)) };
    Ok(CapabilityDefRow {
        id: r.get("id")?,
        slug: r.get("slug")?,
        name: r.get("name")?,
        description: r.get::<_, Option<String>>("description")?.unwrap_or_default(),
        transport: r.get("transport")?,
        kind: r.get("kind")?,
        provision_json: r.get("provision_json")?,
        tool_allowlist_json: r.get::<_, Option<String>>("tool_allowlist_json")?.unwrap_or_else(|| "[]".into()),
        wants_scratch_dir: on("wants_scratch_dir")?,
        requires_connection: on("requires_connection")?,
        secret_env_var: r.get("secret_env_var")?,
        pass_env: json_column(r.get("pass_env_json")?, Vec::new),
        created_at: r.get::<_, Option<String>>("created_at")?.unwrap_or_default(),
    })
}

pub(crate) fn list(conn: &Connection) -> Result<Vec<CapabilityDefRow>, StoreError> {
    query_all(conn, "SELECT * FROM capability_defs ORDER BY created_at, rowid", [], def)
}

pub(crate) fn get_by_slug(conn: &Connection, slug: &str) -> Result<Option<CapabilityDefRow>, StoreError> {
    Ok(conn.query_row("SELECT * FROM capability_defs WHERE slug = ?", [slug], def).optional()?)
}

fn get(conn: &Connection, id: &str) -> Result<Option<CapabilityDefRow>, StoreError> {
    Ok(conn.query_row("SELECT * FROM capability_defs WHERE id = ?", [id], def).optional()?)
}

/// Every field of a definition except the ones the store assigns.
#[derive(Debug, Clone, PartialEq)]
pub struct NewCapabilityDef {
    pub slug: String,
    pub name: String,
    pub description: String,
    pub transport: String,
    pub kind: String,
    pub provision_json: String,
    pub tool_allowlist_json: String,
    pub wants_scratch_dir: bool,
    pub requires_connection: bool,
    pub secret_env_var: Option<String>,
    pub pass_env: Vec<String>,
}

pub(crate) fn create(conn: &Connection, new: NewCapabilityDef) -> Result<CapabilityDefRow, StoreError> {
    let (id, created_at) = (new_id(), iso_now());
    conn.execute(
        "INSERT INTO capability_defs (id, slug, name, description, transport, kind, provision_json, tool_allowlist_json,
            wants_scratch_dir, requires_connection, secret_env_var, pass_env_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        params![
            id,
            new.slug,
            new.name,
            new.description,
            new.transport,
            new.kind,
            new.provision_json,
            new.tool_allowlist_json,
            flag(new.wants_scratch_dir),
            flag(new.requires_connection),
            new.secret_env_var,
            serde_json::to_string(&new.pass_env)?,
            created_at,
        ],
    )?;
    Ok(CapabilityDefRow {
        id,
        slug: new.slug,
        name: new.name,
        description: new.description,
        transport: new.transport,
        kind: new.kind,
        provision_json: new.provision_json,
        tool_allowlist_json: new.tool_allowlist_json,
        wants_scratch_dir: new.wants_scratch_dir,
        requires_connection: new.requires_connection,
        secret_env_var: new.secret_env_var,
        pass_env: new.pass_env,
        created_at,
    })
}

pub(crate) fn delete(conn: &Connection, id: &str) -> Result<(), StoreError> {
    conn.execute("DELETE FROM capability_defs WHERE id = ?", [id])?;
    Ok(())
}

/// Rewrites kind and recipe in place for the boot migrations; every other field stays.
pub(crate) fn update_provision(conn: &Connection, id: &str, kind: &str, provision_json: &str) -> Result<(), StoreError> {
    conn.execute("UPDATE capability_defs SET kind = ?, provision_json = ? WHERE id = ?", params![kind, provision_json, id])?;
    Ok(())
}

/// The one field editable after create. `None` when no row has that id.
pub(crate) fn update_pass_env(conn: &Connection, id: &str, pass_env: &[String]) -> Result<Option<CapabilityDefRow>, StoreError> {
    conn.execute("UPDATE capability_defs SET pass_env_json = ? WHERE id = ?", params![serde_json::to_string(pass_env)?, id])?;
    get(conn, id)
}

impl Store {
    pub async fn capability_defs_list(&self) -> Result<Vec<CapabilityDefRow>, StoreError> {
        self.call(list).await
    }

    pub async fn capability_def_by_slug(&self, slug: String) -> Result<Option<CapabilityDefRow>, StoreError> {
        self.call(move |conn| get_by_slug(conn, &slug)).await
    }

    pub async fn capability_def_create(&self, new: NewCapabilityDef) -> Result<CapabilityDefRow, StoreError> {
        self.call(move |conn| create(conn, new)).await
    }

    pub async fn capability_def_delete(&self, id: String) -> Result<(), StoreError> {
        self.call(move |conn| delete(conn, &id)).await
    }

    pub async fn capability_def_update_provision(&self, id: String, kind: String, provision_json: String) -> Result<(), StoreError> {
        self.call(move |conn| update_provision(conn, &id, &kind, &provision_json)).await
    }

    pub async fn capability_def_update_pass_env(&self, id: String, pass_env: Vec<String>) -> Result<Option<CapabilityDefRow>, StoreError> {
        self.call(move |conn| update_pass_env(conn, &id, &pass_env)).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::{insert_row, mem};

    fn new_def(slug: &str) -> NewCapabilityDef {
        NewCapabilityDef {
            slug: slug.into(),
            name: slug.into(),
            description: "d".into(),
            transport: "stdio".into(),
            kind: "command".into(),
            provision_json: "{\"command\":\"x\"}".into(),
            tool_allowlist_json: "[\"t\"]".into(),
            wants_scratch_dir: true,
            requires_connection: false,
            secret_env_var: Some("TOKEN".into()),
            pass_env: vec!["A".into()],
        }
    }

    #[test]
    fn a_created_def_reads_back_by_slug_and_lists_in_creation_order() {
        let conn = mem();
        let a = create(&conn, new_def("a")).unwrap();
        let b = create(&conn, new_def("b")).unwrap();
        assert_eq!(get_by_slug(&conn, "a").unwrap(), Some(a.clone()));
        assert_eq!(get_by_slug(&conn, "zz").unwrap(), None);
        assert_eq!(list(&conn).unwrap(), [a, b]);
        assert!(create(&conn, new_def("a")).is_err(), "slug is unique");
    }

    #[test]
    fn a_pass_env_that_is_not_a_string_array_reads_as_empty() {
        let conn = mem();
        for (id, raw) in [("1", "{"), ("2", "[1,\"a\"]"), ("3", "\"s\"")] {
            insert_row(&conn, "capability_defs", &[("id", id), ("slug", id), ("pass_env_json", raw)]);
            assert_eq!(get(&conn, id).unwrap().unwrap().pass_env, Vec::<String>::new(), "{raw}");
        }
    }

    #[test]
    fn provision_rewrite_and_pass_env_edit_touch_only_their_fields() {
        let conn = mem();
        let def = create(&conn, new_def("a")).unwrap();
        update_provision(&conn, &def.id, "github-binary", "{}").unwrap();
        let got = get(&conn, &def.id).unwrap().unwrap();
        assert_eq!(
            (got.kind.as_str(), got.provision_json.as_str(), got.name.as_str(), got.pass_env.clone()),
            ("github-binary", "{}", "a", vec!["A".to_owned()])
        );
        let edited = update_pass_env(&conn, &def.id, &["B".into(), "C".into()]).unwrap().unwrap();
        assert_eq!((edited.pass_env, edited.kind.as_str()), (vec!["B".to_owned(), "C".to_owned()], "github-binary"));
        assert_eq!(update_pass_env(&conn, "ghost", &[]).unwrap(), None);
        delete(&conn, &def.id).unwrap();
        delete(&conn, &def.id).unwrap();
        assert!(list(&conn).unwrap().is_empty());
    }
}
