// B1 DB round 16, the mainline ledger's worker branch column arriving by migration onto a table that already has the worker tip column (TS test mainline-worker-branch-migration), from a HAND-WRITTEN table shape.
import { confirm, doneWorker, fixture, git } from "../lib/fsgit.mjs";
import { openRead, rebootManager } from "../lib/legacy-db.mjs";
import { head } from "../lib/mainline.mjs";
import { own } from "../lib/runner.mjs";

const PRE_ROUND2_TABLE = `CREATE TABLE mainline_landed_commits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects(id),
  repo_key TEXT NOT NULL,
  branch TEXT NOT NULL,
  tip TEXT NOT NULL,
  base TEXT NOT NULL,
  landed_at TEXT NOT NULL,
  worker_landed_tip TEXT
);
CREATE INDEX idx_mainline_landed_commits_tip ON mainline_landed_commits(project_id, repo_key, branch, tip);
CREATE INDEX idx_mainline_landed_commits_branch_id ON mainline_landed_commits(project_id, repo_key, branch, id);`;

export default [
  own("db-mainline-ledger-worker-branch-column-is-added-once-to-a-table-that-has-the-worker-tip-and-a-landing-then-fills-it-branch-keyed", "a ledger table that has the worker tip column but not the worker branch column opens in place: the branch column is added once, every old row keeps its commit ids and worker tip with a null branch, a further boot changes nothing, and a real landing afterwards writes its worker's branch beside its tip while the old rows stay as they were", ["POST /api/projects", "worker_merge_confirm"], async (c) => {
    const { repo, p, mgr } = await fixture(c);
    const stored = () => { const db = openRead(c.daemon.loomHome); try { return { cols: db.prepare("PRAGMA table_info(mainline_landed_commits)").all().map((x) => x.name), rows: db.prepare("SELECT tip, base, worker_landed_tip, worker_branch FROM mainline_landed_commits WHERE project_id = ? ORDER BY id").all(p.id).map((r) => ({ ...r })) }; } finally { db.close(); } };
    const trust = "0".repeat(40), t1 = "1".repeat(40), t2 = "2".repeat(40), legacyWorkerTip = "a".repeat(40);
    const legacy = [
      { tip: t1, base: trust, worker_landed_tip: null, worker_branch: null },
      { tip: t2, base: t1, worker_landed_tip: null, worker_branch: null },
      { tip: t2, base: t1, worker_landed_tip: legacyWorkerTip, worker_branch: null },
    ];
    await rebootManager(c, mgr, (db) => {
      db.exec("DROP TABLE mainline_landed_commits");
      db.exec(PRE_ROUND2_TABLE);
      c.eq("(setup) the hand-written table has the worker tip column and not the worker branch column", [db.prepare("PRAGMA table_info(mainline_landed_commits)").all().map((x) => x.name).filter((n) => n.startsWith("worker_"))], [["worker_landed_tip"]]);
      const ins = db.prepare("INSERT INTO mainline_landed_commits (project_id, repo_key, branch, tip, base, landed_at, worker_landed_tip) VALUES (?, 'primary', 'main', ?, ?, '2026-03-01T00:00:00.000Z', ?)");
      for (const r of legacy) ins.run(p.id, r.tip, r.base, r.worker_landed_tip);
    });
    const count = (name) => stored().cols.filter((x) => x === name).length;
    c.eq("the daemon opened it in place and added the branch column once and kept the tip column once", [count("worker_branch"), count("worker_landed_tip")], [1, 1]);
    c.eq("every old row keeps its commit ids and worker tip and reads null in the new branch column, the row with a worker tip included", stored().rows, legacy);
    await rebootManager(c, mgr, () => {});
    c.eq("a further boot adds the column no second time and keeps every row", [count("worker_branch"), stored().rows], [1, legacy]);
    const w = await doneWorker(c, mgr, { "ledger2.txt": "1\n" }, "feat(judge): ledger landing over the migrated table");
    const workerHead = git(w.worktreePath, "rev-parse", "HEAD");
    const before = head(repo);
    c.eq("(setup) the landing merges", (await confirm(mgr, w)).merged, true);
    c.eq("it wrote a row with the squash commit, the worker's head and its branch beside the untouched old rows", stored().rows, [...legacy, { tip: head(repo), base: before, worker_landed_tip: workerHead, worker_branch: w.branch }]);
  }),
];
