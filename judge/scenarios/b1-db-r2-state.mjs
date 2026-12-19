// B1 DB round 2, durable state the daemon must keep or rebuild at boot: the dead-session sweep, two indexes that come back after a drop or arrive with a column migration, and the repo trust pins written at project bind
// (TS tests dead-id, msgid-delivery-index, mainline-landed-commits-worker-branch-index, commondir-trust-pin-db). Read through the DB file the judge owns; the TS tests also assert query plans and Db methods, which the judge cannot reach.
import path from "node:path";
import { downgradeAndBoot, openRead } from "../lib/legacy-db.mjs";
import { own as S } from "../lib/runner.mjs";
import { waitFor } from "../lib/client.mjs";

const archived = async (c, id) => waitFor(async () => { const r = await c.api.get(`/api/archived-sessions/${id}`); return r.status === 200 ? r.json : null; }, { what: `session ${id} archived` });
const indexRows = (c, name) => { const db = openRead(c.daemon.loomHome); try { return db.prepare("SELECT tbl_name, sql FROM sqlite_master WHERE type = 'index' AND name = ?").all(name); } finally { db.close(); } };
const indexColumns = (c, name) => { const db = openRead(c.daemon.loomHome); try { return db.prepare(`PRAGMA index_info(${name})`).all().sort((a, b) => a.seqno - b.seqno).map((x) => x.name); } finally { db.close(); } };
const literalKey = (p) => { const resolved = path.resolve(p).replace(/[\\/]+$/, ""); return process.platform === "win32" ? resolved.toLowerCase() : resolved; };

