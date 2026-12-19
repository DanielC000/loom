// B1 REST round 11, the m3272 residual of round 10 (TS test all-archived-sessions, its archivedAt leg): a fork of an archived source whose pinned skills are dropped rewrites that source row and moves its last_activity, which separates archivedAt from last_activity; the source is a setup-role session (a locked role) pinned to a skills subset by its profile, and the fork's drop is driven by changing that profile's role through the profile route after the source was archived.
import { waitFor } from "../lib/client.mjs";
import { own } from "../lib/runner.mjs";

export default [
  own("rest-archived-session-keeps-its-archived-at-when-a-fork-of-it-moves-its-last-activity", "an archived setup-role session whose pinned skills are dropped by a fork of it has its last activity moved by that fork while the archived list and the by-id read keep reporting the archive instant they reported before, so archivedAt is not the last activity", ["GET /api/archived-sessions", "GET /api/archived-sessions/:id", "POST /api/sessions/:id/fork", "POST /api/sessions/:id/stop"], async (c) => {
    const p = await c.project();
    const a = await c.agent(p.id);
    const profile = await c.api.post("/api/profiles", { name: c.uniq("fork-profile"), role: "setup", skills: ["judge-skill"] });
    c.status("(setup) a setup-role profile with a one-entry skills subset", profile, 201);
    c.status("(setup) the agent is bound to it", await c.api.post(`/api/agents/${a.id}`, { profileId: profile.json.id }), 200);
    const src = await c.session(a.id, "setup");
    c.eq("(setup) the started session is a locked-role setup session pinned to the profile's skills", [src.row?.role, src.row?.skills], ["setup", ["judge-skill"]]);
    const engineId = await waitFor(async () => (await c.sessionRow(src.id))?.engineSessionId, { what: "the source's engine id" });
    c.status("stop the source", await c.api.post(`/api/sessions/${src.id}/stop`, { mode: "hard" }), 200);
    const rowOf = async () => (await c.api.get(`/api/projects/${p.id}/archive?limit=500`)).json?.items?.find((x) => x.id === src.id);
    await waitFor(async () => (await rowOf()) !== undefined, { what: "the source archived" });
    c.status("(setup) the profile's role is changed to worker while the source is archived", await c.api.put(`/api/profiles/${profile.json.id}`, { role: "worker" }), 200);
    const listRow = async () => (await c.api.get("/api/archived-sessions?limit=500")).json.items.find((x) => x.id === src.id);
    const before = await listRow();
    c.eq("(setup) the archived source carries its pinned skills subset and its archive instant", [before?.skills, typeof before?.archivedAt, typeof before?.lastActivity], [["judge-skill"], "string", "string"]);

    const fork = await c.api.post(`/api/sessions/${src.id}/fork`, {});
    c.status("the archived setup source is forked", fork, 200);
    await waitFor(() => c.bootOf(fork.json.id), { what: "the fork booted" });
    const dropped = await waitFor(async () => { const r = await listRow(); return r && r.skills == null ? r : null; }, { what: "the source row's dropped skills", timeoutMs: 15000 }).catch(() => null);
    c.check("the fork dropped the pinned skills from the archived source row", dropped !== null);
    const after = dropped ?? await listRow();
    c.check("(control) the fork moved the source's last activity past what it was", Date.parse(after.lastActivity) > Date.parse(before.lastActivity), `${before.lastActivity} -> ${after.lastActivity}`);
    c.eq("the archived list reports the same archive instant as before the fork, not the moved last activity", after.archivedAt, before.archivedAt);
    c.check("and that instant is not the row's last activity", after.archivedAt !== after.lastActivity, after.archivedAt);
    const byId = await c.api.get(`/api/archived-sessions/${src.id}`);
    c.eq("the by-id read reports the same archive instant", [byId.status, byId.json?.archivedAt], [200, before.archivedAt]);
    c.eq("(setup) the fork resumed the source's own engine session", c.bootOf(fork.json.id).resumeId, engineId);
  }),
];
