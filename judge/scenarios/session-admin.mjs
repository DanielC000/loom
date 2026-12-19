// Human-driven views and controls on a session: transcript, worktree diff, the REST merge, grant drift and re-pin,
// rate-limit and modal-hold release, an agent's connection grants, and an agent's session list.
import { execFileSync } from "node:child_process";
import { S } from "../lib/runner.mjs";

const UNKNOWN = "00000000-0000-4000-8000-000000000000";

export default [
  S("session-transcript-and-paging", "a session's transcript is its turns in order, offset and limit page it with a continuation, bad paging is a 400 and an unknown session has no turns", ["GET /api/sessions/:id/transcript"], async (c) => {
    const p = await c.project();
    const a = await c.agent(p.id);
    const s = await c.session(a.id);
    const turns = (await c.api.get(`/api/sessions/${s.id}/transcript`)).json;
    c.eq("the fake engine's session start is the first turn pair", turns.slice(0, 2).map((t) => [t.role, t.text]), [["user", "judge fake session start"], ["assistant", "ready"]]);
    c.check("every turn carries an ISO timestamp", turns.every((t) => Number.isFinite(Date.parse(t.ts))), JSON.stringify(turns[0]));
    const page = (await c.api.get(`/api/sessions/${s.id}/transcript?offset=0&limit=1`)).json;
    c.eq("a one-turn page holds the first turn and points at the next", [page.turns.map((t) => t.role), page.totalTurns, page.offset, page.returned, page.nextOffset], [["user"], turns.length, 0, 1, 1]);
    const rest = (await c.api.get(`/api/sessions/${s.id}/transcript?offset=1&limit=50`)).json;
    c.eq("the next page holds the rest and ends the continuation", [rest.turns.length, rest.nextOffset], [turns.length - 1, null]);
    c.eq("offset must be a non-negative integer", (await c.api.get(`/api/sessions/${s.id}/transcript?offset=-1`)).json, { error: "offset must be a non-negative integer" });
    c.eq("limit must be a positive integer", (await c.api.get(`/api/sessions/${s.id}/transcript?limit=0`)).json, { error: "limit must be a positive integer" });
    c.eq("an unknown session has no turns", (await c.api.get(`/api/sessions/${UNKNOWN}/transcript`)).json, []);
  }),

  S("session-diff-of-worker-branch", "a worker's diff shows its committed change as a patch, a session with no branch is 404, and an unknown session is 404", ["GET /api/sessions/:id/diff", "GET /api/agents/:id/sessions"], async (c) => {
    const mgr = await c.manager();
    const w = await c.worker(mgr);
    c.commitIn(w.worktreePath, "judge-diff.txt", "hello diff\n", "feat(judge): add the diff file");
    const diff = await c.api.get(`/api/sessions/${w.id}/diff`);
    c.status("diff", diff, 200);
    c.eq("one file with one insertion", [diff.json.filesChanged, diff.json.insertions, diff.json.deletions], [1, 1, 0]);
    c.check("the patch names the file and its content", diff.json.patch.includes("b/judge-diff.txt") && diff.json.patch.includes("+hello diff"), diff.json.patch);
    c.eq("a session with no branch is refused", (await c.api.get(`/api/sessions/${mgr.sess.id}/diff`)).json, { error: "session has no branch" });
    c.eq("an unknown session is refused the same way", (await c.api.get(`/api/sessions/${UNKNOWN}/diff`)).json, { error: "session has no branch" });

    const listed = (await c.api.get(`/api/agents/${w.agent.id}/sessions`)).json;
    c.eq("the agent's session list holds the worker session", listed.map((s) => s.id), [w.id]);
    c.eq("an unknown agent has no sessions", (await c.api.get(`/api/agents/${UNKNOWN}/sessions`)).json, []);
  }),

  S("session-rest-merge-lands-worker-branch", "the human merge route lands a worker's commit on the project repo, and refuses a session that is not a worker or does not exist", ["POST /api/sessions/:id/merge"], async (c) => {
    const mgr = await c.manager();
    const plain = await c.session((await c.agent(mgr.p.id)).id);
    c.eq("a session with no manager is not mergeable", (await c.api.post(`/api/sessions/${plain.id}/merge`, {})).json, { error: "not a worker (no manager)" });
    c.status("an unknown session is 404", await c.api.post(`/api/sessions/${UNKNOWN}/merge`, {}), 404);
    const w = await c.worker(mgr, { title: "feat(judge): landed by the human route" });
    c.commitIn(w.worktreePath, "landed.txt", "landed\n", "feat(judge): landed by the human route");
    const merged = await c.api.post(`/api/sessions/${w.id}/merge`, {});
    c.status("merge", merged, 200);
    c.eq("it merged, ungated because the project has no gate command", [merged.json.merged, merged.json.gateRan], [true, false]);
    c.eq("the landed commit subject is the card title", merged.json.commitSubject, "feat(judge): landed by the human route");
    const log = execFileSync("git", ["log", "--format=%s", "-n", "1"], { cwd: mgr.p.repoPath, encoding: "utf8" }).trim();
    c.eq("the project repo's head carries it", log, "feat(judge): landed by the human route");
  }),

  S("session-grant-drift-and-repin", "grant drift and re-pin are for manager, worker and lead sessions only: a plain session is a 409, an unknown one a 404, and a manager reports no drift and re-pins", ["GET /api/sessions/:id/grant-drift", "POST /api/sessions/:id/repin-grants"], async (c) => {
    const mgr = await c.manager();
    const plain = await c.session((await c.agent(mgr.p.id)).id);
    const refusal = { error: "only a manager, worker, or platform-lead session can have its grants re-pinned" };
    c.eq("drift on a plain session is a 409", (await c.api.get(`/api/sessions/${plain.id}/grant-drift`)).json, refusal);
    c.eq("re-pin on a plain session is a 409", (await c.api.post(`/api/sessions/${plain.id}/repin-grants`, {})).json, refusal);
    c.status("drift on an unknown session is 404", await c.api.get(`/api/sessions/${UNKNOWN}/grant-drift`), 404);
    c.status("re-pin on an unknown session is 404", await c.api.post(`/api/sessions/${UNKNOWN}/repin-grants`, {}), 404);
    const drift = (await c.api.get(`/api/sessions/${mgr.sess.id}/grant-drift`)).json;
    c.eq("a fresh manager has not drifted", [drift.sessionId, drift.drifted], [mgr.sess.id, false]);
    c.eq("and compares connections and capabilities, pinned against current", [drift.connections, drift.capabilities], [{ pinned: 0, current: 0 }, { pinned: 0, current: 0 }]);
    const repin = await c.api.post(`/api/sessions/${mgr.sess.id}/repin-grants`, {});
    c.status("re-pin of a manager", repin, 200);
    c.eq("it answers the session and a diff", [repin.json.sessionId, repin.json.session.id, "diff" in repin.json], [mgr.sess.id, mgr.sess.id, true]);
  }),

  S("session-rate-limit-clear-and-modal-hold", "clearing a rate limit answers the session row, releasing a modal hold needs a held session, and both refuse an unknown session", ["POST /api/sessions/:id/rate-limit/clear", "POST /api/sessions/:id/modal-hold/release"], async (c) => {
    const p = await c.project();
    const s = await c.session((await c.agent(p.id)).id);
    const cleared = await c.api.post(`/api/sessions/${s.id}/rate-limit/clear`, {});
    c.status("rate-limit clear on a session that is not limited", cleared, 200);
    c.eq("answers the session row, still live", [cleared.json.id, cleared.json.processState], [s.id, "live"]);
    c.status("rate-limit clear on an unknown session is 404", await c.api.post(`/api/sessions/${UNKNOWN}/rate-limit/clear`, {}), 404);
    const hold = await c.api.post(`/api/sessions/${s.id}/modal-hold/release`, {});
    c.status("modal-hold release on a session that is not held", hold, 409);
    c.eq("says so", hold.json, { error: "this session is not held on an on-screen prompt" });
    c.status("modal-hold release on an unknown session is 404", await c.api.post(`/api/sessions/${UNKNOWN}/modal-hold/release`, {}), 404);
  }),

  S("agent-connection-grant", "granting a connection to an agent adds it once, reports whether it was new, and refuses a bad body, an unknown agent or an unknown connection", ["POST /api/agents/:id/connections"], async (c) => {
    const p = await c.project();
    const a = await c.agent(p.id);
    const conn = (await c.api.post("/api/connections", { name: c.uniq("grantconn"), host: "api.example.com", secret: "judge-secret", authScheme: "bearer" })).json;
    c.status("an unknown agent is 404", await c.api.post(`/api/agents/${UNKNOWN}/connections`, { connectionId: conn.id }), 404);
    c.eq("a missing connectionId is refused", (await c.api.post(`/api/agents/${a.id}/connections`, {})).json, { error: "connectionId must be a non-empty string" });
    c.eq("an unknown connection is refused", (await c.api.post(`/api/agents/${a.id}/connections`, { connectionId: UNKNOWN })).json, { error: "connection not found" });
    const first = await c.api.post(`/api/agents/${a.id}/connections`, { connectionId: conn.id });
    c.status("grant", first, 200);
    c.eq("the connection is added and the agent carries it", [first.json.added, first.json.connections], [true, [conn.id]]);
    c.check("with a note that only a fresh spawn gets it", typeof first.json.connectionsFreshSpawnNote === "string", first.text.slice(0, 200));
    const again = await c.api.post(`/api/agents/${a.id}/connections`, { connectionId: conn.id });
    c.eq("granting it again adds nothing", [again.json.added, again.json.connections], [false, [conn.id]]);
    c.eq("the agent read agrees", (await c.api.get(`/api/projects/${p.id}/agents`)).json.find((x) => x.id === a.id).connections, [conn.id]);
  }),
];
