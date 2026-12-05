// B1 DB round 3, the setup home's seeded standing agents found by an id marker, never by name (TS test setup-seeded-agent-id-pin).
import { downgradeAndBoot, openRead } from "../lib/legacy-db.mjs";
import { own } from "../lib/runner.mjs";

const SEEDED = [
  { label: "Workspace Auditor", name: "Workspace Auditor", key: "setup.workspaceAuditorAgentId" },
  { label: "Companion", name: "Companion", key: "setup.companionAgentId" },
];
const meta = (c, key) => { const db = openRead(c.daemon.loomHome); try { return db.prepare("SELECT value FROM app_meta WHERE key = ?").get(key)?.value ?? null; } finally { db.close(); } };

export default [
  own("db-seeded-home-agents-are-found-by-an-id-marker-so-a-rename-never-seeds-a-second-copy", "the setup home's Workspace Auditor and Companion agents are seeded once and pinned in the database by id: another boot adds nothing, a renamed agent is not seeded again and stays the pinned one, a pre-marker install with two same-named agents pins the first and seeds no third and a later boot adopts nothing, and when the pinned agent is deleted a human's same-named agent is never adopted: a new one is seeded under a free name and the human's agent is left alone", ["GET /api/setup/home", "POST /api/agents/:id", "DELETE /api/agents/:id"], async (c) => {
    const homeId = (await c.api.get("/api/setup/home")).json.agents[0].projectId;
    const agents = async () => (await c.api.get(`/api/projects/${homeId}/agents`)).json;
    const named = async (name) => (await agents()).filter((a) => a.name === name);
    const reboot = (edit = () => {}) => downgradeAndBoot(c, edit);

    const first = {};
    for (const s of SEEDED) {
      const found = await named(s.name);
      first[s.label] = found[0]?.id;
      c.eq(`(${s.label}) the first boot seeded exactly one and pinned its id`, [found.length, meta(c, s.key)], [1, first[s.label]]);
    }
    const count0 = (await agents()).length;
    await reboot();
    c.eq("a second boot adds no agent and keeps both markers", [(await agents()).length, SEEDED.map((s) => meta(c, s.key))], [count0, SEEDED.map((s) => first[s.label])]);

    for (const s of SEEDED) c.status(`(${s.label}) the owner renames it`, await c.api.post(`/api/agents/${first[s.label]}`, { name: `Renamed ${s.label}` }), 200);
    await reboot();
    c.eq("after the rename another boot seeds nothing, no agent holds a bundled name and the markers still point at the renamed agents", [(await agents()).length, await named("Workspace Auditor"), await named("Companion"), SEEDED.map((s) => meta(c, s.key))], [count0, [], [], SEEDED.map((s) => first[s.label])]);

    const dup = {};
    for (const s of SEEDED) {
      c.status(`(${s.label}) it is renamed back`, await c.api.post(`/api/agents/${first[s.label]}`, { name: s.name }), 200);
      dup[s.label] = `human-${s.label.replace(/\W/g, "")}`;
    }
    const countDup = (await agents()).length + SEEDED.length;
    await reboot((db) => {
      for (const s of SEEDED) {
        db.prepare("INSERT INTO agents (id, project_id, name, startup_prompt, position) VALUES (?, ?, ?, '', 90)").run(dup[s.label], homeId, s.name);
        db.prepare("DELETE FROM app_meta WHERE key IN (?, ?)").run(s.key, `${s.key}.nameMigrated`);
      }
    });
    c.eq("a pre-marker install with two same-named agents pins the first, seeds no third and records that the name migration ran", [(await agents()).length, SEEDED.map((s) => meta(c, s.key)), SEEDED.map((s) => meta(c, `${s.key}.nameMigrated`) !== null)], [countDup, SEEDED.map((s) => first[s.label]), SEEDED.map(() => true)]);

    for (const s of SEEDED) c.status(`(${s.label}) the pinned agent is deleted`, await c.api.del(`/api/agents/${first[s.label]}`), 200);
    await reboot();
    const after = await agents();
    const result = SEEDED.map((s) => ({ label: s.label, marker: meta(c, s.key), human: after.find((a) => a.id === dup[s.label])?.name, bundled: after.filter((a) => a.name === s.name).map((a) => a.id), fresh: after.filter((a) => a.name === `${s.name} 2`).map((a) => a.id) }));
    c.eq("the deleted seed is seeded again under a free name, the marker names the new agent and not the human's, and the human's agent keeps the bundled name", result.map((r) => ({ label: r.label, markerIsFresh: r.fresh.length === 1 && r.marker === r.fresh[0], markerIsHuman: r.marker === dup[r.label], human: r.human, bundled: r.bundled })), SEEDED.map((s) => ({ label: s.label, markerIsFresh: true, markerIsHuman: false, human: s.name, bundled: [dup[s.label]] })));
  }),
];
