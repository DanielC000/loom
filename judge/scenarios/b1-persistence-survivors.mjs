// Checks for the persistence and watermark-trust mutants the independent set left alive (i08, i09, i10, i12, i13): the tasks column default, the ledger column migration,
// the ledger purge on a repo rebind, the ledger reachability walk past one hop, and the pre-ledger cutover boundary. i03 already has its killer in b1-mcp-r4-memory.mjs.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { dropColumns, columnsOf, downgradeAndBoot, openRead, rebootManager } from "../lib/legacy-db.mjs";
import { doneWorker, fixture, git as fsgit } from "../lib/fsgit.mjs";
import { waitFor } from "../lib/client.mjs";
import { own } from "../lib/runner.mjs";
import { tasksSession } from "./b1-mcp-r1-tasks.mjs";

const sha = (ch) => ch.repeat(40);
const AT = "2026-03-01T00:00:00.000Z";
const rowsOf = (c, projectId, repoKey) => { const db = openRead(c.daemon.loomHome); try { return db.prepare("SELECT tip, base FROM mainline_landed_commits WHERE project_id = ? AND repo_key = ? ORDER BY id").all(projectId, repoKey).map((r) => ({ ...r })); } finally { db.close(); } };
const plantLedger = (db, projectId, repoKey, branch, tip, base) => db.prepare("INSERT INTO mainline_landed_commits (project_id, repo_key, branch, tip, base, landed_at) VALUES (?, ?, ?, ?, ?, ?)").run(projectId, repoKey, branch, tip, base, AT).changes;
const gitId = (cwd, ...a) => execFileSync("git", ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const commitFile = (repo, file, text, msg) => { fs.writeFileSync(path.join(repo, file), text); gitId(repo, "add", file); gitId(repo, "commit", "-q", "-m", msg); return gitId(repo, "rev-parse", "HEAD"); };

async function landOne(c, mgr, title, file) {
  const w = await c.worker(mgr, { title });
  await c.idle(w.id);
  c.commitIn(w.worktreePath, file, `${file}\n`, title);
  await (await w.mcp()).call("worker_report", { status: "done", summary: "done" });
  await mgr.orch.call("worker_merge", { workerSessionId: w.id });
  return (await mgr.orch.callSettled("worker_merge_confirm", { workerSessionId: w.id })).data;
}
const alertsOf = async (c, p) => (await c.api.get("/api/orchestration/events?kinds=mainline_moved_outside_loom")).json.filter((e) => e.detail?.projectId === p.id);

export default [
  own("db-tasks-row-written-without-a-priority-reads-p2", "a tasks row inserted without a priority column reads back as p2 through GET /api/tasks/:id, while a row inserted with p0 reads p0", ["GET /api/tasks/:id", "boot DB schema"], async (c) => {
    const p = await c.project();
    const landing = (await c.api.get(`/api/projects/${p.id}/board`)).json.columns.find((x) => x.role === "defaultLanding").key;
    const bare = "feedface-0000-4000-8000-0000000000a1";
    const explicit = "feedface-0000-4000-8000-0000000000a2";
    await downgradeAndBoot(c, (db) => {
      const ins = db.prepare("INSERT INTO tasks (id, project_id, title, column_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)");
      c.eq("(setup) a row with no priority column was inserted", ins.run(bare, p.id, "feat(judge): bare row", landing, AT, AT).changes, 1);
      c.eq("(setup) a row with an explicit priority was inserted", db.prepare("INSERT INTO tasks (id, project_id, title, column_key, created_at, updated_at, priority) VALUES (?, ?, ?, ?, ?, ?, 'p0')").run(explicit, p.id, "feat(judge): p0 row", landing, AT, AT).changes, 1);
    });
    c.eq("the row written without a priority reads p2", (await c.api.get(`/api/tasks/${bare}`)).json.priority, "p2");
    c.eq("(control) the row written with p0 reads p0", (await c.api.get(`/api/tasks/${explicit}`)).json.priority, "p0");
  }),

  own("db-mainline-ledger-without-the-worker-tip-column-is-migrated-and-a-landing-succeeds", "a ledger table from before both worker columns opens in place: the worker-tip column is added once, the old row keeps its commit ids, and a landing then records its own row with the worker tip filled", ["boot DB schema", "worker_merge_confirm"], async (c) => {
    const f = await fixture(c, { "base.txt": "base\n" });
    const planted = sha("a");
    try {
      await downgradeAndBoot(c, (db) => {
        dropColumns(db, "mainline_landed_commits", ["worker_landed_tip", "worker_branch"]);
        c.check("(setup) the plant left neither worker column", !columnsOf(db, "mainline_landed_commits").some((x) => x.startsWith("worker_")), JSON.stringify(columnsOf(db, "mainline_landed_commits")));
        c.eq("(setup) one synthetic ledger row was inserted", plantLedger(db, f.p.id, "primary", "main", planted, sha("b")), 1);
      });
    } catch (e) {
      const msg = String(e.message);
      if (!/daemon exited early/.test(msg) || !/worker_landed_tip|no such column/.test(msg)) throw e;
      c.check("the daemon opens a ledger table from before the worker-tip column", false, "the daemon exited at boot over the planted table, its stderr naming the missing worker_landed_tip column");
      return;
    }
    await waitFor(() => { const b = c.bootOf(f.mgr.sess.id); return b && Object.values(b.mcpServers).every((u) => u.includes(`:${c.daemon.port}/`)) ? b : null; }, { what: "manager engine boot on the new port", timeoutMs: 40000 });
    f.mgr.orch = c.mcp(f.mgr.sess, "loom-orchestration");
    await f.mgr.orch.init();
    const cols = () => { const db = openRead(c.daemon.loomHome); try { return columnsOf(db, "mainline_landed_commits"); } finally { db.close(); } };
    c.eq("the worker-tip column exists once after boot", cols().filter((x) => x === "worker_landed_tip").length, 1);
    c.eq("so does the worker-branch column", cols().filter((x) => x === "worker_branch").length, 1);
    c.eq("the old row keeps its commit ids", rowsOf(c, f.p.id, "primary"), [{ tip: planted, base: sha("b") }]);
    const w = await doneWorker(c, f.mgr, { "landed.txt": "landed\n" });
    c.eq("a landing over the migrated table merges", (await f.mgr.orch.callSettled("worker_merge_confirm", { workerSessionId: w.id })).data?.merged, true);
    const db = openRead(c.daemon.loomHome);
    try {
      const fresh = db.prepare("SELECT worker_landed_tip AS tipOfWorker FROM mainline_landed_commits WHERE project_id = ? AND tip <> ?").all(f.p.id, planted);
      c.eq("the landing wrote exactly one new row, with the worker tip filled", [fresh.length, typeof fresh[0]?.tipOfWorker], [1, "string"]);
    } finally { db.close(); }
  }),

  own("db-rebinding-a-repo-path-purges-only-that-repos-ledger-rows", "re-patching a project's repo path to the same path keeps its landed-commit ledger rows, rebinding it to a different repo deletes that repo's rows and leaves another repo key's rows and a sibling project's rows in place", ["PATCH /api/projects/:id (repoPath)", "boot DB schema"], async (c) => {
    const extra = c.makeRepo();
    const p = await c.project(c.uniq("rb"), { repos: [{ key: "extra", path: extra }] });
    const sibling = await c.project(c.uniq("rb-sib"));
    const repoNow = (await c.api.get("/api/projects")).json.find((x) => x.id === p.id).repoPath;
    await downgradeAndBoot(c, (db) => {
      c.eq("(setup) three ledger rows were planted", plantLedger(db, p.id, "primary", "main", sha("a"), sha("b")) + plantLedger(db, p.id, "extra", "main", sha("c"), sha("d")) + plantLedger(db, sibling.id, "primary", "main", sha("e"), sha("f")), 3);
    });
    const counts = () => [rowsOf(c, p.id, "primary").length, rowsOf(c, p.id, "extra").length, rowsOf(c, sibling.id, "primary").length];
    c.eq("(setup) both of the project's repos and the sibling have one row", counts(), [1, 1, 1]);
    c.status("(control) a patch to the path it already has", await c.api.patch(`/api/projects/${p.id}`, { repoPath: repoNow }), 200);
    c.eq("(control) the same-path patch deleted nothing", counts(), [1, 1, 1]);
    c.status("a patch to a different repository", await c.api.patch(`/api/projects/${p.id}`, { repoPath: c.makeRepo() }), 200);
    c.eq("the primary repo's rows are gone, the extra repo's and the sibling project's stay", counts(), [0, 1, 1]);
  }),

  own("main-moved-outside-loom-two-ledger-hops-from-trust-files-no-alert", "when the live tip is two landed-commit ledger hops above the trusted tip the next landing files no mainline_moved_outside_loom alert, and a further tip with no ledger row still files exactly one", ["worker_merge_confirm (mainline watermark)", "GET /api/orchestration/events"], async (c) => {
    const mgr = await c.manager();
    const first = await landOne(c, mgr, "feat(judge): first landing", "one.txt");
    c.eq("(setup) the first landing merges and files nothing", [first.merged, (await alertsOf(c, mgr.p)).length], [true, 0]);
    const branch = gitId(c.knownPaths.repo, "symbolic-ref", "--short", "HEAD");
    const trusted = gitId(c.knownPaths.repo, "rev-parse", "HEAD");
    const o1 = commitFile(c.knownPaths.repo, "o1.txt", "o1\n", "chore(judge): outside one");
    const o2 = commitFile(c.knownPaths.repo, "o2.txt", "o2\n", "chore(judge): outside two");
    await rebootManager(c, mgr, (db) => {
      c.eq("(setup) the two ledger rows chaining the live tip down to the trusted tip were planted", plantLedger(db, mgr.p.id, "primary", branch, o2, o1) + plantLedger(db, mgr.p.id, "primary", branch, o1, trusted), 2);
    });
    const second = await landOne(c, mgr, "feat(judge): second landing", "two.txt");
    c.eq("the landing over a two-hop chain merges", second.merged, true);
    c.eq("and files no alert", await alertsOf(c, mgr.p), []);
    commitFile(c.knownPaths.repo, "o3.txt", "o3\n", "chore(judge): outside three, no ledger row");
    const third = await landOne(c, mgr, "feat(judge): third landing", "three.txt");
    c.eq("(control) a tip no ledger row reaches still merges", third.merged, true);
    c.eq("(control) and files exactly one high alert", (await alertsOf(c, mgr.p)).map((e) => e.detail?.severity), ["high"]);
  }),

  own("merge-card-landed-by-hand-between-the-oldest-ledger-base-and-the-newest-reads-not-merged", "with two ledger rows planted over a repo, a card landed by hand before the oldest row's base reads merged while one landed by hand after it and outside every row's range reads not merged, though both read merged before the rows exist", ["tasks_get (merged fields)", "boot DB schema"], async (c) => {
    const f = await fixture(c, { "base.txt": "base\n" });
    const g = await doneWorker(c, f.mgr, { "file-g.txt": "g\n" });
    const x = await doneWorker(c, f.mgr, { "file-x.txt": "x\n" });
    const landBy = (w) => { fsgit(f.repo, "merge", "--squash", w.branch); fsgit(f.repo, "commit", "-q", "-m", `feat: card ${w.task.id.slice(0, 4)} title`, "-m", `Loom-Worker-Branch: ${w.branch}`); return fsgit(f.repo, "rev-parse", "HEAD"); };
    const retire = (w) => { fsgit(w.worktreePath, "checkout", "-q", "--detach"); fsgit(f.repo, "branch", "-D", w.branch); };
    const merged = async (w) => { const t = (await c.api.get(`/api/tasks/${w.task.id}`)).json; return [t.mergedSha, t.mergedVerification]; };
    const shaG = landBy(g); retire(g);
    const oldest = commitFile(f.repo, "c0.txt", "c0\n", "chore(judge): oldest base");
    const shaX = landBy(x); retire(x);
    const newest = commitFile(f.repo, "c2.txt", "c2\n", "chore(judge): newest base");
    const top = commitFile(f.repo, "c3.txt", "c3\n", "chore(judge): newest tip");
    const side = gitId(f.repo, "commit-tree", `${oldest}^{tree}`, "-p", oldest, "-m", "side commit off the oldest base, on no branch");
    const branch = gitId(f.repo, "symbolic-ref", "--short", "HEAD");
    c.eq("(setup) with no ledger rows both cards read merged by the trailer alone", [await merged(g), await merged(x)], [[shaG.slice(0, 7), "trailer-only"], [shaX.slice(0, 7), "trailer-only"]]);
    await rebootManager(c, f.mgr, (db) => {
      c.eq("(setup) the older row (oldest id) bases at the oldest commit and the newer row bases after the hand-landed card", plantLedger(db, f.p.id, "primary", branch, side, oldest) + plantLedger(db, f.p.id, "primary", branch, top, newest), 2);
    });
    const { call } = await tasksSession(c, f.p);
    const viaTool = async (w) => { const t = await call("tasks_get", { id: w.task.id }); return [t.merged?.sha?.slice(0, 7) ?? null, t.merged?.verification ?? null]; };
    c.eq("the card landed before the oldest row's base still reads merged", await viaTool(g), [shaG.slice(0, 7), "trailer-only"]);
    c.eq("the card landed after it, inside no row's range, reads not merged", await viaTool(x), [null, null]);
  }),
];
