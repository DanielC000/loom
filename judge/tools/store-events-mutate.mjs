// Usage: node judge/tools/store-events-mutate.mjs <mutant id|all|list> [--root <tree>]
// Card eb54ee43: applies ONE source mutant of the loom-store events, queued-message, escalation and recycle-lineage code to a tree, runs
// `cargo test -p loom-store --lib` and restores the files. A mutant is RED (killed) when the run fails. `all` prints one RED/ALIVE line per mutant.
// A mutant is a list of exact-once text edits in one file (a CRLF checkout is handled); an edit that does not match exactly once is an ERROR, not a verdict.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const EV = "crates/loom-store/src/events.rs";
const RD = "crates/loom-store/src/event_reads.rs";
const QM = "crates/loom-store/src/queued_messages.rs";
const RC = "crates/loom-store/src/recycle.rs";
const ES = "crates/loom-store/src/escalations.rs";

const MUTANTS = {
  "stamp-skipped-for-a-detail-less-event": { file: EV, edits: [["Value::Null => true,", "Value::Null => false,"]] },
  "stamp-overwrites-a-writers-project": { file: EV, edits: [['Value::Object(detail) => !detail.contains_key("projectId"),', "Value::Object(_) => true,"]] },
  "stamp-ignores-the-worker-session": { file: EV, edits: [["[event.worker_session_id, Some(event.manager_session_id)]", "[None, Some(event.manager_session_id)]"]] },
  "stamp-takes-an-empty-session-id": { file: EV, edits: [[".find(|id| !id.is_empty())", ".find(|_| true)"]] },
  "stamp-applies-to-every-kind": { file: EV, edits: [["|| !DURABLE_AUDIT_EVENT_KINDS.contains(&event.kind)", "|| false"]] },
  "stamp-has-no-task-fallback": { file: EV, edits: [['.or_else(|| event.task_id.filter(|id| !id.is_empty()).and_then(|id| project_of(conn, "tasks", id)))', ""]] },
  "stamp-falls-back-to-the-manager-when-the-worker-does-not-resolve": {
    file: EV,
    edits: [
      [
        '    let session = [event.worker_session_id, Some(event.manager_session_id)].into_iter().flatten().find(|id| !id.is_empty());\n    session\n        .and_then(|id| project_of(conn, "sessions", id))\n',
        '    [event.worker_session_id, Some(event.manager_session_id)]\n        .into_iter()\n        .flatten()\n        .filter(|id| !id.is_empty())\n        .find_map(|id| project_of(conn, "sessions", id))\n',
      ],
    ],
  },
  "stamp-takes-an-empty-project": { file: EV, edits: [[".filter(|project| !project.is_empty())", ""]] },
  "no-detail-stored-as-json-null": { file: EV, edits: [["if detail.is_null() { None }", "if false { None }"]] },

  "retirement-epoch-inverted": { file: RD, edits: [["is_none_or(|lifted| lifted < retired)", "is_none_or(|lifted| lifted > retired)"]] },
  "branch-seq-ignores-the-repo-scope": { file: RD, edits: [["detail_repo_key(detail.as_deref()) == Some(repo_key.map(String::from))", "detail_repo_key(detail.as_deref()).is_some()"]] },
  "presence-keys-a-non-text-branch-as-branchless": { file: RD, edits: [["if let Some(branch) = branch {", "if let Some(branch) = branch.or(Some(None)) {"]] },
  "nudged-flag-ignored": { file: RD, edits: [[" AND json_extract(detail_json, '$.nudged') = 1", ""]] },
  "idle-episode-bound-inclusive": { file: RD, edits: [["seq < ?2", "seq <= ?2"]] },
  "recent-kinds-oldest-first": { file: RD, edits: [["DESC, rowid DESC LIMIT ?", ", rowid LIMIT ?"]] },

  "resolve-skips-the-delivered-check": { file: QM, edits: [["if is_delivered(tx, msg_id)? {", "if false && is_delivered(tx, msg_id)? {"]] },
  "resolve-ignores-the-reason": { file: QM, edits: [[".filter(|r| !r.is_empty());", ".filter(|r| r.is_empty());"]] },
  "delivered-at-counts-a-reasoned-marker": { file: QM, edits: [[" AND json_extract(detail_json, '$.reason') IS NULL", ""]] },
  "anti-join-loses-its-index-hint": { file: QM, edits: [[" INDEXED BY idx_orch_events_delivered_msgid", ""]] },

  "successor-insert-and-marker-not-one-transaction": {
    file: RC,
    edits: [
      ["    in_tx(conn, |tx| {\n        insert_session(tx, fresh)?;", "    (|tx: &Connection| -> Result<(), StoreError> {\n        insert_session(tx, fresh)?;"],
      ["[fresh.id.as_str(), predecessor_id])?;\n        Ok(())\n    })\n}", "[fresh.id.as_str(), predecessor_id])?;\n        Ok(())\n    })(conn)\n}"],
    ],
  },
  "halted-reparent-not-one-transaction": {
    file: RC,
    edits: [
      ["    in_tx(conn, |tx| {\n        let link: Option<Option<String>>", "    (|tx: &Connection| -> Result<HaltedReparent, StoreError> {\n        let link: Option<Option<String>>"],
      [
        "        Ok(HaltedReparent { children, questions_moved, link_cut, owner_message_moved })\n    })\n}",
        "        Ok(HaltedReparent { children, questions_moved, link_cut, owner_message_moved })\n    })(conn)\n}",
      ],
    ],
  },
  "completion-event-and-marker-clear-not-one-transaction": {
    file: RC,
    edits: [
      ["    in_tx(conn, |tx| {\n        append(tx, &event.as_new())?;", "    (|tx: &Connection| -> Result<(), StoreError> {\n        append(tx, &event.as_new())?;"],
      ["        tx.execute(CLEAR_HALTED, [predecessor_id])?;\n        Ok(())\n    })\n}", "        tx.execute(CLEAR_HALTED, [predecessor_id])?;\n        Ok(())\n    })(conn)\n}"],
    ],
  },
  "halted-reparent-reports-no-owner-message-move": {
    file: RC,
    edits: [["Ok(HaltedReparent { children, questions_moved, link_cut, owner_message_moved })", "Ok(HaltedReparent { children, questions_moved, link_cut, owner_message_moved: false })"]],
  },
  "halted-link-cut-unconditionally": { file: RC, edits: [["let link_cut = link.flatten().as_deref() == Some(predecessor_id);", "let link_cut = link.is_some();"]] },
  "children-update-skipped": { file: RC, edits: [['    conn.execute(&format!("UPDATE sessions SET parent_session_id = ? WHERE parent_session_id = ?{live}"), [new, old])?;\n', ""]] },
  "live-reparent-moves-every-state": { file: RC, edits: [["let live = if live_only { \" AND process_state = 'live'\" } else { \"\" };", 'let live = "";']] },
  "questions-reparent-moves-the-filer": {
    file: RC,
    edits: [['    move_rows(conn, "questions", "session_id", old, new)\n', '    Ok(conn.execute("UPDATE questions SET session_id = ?1, filed_by_session_id = ?1 WHERE session_id = ?2", [new, old])?)\n']],
  },
  "successor-has-no-rowid-tiebreak": { file: RC, edits: [["ORDER BY created_at DESC, rowid DESC LIMIT 1", "ORDER BY created_at DESC LIMIT 1"]] },
  "halted-reparent-leaves-the-pending-owner-message": { file: RC, edits: [["        let owner_message_moved = move_pending_owner_message(tx, fresh_id, predecessor_id)?;\n", "        let owner_message_moved = false;\n"]] },
  "halted-reparent-leaves-the-webhook-targets": { file: RC, edits: [["        reparent_webhook_targets(tx, fresh_id, predecessor_id)?;\n", ""]] },
  "scheduled-manager-count-takes-standing-managers": { file: RC, edits: [["role = 'manager' AND scheduled_spawn = 1 AND", "role = 'manager' AND"]] },

  "triage-link-accepts-a-missing-task-id": { file: ES, edits: [['destination_task_id: id("destinationTaskId")? }', 'destination_task_id: id("destinationTaskId").unwrap_or_default() }']] },
  "triage-link-takes-the-oldest": { file: ES, edits: [["ORDER BY seq DESC LIMIT 1", "ORDER BY seq ASC LIMIT 1"]] },
  "triage-links-keep-superseded-links": { file: ES, edits: [["e.seq = (SELECT MAX(x.seq)", "e.seq <= (SELECT MAX(x.seq)"]] },
  "triage-links-keep-terminal-cards": { file: ES, edits: [["(?2 IS NULL OR t.column_key <> ?2)", "(?2 IS NULL OR t.column_key <> ?2 OR 1 = 1)"]] },

  "archived-projects-left-out-of-the-unfiltered-list": { file: "crates/loom-store/src/projects.rs", edits: [['list(conn, "1 = 1", "name")', 'list(conn, "archived_at IS NULL", "name")']] },
  "column-keys-read-one-chunk": { file: "crates/loom-store/src/tasks.rs", edits: [["ids.chunks(COLUMN_KEYS_CHUNK) {", "ids.chunks(COLUMN_KEYS_CHUNK).take(1) {"]] },
  "children-exclude-archived": {
    file: "crates/loom-store/src/session_lists.rs",
    edits: [['"parent_session_id = ? ORDER BY created_at", [parent_session_id]', '"parent_session_id = ? AND archived_at IS NULL ORDER BY created_at", [parent_session_id]']],
  },
};

