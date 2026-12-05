// B1 DB round 15, the mainline ledger's worker-tip columns arriving by migration (TS test mainline-ledger-landed-tip-migration), from a HAND-WRITTEN table shape that predates both columns.
import { confirm, doneWorker, fixture, git } from "../lib/fsgit.mjs";
import { openRead, rebootManager } from "../lib/legacy-db.mjs";
import { head } from "../lib/mainline.mjs";
import { own } from "../lib/runner.mjs";

const PRE_CARD_TABLE = `CREATE TABLE mainline_landed_commits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects(id),
  repo_key TEXT NOT NULL,
  branch TEXT NOT NULL,
  tip TEXT NOT NULL,
  base TEXT NOT NULL,
  landed_at TEXT NOT NULL
);
CREATE INDEX idx_mainline_landed_commits_tip ON mainline_landed_commits(project_id, repo_key, branch, tip);
CREATE INDEX idx_mainline_landed_commits_branch_id ON mainline_landed_commits(project_id, repo_key, branch, id);`;

export default [
  own("db-mainline-ledger-worker-tip-columns-are-added-once-to-a-table-that-predates-both-and-a-landing-then-fills-them", "a ledger table from before the worker tip and worker branch columns opens in place: both columns are added once, the old row keeps its commit ids with both null, a further boot changes nothing, and a real landing afterwards writes the squash commit, the worker's head and its branch", ["worker_merge_confirm", "boot DB schema"], async (c) => {
    const { repo, p, mgr } = await fixture(c);
    const stored = () => { const db = openRead(c.daemon.loomHome); try { return { cols: db.prepare("PRAGMA table_info(mainline_landed_commits)").all().map((x) => x.name), rows: db.prepare("SELECT tip, base, worker_landed_tip, worker_branch FROM mainline_landed_commits WHERE project_id = ? ORDER BY id").all(p.id).map((r) => ({ ...r })) }; } finally { db.close(); } };
    const legacy = { tip: "a".repeat(40), base: "b".repeat(40), worker_landed_tip: null, worker_branch: null };
    await rebootManager(c, mgr, (db) => {
      db.exec("DROP TABLE mainline_landed_commits");
      db.exec(PRE_CARD_TABLE);
      db.prepare("INSERT INTO mainline_landed_commits (project_id, repo_key, branch, tip, base, landed_at) VALUES (?, 'primary', 'main', ?, ?, '2026-03-01T00:00:00.000Z')").run(p.id, legacy.tip, legacy.base);
    });
    const count = (name) => stored().cols.filter((x) => x === name).length;
    c.eq("both columns were added, once each", [count("worker_landed_tip"), count("worker_branch")], [1, 1]);
    c.eq("the old row keeps its commit ids and reads null in both new columns", stored().rows, [legacy]);
    await rebootManager(c, mgr, () => {});
    c.eq("a further boot adds neither column twice and keeps the row", [count("worker_landed_tip"), count("worker_branch"), stored().rows], [1, 1, [legacy]]);
    const w = await doneWorker(c, mgr, { "ledger.txt": "1\n" }, "feat(judge): ledger landing");
    const workerHead = git(w.worktreePath, "rev-parse", "HEAD");
    c.eq("(setup) the landing merges", (await confirm(mgr, w)).merged, true);
    c.eq("the landing wrote a row with the squash commit, the worker's head and its branch, and the old row is untouched", stored().rows.map((r) => [r.tip, r.worker_landed_tip, r.worker_branch]), [[legacy.tip, null, null], [head(repo), workerHead, w.branch]]);
  }),
];
