//! Project memory: the notes table, its append-only text history and the FTS5 index over title and text.
//!
//! TS: `upsertProjectMemoryChecked`, `getProjectMemoryByKey`, `listProjectMemory(Keys)`, `deleteProjectMemory`,
//! `listPinnedProjectMemory`, `searchProjectMemory`, `findNearDuplicateProjectMemory`, `touchProjectMemoryRetrieved`,
//! `projectMemoryEvictionRank`, `getProjectMemoryHistory` (db.ts 10357 to 10706). The blind `upsertProjectMemory`
//! is only the checked write's inner step here: its one other caller is a test-only seed route that is not ported.
//!
//! The FTS index is an external-content FTS5 table kept in step by the schema's triggers, so it cannot drift from
//! `project_memory`; ranking is local bm25. A free-text query is tokenised into quoted OR terms so prose can never be
//! an FTS syntax error, and a genuine FTS error degrades to "nothing found".

use loom_contract::control_chars::{find_violation, ByteClass};
use loom_contract::memory::{NearDuplicate, ProjectMemoryEntry, ProjectMemoryHistoryEntry};
use rusqlite::{named_params, params, params_from_iter, Connection, OptionalExtension, Row};
use unicode_general_category::{get_general_category, GeneralCategory};

use crate::migrate::new_id;
use crate::repo::{in_tx, query_all};
use crate::time::iso_now;
use crate::{Store, StoreError};

/// Oldest history rows beyond this per (project, key) are pruned in the transaction that adds a newer one.
const HISTORY_MAX_ROWS_PER_KEY: i64 = 50;
/// Never-retrieved rows are the most evictable, then the least recently retrieved; created time breaks ties.
const EVICTION_ORDER: &str = "last_retrieved_at IS NOT NULL, last_retrieved_at ASC, created_at ASC";
const MAX_QUERY_TOKENS: usize = 32;
const MIN_TOKEN_UTF16_LEN: usize = 3;

/// A write. `None` for an optional field means "leave it as stored" on update (and the default on create); an explicit
/// empty value (`pinned: Some(false)`, `tags: Some(vec![])`, `title: Some("")`) clears it.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct MemoryInput {
    pub key: String,
    pub title: Option<String>,
    pub text: String,
    pub pinned: Option<bool>,
    pub tags: Option<Vec<String>>,
    pub request_ids: Option<Vec<String>>,
    pub trigger_glob: Option<String>,
    pub expires_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ControlCharRejection {
    pub field: &'static str,
    pub class: ByteClass,
    /// UTF-16 offset in that field's own value; the offending byte is never echoed.
    pub index: usize,
    pub error: String,
}

#[derive(Debug, Clone, PartialEq)]
pub enum MemoryWrite {
    Written(ProjectMemoryEntry),
    /// The stored version is not the one the caller read (or the caller sent none for an existing key).
    VersionConflict {
        current: ProjectMemoryEntry,
    },
    /// The caller sent a version for a key that no longer exists: it was forgotten since the read.
    NotFound,
    Rejected(ControlCharRejection),
}