const args = process.argv.slice(2);
const id = args[0];
const root = path.resolve(args.includes("--root") ? args[args.indexOf("--root") + 1] : ".");
if (id === "list" || !id) {
  for (const k of Object.keys(MUTANTS)) console.log(k);
  process.exit(0);
}

function run(name) {
  const m = MUTANTS[name];
  const target = path.join(root, m.file);
  const original = fs.readFileSync(target, "utf8");
  const crlf = original.includes("\r\n");
  const eol = (text) => (crlf ? text.replaceAll("\n", "\r\n") : text);
  let mutated = original;
  for (const [from, to] of m.edits) {
    if (mutated.split(eol(from)).length !== 2) return { name, error: `an edit must match exactly once in ${m.file}: ${from.slice(0, 60)}` };
    mutated = mutated.replace(eol(from), () => eol(to));
  }
  fs.writeFileSync(target, mutated);
  try {
    const r = spawnSync("cargo", ["test", "-p", "loom-store", "--lib", "-j", "4", "--no-fail-fast", "--", "--test-threads=2"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 });
    const text = `${r.stdout}${r.stderr}`;
    const failing = [...new Set([...text.matchAll(/^test (\S+) \.\.\. FAILED$/gm)].map((x) => x[1]))];
    return { name, status: r.status, failing, brokeBuild: /^error: could not compile/m.test(text) };
  } finally {
    fs.writeFileSync(target, original);
  }
}

const names = id === "all" ? Object.keys(MUTANTS) : [id];
let notKilled = 0;
for (const name of names) {
  if (!MUTANTS[name]) {
    console.error(`unknown mutant ${name}`);
    process.exit(2);
  }
  const r = run(name);
  if (r.error) {
    console.log(`ERROR     ${name}  ${r.error}`);
    notKilled++;
  } else if (r.brokeBuild) {
    console.log(`BUILD-ERR ${name}  (the mutant did not compile; not a verdict)`);
    notKilled++;
  } else if (r.status === 0) {
    console.log(`ALIVE     ${name}`);
    notKilled++;
  } else {
    const shown = r.failing.slice(0, 3).join(", ");
    console.log(`RED       ${name}  <- ${shown}${r.failing.length > 3 ? ` (+${r.failing.length - 3})` : ""}`);
  }
}
process.exit(notKilled === 0 ? 0 : 1);
