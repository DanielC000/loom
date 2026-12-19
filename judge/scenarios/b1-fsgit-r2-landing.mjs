// fs-git B1 round 2: what the solo landing path refuses or keeps, driven through worker_merge_confirm on real workers.
import fs from "node:fs";
import path from "node:path";
import { S } from "../lib/runner.mjs";
import { confirm, doneWorker, events, fixture, git, gitOk, read, setCfg, tasklessWorker } from "../lib/fsgit.mjs";

const dbg = (label, v) => { if (process.env.JUDGE_DEBUG) console.log(label, JSON.stringify(v).slice(0, 1500)); };
const seed = { "shared.txt": "orig\n", "docs/old.txt": "old\n", "keep/mv.txt": "mv\n" };
const landed = (repo, f) => gitOk(repo, "cat-file", "-e", `HEAD:${f}`);

export default [
  S("merge-taskless-guarded-paths-refuse-a-taskless-landing-only", "with orchestration.tasklessGuardedPaths set, a worker spawned without a card is refused when its branch changes a guarded path (matched case-insensitively, a rename into or out of the path included) with a reason naming the path and the card remedy, an unguarded taskless worker lands, a carded worker on the same path lands, and clearing the list lets the refused worker land", ["worker_merge_confirm (taskless guard)", "PATCH /api/projects/:id/config"], async (c) => {
    const f = await fixture(c, seed);
    c.status("raise the worker cap so refused workers, which stay live, do not queue the next spawn", await setCfg(c, f.p, { maxConcurrentWorkers: 50 }), 200);
    const cfg = async (list) => c.status("set the guard list", await setCfg(c, f.p, { tasklessGuardedPaths: list }), 200);
    const a1 = await tasklessWorker(c, f.mgr, { "docs/a1.md": "x\n" });
    const ra1 = await confirm(f.mgr, a1);
    c.eq("(A1) with no list configured a taskless worker lands, even on a path a later list guards", [ra1.merged, landed(f.repo, "docs/a1.md")], [true, true]);
    f.gate.reset();
    await cfg(["docs/**", "Secret/**"]);

    const b1 = await tasklessWorker(c, f.mgr, { "docs/b1.md": "x\n" });
    c.eq("(B1) setup: the worker has no card", b1.task, null);
    const r1 = await confirm(f.mgr, b1);
    dbg("B1", r1);
    c.eq("(B1) the confirm is refused", r1.merged, false);
    c.eq("(B1) nothing landed and the gate never ran", [landed(f.repo, "docs/b1.md"), f.gate.ran()], [false, false]);
    c.check("(B1) the reason names the matched path and the re-spawn-on-a-card remedy", /docs\/b1\.md/.test(r1.reason ?? "") && /re-spawn the work on a card/.test(r1.reason ?? ""), r1.reason);
    c.eq("(B1) the reason carries the policy refusal tag", r1.policyRefusal?.requirement, "taskless-guarded-paths");
    c.check("(B1) the remedy cites no card id, does not point at Settings, names the orchestration key and stays bounded", !/\bcard [0-9a-f]{8}\b/i.test(r1.reason ?? "") && !/Settings/.test(r1.reason ?? "") && /orchestration\.tasklessGuardedPaths/.test(r1.reason ?? "") && (r1.reason ?? "").length < 700, r1.reason);

    const b2 = await tasklessWorker(c, f.mgr, { "src-b2.txt": "x\n" });
    const r2 = await confirm(f.mgr, b2);
    c.eq("(B2) an unguarded taskless path lands", [r2.merged, landed(f.repo, "src-b2.txt")], [true, true]);

    // a directory that exists in no case on the repo, so a case-insensitive filesystem cannot fold it into docs/
    const b3 = await tasklessWorker(c, f.mgr, { "secret/b3.md": "x\n" });
    const r3 = await confirm(f.mgr, b3);
    c.eq("(B3) the guard Secret/** matches secret/b3.md case-insensitively", [r3.merged, r3.policyRefusal?.requirement, landed(f.repo, "secret/b3.md")], [false, "taskless-guarded-paths", false]);

    const b4 = await tasklessWorker(c, f.mgr, {}, { edit: (d) => { git(d, "mv", "keep/mv.txt", "docs/moved-in.txt"); git(d, "commit", "-q", "-m", "feat(judge): move into docs"); } });
    const r4 = await confirm(f.mgr, b4);
    c.eq("(B4) a rename INTO a guarded path is refused and names the new path", [r4.merged, /docs\/moved-in\.txt/.test(r4.reason ?? "")], [false, true]);

    const b5 = await tasklessWorker(c, f.mgr, {}, { edit: (d) => { fs.mkdirSync(path.join(d, "elsewhere"), { recursive: true }); git(d, "mv", "docs/old.txt", "elsewhere/old.txt"); git(d, "commit", "-q", "-m", "feat(judge): move out of docs"); } });
    const r5 = await confirm(f.mgr, b5);
    c.eq("(B5) a rename OUT OF a guarded path is refused and names the old path", [r5.merged, /docs\/old\.txt/.test(r5.reason ?? ""), landed(f.repo, "elsewhere/old.txt")], [false, true, false]);

    const b6 = await confirm(f.mgr, b1);
    c.eq("(B6) while the list still guards it, the SAME worker is still refused (the refusal is re-derived, not a stale verdict)", b6.merged, false);
    await cfg([]);
    const b6b = await confirm(f.mgr, b1);
    c.eq("(B6) after the list is cleared the SAME worker lands and the guarded file is on main", [b6b.merged, landed(f.repo, "docs/b1.md")], [true, true]);

    await cfg(["docs/**"]);
    const t = await doneWorker(c, f.mgr, { "docs/b7.md": "x\n" });
    const r7 = await confirm(f.mgr, t);
    c.eq("(B7) a worker WITH a card touching the guarded path is not refused by this guard", [r7.merged, landed(f.repo, "docs/b7.md")], [true, true]);
  }),
  S("merge-taskless-guard-judges-the-real-branch-and-its-own-changes", "the taskless path guard still refuses when a tag with the branch's exact name points at an innocuous commit, does not refuse a worker already landed, and does not count a guarded path that main gained after the worker was cut, with or without main merged into the branch", ["worker_merge_confirm (taskless guard)", "PATCH /api/projects/:id/config"], async (c) => {
    const f = await fixture(c, seed);
    c.status("raise the worker cap so refused workers, which stay live, do not queue the next spawn", await setCfg(c, f.p, { maxConcurrentWorkers: 50 }), 200);
    c.status("set the guard list", await setCfg(c, f.p, { tasklessGuardedPaths: ["docs/**"] }), 200);

    // (F1) a same-named tag outranks the branch in a bare revision
    const t = await tasklessWorker(c, f.mgr, { "docs/f1.md": "x\n" });
    git(f.repo, "tag", t.branch, git(f.repo, "rev-parse", "HEAD"));
    c.eq("(F1) setup: the tag outranks the branch for a bare name, while refs/heads names the real tip", [git(f.repo, "rev-parse", t.branch) === git(f.repo, "rev-parse", "HEAD"), git(f.repo, "rev-parse", `refs/heads/${t.branch}`) !== git(f.repo, "rev-parse", "HEAD")], [true, true]);
    const rt = await confirm(f.mgr, t);
    c.eq("(F1) the worker is still refused, naming its guarded path, and nothing landed", [rt.merged, /docs\/f1\.md/.test(rt.reason ?? ""), landed(f.repo, "docs/f1.md")], [false, true, false]);

    // (F2a) the guard off, the guarded-path worker lands; the guard on, a forced retry of that worker is not refused
    c.status("clear the list", await setCfg(c, f.p, { tasklessGuardedPaths: [] }), 200);
    const l = await tasklessWorker(c, f.mgr, { "docs/f2a.md": "x\n" });
    c.eq("(F2a) setup: with the guard off the guarded-path worker lands", [(await confirm(f.mgr, l)).merged, landed(f.repo, "docs/f2a.md")], [true, true]);
    c.status("restore the list", await setCfg(c, f.p, { tasklessGuardedPaths: ["docs/**"] }), 200);
    const again = (await f.mgr.orch.callSettled("worker_merge_confirm", { workerSessionId: l.id, forceRemoveWorktree: true })).data;
    dbg("F2a", again);
    c.eq("(F2a) the already-landed worker is not refused on a real re-confirm", [again.merged, again.policyRefusal, again.emptyKind], [true, undefined, "ALREADY_MERGED"]);
    const nl = await tasklessWorker(c, f.mgr, { "docs/f2b.md": "x\n" });
    const rnl = await confirm(f.mgr, nl);
    c.eq("(F2a) control: a not-yet-landed worker on the same guarded path under the same list is refused", [rnl.merged, rnl.policyRefusal?.requirement], [false, "taskless-guarded-paths"]);

    // (F3) main gains a guarded-path commit after both workers were cut
    const sa = await tasklessWorker(c, f.mgr, { "src-f3a.txt": "x\n" });
    const sb = await tasklessWorker(c, f.mgr, { "src-f3b.txt": "x\n" });
    fs.mkdirSync(path.join(f.repo, "docs"), { recursive: true });
    fs.writeFileSync(path.join(f.repo, "docs/main-side.md"), "m\n");
    git(f.repo, "add", "docs/main-side.md"); git(f.repo, "commit", "-q", "-m", "chore(judge): main gains a guarded path");
    const ra = await confirm(f.mgr, sa);
    c.eq("(F3) a branch not yet merged with the newer main is not refused (only the branch's own changes count)", [ra.merged, ra.policyRefusal, landed(f.repo, "src-f3a.txt")], [true, undefined, true]);
    git(sb.worktreePath, "merge", git(f.repo, "symbolic-ref", "--short", "HEAD"), "--no-edit");
    c.eq("(F3) setup: the second branch now contains main's guarded-path file", git(sb.worktreePath, "ls-files").split("\n").includes("docs/main-side.md"), true);
    const rb = await confirm(f.mgr, sb);
    c.eq("(F3) a branch that merged main in is not refused either: its own changes are unguarded", [rb.merged, rb.policyRefusal, landed(f.repo, "src-f3b.txt")], [true, undefined, true]);
  }),

  S("taskless-guard-list-is-validated-for-the-human-and-refused-to-a-manager", "the human config route accepts a well-formed guard list and the empty list and refuses each malformed shape with a 400 naming the rule while keeping the stored list, and a manager's project_update refuses the key and leaves the config unchanged", ["PATCH /api/projects/:id/config", "project_update"], async (c) => {
    const f = await fixture(c, seed);
    const cfgOf = async () => (await c.api.get("/api/projects")).json.find((x) => x.id === f.p.id)?.config;
    const stored = async () => ((await cfgOf())?.orchestration ?? {}).tasklessGuardedPaths;
    c.status("a well-formed list is accepted", await setCfg(c, f.p, { tasklessGuardedPaths: ["docs/**", "*.lock"] }), 200);
    c.eq("it is stored as sent", await stored(), ["docs/**", "*.lock"]);
    const bads = { "a leading slash": [["/docs/**"], /must be repo-relative/], "a backslash": [["docs\\x"], /must use forward slashes/], "a dot-dot segment": [["a/../b"], /must not contain a ".." segment/], "an empty entry": [[""], /must be a non-empty string/], "a non-string entry": [[1], /must be a non-empty string/], "a padded entry": [[" docs/**"], /must not have leading or trailing whitespace/], "not an array": ["docs/**", /must be an array of glob strings/] };
    const wrong = [];
    for (const [name, [v, rule]] of Object.entries(bads)) {
      const r = await setCfg(c, f.p, { tasklessGuardedPaths: v });
      dbg(name, r.json);
      if (r.status !== 400 || typeof r.json?.error !== "string" || !rule.test(r.json.error)) wrong.push(`${name}: ${r.status} ${r.text.slice(0, 160)}`);
    }
    c.eq("every malformed list is a 400 whose error names that shape's own rule", wrong, []);
    c.eq("none of them replaced the stored list", await stored(), ["docs/**", "*.lock"]);
    const cap = 50;
    const over = await setCfg(c, f.p, { tasklessGuardedPaths: Array.from({ length: cap + 1 }, (_, i) => `d${i}/**`) });
    const exact = await setCfg(c, f.p, { tasklessGuardedPaths: Array.from({ length: cap }, (_, i) => `d${i}/**`) });
    dbg("cap", [over.status, over.json, exact.status]);
    c.eq("one entry over the cap is refused and exactly the cap is accepted", [over.status, exact.status], [400, 200]);
    c.status("the empty list is accepted", await setCfg(c, f.p, { tasklessGuardedPaths: [] }), 200);

    const before = JSON.stringify(await cfgOf());
    const r = (await f.mgr.orch.call("project_update", { projectId: f.p.id, config: { orchestration: { tasklessGuardedPaths: ["docs/**"] } } })).data;
    dbg("mgr", r);
    c.check("(E5) a manager's project_update names the key in a refusal", typeof r.error === "string" && /tasklessGuardedPaths/.test(r.error), JSON.stringify(r).slice(0, 300));
    c.eq("(E5) and the stored config is unchanged", JSON.stringify(await cfgOf()), before);
  }),

  S("merge-confirm-retry-after-a-landing-is-already-merged-and-an-ungated-landing-warns", "a second confirm of a worker whose first confirm landed and retired its worktree reports merged with ALREADY_MERGED, no reason, its own op id, no new commit and no second manager nudge, while a landing with no gate command carries an unverified warning and a gated landing carries none", ["worker_merge_confirm (stale retry, no-gate warning)"], async (c) => {
    // (a) the stale retry
    const a = await fixture(c);
    const wa = await doneWorker(c, a.mgr, { "shared.txt": "worker-version\n" });
    const first = await confirm(a.mgr, wa);
    c.eq("(a) the first confirm merges and the gate ran", [first.merged, a.gate.ran()], [true, true]);
    c.eq("(a) precondition: the worktree is gone and the branch deleted after the first confirm", [fs.existsSync(wa.worktreePath), git(a.repo, "branch", "--list", wa.branch)], [false, ""]);
    c.eq("(a) precondition: the card is done", (await c.api.get(`/api/tasks/${wa.task.id}`)).json.columnKey, "done");
    const head = git(a.repo, "rev-parse", "HEAD");
    const nudgesBefore = c.promptsOf(a.mgr.sess.id).length;
    a.gate.reset();
    const second = await confirm(a.mgr, wa);
    dbg("a2", second);
    c.eq("(a) the plain second confirm serves the settled verdict: merged, no reason, the first call's op id", [second.merged, second.reason, second.opId === first.opId], [true, undefined, true]);
    // forceRemoveWorktree always runs for real: it reaches the early already-merged branch (worktree gone, branch work on main by its trailer)
    const forced = (await a.mgr.orch.callSettled("worker_merge_confirm", { workerSessionId: wa.id, forceRemoveWorktree: true })).data;
    dbg("a3", forced);
    c.eq("(a) the forced retry reports merged and ALREADY_MERGED with no reason", [forced.merged, forced.emptyKind, forced.reason], [true, "ALREADY_MERGED", undefined]);
    c.eq("(a) the forced retry carries its own op id, distinct from the first call's, and still owns the announcement", [typeof forced.opId, forced.opId !== first.opId, forced.notified], ["string", true, true]);
    c.eq("(a) neither retry landed a commit or ran the gate again", [git(a.repo, "rev-parse", "HEAD"), a.gate.ran()], [head, false]);
    c.eq("(a) the manager got no further message from either retry", c.promptsOf(a.mgr.sess.id).length, nudgesBefore);

    // (b) no gate command: the landing is unverified and says so
    const b = await fixture(c, undefined, { gate: false });
    const wb = await doneWorker(c, b.mgr, { "shared.txt": "worker-version-b\n" });
    const rb = await confirm(b.mgr, wb);
    c.eq("(b) the landing with no gate command merges", [rb.merged, read(path.join(b.repo, "shared.txt"))], [true, "worker-version-b\n"]);
    c.check("(b) it carries a warning naming the gate and that the landing is unverified", typeof rb.warning === "string" && /unverified/i.test(rb.warning) && /gate/i.test(rb.warning), rb.warning);

    c.check("(c) the gated landing of (a) does not carry the unverified-landing warning", !/unverified/i.test(first.warning ?? ""), first.warning);
  }),
];
