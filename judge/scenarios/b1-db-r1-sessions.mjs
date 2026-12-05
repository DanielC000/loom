// B1 DB round 1: the sessions table opened in place after older releases (TS tests context-exhausted-at-migration, rate-limit-bailed-at-migration, turn-seq-migration,
// halted-recycle-pending-schema-migration, cut-base-sha-migration). Pre-migration shape = the daemon's own schema minus the migrated columns (lib/legacy-db.mjs).
import { columnsOf, dropColumns, openRead, rebootManager as reboot } from "../lib/legacy-db.mjs";
import { own as S } from "../lib/runner.mjs";

const COLS = ["context_exhausted_at", "rate_limit_bailed_at", "turn_seq", "halted_recycle_pending_for", "cut_base_sha", "review_of_task_id"];
const row = async (c, id) => {
  // a worker is archived when the daemon stops, and an archived row no longer changes: that is where the migrated worker is read
  const live = (await c.api.get("/api/sessions")).json.find((x) => x.id === id);
  if (live) return live;
  const r = await c.api.get(`/api/archived-sessions/${id}`);
  return r.json?.session ?? r.json;
};

export default [
  S("db-legacy-sessions-columns-migrate-in-place", "a sessions table without context_exhausted_at, rate_limit_bailed_at, turn_seq, halted_recycle_pending_for and cut_base_sha opens in place: the new columns read null or 0 on the old rows, nothing else on them changes, a worker spawned afterwards records its cut base, and a further boot adds no column twice", ["GET /api/sessions", "worker_spawn"], async (c) => {
    const mgr = await c.manager();
    const w = await c.worker(mgr);
    const before = await row(c, w.id);
    c.check("(setup) the worker carries a cut base before the column is dropped", /^[0-9a-f]{40}$/.test(before.cutBaseSha ?? ""), String(before.cutBaseSha));

    await reboot(c, mgr, (db) => {
      db.prepare("UPDATE sessions SET ctx_input_tokens = 12345, ctx_turns = 7, model = 'claude-sonnet-5', review_of_task_id = 'reviewed-task-id-123' WHERE id = ?").run(w.id);
      dropColumns(db, "sessions", COLS);
    });
    const wr = await row(c, w.id);
    const mr = await row(c, mgr.sess.id);
    c.check("both old sessions are still listed", !!wr && !!mr, JSON.stringify([!!wr, !!mr]));
    c.eq("a cut base and a review-of link recorded before their columns existed read null: grandfathered, never guessed", [wr.cutBaseSha, wr.reviewOfTaskId], [null, null]);
    c.eq("the exhaustion and rate-limit bail stamps read null on both", [wr.contextExhaustedAt, wr.rateLimitBailedAt, mr.contextExhaustedAt, mr.rateLimitBailedAt], [null, null, null, null]);
    c.eq("the archived worker's turn counter reads 0", wr.turnSeq, 0);
    c.check("the manager's counter reads at most the one turn its resume may already have taken", mr.turnSeq <= 1, String(mr.turnSeq));
    c.eq("the old rows keep their role, links, branch and context numbers", [wr.role, wr.parentSessionId, wr.taskId, wr.branch, wr.ctxInputTokens, wr.ctxTurns, wr.model, mr.role], ["worker", mgr.sess.id, w.task.id, w.branch, 12345, 7, "claude-sonnet-5", "manager"]);

    const w2 = await c.worker(mgr, { title: "feat(judge): worker after the migration" });
    c.check("a worker spawned on the migrated DB records a real cut base", /^[0-9a-f]{40}$/.test((await row(c, w2.id)).cutBaseSha ?? ""), String((await row(c, w2.id)).cutBaseSha));

    await reboot(c, mgr, () => {});
    const db = openRead(c.daemon.loomHome);
    try {
      const cols = columnsOf(db, "sessions");
      c.eq("a further boot leaves each migrated column present exactly once", COLS.map((n) => cols.filter((x) => x === n).length), [1, 1, 1, 1, 1, 1]);
      const idx = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'sessions' AND sql IS NOT NULL").all().map((r) => r.sql);
      c.check("(control) the index scan sees real session indexes", idx.length > 0);
      c.check("no session index names a migrated column", idx.every((s) => !COLS.some((n) => s.includes(n))), idx.join(" | "));
    } finally { db.close(); }
    c.eq("and the migrated rows still read the same", [(await row(c, w.id)).cutBaseSha, (await row(c, w.id)).ctxInputTokens], [null, 12345]);
  }),
];
