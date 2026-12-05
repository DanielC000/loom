//! Owner-declared symmetric links between two projects: the gate `peer_message` checks across projects.
//!
//! TS: `listProjectLinks` to `deleteProjectLink` (db.ts 6705 to 6735). A pair is stored once, smaller id first. TS checks
//! `areProjectsLinked` and then inserts in the REST handler, with the unique index as the backstop; here `create` is the
//! one statement that does both, so a lost race is `None`, never an error.

use loom_contract::connection::{canonical_link_pair, ProjectLink};
use rusqlite::{params, Connection, OptionalExtension, Row};

use crate::migrate::new_id;
use crate::repo::query_all;
use crate::time::iso_now;
use crate::{Store, StoreError};

fn link(r: &Row<'_>) -> rusqlite::Result<ProjectLink> {
    Ok(ProjectLink {
        id: r.get("id")?,
        project_a_id: r.get("project_a_id")?,
        project_b_id: r.get("project_b_id")?,
        created_at: r.get::<_, Option<String>>("created_at")?.unwrap_or_default(),
    })
}

pub(crate) fn list(conn: &Connection) -> Result<Vec<ProjectLink>, StoreError> {
    query_all(conn, "SELECT * FROM project_links ORDER BY created_at, rowid", [], link)
}

pub(crate) fn get(conn: &Connection, id: &str) -> Result<Option<ProjectLink>, StoreError> {
    Ok(conn.query_row("SELECT * FROM project_links WHERE id = ?", [id], link).optional()?)
}

pub(crate) fn are_linked(conn: &Connection, a: &str, b: &str) -> Result<bool, StoreError> {
    let (a, b) = canonical_link_pair(a, b);
    Ok(conn.query_row("SELECT 1 FROM project_links WHERE project_a_id = ? AND project_b_id = ?", [a, b], |_| Ok(())).optional()?.is_some())
}

/// The new link, or `None` when the pair was already linked (in either order). The caller checked that both projects
/// exist and differ.
pub(crate) fn create(conn: &Connection, a: &str, b: &str) -> Result<Option<ProjectLink>, StoreError> {
    let (a, b) = canonical_link_pair(a, b);
    let (id, created_at) = (new_id(), iso_now());
    let inserted = conn.execute(
        "INSERT INTO project_links (id, project_a_id, project_b_id, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(project_a_id, project_b_id) DO NOTHING",
        params![id, a, b, created_at],
    )?;
    Ok((inserted > 0).then(|| ProjectLink { id, project_a_id: a.into(), project_b_id: b.into(), created_at }))
}

pub(crate) fn delete(conn: &Connection, id: &str) -> Result<(), StoreError> {
    conn.execute("DELETE FROM project_links WHERE id = ?", [id])?;
    Ok(())
}

impl Store {
    pub async fn project_links_list(&self) -> Result<Vec<ProjectLink>, StoreError> {
        self.call(list).await
    }

    pub async fn project_link_get(&self, id: String) -> Result<Option<ProjectLink>, StoreError> {
        self.call(move |conn| get(conn, &id)).await
    }

    pub async fn projects_are_linked(&self, a: String, b: String) -> Result<bool, StoreError> {
        self.call(move |conn| are_linked(conn, &a, &b)).await
    }

    /// `None` when the two projects were already linked.
    pub async fn project_link_create(&self, a: String, b: String) -> Result<Option<ProjectLink>, StoreError> {
        self.call(move |conn| create(conn, &a, &b)).await
    }

    pub async fn project_link_delete(&self, id: String) -> Result<(), StoreError> {
        self.call(move |conn| delete(conn, &id)).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::{booted, insert_project, mem, race};

    #[test]
    fn a_link_is_stored_once_smaller_id_first_whichever_side_declared_it() {
        let conn = mem();
        insert_project(&conn, "pa");
        insert_project(&conn, "pb");
        let made = create(&conn, "pb", "pa").unwrap().unwrap();
        assert_eq!((made.project_a_id.as_str(), made.project_b_id.as_str()), ("pa", "pb"));
        assert_eq!(create(&conn, "pa", "pb").unwrap(), None);
        assert_eq!(create(&conn, "pb", "pa").unwrap(), None);
        assert!(are_linked(&conn, "pb", "pa").unwrap() && are_linked(&conn, "pa", "pb").unwrap());
        assert_eq!(get(&conn, &made.id).unwrap(), Some(made.clone()));
        assert_eq!(list(&conn).unwrap(), std::slice::from_ref(&made));
        delete(&conn, &made.id).unwrap();
        delete(&conn, &made.id).unwrap();
        assert!(!are_linked(&conn, "pa", "pb").unwrap());
    }

    #[test]
    fn linking_a_project_that_does_not_exist_is_an_error_not_a_no_op() {
        let conn = mem();
        insert_project(&conn, "pa");
        assert!(create(&conn, "pa", "ghost").is_err());
    }

    async fn two_projects() -> (Store, crate::testing::TempDir) {
        let (store, home) = booted("links").await;
        store
            .call(|c| {
                insert_project(c, "pa");
                insert_project(c, "pb");
                Ok(())
            })
            .await
            .unwrap();
        (store, home)
    }

    /// Atomicity: of N racing declarations of one pair, in both orders, exactly one creates it and none errors.
    #[tokio::test]
    async fn racing_declarations_of_one_pair_have_exactly_one_winner_and_no_error() {
        let (store, _home) = two_projects().await;
        let outcomes = race(12, |i| {
            let s = store.clone();
            async move {
                let (a, b) = if i % 2 == 0 { ("pa", "pb") } else { ("pb", "pa") };
                s.project_link_create(a.into(), b.into()).await
            }
        })
        .await;
        assert!(outcomes.iter().all(Result::is_ok));
        assert_eq!(outcomes.iter().filter(|o| matches!(o, Ok(Some(_)))).count(), 1);
        assert_eq!(store.project_links_list().await.unwrap().len(), 1);
    }

    /// The TS shape, a check in one call and the insert in another. Run as two explicit phases (every check, then every
    /// insert) so the interleave does not depend on scheduling: all racers pass the check, and the losers hit the unique
    /// index, where the one-statement `create` returns `None`.
    #[tokio::test]
    async fn the_split_check_then_insert_has_losers_that_error() {
        let (store, _home) = two_projects().await;
        let checks = race(12, |_| {
            let s = store.clone();
            async move { s.projects_are_linked("pa".into(), "pb".into()).await.unwrap() }
        })
        .await;
        assert!(checks.iter().all(|linked| !linked));
        let inserts = race(12, |_| {
            let s = store.clone();
            async move {
                s.call(|c| {
                    c.execute(
                        "INSERT INTO project_links (id, project_a_id, project_b_id, created_at) VALUES (?, 'pa', 'pb', 't')",
                        [new_id()],
                    )?;
                    Ok(())
                })
                .await
            }
        })
        .await;
        assert_eq!(inserts.iter().filter(|r| r.is_ok()).count(), 1);
        assert_eq!(inserts.iter().filter(|r| r.is_err()).count(), 11, "the losers error instead of answering None");
    }
}