fn rejection(input: &MemoryInput) -> Option<ControlCharRejection> {
    let mut fields: Vec<(&'static str, &str)> =
        vec![("key", &input.key), ("title", input.title.as_deref().unwrap_or("")), ("text", &input.text)];
    fields.extend(input.tags.iter().flatten().map(|t| ("tags", t.as_str())));
    fields.push(("triggerGlob", input.trigger_glob.as_deref().unwrap_or("")));
    fields.push(("expiresAt", input.expires_at.as_deref().unwrap_or("")));
    fields.extend(input.request_ids.iter().flatten().map(|id| ("requestIds", id.as_str())));
    fields.into_iter().find_map(|(field, value)| {
        let v = find_violation(value)?;
        Some(ControlCharRejection {
            field,
            class: v.class,
            index: v.index,
            error: format!(
                "project memory \"{field}\" contains a rejected {} control byte at character index {} (measured in the value as stored — \
                 after trimming, for a field that is trimmed before reaching this check) — control/escape bytes have no legitimate role in a \
                 memory note and are never accepted; remove it and retry (the offending byte itself is not echoed here)",
                v.class.label(),
                v.index
            ),
        })
    })
}

fn entry(r: &Row<'_>) -> rusqlite::Result<ProjectMemoryEntry> {
    let parse_list = |raw: Option<String>| raw.filter(|s| !s.is_empty()).and_then(|s| serde_json::from_str::<Vec<String>>(&s).ok());
    let non_empty = |raw: Option<String>| raw.filter(|s| !s.is_empty());
    Ok(ProjectMemoryEntry {
        id: r.get("id")?,
        project_id: r.get("project_id")?,
        key: r.get("key")?,
        title: r.get::<_, Option<String>>("title")?.unwrap_or_default(),
        text: r.get("text")?,
        pinned: r.get::<_, i64>("pinned")? == 1,
        tags: parse_list(r.get("tags")?).unwrap_or_default(),
        created_at: r.get("created_at")?,
        updated_at: r.get("updated_at")?,
        last_retrieved_at: r.get("last_retrieved_at")?,
        retrieval_count: r.get::<_, Option<i64>>("retrieval_count")?.unwrap_or(0),
        version: r.get::<_, Option<i64>>("version")?.unwrap_or(1),
        request_ids: parse_list(r.get("request_ids")?),
        trigger_glob: non_empty(r.get("trigger_glob")?),
        expires_at: non_empty(r.get("expires_at")?),
    })
}

fn history_entry(r: &Row<'_>) -> rusqlite::Result<ProjectMemoryHistoryEntry> {
    Ok(ProjectMemoryHistoryEntry {
        id: r.get("id")?,
        project_id: r.get("project_id")?,
        key: r.get("key")?,
        version: r.get("version")?,
        old_text: r.get("old_text")?,
        new_text: r.get("new_text")?,
        updated_at: r.get("updated_at")?,
    })
}

pub(crate) fn get_by_key(conn: &Connection, project_id: &str, key: &str) -> Result<Option<ProjectMemoryEntry>, StoreError> {
    Ok(conn.query_row("SELECT * FROM project_memory WHERE project_id = ? AND key = ?", [project_id, key], entry).optional()?)
}

pub(crate) fn list(conn: &Connection, project_id: &str) -> Result<Vec<ProjectMemoryEntry>, StoreError> {
    query_all(conn, "SELECT * FROM project_memory WHERE project_id = ? ORDER BY pinned DESC, updated_at DESC", [project_id], entry)
}

/// Keys only, unfiltered by expiry or pin: an expired note still exists, expiry gates kickoff delivery only.
pub(crate) fn list_keys(conn: &Connection, project_id: &str) -> Result<Vec<String>, StoreError> {
    query_all(conn, "SELECT key FROM project_memory WHERE project_id = ?", [project_id], |r| r.get(0))
}

/// The compare-and-set write: reads the current row, decides, writes the note and (when its text changed) one history
/// row, all in one transaction.
pub(crate) fn write_checked(
    conn: &Connection,
    project_id: &str,
    input: &MemoryInput,
    max_notes: i64,
    base_version: Option<i64>,
) -> Result<MemoryWrite, StoreError> {
    in_tx(conn, |tx| {
        let existing = get_by_key(tx, project_id, &input.key)?;
        match (&existing, base_version) {
            (None, Some(_)) => return Ok(MemoryWrite::NotFound),
            (Some(current), base) if base != Some(current.version) => return Ok(MemoryWrite::VersionConflict { current: current.clone() }),
            _ => {}
        }
        if let Some(rejected) = rejection(input) {
            return Ok(MemoryWrite::Rejected(rejected));
        }
        let written = upsert(tx, project_id, input, max_notes)?;
        if let Some(before) = existing.filter(|e| e.text != input.text) {
            record_history(tx, project_id, &written, &before.text, &input.text)?;
            prune_history(tx, project_id, &input.key)?;
        }
        Ok(MemoryWrite::Written(written))
    })
}

/// Insert or update. Every optional field binds NULL when omitted and `COALESCE`s against the stored column on update,
/// so an omitted field survives; `request_ids` has no create default to coalesce to (NULL means "links nothing").
fn upsert(conn: &Connection, project_id: &str, input: &MemoryInput, max_notes: i64) -> Result<ProjectMemoryEntry, StoreError> {
    let now = iso_now();
    let json = |v: &Option<Vec<String>>| v.as_ref().map(serde_json::to_string).transpose();
    conn.execute(
        "INSERT INTO project_memory (id, project_id, key, title, text, pinned, tags, request_ids, trigger_glob, expires_at, created_at, updated_at, last_retrieved_at, retrieval_count, version)
         VALUES (@id, @project_id, @key, COALESCE(@title, ''), @text, COALESCE(@pinned, 0), COALESCE(@tags, '[]'), @request_ids, COALESCE(@trigger_glob, ''), COALESCE(@expires_at, ''), @now, @now, NULL, 0, 1)
         ON CONFLICT(project_id, key) DO UPDATE SET
           title = COALESCE(@title, title), text = @text,
           pinned = COALESCE(@pinned, pinned), tags = COALESCE(@tags, tags),
           request_ids = COALESCE(@request_ids, request_ids),
           trigger_glob = COALESCE(@trigger_glob, trigger_glob),
           expires_at = COALESCE(@expires_at, expires_at),
           updated_at = @now, version = version + 1",
        named_params! {
            "@id": new_id(), "@project_id": project_id, "@key": input.key, "@title": input.title, "@text": input.text,
            "@pinned": input.pinned.map(i64::from), "@tags": json(&input.tags)?, "@request_ids": json(&input.request_ids)?,
            "@trigger_glob": input.trigger_glob, "@expires_at": input.expires_at, "@now": now,
        },
    )?;
    evict_over_cap(conn, project_id, max_notes, Some(&input.key))?;
    get_by_key(conn, project_id, &input.key)?.ok_or(StoreError::Sqlite(rusqlite::Error::QueryReturnedNoRows))
}

fn record_history(
    conn: &Connection,
    project_id: &str,
    written: &ProjectMemoryEntry,
    old_text: &str,
    new_text: &str,
) -> Result<(), StoreError> {
    conn.execute(
        "INSERT INTO project_memory_history (id, project_id, memory_id, key, version, old_text, new_text, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        params![new_id(), project_id, written.id, written.key, written.version, old_text, new_text, iso_now()],
    )?;
    Ok(())
}

fn prune_history(conn: &Connection, project_id: &str, key: &str) -> Result<(), StoreError> {
    conn.execute(
        "DELETE FROM project_memory_history WHERE id IN (
           SELECT id FROM project_memory_history WHERE project_id = ? AND key = ? ORDER BY version ASC
           LIMIT max(0, (SELECT COUNT(*) FROM project_memory_history WHERE project_id = ? AND key = ?) - ?))",
        params![project_id, key, project_id, key, HISTORY_MAX_ROWS_PER_KEY],
    )?;
    Ok(())
}

