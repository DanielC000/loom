// B1 DB round 5, the profile-to-agent credential grant fan-out at boot (TS test credential-grant-fanout-migration): each agent receives its profile's grants minus what its own project cannot reach, once.
import { openRead, downgradeAndBoot } from "../lib/legacy-db.mjs";
import { own } from "../lib/runner.mjs";

const MARKER = "profile_credential_grants_fanout_done";
const SUMMARY = "profile_credential_grants_fanout_summary";
const EXEMPT = "profile_credential_grants_fanout_exempt";
const NOTICE = "setup.credentialGrantFanoutNoticeFiled";
const NOTICE_TITLE = "Credential grants moved onto agents";
const GHOST = "conn-ghost-deleted";

export default [
  own("db-boot-fans-the-grants-of-a-profile-out-to-its-agents-once-keeping-only-what-each-project-reaches", "a database that still holds credential grants on its profiles and none on its agents is migrated at boot so each agent holds its profile's connections and capabilities united with its own, minus connections scoped to another project and with a capability's cross-project binding stripped but its slug kept, the summary records the moved, dropped, stripped and dangling grants and the orphan profile, a null-role profile's fanned-out grants are recorded as exempt, and a second boot changes nothing", ["GET /api/projects/:id/agents", "POST /api/agents/:id", "POST /api/profiles", "POST /api/connections"], async (c) => {
    const p1 = await c.project();
    const p2 = await c.project();
    const mk = async (body) => (await c.api.post("/api/connections", { host: "api.example.com", secret: "s", authScheme: "bearer", ...body })).json;
    const gConn = await mk({ name: c.uniq("global") });
    const G = gConn.id;
    const c1Conn = await mk({ name: c.uniq("p1"), projectId: p1.id });
    const C1 = c1Conn.id;
    const C2 = (await mk({ name: c.uniq("p2"), projectId: p2.id })).id;
    const prof = async (name, role) => (await c.api.post("/api/profiles", { name: c.uniq(name), role, description: "d", allowDelta: [], skills: null, model: null, icon: null })).json.id;
    const PA = await prof("granting", "worker");
    const PB = await prof("orphan", "worker");
    const PC = await prof("empty", "worker");
    const PN = await prof("nullrole", null);
    const agent = async (project, name, profileId) => {
      const a = await c.agent(project.id, name);
      if (profileId) c.status(`(setup) ${name} is bound to its profile`, await c.api.post(`/api/agents/${a.id}`, { profileId }), 200);
      return a.id;
    };
    const A1 = await agent(p1, "AgentOne", PA);
    const A2 = await agent(p2, "AgentTwo", PA);
    const A3 = await agent(p1, "AgentUnbound", null);
    const A4 = await agent(p1, "AgentEmpty", PC);
    const A5 = await agent(p1, "AgentNullRole", PN);
    const A7 = await agent(p1, "AgentWorkerOwn", PA);
    const profConns = { [PA]: [G, C1, C2, GHOST], [PB]: [G], [PC]: [], [PN]: [G] };
    const profCaps = { [PA]: [{ slug: "cap-x", connectionId: C1 }, { slug: "cap-y" }], [PB]: [], [PC]: [], [PN]: [{ slug: "cap-n" }, { slug: "cap-shared" }] };
    await downgradeAndBoot(c, (db) => {
      for (const id of [PA, PB, PC, PN]) db.prepare("UPDATE profiles SET connections = ?, capabilities = ? WHERE id = ?").run(JSON.stringify(profConns[id]), JSON.stringify(profCaps[id]), id);
      db.prepare("UPDATE agents SET connections = ? WHERE id = ?").run(JSON.stringify([G]), A7);
      db.prepare("DELETE FROM app_meta WHERE key IN (?, ?, ?, ?)").run(MARKER, SUMMARY, EXEMPT, NOTICE);
    });
    const agents = async () => Object.fromEntries((await Promise.all([p1, p2].map(async (p) => (await c.api.get(`/api/projects/${p.id}/agents`)).json))).flat().map((a) => [a.id, a]));
    const reach = (a) => [a.connections, a.capabilities];
    const first = await agents();
    c.eq("a project-one agent on the granting profile holds the global, its own project's and the dangling connection, not project two's", reach(first[A1]), [[G, C1, GHOST], profCaps[PA]]);
    c.eq("a project-two agent keeps the capability by slug with its project-one binding stripped, and loses project one's connection", reach(first[A2]), [[G, C2, GHOST], [{ slug: "cap-x" }, { slug: "cap-y" }]]);
    c.eq("an agent with no profile and an agent on an empty profile hold nothing", [reach(first[A3]), reach(first[A4])], [[[], []], [[], []]]);
    c.eq("an agent that already held a global connection of its own holds it once beside the profile's grants", reach(first[A7]), [[G, C1, GHOST], profCaps[PA]]);
    c.eq("an agent on a null-role profile receives the profile's connection and capabilities", reach(first[A5]), [[G], profCaps[PN]]);

    const readMeta = () => {
      const db = openRead(c.daemon.loomHome);
      try {
        const get = (k) => db.prepare("SELECT value FROM app_meta WHERE key = ?").get(k)?.value ?? null;
        return { marker: get(MARKER), summary: JSON.parse(get(SUMMARY) ?? "null"), exempt: JSON.parse(get(EXEMPT) ?? "null") };
      } finally { db.close(); }
    };
    const meta = readMeta();
    const sPA = meta.summary?.profiles.find((x) => x.profileId === PA);
    const sA2 = sPA?.agents.find((a) => a.agentId === A2);
    c.eq("the marker is stamped and the summary lists the three bound agents of the granting profile", [typeof meta.marker, meta.summary?.v, sPA?.orphaned, sPA?.agents.length], ["string", 1, false, 3]);
    c.eq("the summary records the project-two agent's dropped connection and stripped capability binding", [sA2?.droppedCrossProject, sA2?.strippedCapabilityBindings], [[{ kind: "connection", connectionId: C1 }], [{ slug: "cap-x", connectionId: C1 }]]);
    c.eq("the summary records the dangling connection, the orphan profile and leaves out the empty one", [sPA?.agents.find((a) => a.agentId === A1)?.dangling, meta.summary?.profiles.find((x) => x.profileId === PB)?.orphaned, meta.summary?.profiles.some((x) => x.profileId === PC)], [[GHOST], true, false]);
    c.eq("only the null-role agent is recorded as exempt, with the profile's connection and slugs", [meta.exempt?.agents[A5], Object.keys(meta.exempt?.agents ?? {})], [{ connections: [G], capabilities: ["cap-n", "cap-shared"] }, [A5]]);

    const setupHome = (await c.api.get("/api/setup/home")).json.project;
    const notices = async () => (await c.api.get(`/api/projects/${setupHome.id}/tasks`)).json.filter((t) => t.title === NOTICE_TITLE);
    const filed = await notices();
    const body = filed[0]?.body ?? "";
    c.eq("one notice card is filed on the setup home listing each agent's moved grants by name and the capability slugs", [filed.length, body.includes('Agent "AgentOne"'), body.includes('Agent "AgentTwo"'), body.includes("cap-x"), body.includes("cap-n")], [1, true, true, true, true]);
    c.eq("the notice names a moved connection by its name and reports a stripped capability binding as kept with the connection removed", [body.includes(gConn.name), body.includes(`capability "cap-x" kept, but its binding to connection ${c1Conn.name} was removed`), /dropped capability/.test(body)], [true, true, false]);
    c.eq("the notice says a new agent bound to such a profile no longer inherits and that only the owner can change the roles", [/new agent bound to one of these profiles no longer inherits/i.test(body), body.includes("Agent-facing tools can no longer change these agents' roles; you can, in the agent editor.")], [true, true]);
    c.eq("the notice marker is stamped", typeof readMeta().marker, "string");
    const noticeMarker = () => { const db = openRead(c.daemon.loomHome); try { return db.prepare("SELECT value FROM app_meta WHERE key = ?").get(NOTICE)?.value ?? null; } finally { db.close(); } };
    c.eq("the notice marker key is stamped", typeof noticeMarker(), "string");
    c.status("the owner deletes the notice card", await c.api.del(`/api/tasks/${filed[0].id}`), 200);

    c.status("(setup) an agent's grants are edited after the migration", await c.api.post(`/api/agents/${A1}`, { connections: [G] }), 200);
    const edited = (await agents())[A1];
    await c.daemon.restart();
    const second = await agents();
    c.eq("a second boot does not run the fan-out again, the edit survives and the others are unchanged", [reach(second[A1]), reach(edited), reach(second[A2]), reach(second[A5]), readMeta().marker], [[[G], first[A1].capabilities], [[G], first[A1].capabilities], reach(first[A2]), reach(first[A5]), meta.marker]);
    c.eq("deleting the notice card does not bring it back on the next boot", (await notices()).length, 0);
  }, { own: true }),
];
