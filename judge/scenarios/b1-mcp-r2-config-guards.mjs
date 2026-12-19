// B1 MCP round 2: human-only config keys and credential-grant widening (TS tests project-configure-harness-unset-guard, permission-startup-mode-cycles-config, rotation-guard-additive, agent-grant-restricted-tools-guard).
import { S, own } from "../lib/runner.mjs";
import { lead, setup } from "../lib/surfaces.mjs";

const patchConfig = (c, p, body) => c.api.patch(`/api/projects/${p.id}/config`, body);
const configOf = async (c, p) => (await c.api.get("/api/projects")).json.find((x) => x.id === p.id)?.config;
const snapshot = async (c, p) => JSON.stringify(await configOf(c, p));
const errOf = (d) => (typeof d?.error === "string" ? d.error : "");
const refusedNaming = (d, key) => errOf(d).includes(key);

export default [
  S("mcp-lead-cannot-set-or-clear-the-human-only-harness-default", "the Lead's project_configure refuses to set the top-level harness key and refuses every unset spelling, descendant path and replace that would drop a stored one, leaves a string-prefix sibling alone, and the Setup Assistant's config tools have no unset parameter", ["project_configure", "project_update"], async (c) => {
    const L = await lead(c);
    const S1 = await setup(c);
    const p = await c.project();
    const seed = { harness: { default: "codex", scope: "workers" }, docLint: false };
    const reseed = async () => c.status("the human stores a harness default and a sibling", await patchConfig(c, p, { config: seed, replace: true }), 200);
    await reseed();
    const stored = await snapshot(c, p);
    c.check("the stored harness is readable before any attack", (await configOf(c, p))?.harness?.default === "codex", stored);
    const cfg = (args) => L.call("project_configure", { projectId: p.id, ...args });

    const set = await cfg({ config: { harness: { default: "claude" } } });
    c.check("a write that touches harness at all is refused naming it", refusedNaming(set, "harness") && /human-only/.test(errOf(set)), JSON.stringify(set).slice(0, 300));
    c.check("and the refusal's valid-key list leaves harness out but keeps an ordinary key", Array.isArray(set.validTopLevelKeys) && !set.validTopLevelKeys.includes("harness") && set.validTopLevelKeys.includes("docLint"), JSON.stringify(set.validTopLevelKeys));
    const emptySet = await cfg({ config: { harness: {} } });
    c.check("an empty harness object is refused too", refusedNaming(emptySet, "harness"), JSON.stringify(emptySet).slice(0, 300));

    const unsetExact = await cfg({ config: {}, unset: ["harness"] });
    c.check("unset of the top-level harness is refused naming it", refusedNaming(unsetExact, "harness") && /cleared/.test(errOf(unsetExact)), JSON.stringify(unsetExact).slice(0, 300));
    c.eq("and the stored config is unchanged", await snapshot(c, p), stored);
    const replaceDrop = await cfg({ config: { docLint: true }, replace: true });
    c.check("a replace that would drop the stored harness is refused naming it", refusedNaming(replaceDrop, "harness") && /replace/.test(errOf(replaceDrop)), JSON.stringify(replaceDrop).slice(0, 300));
    c.eq("and the stored config is unchanged", await snapshot(c, p), stored);

    for (const shape of ["harness.", ".harness", "harness..", "..harness"]) {
      const r = await cfg({ config: {}, unset: [shape] });
      c.check(`unset spelled ${JSON.stringify(shape)} normalises to harness and is refused`, refusedNaming(r, "harness"), JSON.stringify(r).slice(0, 300));
    }
    for (const shape of [" harness", "harness "]) {
      const r = await cfg({ config: {}, unset: [shape] });
      c.check(`unset spelled ${JSON.stringify(shape)} is a different path, so a harmless no-op`, !errOf(r) && r.ok === true, JSON.stringify(r).slice(0, 300));
    }
    c.eq("none of the spellings changed the stored config", await snapshot(c, p), stored);

    for (const sub of ["harness.default", "harness.scope"]) {
      const r = await cfg({ config: {}, unset: [sub] });
      c.check(`unset of the descendant ${sub} is refused naming harness`, refusedNaming(r, "harness"), JSON.stringify(r).slice(0, 300));
    }
    c.eq("and the stored config is unchanged", await snapshot(c, p), stored);
    const sibling = await cfg({ config: {}, unset: ["harnessX"] });
    c.check("control: a sibling that only shares the string prefix harnessX is not refused", !errOf(sibling) && sibling.ok === true, JSON.stringify(sibling).slice(0, 300));
    c.eq("and it changed nothing (an unknown key is a no-op)", await snapshot(c, p), stored);

    const unsetOther = await cfg({ config: {}, unset: ["docLint"] });
    c.check("control: unsetting an unrelated key works", !errOf(unsetOther) && (await configOf(c, p)).docLint === undefined, JSON.stringify(unsetOther).slice(0, 300));
    c.eq("and the stored harness survives it", (await configOf(c, p)).harness, { default: "codex", scope: "workers" });

    const q = await c.project();
    const free = await L.call("project_configure", { projectId: q.id, config: { docLint: true }, replace: true });
    c.check("control: a replace is allowed when no harness is stored", !errOf(free) && free.ok === true, JSON.stringify(free).slice(0, 300));

    const beforeSetup = await snapshot(c, p);
    for (const tool of ["project_configure", "project_update"]) {
      const r = await S1.raw(tool, { projectId: p.id, config: {}, unset: ["harness"] });
      c.check(`the Setup Assistant's ${tool} rejects an unset argument at the schema`, r.isError === true && JSON.stringify(r.data).includes("Unrecognized param(s): unset"), JSON.stringify(r.data).slice(0, 300));
    }
    c.eq("and the stored config is still unchanged after them", await snapshot(c, p), beforeSetup);
    c.check("the human route may still set and clear it", (await patchConfig(c, p, { config: {}, unset: ["harness"] })).status === 200 && (await configOf(c, p)).harness === undefined);
  }),

  S("mcp-startup-mode-cycles-is-human-only-and-bounded", "permission.startupModeCycles is bounded 0..20 on the human route and refused on every agent route (a manager's project_update, the Setup Assistant's configure and update, the Lead's set), and the Lead may not unset it by key, by prefix or by replace", ["project_configure", "project_update"], async (c) => {
    const L = await lead(c);
    const S1 = await setup(c);
    const mgr = await c.manager();
    const p = mgr.p;
    const cycles = async () => (await configOf(c, p))?.permission?.startupModeCycles;
    for (const bad of [-1, 21, 1.5]) {
      const r = await patchConfig(c, p, { config: { permission: { startupModeCycles: bad } } });
      c.check(`the human route refuses startupModeCycles ${bad}`, r.status === 400, `${r.status} ${String(r.text).slice(0, 200)}`);
    }
    c.eq("and none was stored", await cycles(), undefined);
    for (const good of [0, 20, 3]) {
      c.status(`the human route accepts startupModeCycles ${good}`, await patchConfig(c, p, { config: { permission: { startupModeCycles: good } } }), 200);
      c.eq(`and reads it back as ${good}`, await cycles(), good);
    }
    c.status("the human route clears it", await patchConfig(c, p, { config: {}, unset: ["permission.startupModeCycles"] }), 200);
    c.eq("and it is gone", await cycles(), undefined);

    const upd = await mgr.orch.call("project_update", { projectId: p.id, config: { permission: { startupModeCycles: 1 } } });
    c.check("a manager's project_update with it is refused naming it", refusedNaming(upd.data, "startupModeCycles"), JSON.stringify(upd.data).slice(0, 300));
    c.eq("and nothing was stored", await cycles(), undefined);
    const allowed = await mgr.orch.call("project_update", { projectId: p.id, config: { permission: { allow: ["Bash(ls:*)"] } } });
    c.check("control: the same manager's permission.allow write is accepted", !errOf(allowed.data) && (await configOf(c, p)).permission?.allow?.includes("Bash(ls:*)"), JSON.stringify(allowed.data).slice(0, 300));

    const cfgS = await S1.call("project_configure", { projectId: p.id, config: { permission: { startupModeCycles: 1 } } });
    c.check("the Setup Assistant's project_configure refuses it naming it", refusedNaming(cfgS, "startupModeCycles"), JSON.stringify(cfgS).slice(0, 300));
    const updS = await S1.call("project_update", { projectId: p.id, config: { permission: { startupModeCycles: 1 } } });
    c.check("so does its project_update", refusedNaming(updS, "startupModeCycles"), JSON.stringify(updS).slice(0, 300));
    c.eq("and still nothing was stored", await cycles(), undefined);

    const gated = await c.project();
    const ctl = await L.call("project_configure", { projectId: gated.id, config: { orchestration: { gateCommand: "echo ok" } } });
    c.check("control: the Lead's elevated project_configure accepts an ordinary human-grade key", !errOf(ctl) && ctl.ok === true, JSON.stringify(ctl).slice(0, 300));
    const setL = await L.call("project_configure", { projectId: p.id, config: { permission: { startupModeCycles: 1 } } });
    c.check("but refuses setting startupModeCycles naming it", refusedNaming(setL, "startupModeCycles"), JSON.stringify(setL).slice(0, 300));
    c.eq("and nothing was stored", await cycles(), undefined);
    const allowL = await L.call("project_configure", { projectId: p.id, config: { permission: { allow: ["Bash(pwd:*)"] } } });
    c.check("control: the Lead's project_configure still accepts a permission.allow write", !errOf(allowL) && allowL.ok === true && (await configOf(c, p)).permission?.allow?.includes("Bash(pwd:*)"), JSON.stringify(allowL).slice(0, 300));
    const noPermission = await mgr.orch.call("project_update", { projectId: p.id, config: { docLint: false } });
    c.check("control: a manager's patch with no permission field at all still parses", !errOf(noPermission.data) && (await configOf(c, p)).docLint === false, JSON.stringify(noPermission.data).slice(0, 300));
    c.status("and so does the human route's", await patchConfig(c, p, { config: { docLint: true } }), 200);

    c.status("the human stores 3 next to a sibling and an unrelated key", await patchConfig(c, p, { config: { permission: { startupModeCycles: 3, allow: ["Bash(ls:*)"] }, docLint: false } }), 200);
    const stored = await snapshot(c, p);
    const unsetExact = await L.call("project_configure", { projectId: p.id, config: {}, unset: ["permission.startupModeCycles"] });
    c.check("the Lead may not unset it", refusedNaming(unsetExact, "startupModeCycles") && /cleared/.test(errOf(unsetExact)), JSON.stringify(unsetExact).slice(0, 300));
    const unsetPrefix = await L.call("project_configure", { projectId: p.id, config: {}, unset: ["permission"] });
    c.check("nor the permission prefix that holds it", refusedNaming(unsetPrefix, "startupModeCycles"), JSON.stringify(unsetPrefix).slice(0, 300));
    const drop = await L.call("project_configure", { projectId: p.id, config: { docLint: false }, replace: true });
    c.check("nor a replace that omits it", refusedNaming(drop, "startupModeCycles") && /replace/.test(errOf(drop)), JSON.stringify(drop).slice(0, 300));
    c.eq("none of the refused writes changed the stored config", await snapshot(c, p), stored);
    const other = await L.call("project_configure", { projectId: p.id, config: {}, unset: ["docLint"] });
    c.check("control: an unrelated unset works and the cycles survive", !errOf(other) && (await cycles()) === 3 && (await configOf(c, p)).docLint === undefined, JSON.stringify(other).slice(0, 300));
    const sib = await L.call("project_configure", { projectId: p.id, config: {}, unset: ["permission.allow"] });
    c.check("control: a sibling nested unset works and the cycles survive", !errOf(sib) && (await cycles()) === 3 && (await configOf(c, p)).permission.allow === undefined, JSON.stringify(sib).slice(0, 300));
    c.status("the human removes it for the replace control", await patchConfig(c, p, { config: {}, unset: ["permission.startupModeCycles"] }), 200);
    const free = await L.call("project_configure", { projectId: p.id, config: { docLint: true }, replace: true });
    c.check("control: a replace is allowed once none is stored", !errOf(free) && free.ok === true, JSON.stringify(free).slice(0, 300));
  }),

  S("mcp-agent-config-writes-are-additive-for-rotation-markers", "a manager's and the Setup Assistant's config writes can add rotation markers and raise the live-commitments floor but cannot drop a marker, lower the floor, or clear or repoint the heading, and the stored array stays clamped at 200, while the human route may replace and clear them", ["project_update"], async (c) => {
    const mgr = await c.manager();
    const p = mgr.p;
    const orchOf = async () => (await configOf(c, p))?.orchestration;
    const tokens = async () => (await orchOf())?.rotationMarkers?.map((m) => m.token).sort();
    const upd = (orchestration) => mgr.orch.call("project_update", { projectId: p.id, config: { orchestration } }).then((r) => r.data);
    c.status("the human stores two markers, a heading and a floor", await patchConfig(c, p, { config: { orchestration: { rotationMarkers: [{ token: "A", note: "keep" }, { token: "B" }], rotationLiveCommitmentsHeading: "LIVE COMMITMENTS", rotationLiveCommitmentsFloor: 5 } } }), 200);
    c.eq("and they read back", await tokens(), ["A", "B"]);

    const drop = await upd({ rotationMarkers: [{ token: "B" }, { token: "C" }] });
    c.check("the manager's patch is accepted", !errOf(drop), JSON.stringify(drop).slice(0, 300));
    c.eq("the dropped marker A survives and the new one C is appended (a union of three)", await tokens(), ["A", "B", "C"]);
    c.eq("the survivor's own note is unchanged", (await orchOf()).rotationMarkers.find((m) => m.token === "A")?.note, "keep");
    c.eq("the floor is untouched by a markers-only patch", (await orchOf()).rotationLiveCommitmentsFloor, 5);

    const accepted = async (what, patch) => c.check(`${what}: the patch is accepted and the guard only keeps the stored value`, !errOf(await upd(patch)));
    await accepted("a lower floor", { rotationLiveCommitmentsFloor: 2 });
    c.eq("a lower floor stays at 5", (await orchOf()).rotationLiveCommitmentsFloor, 5);
    await accepted("a higher floor", { rotationLiveCommitmentsFloor: 10 });
    c.eq("a higher floor is honoured", (await orchOf()).rotationLiveCommitmentsFloor, 10);

    await accepted("clearing the heading", { rotationLiveCommitmentsHeading: "" });
    c.eq("clearing the heading is blocked", (await orchOf()).rotationLiveCommitmentsHeading, "LIVE COMMITMENTS");
    await accepted("repointing the heading", { rotationLiveCommitmentsHeading: "Unrelated Notes" });
    c.eq("repointing the heading is blocked", (await orchOf()).rotationLiveCommitmentsHeading, "LIVE COMMITMENTS");
    await accepted("resubmitting the heading", { rotationLiveCommitmentsHeading: "LIVE COMMITMENTS" });
    c.eq("resubmitting the same heading changes nothing", (await orchOf()).rotationLiveCommitmentsHeading, "LIVE COMMITMENTS");
    const unrelated = await mgr.orch.call("project_update", { projectId: p.id, config: { docLint: false } });
    c.check("a patch that never touches orchestration leaves the markers alone", !errOf(unrelated.data) && JSON.stringify(await tokens()) === JSON.stringify(["A", "B", "C"]), JSON.stringify(unrelated.data).slice(0, 300));

    const fresh = await c.manager();
    const q = fresh.p;
    const firstWrite = await fresh.orch.call("project_update", { projectId: q.id, config: { orchestration: { rotationMarkers: [{ token: "X" }], rotationLiveCommitmentsHeading: "FIRST HEADING" } } });
    c.check("a first write with nothing stored lands whole, including a previously empty heading", !errOf(firstWrite.data) && JSON.stringify((await configOf(c, q)).orchestration.rotationMarkers) === JSON.stringify([{ token: "X" }]) && (await configOf(c, q)).orchestration.rotationLiveCommitmentsHeading === "FIRST HEADING", JSON.stringify(firstWrite.data).slice(0, 300));

    const big = await c.manager();
    const r = big.p;
    c.status("the human stores 199 markers", await patchConfig(c, r, { config: { orchestration: { rotationMarkers: Array.from({ length: 199 }, (_, i) => ({ token: `existing-${i}` })) } } }), 200);
    const over = await big.orch.call("project_update", { projectId: r.id, config: { orchestration: { rotationMarkers: [{ token: "new-a" }, { token: "new-b" }] } } });
    const stored199 = (await configOf(c, r)).orchestration.rotationMarkers;
    c.check("a patch whose union would pass 200 is clamped to 200 with every existing marker still present", !errOf(over.data) && stored199.length === 200 && Array.from({ length: 199 }, (_, i) => `existing-${i}`).every((t) => stored199.some((m) => m.token === t)), JSON.stringify(over.data).slice(0, 300));
    let grown = 0;
    for (let batch = 0; batch < 3; batch++) {
      await big.orch.call("project_update", { projectId: r.id, config: { orchestration: { rotationMarkers: Array.from({ length: 200 }, (_, i) => ({ token: `batch${batch}-${i}` })) } } });
      grown = (await configOf(c, r)).orchestration.rotationMarkers.length;
    }
    c.eq("three further full-size patches do not grow the array past 200", grown, 200);

    const S1 = await setup(c);
    const L = await lead(c);
    for (const tool of ["project_configure", "project_update"]) {
      const sp = await c.project();
      c.status(`the human stores markers A and B and a floor of 5 for the Setup Assistant's ${tool}`, await patchConfig(c, sp, { config: { orchestration: { rotationMarkers: [{ token: "A" }, { token: "B" }], rotationLiveCommitmentsFloor: 5 } } }), 200);
      const r1 = await S1.call(tool, { projectId: sp.id, config: { orchestration: { rotationMarkers: [{ token: "B" }, { token: "C" }], rotationLiveCommitmentsFloor: 2 } } });
      c.check(`the Setup Assistant's ${tool} accepts the patch`, !errOf(r1), JSON.stringify(r1).slice(0, 300));
      const after = (await configOf(c, sp)).orchestration;
      c.eq(`but its ${tool} cannot drop A (a union of A, B, C)`, after.rotationMarkers.map((m) => m.token).sort(), ["A", "B", "C"]);
      c.eq(`nor lower the floor under ${tool}`, after.rotationLiveCommitmentsFloor, 5);
    }
    const lp = await c.project();
    c.status("the human stores markers A and B and a floor of 5 for the Lead", await patchConfig(c, lp, { config: { orchestration: { rotationMarkers: [{ token: "A" }, { token: "B" }], rotationLiveCommitmentsFloor: 5 } } }), 200);
    const lr = await L.call("project_configure", { projectId: lp.id, config: { orchestration: { rotationMarkers: [{ token: "Z" }], rotationLiveCommitmentsFloor: 1 } } });
    c.check("the Lead's human-equivalent project_configure accepts it", !errOf(lr) && lr.ok === true, JSON.stringify(lr).slice(0, 300));
    const lAfter = (await configOf(c, lp)).orchestration;
    c.eq("and it may replace the array, dropping A and B", lAfter.rotationMarkers.map((m) => m.token), ["Z"]);
    c.eq("and lower the floor", lAfter.rotationLiveCommitmentsFloor, 1);

    c.status("the human route replaces the array, dropping A and B",await patchConfig(c, p, { config: { orchestration: { rotationMarkers: [{ token: "Z" }] } } }), 200);
    c.eq("and the markers are exactly the human's array", await tokens(), ["Z"]);
    c.status("the human route lowers the floor", await patchConfig(c, p, { config: { orchestration: { rotationLiveCommitmentsFloor: 1 } } }), 200);
    c.eq("and it is 1", (await orchOf()).rotationLiveCommitmentsFloor, 1);
    c.status("the human route clears the heading", await patchConfig(c, p, { config: { orchestration: { rotationLiveCommitmentsHeading: "" } } }), 200);
    c.eq("and it is empty", (await orchOf()).rotationLiveCommitmentsHeading, "");
  }),

  own("mcp-operators-cannot-widen-a-grant-carrying-agent-by-dropping-restricted-tools", "the Lead, the Setup Assistant and a manager each refuse to relax restrictedTools, rebind, clear or delete the profile of an agent that carries its own connection grant, with the end state unchanged, while grant-free agents, narrowing and unrelated patches still work and the human routes are exempt", ["profile_update", "agent_update", "profile_assign", "profile_delete", "agent_assign_profile"], async (c) => {
    const L = await lead(c);
    const S1 = await setup(c);
    const mgr = await c.manager();
    const p = mgr.p;
    const profiles = async () => (await c.api.get("/api/profiles")).json;
    const profileOf = async (id) => (await profiles()).find((x) => x.id === id);
    const agentOf = async (id) => (await c.api.get(`/api/projects/${p.id}/agents`)).json.find((a) => a.id === id);
    const newProfile = async (body) => (await c.api.post("/api/profiles", { name: c.uniq("rig"), description: "", ...body })).json;
    const conn = async () => (await c.api.post("/api/connections", { name: c.uniq("conn"), host: "api.example.com", secret: "s", authScheme: "bearer" })).json.id;
    const open = await newProfile({ restrictedTools: false });
    c.check("the unrestricted profile exists", !!open?.id && open.restrictedTools === false, JSON.stringify(open));
    const fixture = async ({ role = null, grant = true } = {}) => {
      const profile = await newProfile({ restrictedTools: true, ...(role ? { role } : {}) });
      const agent = await c.agent(p.id);
      c.status("the human binds the profile", await c.api.post(`/api/agents/${agent.id}`, { profileId: profile.id }), 200);
      let connectionId = null;
      if (grant) {
        connectionId = await conn();
        c.status("and grants a connection", await c.api.post(`/api/agents/${agent.id}/connections`, { connectionId }), 200);
      }
      return { profile, agent, connectionId };
    };
    const holds = async (f) => (await agentOf(f.agent.id))?.profileId === f.profile.id && (await agentOf(f.agent.id))?.connections?.includes(f.connectionId) && (await profileOf(f.profile.id))?.restrictedTools === true;
    const base = await fixture();
    c.check("fixture: the bound agent holds its grant under a restricted profile", await holds(base), JSON.stringify(await agentOf(base.agent.id)));

    for (const [label, op] of [["Setup Assistant", S1], ["Lead", L]]) {
      const a = await fixture();
      const upd = await op.call("profile_update", { profileId: a.profile.id, patch: { restrictedTools: false } });
      c.check(`${label} profile_update refuses relaxing restrictedTools under a grant-carrying agent, naming the grant and the human route`, /connections/i.test(errOf(upd)) && /restrictedTools/.test(errOf(upd)) && /Profiles UI/.test(errOf(upd)), JSON.stringify(upd).slice(0, 300));
      c.check(`${label}: and the end state is unchanged`, await holds(a), JSON.stringify(await profileOf(a.profile.id)));
      const free = await fixture({ grant: false });
      const updFree = await op.call("profile_update", { profileId: free.profile.id, patch: { restrictedTools: false } });
      c.check(`${label} control: the same relax is allowed when no bound agent carries a grant`, !errOf(updFree) && (await profileOf(free.profile.id))?.restrictedTools === false, JSON.stringify(updFree).slice(0, 300));
      const unrelated = await op.call("profile_update", { profileId: a.profile.id, patch: { description: "renamed" } });
      c.check(`${label} control: an unrelated patch on the grant-carrying agent's profile lands`, !errOf(unrelated) && (await profileOf(a.profile.id))?.description === "renamed", JSON.stringify(unrelated).slice(0, 300));
      const narrow = await newProfile({ restrictedTools: false });
      const nAgent = await c.agent(p.id);
      c.status(`${label} control fixture: the human binds the unrestricted profile`, await c.api.post(`/api/agents/${nAgent.id}`, { profileId: narrow.id }), 200);
      c.status(`${label} control fixture: and grants a connection`, await c.api.post(`/api/agents/${nAgent.id}/connections`, { connectionId: await conn() }), 200);
      const narrowRes = await op.call("profile_update", { profileId: narrow.id, patch: { restrictedTools: true } });
      c.check(`${label} control: narrowing false to true under a grant-carrying agent lands`, !errOf(narrowRes) && (await profileOf(narrow.id))?.restrictedTools === true, JSON.stringify(narrowRes).slice(0, 300));
      const roled = await fixture({ role: "worker" });
      const roledRes = await op.call("profile_update", { profileId: roled.profile.id, patch: { restrictedTools: false } });
      c.check(`${label}: a role-bearing restricted profile is guarded on this axis too`, /restrictedTools/.test(errOf(roledRes)) && (await profileOf(roled.profile.id))?.restrictedTools === true && (await profileOf(roled.profile.id))?.role === "worker", JSON.stringify(roledRes).slice(0, 300));

      const b = await fixture();
      const reb = await op.call("agent_update", { agentId: b.agent.id, profileId: open.id });
      c.check(`${label} agent_update refuses a rebind onto an unrestricted profile for a grant-carrying agent`, /restrictedTools/.test(errOf(reb)), JSON.stringify(reb).slice(0, 300));
      c.check(`${label}: and the binding and grant are unchanged`, await holds(b), JSON.stringify(await agentOf(b.agent.id)));
      const cl = await fixture();
      const clr = await op.call("agent_update", { agentId: cl.agent.id, profileId: null });
      c.check(`${label} agent_update refuses clearing the profile of a grant-carrying agent`, /restrictedTools/.test(errOf(clr)), JSON.stringify(clr).slice(0, 300));
      c.check(`${label}: and the binding and grant are unchanged after the clear`, await holds(cl), JSON.stringify(await agentOf(cl.agent.id)));
      const d = await fixture();
      const asg = await op.call("profile_assign", { agentId: d.agent.id, profileId: open.id });
      c.check(`${label} profile_assign refuses an unrestricted profile for a grant-carrying agent`, /restrictedTools/.test(errOf(asg)), JSON.stringify(asg).slice(0, 300));
      c.check(`${label}: and the end state is unchanged`, await holds(d), JSON.stringify(await agentOf(d.agent.id)));
      const e = await fixture({ grant: false });
      const asgFree = await op.call("profile_assign", { agentId: e.agent.id, profileId: open.id });
      c.check(`${label} control: a grant-free agent can be rebound onto an unrestricted profile`, !errOf(asgFree) && (await agentOf(e.agent.id))?.profileId === open.id, JSON.stringify(asgFree).slice(0, 300));
      const f = await fixture({ grant: false });
      const clrFree = await op.call("agent_update", { agentId: f.agent.id, profileId: null });
      c.check(`${label} control: a grant-free agent can clear its profile`, !errOf(clrFree) && (await agentOf(f.agent.id))?.profileId === null, JSON.stringify(clrFree).slice(0, 300));
    }

    const g = await fixture();
    const del = await L.call("profile_delete", { profileId: g.profile.id });
    c.check("the Lead's profile_delete refuses a restricted profile whose bound agent carries a grant", /restrictedTools/.test(errOf(del)) && /connections/i.test(errOf(del)), JSON.stringify(del).slice(0, 300));
    c.check("and the profile survives with the agent still restricted and granted", await holds(g), JSON.stringify(await profileOf(g.profile.id)));
    const gFree = await fixture({ grant: false });
    const delFree = await L.call("profile_delete", { profileId: gFree.profile.id });
    c.check("control: a grant-free bound agent does not block the delete", delFree.deleted === true && !(await profileOf(gFree.profile.id)), JSON.stringify(delFree).slice(0, 300));
    const gOpen = await newProfile({ restrictedTools: false });
    const gOpenAgent = await c.agent(p.id);
    c.status("the human binds the unrestricted profile for the delete control", await c.api.post(`/api/agents/${gOpenAgent.id}`, { profileId: gOpen.id }), 200);
    c.status("and grants a connection to that agent", await c.api.post(`/api/agents/${gOpenAgent.id}/connections`, { connectionId: await conn() }), 200);
    const delOpen = await L.call("profile_delete", { profileId: gOpen.id });
    c.check("control: an unrestricted role-less profile under a grant-carrying agent still deletes (nothing widens)", delOpen.deleted === true, JSON.stringify(delOpen).slice(0, 300));
    const gRole = await fixture({ role: "worker" });
    const delRole = await L.call("profile_delete", { profileId: gRole.profile.id });
    c.check("a role-bearing profile under a grant-carrying agent is still refused on the role axis", /connections/i.test(errOf(delRole)) && !!(await profileOf(gRole.profile.id)), JSON.stringify(delRole).slice(0, 300));

    const h = await fixture();
    const mDel = await mgr.orch.call("profile_delete", { profileId: h.profile.id });
    c.check("a manager's profile_delete refuses the same shape", /restrictedTools/.test(errOf(mDel.data)), JSON.stringify(mDel.data).slice(0, 300));
    c.check("and the end state is unchanged", await holds(h), JSON.stringify(await profileOf(h.profile.id)));
    const hFree = await fixture({ grant: false });
    const mDelFree = await mgr.orch.call("profile_delete", { profileId: hFree.profile.id });
    c.check("control: a grant-free bound agent lets the manager delete", mDelFree.data?.deleted === true && !(await profileOf(hFree.profile.id)), JSON.stringify(mDelFree.data).slice(0, 300));
    const i = await fixture();
    const mAsg = await mgr.orch.call("agent_assign_profile", { agentId: i.agent.id, profileId: open.id });
    c.check("a manager's agent_assign_profile still refuses a restrictedTools removal", /restrictedTools/.test(errOf(mAsg.data)) && (await holds(i)), JSON.stringify(mAsg.data).slice(0, 300));

    const iFree = await fixture({ grant: false });
    const mAsgFree = await mgr.orch.call("agent_assign_profile", { agentId: iFree.agent.id, profileId: open.id });
    c.check("and refuses it for a grant-free restricted agent too (the restriction axis stands alone)", /restrictedTools/.test(errOf(mAsgFree.data)) && (await agentOf(iFree.agent.id))?.profileId === iFree.profile.id, JSON.stringify(mAsgFree.data).slice(0, 300));

    const capOnly = await fixture({ grant: false });
    const capSlug = c.uniq("jcap").toLowerCase();
    c.status("a human creates an owner capability", await c.api.post("/api/capabilities", { slug: capSlug, name: "Judge cap", description: "d", transport: "stdio", kind: "bundled", provision: { command: "node", args: ["x.js"] }, toolAllowlist: ["t"] }), 201);
    c.status("the human grants it to an agent that holds no connection", await c.api.post(`/api/agents/${capOnly.agent.id}`, { capabilities: [{ slug: capSlug }] }), 200);
    const capUpd = await L.call("profile_update", { profileId: capOnly.profile.id, patch: { restrictedTools: false } });
    c.check("capabilities-only agent: the Lead's profile_update refuses relaxing restrictedTools, naming the capabilities", /capabilities/i.test(errOf(capUpd)) && (await profileOf(capOnly.profile.id))?.restrictedTools === true, JSON.stringify(capUpd).slice(0, 300));

    const roleTarget = await newProfile({ restrictedTools: true, role: "worker" });
    const iRole = await fixture();
    const mAsgRole = await mgr.orch.call("agent_assign_profile", { agentId: iRole.agent.id, profileId: roleTarget.id });
    c.check("a manager's agent_assign_profile refuses a rebind of a granted agent from no role to a restricted worker-role profile, naming the grant and the role change", /grant/.test(errOf(mAsgRole.data)) && /role/.test(errOf(mAsgRole.data)), JSON.stringify(mAsgRole.data).slice(0, 400));
    c.check("and the binding, the grant and the restriction are unchanged", await holds(iRole), JSON.stringify(await agentOf(iRole.agent.id)));

    const rd = await fixture();
    const humanDel = await c.api.del(`/api/profiles/${rd.profile.id}`);
    c.check("the human DELETE on a grant-carrying restricted profile succeeds", humanDel.status === 200 && !(await profileOf(rd.profile.id)), `${humanDel.status} ${String(humanDel.text).slice(0, 200)}`);
    c.check("and the agent keeps its grant", (await agentOf(rd.agent.id))?.connections?.includes(rd.connectionId), JSON.stringify(await agentOf(rd.agent.id)));
    const dangling = await L.call("agent_update", { agentId: rd.agent.id, profileId: open.id });
    c.check("after that delete the agent's binding is dangling, and a rebind onto an unrestricted profile is not refused on the restrictedTools axis", !errOf(dangling) && (await agentOf(rd.agent.id))?.profileId === open.id, `${JSON.stringify(dangling).slice(0, 200)} ${JSON.stringify(await agentOf(rd.agent.id)).slice(0, 200)}`);
    const rb = await fixture();
    const humanRebind = await c.api.post(`/api/agents/${rb.agent.id}`, { profileId: null });
    c.check("the human rebind to no profile on a grant-carrying agent succeeds", humanRebind.status === 200 && (await agentOf(rb.agent.id))?.profileId === null, `${humanRebind.status} ${String(humanRebind.text).slice(0, 200)}`);
  }),
];
