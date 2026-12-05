// B1 REST round 3, human writes and reads of stored state: the deferral release on the task route (TS test task-rest-deferral-release), the codescape platform-config merge (codescape-memory-ceiling-default) and a broken repository on the git read routes (git-read-error-surfaced).
import fs from "node:fs";
import path from "node:path";
import { S } from "../lib/runner.mjs";

export default [
  S("rest-task-undefer-clears-the-deferral-fields-and-folds-the-reason-into-the-body", "a human POST /api/tasks/:id with deferred:false clears deferredUntilTaskId, deferredReason, deferredAt and deferredUntilEvent that an agent's tasks_update set, folds the outgoing reason into the body beside the original text, and respects a deferredUntilTaskId sent in the same patch", ["POST /api/tasks/:id", "GET /api/tasks/:id", "tasks_update"], async (c) => {
    const p = await c.project();
    const agent = await c.agent(p.id);
    const sess = await c.session(agent.id);
    const tasks = c.mcp(sess, "loom-tasks");
    await tasks.init();
    const mk = async (title, body) => (await c.api.post(`/api/projects/${p.id}/tasks`, { title: c.uniq(title), ...(body ? { body } : {}) })).json;
    const read = async (id) => (await c.api.get(`/api/tasks/${id}`)).json;

    const blocker1 = await mk("blocker1");
    const c1 = await mk("route-a");
    const set1 = await tasks.call("tasks_update", { id: c1.id, deferred: true, deferredUntilTaskId: blocker1.id });
    c.eq("(1) setup: the agent's update defers the card behind the blocker", [set1.isError, (await read(c1.id)).deferredUntilTaskId], [false, blocker1.id]);
    c.status("(1) the human un-defer", await c.api.post(`/api/tasks/${c1.id}`, { deferred: false }), 200);
    const raw1 = await read(c1.id);
    c.eq("(1) the blocker link is cleared and the deferral is off", [raw1.deferredUntilTaskId, raw1.deferred], [null, false]);

    const c2 = await mk("manual", "Original description.");
    const set2 = await tasks.call("tasks_update", { id: c2.id, deferred: true, deferredReason: "owner-gated: awaiting infra sign-off", deferredUntilEvent: { kind: "gate-fail-naming", key: "some-test-file.mjs" } });
    const mid = await read(c2.id);
    c.eq("(2) setup: the reason, the event and the stamp are stored", [set2.isError, mid.deferredReason, mid.deferredUntilEvent?.key, typeof mid.deferredAt === "string" && mid.deferredAt.length > 0], [false, "owner-gated: awaiting infra sign-off", "some-test-file.mjs", true]);
    c.status("(2) the human un-defer", await c.api.post(`/api/tasks/${c2.id}`, { deferred: false }), 200);
    const raw2 = await read(c2.id);
    c.eq("(2) the reason, the stamp and the event are cleared", [raw2.deferredReason, raw2.deferredAt, raw2.deferredUntilEvent ?? null], [null, null, null]);
    c.check("(2) the outgoing reason is folded into the body", raw2.body.includes("owner-gated: awaiting infra sign-off"), raw2.body);
    c.check("(2) and the original body text survives the fold", raw2.body.includes("Original description."), raw2.body);

    const blocker3 = await mk("blocker3");
    const blocker3b = await mk("blocker3b");
    const c3 = await mk("override");
    await tasks.call("tasks_update", { id: c3.id, deferred: true, deferredUntilTaskId: blocker3.id });
    c.status("(3) the human un-defer with a deferredUntilTaskId in the same patch", await c.api.post(`/api/tasks/${c3.id}`, { deferred: false, deferredUntilTaskId: blocker3b.id }), 200);
    c.eq("(3) the explicit blocker is kept, not cleared", (await read(c3.id)).deferredUntilTaskId, blocker3b.id);
  }),

  S("rest-platform-config-codescape-ceiling-merges-with-the-stored-path-and-refuses-a-bad-value", "PATCH /api/platform/config {integrations.codescape} merges: a ceiling-only write keeps the stored path, a path-only write keeps the ceiling, null clears just the ceiling, and a negative ceiling is a 400 that changes nothing", ["PATCH /api/platform/config", "GET /api/platform/config"], async (c) => {
    const patch = (codescape) => c.api.patch("/api/platform/config", { config: { integrations: { codescape } } });
    const stored = async () => (await c.api.get("/api/platform/config")).json?.override?.integrations?.codescape ?? null;
    c.status("the setup write of a path", await patch({ path: "/abs/cs" }), 200);
    c.eq("the path is stored", (await stored())?.path, "/abs/cs");
    c.status("(3) a ceiling-only write", await patch({ memoryCeilingMb: 5000 }), 200);
    c.eq("(3) the ceiling is stored and the path is kept", [(await stored())?.memoryCeilingMb, (await stored())?.path], [5000, "/abs/cs"]);
    c.status("(3) a path-only write", await patch({ path: "/abs/cs2" }), 200);
    c.eq("(3) the path moves and the ceiling is kept", [(await stored())?.memoryCeilingMb, (await stored())?.path], [5000, "/abs/cs2"]);
    c.status("(3) memoryCeilingMb:null", await patch({ memoryCeilingMb: null }), 200);
    c.eq("(3) the ceiling is cleared and the path is kept", [(await stored())?.memoryCeilingMb ?? null, (await stored())?.path], [null, "/abs/cs2"]);
    const bad = await patch({ memoryCeilingMb: -5 });
    c.eq("(3) a negative ceiling is refused 400", bad.status, 400);
    c.eq("(3) and nothing was clobbered", [(await stored())?.memoryCeilingMb ?? null, (await stored())?.path], [null, "/abs/cs2"]);
  }, { own: true }),

  S("rest-git-read-routes-name-the-cause-when-the-repository-is-broken", "when a project's primary, reference and registered repository directories are no longer git repositories, the primary log, primary branches, reference-repo log and registered-repo log routes each answer a non-200 whose JSON error names the real git failure (it mentions the repository) rather than the generic Internal Server Error", ["GET /api/projects/:id/git/log", "GET /api/projects/:id/git/branches"], async (c) => {
    const refRepo = c.makeRepo();
    const regRepo = c.makeRepo();
    const p = await c.project(undefined, { referenceRepos: [refRepo], repos: [{ key: "svc-broken", path: regRepo }] });
    c.eq("the project registers one reference repository and one registered repository", [p.referenceRepos?.length, p.repos?.length], [1, 1]);
    for (const dir of [p.repoPath, refRepo, regRepo]) fs.rmSync(path.join(dir, ".git"), { recursive: true, force: true });
    const seen = [];
    for (const [label, url] of [["primary log", `/api/projects/${p.id}/git/log`], ["primary branches", `/api/projects/${p.id}/git/branches`], ["reference-repo log", `/api/projects/${p.id}/git/reference-repos/0/log`], ["registered-repo log", `/api/projects/${p.id}/git/repos/0/log`]]) {
      const r = await c.api.get(url);
      const err = typeof r.json?.error === "string" ? r.json.error : "";
      seen.push([label, r.status !== 200, err !== "Internal Server Error", err.length > 0 && !err.includes(url), /repository/i.test(err)]);
    }
    c.eq("all four routes fail with a named git cause: not 200, not the boilerplate, not empty or a URL echo, mentioning the repository", seen, ["primary log", "primary branches", "reference-repo log", "registered-repo log"].map((l) => [l, true, true, true, true]));
  }),
];
