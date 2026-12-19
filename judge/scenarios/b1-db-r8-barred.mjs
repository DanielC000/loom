// B1 DB round 8, the manager bar on a project bound to the workspace home path (TS test manager-session-barred-recycle-resume-rebind):
// a rebind onto it is refused while a manager is live, and a recycle, a resume and a fork of a manager in an already barred project are refused.
import { waitFor } from "../lib/client.mjs";
import { git } from "../lib/fsgit.mjs";
import { editLive } from "../lib/legacy-db.mjs";
import { eventsOf, rowOf } from "../lib/never-started.mjs";
import { own } from "../lib/runner.mjs";

const BARRED = /a manager session can never start in this project/;
const sessionsOf = async (c) => (await c.api.get("/api/sessions")).json;
const barredEvents = async (c, id) => (await eventsOf(c, "manager_session_barred")).filter((e) => e.managerSessionId === id);
/** Binds (or restores) the project's repo path in the stored row, the way an older rebind could have left it. */
const bind = (c, project, repoPath) => editLive(c, (db) => db.prepare("UPDATE projects SET repo_path = ? WHERE id = ?").run(repoPath, project.id));

export default [
  own("db-a-a-rebind-onto-the-workspace-home-path-is-refused-while-a-manager-is-live-and-allowed-once-none-is", "rebinding a project's repo path to the workspace home path is refused with the live manager named while a manager session is live, rebinding it to an ordinary repo is not, and the same home path target is accepted once the manager has stopped", ["PATCH /api/projects/:id", "POST /api/sessions/:id/stop"], async (c) => {
    const mgr = await c.manager();
    const home = c.daemon.loomHome;
    git(home, "init", "-q");
    const blocked = await c.api.patch(`/api/projects/${mgr.p.id}`, { repoPath: home });
    c.eq("a rebind onto the workspace home path is refused", blocked.status, 400);
    c.eq("the refusal names the live manager in its list and in its text", [(blocked.json?.liveSessions ?? []).some((s) => s.sessionId === mgr.sess.id), String(blocked.json?.error).includes(mgr.sess.id)], [true, true]);
    const ordinary = c.makeRepo();
    c.status("(control) a rebind onto an ordinary repo is accepted while the manager is live", await c.api.patch(`/api/projects/${mgr.p.id}`, { repoPath: ordinary }), 200);
    c.status("(setup) the manager is stopped", await c.api.post(`/api/sessions/${mgr.sess.id}/stop`, { mode: "hard" }), 200);
    await waitFor(async () => (await rowOf(c, mgr.sess.id))?.processState === "exited", { what: "the manager exiting", timeoutMs: 15000 });
    c.status("the same workspace home path target is accepted once no manager is live", await c.api.patch(`/api/projects/${mgr.p.id}`, { repoPath: home }), 200);
  }),

  own("db-a-a-recycle-of-a-manager-in-a-barred-project-is-refused-before-anything-changes-and-works-once-the-project-is-unbarred", "recycle_me by a manager whose project is bound to the workspace home path is refused with the bar's text and advice to end or escalate, leaves the manager live with no successor row, files one manager_session_barred event with source recycle under it, and succeeds on the same manager once the project is bound to an ordinary repo again", ["recycle_me", "GET /api/sessions", "GET /api/orchestration/events"], async (c) => {
    const mgr = await c.manager();
    const repo = c.knownPaths.repo;
    const home = c.daemon.loomHome;
    const before = (await sessionsOf(c)).length;
    bind(c, mgr.p, home);
    const refused = (await mgr.orch.call("recycle_me", { continuationPrompt: "continuation: must be refused" })).data;
    c.eq("recycle_me answers the bar's text", [typeof refused.error, BARRED.test(refused.error ?? "")], ["string", true]);
    c.eq("the answer says recycling will keep being refused and offers end_me and a human or the Lead", [/recycling will keep being refused/i.test(refused.error), /end_me/.test(refused.error), /human|lead/i.test(refused.error)], [true, true, true]);
    c.eq("the manager is still live and no row was added", [(await rowOf(c, mgr.sess.id))?.processState, (await sessionsOf(c)).length], ["live", before]);
    c.eq("no session lists the manager as its recycle predecessor", (await sessionsOf(c)).some((s) => s.recycledFrom === mgr.sess.id), false);
    const ev = await barredEvents(c, mgr.sess.id);
    c.eq("one manager_session_barred event is filed under the manager, with source recycle and the barred project and path", [ev.length, ev[0]?.detail?.source, ev[0]?.detail?.projectId, ev[0]?.detail?.repoPath], [1, "recycle", mgr.p.id, home]);

    bind(c, mgr.p, repo);
    const ok = (await mgr.orch.call("recycle_me", { continuationPrompt: "continuation: now succeeds" })).data;
    c.check("(control) once the project is bound to an ordinary repo again the same recycle_me succeeds", !ok.error, JSON.stringify(ok).slice(0, 300));
    const next = await waitFor(async () => (await sessionsOf(c)).find((s) => s.recycledFrom === mgr.sess.id), { what: "the successor", timeoutMs: 30000 }).catch(() => null);
    c.eq("(control) a successor row names the manager as its predecessor", !!next, true);
  }),

  own("db-a-a-resume-of-an-exited-manager-in-a-barred-project-is-refused-and-leaves-its-live-worker-alone", "resuming an exited manager whose project is bound to the workspace home path is refused with a 409 and the bar's text, leaves its row exited and its still-live worker live under it, files one manager_session_barred event with source resume naming that worker, and the same resume succeeds once the project is bound to an ordinary repo again", ["POST /api/sessions/:id/resume", "POST /api/sessions/:id/stop", "GET /api/sessions", "GET /api/orchestration/events"], async (c) => {
    const mgr = await c.manager();
    const w = await c.worker(mgr, { title: "feat(judge): a worker that outlives its manager" });
    await c.idle(w.id);
    const repo = c.knownPaths.repo;
    const home = c.daemon.loomHome;
    c.status("(setup) the manager is stopped", await c.api.post(`/api/sessions/${mgr.sess.id}/stop`, { mode: "hard" }), 200);
    await waitFor(async () => (await rowOf(c, mgr.sess.id))?.processState === "exited", { what: "the manager exiting", timeoutMs: 15000 });
    c.eq("(setup) the worker is still live and still the manager's", [(await rowOf(c, w.id))?.processState, (await rowOf(c, w.id))?.parentSessionId], ["live", mgr.sess.id]);
    bind(c, mgr.p, home);
    const refused = await c.api.post(`/api/sessions/${mgr.sess.id}/resume`, {});
    c.eq("the resume is refused as a 409 with the bar's text", [refused.status, BARRED.test(refused.json?.error ?? "")], [409, true]);
    c.eq("the manager row stays exited and the worker stays live under it", [(await rowOf(c, mgr.sess.id))?.processState, (await rowOf(c, w.id))?.processState, (await rowOf(c, w.id))?.parentSessionId], ["exited", "live", mgr.sess.id]);
    const ev = await barredEvents(c, mgr.sess.id);
    c.eq("one manager_session_barred event with source resume names the worker as still live", [ev.length, ev[0]?.detail?.source, ev[0]?.detail?.liveWorkerIds], [1, "resume", [w.id]]);

    bind(c, mgr.p, repo);
    const before = c.bootCount(mgr.sess.id);
    const ok = await c.api.post(`/api/sessions/${mgr.sess.id}/resume`, {});
    c.status("(control) once the project is bound to an ordinary repo again the same resume is accepted", ok, 200);
    await c.bootAfter(mgr.sess.id, before, { timeoutMs: 40000 });
    c.eq("(control) the manager is live again", (await rowOf(c, mgr.sess.id))?.processState, "live");
  }),

  own("db-a-a-fork-of-a-manager-in-a-barred-project-is-refused-before-a-row-is-made-and-a-non-manager-fork-is-not", "forking a live manager whose project is bound to the workspace home path is refused with a 409 and the bar's text, makes no row, files one manager_session_barred event with source fork and no live worker list, and once the project is unbarred the refusal is the second-live-manager one, while a plain session forked in a barred project is not refused", ["POST /api/sessions/:id/fork", "GET /api/sessions", "GET /api/orchestration/events"], async (c) => {
    const mgr = await c.manager();
    const plain = await c.session((await c.agent(mgr.p.id, c.uniq("plain"))).id);
    await c.idle(mgr.sess.id);
    const repo = c.knownPaths.repo;
    const home = c.daemon.loomHome;
    const before = (await sessionsOf(c)).length;
    bind(c, mgr.p, home);
    const refused = await c.api.post(`/api/sessions/${mgr.sess.id}/fork`, {});
    c.eq("the fork is refused as a 409 with the bar's text", [refused.status, BARRED.test(refused.json?.error ?? "")], [409, true]);
    c.eq("no row was made and the manager is untouched", [(await sessionsOf(c)).length, (await rowOf(c, mgr.sess.id))?.processState], [before, "live"]);
    const ev = await barredEvents(c, mgr.sess.id);
    c.eq("one manager_session_barred event with source fork names the project and path and no live workers", [ev.length, ev[0]?.detail?.source, ev[0]?.detail?.projectId, ev[0]?.detail?.repoPath, ev[0]?.detail?.liveWorkerIds], [1, "fork", mgr.p.id, home, undefined]);
    const forkedPlain = await c.api.post(`/api/sessions/${plain.id}/fork`, {});
    c.eq("a plain session forked in the same barred project is not refused", [forkedPlain.status === 200 || forkedPlain.status === 201, BARRED.test(forkedPlain.json?.error ?? "")], [true, false]);
    c.check("and the forked row is a new session whose role is not manager", typeof forkedPlain.json?.id === "string" && forkedPlain.json.id !== plain.id && forkedPlain.json.role !== "manager", JSON.stringify(forkedPlain.json).slice(0, 300));

    bind(c, mgr.p, repo);
    const again = await c.api.post(`/api/sessions/${mgr.sess.id}/fork`, {});
    c.eq("(control) once unbarred the fork is refused for the live manager itself, not for the bar", [again.status, BARRED.test(again.json?.error ?? ""), again.json?.holderSessionId], [409, false, mgr.sess.id]);
  }),
];