/// Newest first; independently capped at `HISTORY_MAX_ROWS_PER_KEY` rows per key.
pub(crate) fn history(conn: &Connection, project_id: &str, key: &str, limit: i64) -> Result<Vec<ProjectMemoryHistoryEntry>, StoreError> {
    query_all(
        conn,
        "SELECT * FROM project_memory_history WHERE project_id = ? AND key = ? ORDER BY updated_at DESC, version DESC LIMIT ?",
        params![project_id, key, limit],
        history_entry,
    )
}

/// Deletes the note and its whole history together: forgetting a note must not leave its earlier texts readable. A
/// later write under the same key starts a new lineage. Idempotent; true when a note was deleted.
pub(crate) fn forget(conn: &Connection, project_id: &str, key: &str) -> Result<bool, StoreError> {
    in_tx(conn, |tx| {
        tx.execute("DELETE FROM project_memory_history WHERE project_id = ? AND key = ?", [project_id, key])?;
        Ok(tx.execute("DELETE FROM project_memory WHERE project_id = ? AND key = ?", [project_id, key])? > 0)
    })
}

/// Every pinned note that has not expired, newest updated first. The expiry compares ISO strings, valid because a
/// stored expiry is validated ISO-8601.
pub(crate) fn list_pinned(conn: &Connection, project_id: &str) -> Result<Vec<ProjectMemoryEntry>, StoreError> {
    query_all(
        conn,
        "SELECT * FROM project_memory WHERE project_id = ? AND pinned = 1 AND (expires_at = '' OR expires_at > ?) ORDER BY updated_at DESC",
        params![project_id, iso_now()],
        entry,
    )
}

/// The notes whose title or text match `kickoff_text`, best bm25 first. Ordinary pinned notes are excluded (they ride
/// in full already) but a pinned note with a trigger glob stays reachable here, and an expired note is excluded in SQL
/// so it cannot take one of `limit`'s slots.
pub(crate) fn search(conn: &Connection, project_id: &str, kickoff_text: &str, limit: i64) -> Result<Vec<ProjectMemoryEntry>, StoreError> {
    let match_query = quote_tokens(&tokens(kickoff_text));
    if limit <= 0 || match_query.is_empty() {
        return Ok(Vec::new());
    }
    let found = conn
        .prepare(
            "SELECT pm.* FROM project_memory pm JOIN project_memory_fts fts ON fts.rowid = pm.rowid
             WHERE pm.project_id = ? AND (pm.pinned = 0 OR pm.trigger_glob != '') AND (pm.expires_at = '' OR pm.expires_at > ?)
               AND project_memory_fts MATCH ?
             ORDER BY rank LIMIT ?",
        )
        .and_then(|mut stmt| stmt.query_map(params![project_id, iso_now(), match_query, limit], entry)?.collect::<Result<Vec<_>, _>>());
    Ok(found.unwrap_or_else(|err| {
        tracing::debug!(error = %err, "memory search failed; reading as no matches");
        Vec::new()
    }))
}

