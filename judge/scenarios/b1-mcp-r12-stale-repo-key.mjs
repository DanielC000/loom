// B1 MCP round 12: a card whose repoKey names a registry entry removed since (TS test stale-repo-key-board-read), read through the real board tools.
import { S } from "../lib/runner.mjs";

export default [
  S("mcp-a-card-whose-repo-key-was-removed-from-the-registry-still-reads-whole-and-does-not-break-the-board-list", "after the registry entry a card names is removed by the human route, tasks_get still answers that card with its stored repoKey, no error and a null ship state, tasks_list still lists it beside a primary-repo card, and the primary-repo card reads normally with a null repoKey", ["tasks_create", "tasks_get", "tasks_list", "PATCH /api/projects/:id", "GET /api/tasks/:id"], async (c) => {
    const p = await c.project(c.uniq("stale"), { repos: [{ key: "svc-a", path: c.makeRepo() }] });
    const mgr = await c.manager(p);
    const T = c.mcp(mgr.sess, "loom-tasks");
    await T.init();
    const call = async (tool, args) => (await T.call(tool, args)).data;
    const text = async (tool, args = {}) => (await T.call(tool, args)).raw?.result?.content?.[0]?.text ?? "";
    const stale = await call("tasks_create", { title: "feat(judge): card targeting svc-a", repoKey: "svc-a" });
    const primary = await call("tasks_create", { title: "feat(judge): card on primary" });
    c.status("(setup) the human route removes the registry entry", await c.api.patch(`/api/projects/${p.id}`, { repos: [] }), 200);
    c.eq("(setup) the stale card's stored repoKey still names the removed entry", [(await c.api.get(`/api/tasks/${stale.id}`)).json.repoKey, (await c.api.get(`/api/projects/${p.id}`)).json.repos ?? []], ["svc-a", []]);

    const got = await call("tasks_get", { id: stale.id });
    c.eq("(1) tasks_get on the stale card answers no error and its own id, title and repoKey as stored", [got?.error ?? null, got?.id, got?.title, got?.repoKey], [null, stale.id, "feat(judge): card targeting svc-a", "svc-a"]);
    c.eq("(1) its ship state degrades to null", got?.merged, null);

    const listText = await text("tasks_list");
    const rows = listText.split("\n").filter(Boolean).map((l) => JSON.parse(l));
    c.eq("(2) tasks_list answers one row per card, the stale card and the primary-repo card both listed", rows.map((r) => r.id).sort(), [stale.id, primary.id].sort());

    const gotPrimary = await call("tasks_get", { id: primary.id });
    c.eq("(4) the primary-repo card reads normally with a null repoKey", [gotPrimary?.error ?? null, gotPrimary?.id, gotPrimary?.repoKey], [null, primary.id, null]);
  }),
];