export default [
  S("db-sessions-whose-engine-transcript-is-gone-are-marked-dead-at-boot", "at boot a stopped session whose engine transcript no longer exists is marked dead while a stopped session whose transcript is there stays resumable", ["GET /api/archived-sessions/:id"], async (c) => {
    const p = await c.project();
    const agent = await c.agent(p.id);
    const gone = await c.session(agent.id);
    const kept = await c.session(agent.id);
    for (const s of [gone, kept]) { await c.api.post(`/api/sessions/${s.id}/stop`, { mode: "hard" }); await archived(c, s.id); }
    await downgradeAndBoot(c, (db) => { db.prepare("UPDATE sessions SET engine_session_id = 'bogus-id-no-transcript-12345', resumability = 'resumable' WHERE id = ?").run(gone.id); });
    const read = async (s) => (await c.api.get(`/api/archived-sessions/${s.id}`)).json;
    c.eq("(control) the other stopped session, whose transcript is there, is still resumable", (await read(kept)).resumability, "resumable");
    c.eq("the stopped session with no transcript was marked dead", [(await read(gone)).resumability, (await read(gone)).processState], ["dead", "exited"]);
    await downgradeAndBoot(c, () => {});
    c.eq("a further boot leaves both as they were", [(await read(gone)).resumability, (await read(kept)).resumability], ["dead", "resumable"]);
  }),

  S("db-delivered-message-index-is-recreated-at-boot-once", "the partial index over delivered message ids exists on a fresh DB, comes back at the next boot after it was dropped, and a further boot does not duplicate it", ["boot DB schema"], async (c) => {
    const NAME = "idx_orch_events_delivered_msgid";
    const shape = () => indexRows(c, NAME).map((r) => [r.tbl_name, /json_extract\(detail_json, '\$\.msgId'\)/.test(r.sql ?? ""), /WHERE kind = 'session_message_delivered'/.test(r.sql ?? "")]);
    c.eq("a fresh DB already has it, on the events table, over the message id and only for delivered rows", shape(), [["orchestration_events", true, true]]);
    await downgradeAndBoot(c, (db) => { db.exec(`DROP INDEX ${NAME}`); });
    c.eq("a DB that predates it gets it back at boot", shape(), [["orchestration_events", true, true]]);
    await downgradeAndBoot(c, () => {});
    c.eq("a further boot leaves exactly one", indexRows(c, NAME).length, 1);
  }),

  S("db-mainline-ledger-worker-branch-column-and-index-arrive-with-the-migration", "a ledger table from before the worker-branch column opens in place: the column and its index (project, repo, worker branch, then worker tip, in that order) are added, the old row keeps its commit ids with the new columns null, and a further boot adds neither twice", ["boot DB schema"], async (c) => {
    const NAME = "idx_mainline_landed_commits_worker_branch";
    const p = await c.project();
    c.eq("(setup) a fresh DB has the index in the seek order", indexColumns(c, NAME), ["project_id", "repo_key", "worker_branch", "worker_landed_tip"]);
    await downgradeAndBoot(c, (db) => {
      db.exec("DROP TABLE mainline_landed_commits");
      db.exec("CREATE TABLE mainline_landed_commits (id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL REFERENCES projects(id), repo_key TEXT NOT NULL, branch TEXT NOT NULL, tip TEXT NOT NULL, base TEXT NOT NULL, landed_at TEXT NOT NULL, worker_landed_tip TEXT); CREATE INDEX idx_mainline_landed_commits_tip ON mainline_landed_commits(project_id, repo_key, branch, tip); CREATE INDEX idx_mainline_landed_commits_branch_id ON mainline_landed_commits(project_id, repo_key, branch, id)");
      db.prepare("INSERT INTO mainline_landed_commits (project_id, repo_key, branch, tip, base, landed_at, worker_landed_tip) VALUES (?, 'primary', 'main', ?, ?, '2026-03-01T00:00:00.000Z', NULL)").run(p.id, "a".repeat(40), "b".repeat(40));
    });
    const stored = () => { const db = openRead(c.daemon.loomHome); try { return { cols: db.prepare("PRAGMA table_info(mainline_landed_commits)").all().map((x) => x.name), row: db.prepare("SELECT tip, base, worker_landed_tip, worker_branch FROM mainline_landed_commits WHERE project_id = ?").all(p.id).map((r) => ({ ...r })) }; } finally { db.close(); } };
    c.eq("the worker-branch column was added once", stored().cols.filter((x) => x === "worker_branch").length, 1);
    c.eq("the index exists with its columns in seek order", indexColumns(c, NAME), ["project_id", "repo_key", "worker_branch", "worker_landed_tip"]);
    c.eq("the old row keeps its commit ids and reads null in the new columns", stored().row, [{ tip: "a".repeat(40), base: "b".repeat(40), worker_landed_tip: null, worker_branch: null }]);
    await downgradeAndBoot(c, () => {});
    c.eq("a further boot adds neither the column nor the index twice", [stored().cols.filter((x) => x === "worker_branch").length, indexRows(c, NAME).length, stored().row.length], [1, 1, 1]);
  }),

  S("db-binding-a-project-pins-its-repo-and-deleting-it-retires-the-pin", "creating a project pins the real top level of its primary repo and of each extra repo at bind time, without a pin for a repo that is not bound, and deleting the project retires its own pins and no other project's", ["POST /api/projects", "DELETE /api/projects/:id/permanent"], async (c) => {
    const extra = c.makeRepo();
    const a = await c.project(c.uniq("pin-a"), { repos: [{ key: "extra", path: extra }] });
    const b = await c.project(c.uniq("pin-b"));
    const pins = () => { const db = openRead(c.daemon.loomHome); try { return db.prepare("SELECT key, value FROM app_meta WHERE key LIKE 'commondir-trust-pin:%' ESCAPE '\\' ORDER BY key").all().map((r) => ({ key: r.key, pin: JSON.parse(r.value) })); } finally { db.close(); } };
    const index = (project) => { const db = openRead(c.daemon.loomHome); try { return db.prepare("SELECT key, value FROM app_meta WHERE key LIKE ? ESCAPE '\\' ORDER BY key").all(`commondir-trust-pin-index:${project.id}:%`).map((r) => [r.key.slice(`commondir-trust-pin-index:${project.id}:`.length), r.value]); } finally { db.close(); } };
    const pinFor = (repoPath) => pins().find((x) => x.key === `commondir-trust-pin:${literalKey(repoPath)}`)?.pin;
    const primaryA = (await c.api.get("/api/projects")).json.find((x) => x.id === a.id).repoPath;
    const primaryB = (await c.api.get("/api/projects")).json.find((x) => x.id === b.id).repoPath;
    c.eq("the primary repo is pinned at bind time, with its owner and where the pin came from", [pinFor(primaryA)?.source, pinFor(primaryA)?.projectId, pinFor(primaryA)?.repoKey, typeof pinFor(primaryA)?.toplevel, typeof pinFor(primaryA)?.pinnedAt], ["bind", a.id, "primary", "string", "string"]);
    c.eq("an extra repo is pinned too, under its own key", [pinFor(extra)?.source, pinFor(extra)?.projectId, pinFor(extra)?.repoKey], ["bind", a.id, "extra"]);
    c.eq("the project's index names each repo key and its bound path", index(a).map(([k]) => k), ["extra", "primary"]);
    c.eq("the other project is pinned on its own", [pinFor(primaryB)?.projectId, pinFor(primaryB)?.repoKey], [b.id, "primary"]);
    c.status("deleting the first project permanently", await c.api.del(`/api/projects/${a.id}/permanent`), 200);
    c.eq("its pins and index entries are gone", [pinFor(primaryA), pinFor(extra), index(a)], [undefined, undefined, []]);
    c.eq("the other project's pin survives", [pinFor(primaryB)?.projectId, index(b).length], [b.id, 1]);
  }),
];
