// B1 DB round 2, session rows: the forced-plain flag a plain start stamps and a fork or resume keeps, and the guard that refuses a fork whose working directory is gone
// (TS tests forced-plain-persisted, fork-cwd-missing-guard). Read over REST and from the permission allowlist in the settings file each fake engine was spawned with.
import { downgradeAndBoot, dropColumns, openRead } from "../lib/legacy-db.mjs";
import { own as S } from "../lib/runner.mjs";
import fs from "node:fs";
import { waitFor } from "../lib/client.mjs";

const stopped = async (c, id) => { await c.api.post(`/api/sessions/${id}/stop`, { mode: "hard" }); await waitFor(async () => { const r = await c.api.get(`/api/archived-sessions/${id}`); return r.status === 200 ? r.json : null; }, { what: `session ${id} archived` }); };
const startBare = async (c, agentId) => {
  const r = await c.api.post(`/api/agents/${agentId}/sessions`, {});
  if (r.status !== 200 && r.status !== 201) throw new Error(`start failed ${r.status}: ${r.text}`);
  await waitFor(() => c.bootOf(r.json.id), { what: "engine boot" });
  return r.json;
};
const allowOf = (c, id) => { const allow = c.bootOf(id)?.permissionAllow; return Array.isArray(allow) ? JSON.stringify(allow) : null; };