/// The top full-text hit for a note about to be written, with the fraction of the query's tokens the hit contains.
/// Expired notes still count. An empty query or an FTS error is "nothing to compare".
pub(crate) fn find_near_duplicate(
    conn: &Connection,
    project_id: &str,
    title: &str,
    text: &str,
    exclude_key: Option<&str>,
) -> Result<Option<NearDuplicate>, StoreError> {
    let exclude_key = exclude_key.filter(|key| !key.is_empty());
    let query_tokens = tokens(&format!("{title}\n{text}"));
    if query_tokens.is_empty() {
        return Ok(None);
    }
    let match_query = quote_tokens(&query_tokens);
    let sql = format!(
        "SELECT pm.key, pm.title, pm.text, bm25(project_memory_fts) AS score FROM project_memory pm
         JOIN project_memory_fts fts ON fts.rowid = pm.rowid
         WHERE pm.project_id = ? AND project_memory_fts MATCH ?{} ORDER BY score LIMIT 1",
        if exclude_key.is_some() { " AND pm.key != ?" } else { "" }
    );
    let args: Vec<&str> = [Some(project_id), Some(match_query.as_str()), exclude_key].into_iter().flatten().collect();
    let hit = conn
        .query_row(&sql, params_from_iter(args), |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, f64>(3)?))
        })
        .optional();
    let (key, hit_title, hit_text, score) = match hit {
        Ok(Some(row)) => row,
        Ok(None) => return Ok(None),
        Err(err) => {
            tracing::debug!(error = %err, "near-duplicate search failed; reading as no candidate");
            return Ok(None);
        }
    };
    let haystack = format!("{hit_title}\n{hit_text}").to_lowercase();
    let present = query_tokens.iter().filter(|t| haystack.contains(t.as_str())).count();
    Ok(Some(NearDuplicate { key, score, coverage: present as f64 / query_tokens.len() as f64 }))
}

/// Bumps the retrieval stamp of notes that went into an injected kickoff. It writes neither title nor text, so the
/// schema's FTS update trigger does not fire for it.
pub(crate) fn touch_retrieved(conn: &Connection, ids: &[String]) -> Result<(), StoreError> {
    if ids.is_empty() {
        return Ok(());
    }
    in_tx(conn, |tx| {
        let now = iso_now();
        let mut stmt = tx.prepare("UPDATE project_memory SET last_retrieved_at = ?, retrieval_count = retrieval_count + 1 WHERE id = ?")?;
        for id in ids {
            stmt.execute(params![now, id])?;
        }
        Ok(())
    })
}

/// When a project has more than `max_notes` unpinned notes, deletes the most evictable down to the cap. Pinned notes are
/// never evicted or counted; `max_notes <= 0` disables the cap; `exclude_key` protects the row just written (a new row is
/// by construction the most evictable class).
fn evict_over_cap(conn: &Connection, project_id: &str, max_notes: i64, exclude_key: Option<&str>) -> Result<(), StoreError> {
    if max_notes <= 0 {
        return Ok(());
    }
    let unpinned: i64 =
        conn.query_row("SELECT COUNT(*) FROM project_memory WHERE project_id = ? AND pinned = 0", [project_id], |r| r.get(0))?;
    let over = unpinned - max_notes;
    if over <= 0 {
        return Ok(());
    }
    conn.execute(
        &format!(
            "DELETE FROM project_memory WHERE id IN (
               SELECT id FROM project_memory WHERE project_id = ? AND pinned = 0 AND key != ? ORDER BY {EVICTION_ORDER} LIMIT ?)"
        ),
        params![project_id, exclude_key.unwrap_or(""), over],
    )?;
    Ok(())
}

/// A note's position in the order `evict_over_cap` deletes from (0 is evicted first) and the project's unpinned count;
/// `None` for a pinned or unknown key.
pub(crate) fn eviction_rank(conn: &Connection, project_id: &str, key: &str) -> Result<Option<(usize, usize)>, StoreError> {
    let keys: Vec<String> = query_all(
        conn,
        &format!("SELECT key FROM project_memory WHERE project_id = ? AND pinned = 0 ORDER BY {EVICTION_ORDER}"),
        [project_id],
        |r| r.get(0),
    )?;
    Ok(keys.iter().position(|k| k == key).map(|rank| (rank, keys.len())))
}

