// B1 REST round 3, git reads and the stop route (TS tests git-log-commitless-repo, git-branches-worker-info, stop-route-worker-retirement-role).
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { tempDir } from "../lib/daemon.mjs";
import { S } from "../lib/runner.mjs";
import { waitFor } from "../lib/client.mjs";

const git = (dir, ...a) => execFileSync("git", ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", "-c", "commit.gpgsign=false", ...a], { cwd: dir }).toString();

export default [
  S("rest-git-log-of-a-commitless-repository-is-an-empty-list-on-every-log-route", "a repository with no commit answers 200 with an empty list on the primary, reference-repo and registered-repo log routes and 200 with an empty `all` on the branches route, while a repository with one commit lists exactly that commit", ["GET /api/projects/:id/git/log", "GET /api/projects/:id/git/reference-repos/:index/log", "GET /api/projects/:id/git/repos/:index/log", "GET /api/projects/:id/git/branches"], async (c) => {
    const empty = (tag) => { const d = tempDir(`ljc-${tag}-`); c._cleanup.push(d); git(d, "init", "-q"); return d; };
    const primary = empty("p");
    const p = await c.project(undefined, { repoPath: primary, referenceRepos: [empty("r")], repos: [{ key: "svc-commitless", path: empty("g") }] });
    const lists = [];
    for (const [label, url] of [["primary", `/api/projects/${p.id}/git/log`], ["reference-repo", `/api/projects/${p.id}/git/reference-repos/0/log`], ["registered-repo", `/api/projects/${p.id}/git/repos/0/log`]]) {
      const r = await c.api.get(url);
      lists.push([label, r.status, r.json]);
    }
    c.eq("all three log routes answer 200 with an empty list on a commitless repository", lists, [["primary", 200, []], ["reference-repo", 200, []], ["registered-repo", 200, []]]);
    const b = await c.api.get(`/api/projects/${p.id}/git/branches`);
    c.eq("the branches route answers 200 with an empty all", [b.status, b.json?.all], [200, []]);
    const control = await c.project();
    const log = await c.api.get(`/api/projects/${control.id}/git/log`);
    c.eq("a repository with one commit answers 200 and lists exactly that commit's message", [log.status, log.json?.length, log.json?.[0]?.message], [200, 1, "init"]);
  }),

  S("rest-git-branches-tags-each-worker-branch-with-its-card-title-and-whether-it-landed", "GET git/branches keeps current and all, adds a worker array naming a worker branch's card title and merged flag: a branch whose Loom-Worker-Branch trailer is on main reads merged:true, an unlanded one merged:false, and a loom/ branch no session maps reads taskTitle null and merged false", ["GET /api/projects/:id/git/branches"], async (c) => {
    const mgr = await c.manager();
    const merged = await c.worker(mgr, { title: "feat(judge): merged feature" });
    const inFlight = await c.worker(mgr, { title: "feat(judge): in-flight feature" });
    git(mgr.p.repoPath, "commit", "--allow-empty", "-q", "-m", "feat(x): landed squash", "-m", `Loom-Worker-Branch: ${merged.branch}`);
    const read = async () => (await c.api.get(`/api/projects/${mgr.p.id}/git/branches`));
    const res = await read();
    c.eq("the route answers 200 and keeps current and all", [res.status, typeof res.json?.current, Array.isArray(res.json?.all)], [200, "string", true]);
    c.check("all lists both worker branches", res.json?.all?.includes(merged.branch) && res.json?.all?.includes(inFlight.branch), JSON.stringify(res.json?.all));
    const row = (b, branch) => b.json?.worker?.find((w) => w.branch === branch);
    c.eq("the landed branch names its card and reads merged", [row(res, merged.branch)?.taskTitle, row(res, merged.branch)?.merged], ["feat(judge): merged feature", true]);
    c.eq("the unlanded branch names its card and reads not merged", [row(res, inFlight.branch)?.taskTitle, row(res, inFlight.branch)?.merged], ["feat(judge): in-flight feature", false]);
    git(mgr.p.repoPath, "branch", "loom/orphan000000");
    const res2 = await read();
    c.eq("a loom/ branch no session maps has a null title and reads not merged", [row(res2, "loom/orphan000000")?.taskTitle, row(res2, "loom/orphan000000")?.merged], [null, false]);
    c.eq("the worker array holds only the loom/ branches, though all also lists the ordinary branch", [res2.json?.worker?.every((w) => w.branch.startsWith("loom/")), res2.json?.worker?.length, res2.json?.all?.length > res2.json?.worker?.length], [true, 3, true]);
  }),

  S("rest-stop-route-retires-only-a-worker", "a hard stop of a live worker through POST /api/sessions/:id/stop files a worker_retired event with reason human_stop, while a hard stop of a manager or of a role-less session files none", ["POST /api/sessions/:id/stop", "GET /api/orchestration/events"], async (c) => {
    const mgr = await c.manager();
    const wk = await c.worker(mgr);
    const plainAgent = await c.agent(mgr.p.id, c.uniq("plain"));
    const plain = await c.session(plainAgent.id);
    const retired = async () => (await c.api.get("/api/orchestration/events?kinds=worker_retired")).json;
    const named = (events, id) => events.filter((e) => JSON.stringify(e).includes(id));
    c.eq("before any stop no worker_retired event names the worker", named(await retired(), wk.id).length, 0);
    c.eq("before the stop the worker is live in the session list", (await c.api.get("/api/sessions")).json.find((s) => s.id === wk.id)?.processState, "live");
    c.status("a hard stop of the worker", await c.api.post(`/api/sessions/${wk.id}/stop`, { mode: "hard" }), 200);
    const afterWorker = named(await retired(), wk.id);
    c.eq("one worker_retired event names the worker, with the reason human_stop", [afterWorker.length, afterWorker[0]?.detail?.reason], [1, "human_stop"]);
    const archivedWk = await waitFor(async () => { const r = await c.api.get(`/api/archived-sessions/${wk.id}`); return r.status === 200 && r.json?.processState === "exited" ? r.json : null; }, { what: "archived exited worker", timeoutMs: 30000 }).catch(() => null);
    const lifted = (await c.api.get("/api/orchestration/events?kinds=worker_retirement_lifted")).json;
    c.eq("after the stop the worker reads exited and its retirement is still in force: no later worker_retirement_lifted event names it", [archivedWk?.processState, named(lifted, wk.id).length], ["exited", 0]);
    c.status("a hard stop of the manager", await c.api.post(`/api/sessions/${mgr.sess.id}/stop`, { mode: "hard" }), 200);
    c.status("a hard stop of the role-less session", await c.api.post(`/api/sessions/${plain.id}/stop`, { mode: "hard" }), 200);
    const all = await retired();
    c.eq("the daemon's worker_retired events are still exactly the worker's one, none for the manager or the role-less session", [all.length, named(all, wk.id).length, named(all, plain.id).length], [1, 1, 0]);
  }, { own: true }),
];