export default [
  S("db-a-plain-start-persists-forced-plain-and-resume-and-fork-never-adopt-a-reassigned-profile", "a plain start of an agent whose profile has a role records the session as forced plain with no role; after the agent is moved to another profile a resume and a fork of it do not pick up that profile's allowlist, and a stopped role-less session that was not forced plain is not given a reassigned profile's allowlist either; a fork of a row with no stored flag is stamped forced plain", ["POST /api/agents/:id/sessions", "POST /api/sessions/:id/resume", "POST /api/sessions/:id/fork", "GET /api/sessions"], async (c) => {
    const p = await c.project();
    const prof = async (name, role, allowDelta) => { const r = await c.api.post("/api/profiles", { name: c.uniq(name), role, allowDelta }); if (r.status !== 201) throw new Error(`profile ${r.status} ${r.text}`); return r.json; };
    const worker = await prof("fpp-worker", "worker", []);
    const reassigned = await prof("fpp-reassigned", null, ["Bash(echo REASSIGNED_OK:*)"]);
    const drifted = await prof("fpp-drift", "worker", ["Bash(echo DRIFT_OK:*)"]);
    const bind = async (agent, profileId) => c.status("(setup) the agent is bound to a profile", await c.api.post(`/api/agents/${agent.id}`, { profileId }), 200);
    const row = async (id) => (await c.api.get("/api/sessions")).json.find((s) => s.id === id) ?? (await c.api.get(`/api/archived-sessions/${id}`)).json;

    const agent = await c.agent(p.id);
    await bind(agent, worker.id);
    const plain = await c.session(agent.id, "plain");
    c.eq("a plain start records forced plain and no role", [(await row(plain.id)).forcedPlain, (await row(plain.id)).role ?? null], [true, null]);
    await stopped(c, plain.id);
    await bind(agent, reassigned.id);
    const plainBoots = c.bootCount(plain.id);
    const resumed = await c.api.post(`/api/sessions/${plain.id}/resume`);
    c.status("resuming the forced-plain session after its agent moved profile", resumed, 200);
    await c.bootAfter(resumed.json.id, plainBoots, { timeoutMs: 40000 });
    c.eq("the resumed engine's settings do not carry the reassigned profile's allowance", allowOf(c, resumed.json.id)?.includes("REASSIGNED_OK"), false);
    await stopped(c, resumed.json.id);
    const fork = await c.api.post(`/api/sessions/${plain.id}/fork`);
    c.status("forking it", fork, 200);
    await waitFor(() => c.bootOf(fork.json.id), { what: "forked engine boot" });
    c.eq("the fork's settings do not carry it either, and the fork is itself stamped forced plain", [allowOf(c, fork.json.id)?.includes("REASSIGNED_OK"), (await row(fork.json.id)).forcedPlain], [false, true]);
    await stopped(c, fork.json.id);

    const control = await c.agent(p.id);
    await bind(control, reassigned.id);
    const direct = await startBare(c, control.id);
    c.eq("(control) an agent bound to that profile from the start does get its allowance when the start names no role", allowOf(c, direct.id)?.includes("REASSIGNED_OK"), true);
    await stopped(c, direct.id);

    const driftAgent = await c.agent(p.id);
    await bind(driftAgent, reassigned.id);
    const bare = await startBare(c, driftAgent.id);
    await waitFor(async () => (await row(bare.id)).engineSessionId, { what: "engine id captured" });
    await stopped(c, bare.id);
    await downgradeAndBoot(c, (db) => { db.prepare("UPDATE sessions SET forced_plain = 0, role = NULL WHERE id = ?").run(bare.id); });
    await bind(driftAgent, drifted.id);
    const bareBoots = c.bootCount(bare.id);
    const driftResume = await c.api.post(`/api/sessions/${bare.id}/resume`);
    c.status("resuming a role-less session that was not forced plain, after its agent moved to a worker profile", driftResume, 200);
    await c.bootAfter(driftResume.json.id, bareBoots, { timeoutMs: 40000 });
    c.eq("it is not given the worker profile's allowance", allowOf(c, driftResume.json.id)?.includes("DRIFT_OK"), false);
    await stopped(c, driftResume.json.id);

    await downgradeAndBoot(c, (db) => { db.prepare("UPDATE sessions SET forced_plain = NULL WHERE id = ?").run(bare.id); });
    const legacyFork = await c.api.post(`/api/sessions/${bare.id}/fork`);
    c.status("forking a row that has no stored forced-plain flag", legacyFork, 200);
    c.eq("the fork is stamped forced plain", (await row(legacyFork.json.id)).forcedPlain, true);
  }),

  S("db-fork-of-a-session-whose-working-directory-is-gone-is-refused", "forking a stopped session whose working directory no longer exists is refused with a conflict that names the missing worktree, creates no session and starts no engine, while forking one whose directory exists succeeds", ["POST /api/sessions/:id/fork"], async (c) => {
    const gone = await c.project();
    const live = await c.project();
    const mk = async (p) => { const agent = await c.agent(p.id); const s = await c.session(agent.id); await stopped(c, s.id); return s; };
    const sGone = await mk(gone);
    const sLive = await mk(live);
    fs.rmSync(gone.repoPath, { recursive: true, force: true });
    c.eq("(setup) the directory is actually gone and the other one is not", [fs.existsSync(gone.repoPath), fs.existsSync(live.repoPath)], [false, true]);
    const sessionsBefore = (await c.api.get("/api/sessions")).json.length;
    const bootsBefore = c.fakeEvents().filter((e) => e.ev === "boot").length;
    const refused = await c.api.post(`/api/sessions/${sGone.id}/fork`);
    c.eq("the fork is refused as a conflict naming the missing worktree or directory", [refused.status, /cwd|worktree/i.test(refused.json?.error ?? "")], [409, true]);
    c.eq("no session was created and no engine was started for it", [(await c.api.get("/api/sessions")).json.length, c.fakeEvents().filter((e) => e.ev === "boot").length], [sessionsBefore, bootsBefore]);
    const ok = await c.api.post(`/api/sessions/${sLive.id}/fork`);
    c.eq("(control) the same fork of a session whose directory exists succeeds and runs", [ok.status, ok.json?.processState], [200, "live"]);
  }),

  S("db-idle-nudge-columns-are-added-to-an-old-sessions-table-with-watching-defaults", "a sessions table without the four idle-nudge columns opens in place: each is added once, the old row reads the watching policy, zero unanswered nudges and no snooze or nudge time, its other fields are untouched, and a further boot adds nothing twice", ["boot DB schema"], async (c) => {
    const p = await c.project();
    const agent = await c.agent(p.id);
    const s = await c.session(agent.id);
    await stopped(c, s.id);
    const COLS = ["idle_nudge_policy", "idle_nudge_snooze_until", "last_idle_nudge_at", "idle_nudge_unanswered"];
    const read = () => { const db = openRead(c.daemon.loomHome); try { return { cols: db.prepare("PRAGMA table_info(sessions)").all().map((x) => x.name), row: { ...db.prepare(`SELECT ${COLS.join(", ")}, cwd, process_state FROM sessions WHERE id = ?`).get(s.id) } }; } finally { db.close(); } };
    const cwdBefore = read().row.cwd;
    await downgradeAndBoot(c, (db) => { dropColumns(db, "sessions", COLS); });
    const after = read();
    c.eq("each of the four columns was added back once", COLS.map((n) => after.cols.filter((x) => x === n).length), [1, 1, 1, 1]);
    c.eq("the old row reads watching, zero unanswered and no snooze or nudge time", [after.row.idle_nudge_policy, after.row.idle_nudge_unanswered, after.row.idle_nudge_snooze_until, after.row.last_idle_nudge_at], ["watching", 0, null, null]);
    c.eq("its working directory and state are untouched", [after.row.cwd, after.row.process_state], [cwdBefore, "exited"]);
    await downgradeAndBoot(c, () => {});
    c.eq("a further boot adds none twice and keeps the values", [COLS.map((n) => read().cols.filter((x) => x === n).length), read().row.idle_nudge_policy], [[1, 1, 1, 1], "watching"]);
    const SNOOZE = "2026-06-03T12:00:00.000Z";
    await downgradeAndBoot(c, (db) => { db.prepare("UPDATE sessions SET idle_nudge_policy = 'snoozed', idle_nudge_snooze_until = ? WHERE id = ?").run(SNOOZE, s.id); });
    c.eq("the planted snooze survives the boot that follows it", [read().row.idle_nudge_policy, read().row.idle_nudge_snooze_until], ["snoozed", SNOOZE]);
    await downgradeAndBoot(c, () => {});
    c.eq("a non-default policy and its snooze time survive a reopen", [read().row.idle_nudge_policy, read().row.idle_nudge_snooze_until], ["snoozed", SNOOZE]);
  }),

  S("db-recycling-a-worker-moves-its-scheduled-wakes-to-the-successor", "when a manager recycles a worker, the wakes the worker had scheduled move to the successor with their notes, none is left on the retired session, and the owner can resume the retired session by hand only once the successor has stopped: while the successor is live the resume is refused with a 409 naming it", ["worker_recycle", "wake_me", "GET /api/sessions/:id/wakes", "POST /api/sessions/:id/resume"], async (c) => {
    const mgr = await c.manager();
    const w = await c.worker(mgr, { title: "feat(judge): wakes follow the recycle" });
    await c.idle(w.id);
    const wm = await w.mcp("loom-tasks");
    for (const n of [0, 1, 2]) {
      const r = await wm.call("wake_me", { minutes: 600 + n, note: `n${n}` });
      c.check(`(setup) wake n${n} is scheduled`, !r.isError, JSON.stringify(r.data).slice(0, 200));
    }
    const notesOf = async (id) => (await c.api.get(`/api/sessions/${id}/wakes`)).json.map((x) => x.note).sort();
    c.eq("(setup) the worker holds its three wakes", await notesOf(w.id), ["n0", "n1", "n2"]);
    const recycled = (await mgr.orch.call("worker_recycle", { workerSessionId: w.id, handoffSummary: "carry on from here" })).data;
    const next = recycled.newWorkerSessionId;
    c.check("(setup) the worker was recycled into a successor", typeof next === "string", JSON.stringify(recycled).slice(0, 300));
    c.eq("the successor inherited all three wakes with their notes", await notesOf(next), ["n0", "n1", "n2"]);
    c.eq("none is left on the retired session", await notesOf(w.id), []);
    await waitFor(() => c.bootOf(next), { what: "the successor booted" });
    await waitFor(async () => (await c.sessionRow(w.id))?.processState !== "live", { what: "the retired worker is closed" });
    const refused = await c.api.post(`/api/sessions/${w.id}/resume`);
    c.eq("a manual resume of the retired session is refused while the successor holds the task (record 936dd348), naming the successor", [refused.status, String(refused.json?.error).startsWith(`cannot resume this worker: its task already has a live worker (${next}); stop or recycle it before resuming`)], [409, true]);
    c.eq("the refused resume left the retired session closed", (await c.sessionRow(w.id))?.processState !== "live", true);
    await mgr.orch.call("worker_stop", { workerSessionId: next });
    await waitFor(async () => (await c.sessionRow(next))?.processState !== "live", { what: "the successor stopped" });
    const manual = await c.api.post(`/api/sessions/${w.id}/resume`);
    c.eq("a manual resume of the retired session is allowed once the successor has stopped", [manual.status, manual.json?.processState], [200, "live"]);
  }),
];