/// The characters of the TS pattern `[\p{L}\p{N}_]`: Unicode letters (Lu Ll Lt Lm Lo) and numbers (Nd Nl No) and `_`. A combining
/// mark (Mn, Mc) is NOT one, so a Devanagari word splits at its vowel signs exactly as it does in JavaScript;
/// `char::is_alphabetic` would keep them and change every MATCH query and the near-duplicate denominator.
fn is_token_char(c: char) -> bool {
    use GeneralCategory::{
        DecimalNumber, LetterNumber, LowercaseLetter, ModifierLetter, OtherLetter, OtherNumber, TitlecaseLetter, UppercaseLetter,
    };
    c == '_'
        || matches!(
            get_general_category(c),
            UppercaseLetter | LowercaseLetter | TitlecaseLetter | ModifierLetter | OtherLetter | DecimalNumber | LetterNumber | OtherNumber
        )
}

/// Words of three or more UTF-16 units, at most 32 taken, lowercased and de-duplicated in order.
fn tokens(text: &str) -> Vec<String> {
    let words = text.split(|c: char| !is_token_char(c));
    let mut seen = Vec::new();
    for word in words.filter(|w| w.encode_utf16().count() >= MIN_TOKEN_UTF16_LEN).take(MAX_QUERY_TOKENS) {
        let lower = word.to_lowercase();
        if !seen.contains(&lower) {
            seen.push(lower);
        }
    }
    seen
}

fn quote_tokens(tokens: &[String]) -> String {
    tokens.iter().map(|t| format!("\"{}\"", t.replace('"', "\"\""))).collect::<Vec<_>>().join(" OR ")
}

impl Store {
    /// The `memory_write` path: `base_version` is the version the caller last read (`None` to create).
    pub async fn memory_write(
        &self,
        project_id: String,
        input: MemoryInput,
        max_notes: i64,
        base_version: Option<i64>,
    ) -> Result<MemoryWrite, StoreError> {
        self.call(move |conn| write_checked(conn, &project_id, &input, max_notes, base_version)).await
    }

    pub async fn memory_get(&self, project_id: String, key: String) -> Result<Option<ProjectMemoryEntry>, StoreError> {
        self.call(move |conn| get_by_key(conn, &project_id, &key)).await
    }

    pub async fn memory_list(&self, project_id: String) -> Result<Vec<ProjectMemoryEntry>, StoreError> {
        self.call(move |conn| list(conn, &project_id)).await
    }

    pub async fn memory_keys(&self, project_id: String) -> Result<Vec<String>, StoreError> {
        self.call(move |conn| list_keys(conn, &project_id)).await
    }

    pub async fn memory_forget(&self, project_id: String, key: String) -> Result<bool, StoreError> {
        self.call(move |conn| forget(conn, &project_id, &key)).await
    }

    pub async fn memory_pinned(&self, project_id: String) -> Result<Vec<ProjectMemoryEntry>, StoreError> {
        self.call(move |conn| list_pinned(conn, &project_id)).await
    }

    pub async fn memory_search(&self, project_id: String, kickoff_text: String, limit: i64) -> Result<Vec<ProjectMemoryEntry>, StoreError> {
        self.call(move |conn| search(conn, &project_id, &kickoff_text, limit)).await
    }

    pub async fn memory_near_duplicate(
        &self,
        project_id: String,
        title: String,
        text: String,
        exclude_key: Option<String>,
    ) -> Result<Option<NearDuplicate>, StoreError> {
        self.call(move |conn| find_near_duplicate(conn, &project_id, &title, &text, exclude_key.as_deref())).await
    }

    pub async fn memory_touch_retrieved(&self, ids: Vec<String>) -> Result<(), StoreError> {
        self.call(move |conn| touch_retrieved(conn, &ids)).await
    }

    pub async fn memory_eviction_rank(&self, project_id: String, key: String) -> Result<Option<(usize, usize)>, StoreError> {
        self.call(move |conn| eviction_rank(conn, &project_id, &key)).await
    }

    pub async fn memory_history(&self, project_id: String, key: String, limit: i64) -> Result<Vec<ProjectMemoryHistoryEntry>, StoreError> {
        self.call(move |conn| history(conn, &project_id, &key, limit)).await
    }
}

#[cfg(test)]
mod tests;
