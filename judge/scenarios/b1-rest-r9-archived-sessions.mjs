// B1 REST round 9, the cross-project archived-session reads (TS test all-archived-sessions, its REST legs): GET /api/archived-sessions, /api/archived-sessions/:id and /api/projects/:id/archive over sessions the judge started and stopped.
import { waitFor } from "../lib/client.mjs";
import { own } from "../lib/runner.mjs";

export default [
  own("rest-archived-sessions-span-projects-newest-archived-first-with-names-pages-by-limit-and-offset-filters-by-role-and-resolves-by-id", "the archived list holds only stopped sessions of every project newest-archived first with project and agent names, pages with limit and offset and a clamped zero limit, falls back on an unparsable limit, filters by role and ignores an unknown role, the per-project archive is scoped and the by-id read resolves an archived session and refuses a live or unknown one", ["GET /api/archived-sessions", "GET /api/archived-sessions/:id", "GET /api/projects/:id/archive"], async (c) => {
    const p1 = await c.project();
    const p2 = await c.project();
    const a1 = await c.agent(p1.id, c.uniq("alpha"));
    const a2 = await c.agent(p2.id, c.uniq("beta"));
    const live = await c.session(a1.id);
    const order = [];
    const window = {};
    for (const [agent, role] of [[a1, "plain"], [a2, "plain"], [a1, "manager"], [a2, "plain"]]) {
      const s = await c.session(agent.id, role);
      const stopAsked = Date.now();
      c.status(`stop ${s.id}`, await c.api.post(`/api/sessions/${s.id}/stop`, { mode: "hard" }), 200);
      const owner = agent === a1 ? p1 : p2;
      await waitFor(async () => (await c.api.get(`/api/projects/${owner.id}/archive?limit=500`)).json?.items?.some((x) => x.id === s.id) === true, { what: `session ${s.id} archived` });
      window[s.id] = [stopAsked, Date.now()];
      order.push(s.id);
    }
    const [s1, s2, s3, s4] = order;
    const newest = [s4, s3, s2, s1];
    const ids = (r) => r.json.items.map((x) => x.id);
    const list = (q = "") => c.api.get(`/api/archived-sessions${q}`);

    const all = await list();
    c.eq("(A) the cross-project list answers 200 with the four stopped sessions newest-archived first, a total of four, the default limit, and not the live one", [all.status, ids(all), all.json.total, all.json.limit], [200, newest, 4, 100]);
    const names = { [s1]: [p1.name, a1.name], [s2]: [p2.name, a2.name], [s3]: [p1.name, a1.name], [s4]: [p2.name, a2.name] };
    c.eq("(D) each row carries its own project name and agent name", all.json.items.map((x) => [x.id, x.projectName, x.agentName]), newest.map((id) => [id, ...names[id]]));
    c.eq("(G) each row carries a boolean snapshot flag and a null dispatcher for a session nobody dispatched", all.json.items.map((x) => [typeof x.snapshotExists, x.dispatchedBySessionId]), newest.map(() => ["boolean", null]));
    // Residual: the window cannot tell archivedAt from a last_activity stamp written during the stop (the exit's process-state write lands inside it), and no REST route moves last_activity on an archived plain session to separate them.
    const when = (x) => Date.parse(x.archivedAt);
    const inWindow = (x) => when(x) >= window[x.id][0] && when(x) <= window[x.id][1];
    c.eq("(B control) every session was created before its own stop request, so a createdAt stamp cannot pass for its archivedAt", all.json.items.map((x) => Date.parse(x.createdAt) < window[x.id][0]), newest.map(() => true));
    c.eq("(B) every returned row carries an archivedAt between its own stop request and the read that saw it archived", all.json.items.map(inWindow), newest.map(() => true));
    c.eq("(B) archivedAt never increases down the list", all.json.items.every((x, i, a) => i === 0 || when(a[i - 1]) >= when(x)), true);
    c.eq("(F) a live session is not an archived one: its by-id read is a 404", (await c.api.get(`/api/archived-sessions/${live.id}`)).status, 404);

    const first = await list("?limit=2");
    c.eq("(G) limit=2 returns the two newest with the full total and the effective limit", [ids(first), first.json.total, first.json.limit], [[s4, s3], 4, 2]);
    const second = await list("?limit=2&offset=2");
    c.eq("(G) limit=2&offset=2 returns the two oldest, newest first", [ids(second), second.json.total, second.json.limit], [[s2, s1], 4, 2]);
    const zero = await list("?limit=0");
    c.eq("(G) limit=0 is clamped up to one row and reports a limit of 1", [ids(zero), zero.json.total, zero.json.limit], [[s4], 4, 1]);
    const junk = await list("?limit=abc&offset=-3");
    c.eq("(G) an unparsable limit and a negative offset fall back to the defaults", [ids(junk), junk.json.limit], [newest, 100]);

    const mgr = await list("?role=manager");
    c.eq("(I) role=manager returns only the archived manager with a role-scoped total", [ids(mgr), mgr.json.total], [[s3], 1]);
    const mgrPage = await list("?role=manager&limit=1");
    c.eq("(I) the role filter applies before the page limit: role=manager&limit=1 still returns the manager, which is not the newest row", [ids(mgrPage), mgrPage.json.total, mgrPage.json.limit], [[s3], 1, 1]);
    const worker = await list("?role=worker");
    c.eq("(I) a role no archived session has returns no rows and a zero total", [worker.status, ids(worker), worker.json.total], [200, [], 0]);
    const bogus = await list("?role=nonsense");
    c.eq("(I) an unknown role is ignored rather than refused", [bogus.status, ids(bogus), bogus.json.total], [200, newest, 4]);

    const proj = await c.api.get(`/api/projects/${p1.id}/archive`);
    c.eq("(G) the per-project archive holds only that project's stopped sessions, newest first, with its own total", [proj.status, ids(proj), proj.json.total, proj.json.limit], [200, [s3, s1], 2, 100]);
    const projPage = await c.api.get(`/api/projects/${p1.id}/archive?limit=1&offset=1`);
    c.eq("(G) the per-project archive pages by limit and offset", [ids(projPage), projPage.json.total, projPage.json.limit], [[s1], 2, 1]);
    const noProj = await c.api.get("/api/projects/does-not-exist/archive");
    c.eq("(G) an unknown project's archive is a 404 with its message", [noProj.status, noProj.json], [404, { error: "project not found" }]);

    const byId = await c.api.get(`/api/archived-sessions/${s1}`);
    c.eq("(F) the by-id read resolves a session that is off the first page of a one-row list, with its names", [byId.status, byId.json.id, byId.json.projectName, byId.json.agentName, byId.json.dispatchedBySessionId, typeof byId.json.snapshotExists], [200, s1, p1.name, a1.name, null, "boolean"]);
    c.eq("(B) the by-id read carries an archivedAt between its own stop request and the read that saw it archived, equal to the list's", [inWindow(byId.json), byId.json.archivedAt], [true, all.json.items.find((x) => x.id === s1).archivedAt]);
    const unknown = await c.api.get("/api/archived-sessions/does-not-exist");
    c.eq("(F) an unknown id is a 404 with its message", [unknown.status, unknown.json], [404, { error: "archived session not found" }]);
  }),
];
