// The archive's server-side search: ?q= filters archived sessions by agent name, id, role, task or branch, case-insensitively, with LIKE wildcards matched literally.
import { S } from "../lib/runner.mjs";
import { waitFor } from "../lib/client.mjs";

export default [
  S("e2e-archive-search-filters-server-side", "GET /api/projects/:id/archive?q= filters by agent name and id case-insensitively, reports the filtered total, treats % and _ literally, and a blank q is no filter", ["GET /api/projects/:id/archive"], async (c) => {
    const p = await c.project();
    const tag = c.uniq("zq").replace(/-/g, "");
    const alpha = await c.agent(p.id, `Alpha${tag}`);
    const beta = await c.agent(p.id, `Beta${tag}`);
    const sa = await c.session(alpha.id);
    const sb = await c.session(beta.id);
    for (const s of [sa, sb]) c.status("stop hard", await c.api.post(`/api/sessions/${s.id}/stop`, { mode: "hard" }), 200);
    for (const s of [sa, sb]) await waitFor(async () => (await c.api.get(`/api/archived-sessions/${s.id}`)).status === 200, { what: `session ${s.id} archived` });
    const q = async (query) => (await c.api.get(`/api/projects/${p.id}/archive?q=${encodeURIComponent(query)}`)).json;
    const ids = (page) => page.items.map((x) => x.id).sort();
    c.eq("no q lists both", ids((await c.api.get(`/api/projects/${p.id}/archive`)).json), [sa.id, sb.id].sort());
    const a = await q(`alpha${tag}`);
    c.eq("a lower-case agent-name fragment finds only that agent's session, with the filtered total", [ids(a), a.total], [[sa.id], 1]);
    c.eq("an upper-case fragment matches too (case-insensitive)", ids(await q(`BETA${tag}`)), [sb.id]);
    c.eq("the full session id matches", ids(await q(sb.id)), [sb.id]);
    c.eq("a fragment shared by both agent names matches both", ids(await q(tag)), [sa.id, sb.id].sort());
    c.eq("no match is an empty page with total 0", [(await q(`nomatch${tag}`)).items.length, (await q(`nomatch${tag}`)).total], [0, 0]);
    c.eq("a literal % matches nothing (it is not a wildcard)", (await q("%")).total, 0);
    c.eq("a literal _ matches nothing either", (await q("_")).total, 0);
    c.eq("a blank q is no filter", (await q("   ")).total, 2);
    const paged = await c.api.get(`/api/projects/${p.id}/archive?q=${encodeURIComponent(tag)}&limit=1&offset=1`);
    c.eq("paging applies to the filtered set, total stays the filtered count", [paged.json.items.length, paged.json.total, paged.json.limit], [1, 2, 1]);
    const other = await c.project();
    c.eq("another project's archive never sees these sessions", (await c.api.get(`/api/projects/${other.id}/archive?q=${tag}`)).json.total, 0);
  }),
];
