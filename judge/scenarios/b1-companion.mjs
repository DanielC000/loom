// B1 strengthening: companion REST flags (TS tests companion-auto-recycle-rest, companion-lead-mode-rest) and the session-state lever (companion-session-state).
import fs from "node:fs";
import { waitFor } from "../lib/client.mjs";
import { rig } from "../lib/companion.mjs";
import { S } from "../lib/runner.mjs";

const UNKNOWN = "00000000-0000-4000-8000-000000000000";

const provision = async (c) => {
  const r = await c.api.post("/api/companion/provision", { name: c.uniq("comp") });
  if (r.status !== 201) throw new Error(`provision failed ${r.status}: ${r.text}`);
  return r.json.sessionId;
};

export default [
  S("companion-auto-recycle-flag-rules", "the auto-recycle flag defaults off, persists both ways, refuses non-booleans, unknown, non-companion and unconfigured targets, and the ordinary config PUT can neither set nor clear it", ["PUT /api/companion/:sessionId/auto-recycle", "PUT /api/companion/config/:sessionId", "GET /api/companion/config/:sessionId"], async (c) => {
    const sid = await provision(c);
    const flag = async () => (await c.api.get(`/api/companion/config/${sid}`)).json.autoRecycleOnExhaustion;
    const put = (id, body) => c.api.put(`/api/companion/${id}/auto-recycle`, body);
    c.eq("the masked config read reports the default off", await flag(), false);
    c.eq("PUT true echoes the value", (await put(sid, { autoRecycleOnExhaustion: true })).json, { sessionId: sid, autoRecycleOnExhaustion: true });
    c.eq("and persists", await flag(), true);
    c.eq("PUT false echoes the value", (await put(sid, { autoRecycleOnExhaustion: false })).json, { sessionId: sid, autoRecycleOnExhaustion: false });
    c.eq("and persists", await flag(), false);

    await put(sid, { autoRecycleOnExhaustion: true });
    for (const [label, body] of [["a string", { autoRecycleOnExhaustion: "true" }], ["a number", { autoRecycleOnExhaustion: 1 }], ["missing", {}], ["null", { autoRecycleOnExhaustion: null }]]) {
      c.status(`${label} is refused`, await put(sid, body), 400);
    }
    c.eq("refusals left the stored value", await flag(), true);
    c.status("an unknown session", await put(UNKNOWN, { autoRecycleOnExhaustion: true }), 404);
    const plain = await c.session((await c.agent((await c.project()).id)).id);
    c.status("a non-companion session", await put(plain.id, { autoRecycleOnExhaustion: true }), 400);

    const cfgPut = await c.api.put(`/api/companion/config/${sid}`, { autoRecycleOnExhaustion: false, heartbeatIntervalMinutes: 15 });
    c.status("the ordinary config PUT with the key in its body is accepted", cfgPut, 200);
    c.eq("but the flag survives and the other field applies", [await flag(), cfgPut.json.heartbeatIntervalMinutes], [true, 15]);
    await put(sid, { autoRecycleOnExhaustion: false });
    await c.api.put(`/api/companion/config/${sid}`, { autoRecycleOnExhaustion: true, heartbeatIntervalMinutes: 20 });
    c.eq("and it cannot set the flag either", await flag(), false);

    const bare = await provision(c);
    c.status("the config is retired", await c.api.del(`/api/companion/config/${bare}`), 200);
    const noCfg = await put(bare, { autoRecycleOnExhaustion: true });
    c.status("a companion without a run config", noCfg, 409);
    c.status("and no config row was invented", await c.api.get(`/api/companion/config/${bare}`), 404);
  }),

  S("companion-lead-mode-flag-rules", "lead mode toggles on and off, is per companion, validates its body and target, and takes effect on the very next lever call", ["PUT /api/companion/:sessionId/lead-mode", "GET /api/companion/:sessionId/lead-mode", "sessions_status"], async (c) => {
    const P = await c.project();
    const mgr = await c.manager(P);
    const R = await rig(c, []);
    const other = await provision(c);
    const refused = (r) => typeof r === "string" || !!r?.error;
    const get = async (id) => (await c.api.get(`/api/companion/${id}/lead-mode`)).json?.leadMode;
    const put = (id, body) => c.api.put(`/api/companion/${id}/lead-mode`, body);

    const before = await R.direct("sessions_status", { project: P.id });
    c.check("with no grants and lead mode off, the lever refuses", refused(before), JSON.stringify(before).slice(0, 200));
    c.eq("PUT true", (await put(R.sid, { leadMode: true })).json, { sessionId: R.sid, leadMode: true });
    const on = await R.direct("sessions_status", { project: P.id });
    c.check("the very next lever call sees the project (live effect)", Array.isArray(on.sessions) && on.sessions.some((s) => s.sessionId === mgr.sess.id), JSON.stringify(on).slice(0, 200));
    c.eq("another companion is untouched and reads its own value", [await get(other), await get(R.sid)], [false, true]);
    c.eq("PUT false", (await put(R.sid, { leadMode: false })).json, { sessionId: R.sid, leadMode: false });
    const off = await R.direct("sessions_status", { project: P.id });
    c.check("turning it off takes effect live too", refused(off), JSON.stringify(off).slice(0, 200));

    c.status("a missing leadMode", await put(R.sid, {}), 400);
    c.status("a non-boolean leadMode", await put(R.sid, { leadMode: "yes" }), 400);
    c.eq("the refusals persisted nothing", await get(R.sid), false);
    c.status("GET on an unknown session", await c.api.get(`/api/companion/${UNKNOWN}/lead-mode`), 404);
    c.status("PUT on an unknown session", await put(UNKNOWN, { leadMode: true }), 404);
    const plain = await c.session((await c.agent((await c.project()).id)).id);
    c.status("GET on a non-companion session", await c.api.get(`/api/companion/${plain.id}/lead-mode`), 400);
    c.status("PUT on a non-companion session", await put(plain.id, { leadMode: true }), 400);
    await R.close();
  }),

  S("companion-config-heartbeat-prompt-and-home", "the masked config reports a raw null heartbeatPrompt beside the resolved default, round-trips a real override, and a non-companion session cannot be configured", ["POST /api/companion/config", "PUT /api/companion/config/:sessionId", "GET /api/companion/config/:sessionId"], async (c) => {
    const a = await provision(c);
    const b = await provision(c);
    const plain = await c.session((await c.agent((await c.project()).id)).id);
    const read = async (id) => (await c.api.get(`/api/companion/config/${id}`)).json;
    const first = await read(a);
    c.eq("with no override the prompt is the raw null", first.heartbeatPrompt, null);
    c.check("the resolved default rides beside it", typeof first.heartbeatPromptDefault === "string" && first.heartbeatPromptDefault.length > 0, JSON.stringify(first).slice(0, 300));
    c.eq("home is the raw null while unset", first.home, null);
    const custom = "check the board and say what changed";
    c.status("a real override is stored", await c.api.put(`/api/companion/config/${a}`, { heartbeatPrompt: custom }), 200);
    const set = await read(a);
    c.eq("it round-trips verbatim and the default still rides beside it", [set.heartbeatPrompt, set.heartbeatPromptDefault], [custom, first.heartbeatPromptDefault]);
    c.eq("another companion's prompt is untouched", (await read(b)).heartbeatPrompt, null);

    c.status("a plain session cannot be configured", await c.api.post("/api/companion/config", { sessionId: plain.id, botToken: "123456:judge-other-token-ABCD", allowedChatId: "1" }), 400);
  }),

  S("companion-session-state-scope-and-order", "sessions_status state live equals the default, exited and all stay inside the granted project, and an exited page is capped newest first with a true total", ["sessions_status"], async (c) => {
    const P = await c.project();
    const Q = await c.project();
    const R = await rig(c, [{ capability: "session-status", mode: "read", projectId: P.id }]);
    const mk = async (proj) => c.session((await c.agent(proj.id)).id);
    const liveP = await mk(P);
    const liveQ = await mk(Q);
    const stopped = [];
    for (const proj of [P, P, P, Q]) {
      const s = await mk(proj);
      c.status("a session is stopped", await c.api.post(`/api/sessions/${s.id}/stop`, { mode: "hard" }), 200);
      await waitFor(async () => (await c.sessionRow(s.id))?.processState !== "live", { what: "the session stopped" });
      stopped.push({ id: s.id, proj });
    }
    const ids = (r) => r.sessions.map((x) => x.sessionId);
    const inP = stopped.filter((s) => s.proj === P).map((s) => s.id);
    const inQ = stopped.filter((s) => s.proj === Q).map((s) => s.id);
    const def = await R.direct("sessions_status", {});
    c.eq("state live matches the default exactly", await R.direct("sessions_status", { state: "live" }), def);
    c.check("the default holds the granted live session and nothing of the ungranted project", ids(def).includes(liveP.id) && !ids(def).includes(liveQ.id) && !ids(def).some((i) => inQ.includes(i)), JSON.stringify(ids(def)));
    c.check("the default live view leaves out the granted project's stopped sessions", inP.every((i) => !ids(def).includes(i)), JSON.stringify(ids(def)));
    c.check("and the live view is unbounded, with no total or truncated", !("total" in def) && !("truncated" in def), Object.keys(def).join());
    const exited = await R.direct("sessions_status", { state: "exited" });
    c.eq("a session stopped through Loom is flagged archived and resumable", exited.sessions.filter((s) => inP.includes(s.sessionId)).map((s) => [s.archived, s.resumability]), inP.map(() => [true, "resumable"]));
    c.check("exited holds every granted stopped session, no live one and nothing of the ungranted project", inP.every((i) => ids(exited).includes(i)) && !ids(exited).includes(liveP.id) && !ids(exited).includes(liveQ.id) && !ids(exited).some((i) => inQ.includes(i)), JSON.stringify(ids(exited)));
    c.eq("exited rows are newest activity first", ids(exited).filter((i) => inP.includes(i)), [...inP].reverse());
    const all = await R.direct("sessions_status", { state: "all" });
    c.check("all holds the granted live and stopped sessions and none of the ungranted project", ids(all).includes(liveP.id) && inP.every((i) => ids(all).includes(i)) && !ids(all).includes(liveQ.id) && !ids(all).some((i) => inQ.includes(i)), JSON.stringify(ids(all)));
    c.eq("all counts every in-scope session", all.total, all.sessions.length);
    const page = await R.direct("sessions_status", { state: "exited", limit: 2 });
    c.eq("a limit caps the page, says more exist, and keeps the true total", [page.sessions.length, page.truncated, page.total], [2, true, exited.total]);
    c.eq("the page keeps the newest rows", ids(page), ids(exited).slice(0, 2));
    await R.close();
  }),

  S("companion-session-state-an-archived-dead-session-leaves-the-exited-view", "a stopped worker whose worktree is gone is found dead when a resume is tried, and then drops out of the exited view while a resumable stopped session stays and the all view still lists it as dead", ["sessions_status"], async (c) => {
    const P = await c.project();
    const R = await rig(c, [{ capability: "session-status", mode: "read", projectId: P.id }]);
    const mgr = await c.manager(P);
    const w = await c.worker(mgr, { title: "feat(judge): dead worker" });
    await c.idle(w.id);
    const keep = await c.session((await c.agent(P.id)).id);
    for (const id of [w.id, keep.id]) {
      c.status("a session is stopped", await c.api.post(`/api/sessions/${id}/stop`, { mode: "hard" }), 200);
      await waitFor(async () => (await c.sessionRow(id))?.processState !== "live", { what: "the session stopped" });
    }
    const ids = (r) => r.sessions.map((x) => x.sessionId);
    const before = await R.direct("sessions_status", { state: "exited" });
    c.eq("before anything is lost both stopped sessions are in the exited view", [ids(before).includes(w.id), ids(before).includes(keep.id)], [true, true]);
    fs.rmSync(w.worktreePath, { recursive: true, force: true });
    const resume = await c.api.post(`/api/sessions/${w.id}/resume`, {});
    c.check("resuming the worker whose worktree is gone is refused", resume.status >= 400 && /no longer resumable/.test(resume.text), `${resume.status} ${resume.text.slice(0, 200)}`);
    const exited = await R.direct("sessions_status", { state: "exited" });
    c.eq("the dead archived session leaves the exited view and the resumable one stays", [ids(exited).includes(w.id), ids(exited).includes(keep.id)], [false, true]);
    const all = await R.direct("sessions_status", { state: "all" });
    c.eq("the all view still lists it, flagged archived and dead", all.sessions.filter((s) => s.sessionId === w.id).map((s) => [s.archived, s.resumability]), [[true, "dead"]]);
    await R.close();
  }),
];
