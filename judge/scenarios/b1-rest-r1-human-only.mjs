// B1 REST round 1: human-only project switches over REST and the agent surfaces that must refuse them (TS tests no-gate-by-design-rest, merge-gate-interval-config).
import { own } from "../lib/runner.mjs";
import { lead, setup } from "../lib/surfaces.mjs";

const errOf = (d) => (typeof d?.error === "string" ? d.error : "");
const orchOf = async (c, p) => (await c.api.get("/api/projects")).json.find((x) => x.id === p.id).config.orchestration;
const cfgOf = async (c, p) => (await c.api.get("/api/projects")).json.find((x) => x.id === p.id).config;
const patchCfg =(c, p, body) => c.api.patch(`/api/projects/${p.id}/config`, body);
const status = async (c, p) => (await c.api.get(`/api/projects/${p.id}/merge-gate/status`)).json;
const lastRing = (s) => s.recent.at(-1) ?? null;
const smuggled = (r) => r.isError === true && JSON.stringify(r.data).includes("noGateByDesign");

export default [
  own("rest-no-gate-by-design-is-human-only", "noGateByDesign round-trips on project create, PATCH and setup project-init, a non-boolean PATCH is a 400 that changes nothing, an unrelated PATCH leaves it, and neither operator surface's project_create, project_init or project_update accepts it (nothing created or renamed) or lists it in its schema, nor does a profile", ["POST /api/projects", "PATCH /api/projects/:id", "POST /api/setup/project-init", "POST /api/profiles"], async (c) => {
    const read = async (p) => (await c.api.get("/api/projects")).json.find((x) => x.id === p.id).noGateByDesign;
    const made = await c.api.post("/api/projects", { name: c.uniq("ngbd"), repoPath: c.makeRepo(), noGateByDesign: true });
    c.status("create with noGateByDesign:true", made, 201);
    c.eq("the response carries it and a read agrees", [made.json.noGateByDesign, await read(made.json)], [true, true]);
    const plain = (await c.api.post("/api/projects", { name: c.uniq("ngbd2"), repoPath: c.makeRepo() })).json;
    c.eq("omitted at create it defaults to false", plain.noGateByDesign, false);
    const on = await c.api.patch(`/api/projects/${plain.id}`, { noGateByDesign: true });
    c.eq("a PATCH sets it and round-trips", [on.status, on.json?.noGateByDesign, await read(plain)], [200, true, true]);
    const bad = await c.api.patch(`/api/projects/${plain.id}`, { noGateByDesign: "yes" });
    c.eq("a non-boolean PATCH is refused with its message", [bad.status, bad.json], [400, { error: "noGateByDesign must be a boolean" }]);
    c.eq("and left it unchanged", await read(plain), true);
    const newName = c.uniq("ngbd-renamed");
    const rename = await c.api.patch(`/api/projects/${plain.id}`, { name: newName });
    c.eq("an unrelated PATCH leaves it set", [rename.status, await read(plain)], [200, true]);
    c.eq("and the name did update", (await c.api.get("/api/projects")).json.find((x) => x.id === plain.id).name, newName);
    const off = await c.api.patch(`/api/projects/${plain.id}`, { noGateByDesign: false });
    c.eq("PATCH false clears it", [off.status, await read(plain)], [200, false]);
    const init = await c.api.post("/api/setup/project-init", { name: c.uniq("ngbd-init"), kind: "vault", noGateByDesign: true });
    c.eq("setup project-init round-trips it", [init.status, init.json?.noGateByDesign, await read(init.json)], [201, true, true]);

    const profile = await c.api.post("/api/profiles", { name: c.uniq("rig"), noGateByDesign: true });
    c.eq("a profile naming noGateByDesign is refused", [profile.status, /noGateByDesign/.test(errOf(profile.json))], [400, true]);
    c.status("the same profile without it is accepted (the control)", await c.api.post("/api/profiles", { name: c.uniq("rig") }), 201);

    const surfaces = [["the Platform Lead", await lead(c)], ["the Setup Assistant", await setup(c)]];
    const target = (await c.api.post("/api/projects", { name: c.uniq("ngbd-target"), repoPath: c.makeRepo() })).json;
    for (const [who, op] of surfaces) {
      const tools = await op.mcp.listTools();
      for (const tool of ["project_create", "project_init", "project_update"]) {
        const props = tools.find((t) => t.name === tool)?.inputSchema?.properties;
        c.check(`${who}: ${tool} is listed and its schema has no noGateByDesign`, !!props && !("noGateByDesign" in props), JSON.stringify(props ? Object.keys(props) : null));
      }
      const count = async () => (await c.api.get("/api/projects")).json.length;
      const before = await count();
      const create = await op.raw("project_create", { name: c.uniq("smuggled"), repoPath: c.makeRepo(), noGateByDesign: true });
      c.check(`${who}: project_create with noGateByDesign is refused naming it`, smuggled(create), JSON.stringify(create.data).slice(0, 200));
      const init2 = await op.raw("project_init", { name: c.uniq("smuggled"), kind: "vault", noGateByDesign: true });
      c.check(`${who}: project_init with noGateByDesign is refused naming it`, smuggled(init2), JSON.stringify(init2.data).slice(0, 200));
      c.eq(`${who}: no project was created by the refused calls`, await count(), before);
      const nameBefore = (await c.api.get("/api/projects")).json.find((x) => x.id === target.id).name;
      const upd = await op.raw("project_update", { projectId: target.id, name: c.uniq("smuggled-name"), noGateByDesign: true });
      c.check(`${who}: project_update with noGateByDesign is refused naming it`, smuggled(upd), JSON.stringify(upd.data).slice(0, 200));
      const after = (await c.api.get("/api/projects")).json.find((x) => x.id === target.id);
      c.eq(`${who}: the whole call was refused, neither the flag nor the rename landed`, [after.noGateByDesign, after.name], [false, nameBefore]);
    }
  }),

  own("rest-merge-gate-interval-is-human-only-bounded-and-clears-a-gate-owed-on-a-cadence-change", "mergeGateInterval accepts 1..1000 integers over the human PATCH and refuses 0, 1001, 1.5, a string and null without changing the stored value, neither operator surface may set it or clear it by unset, prefix or replace, the status reports the resulting cadence, and a human cadence change (but not a no-op or an interval edit while the gate is on) clears a gate-next owed", ["PATCH /api/projects/:id/config", "GET /api/projects/:id/merge-gate/status", "POST /api/projects/:id/merge-gate/gate-next"], async (c) => {
    const L = await lead(c);
    const S = await setup(c);
    const p = await c.project();
    for (const v of [1, 5, 1000]) {
      c.status(`interval ${v} is accepted`, await patchCfg(c, p, { config: { orchestration: { mergeGateInterval: v } } }), 200);
      c.eq(`interval ${v} reads back`, (await orchOf(c, p)).mergeGateInterval, v);
    }
    c.status("settle on 5", await patchCfg(c, p, { config: { orchestration: { mergeGateInterval: 5 } } }), 200);
    for (const [label, v] of [["0", 0], ["1001", 1001], ["1.5", 1.5], ['"5"', "5"], ["null", null]]) {
      c.status(`interval ${label} is refused`, await patchCfg(c, p, { config: { orchestration: { mergeGateInterval: v } } }), 400);
      c.eq(`interval ${label}: the stored value is still 5`, (await orchOf(c, p)).mergeGateInterval, 5);
    }

    const stored = JSON.stringify(await cfgOf(c, p));
    const leadSet = await L.call("project_configure", { projectId: p.id, config: { orchestration: { mergeGateInterval: 9 } } });
    c.check("the Lead refuses to set it, naming the key", /mergeGateInterval/.test(errOf(leadSet)), JSON.stringify(leadSet).slice(0, 300));
    const setupSet = await S.call("project_configure", { projectId: p.id, config: { orchestration: { mergeGateInterval: 9 } } });
    c.check("the Setup Assistant refuses it too", /mergeGateInterval/.test(errOf(setupSet)), JSON.stringify(setupSet).slice(0, 300));
    const leadGate = await L.call("project_configure", { projectId: p.id, config: { orchestration: { mergeGate: "off" } } });
    c.check("the Lead refuses to set orchestration.mergeGate, the interval's sibling, naming that key", /mergeGate/.test(errOf(leadGate)) && !/mergeGateInterval/.test(errOf(leadGate)), JSON.stringify(leadGate).slice(0, 300));
    const setupGate = await S.call("project_configure", { projectId: p.id, config: { orchestration: { mergeGate: "off" } } });
    c.check("and the Setup Assistant refuses it too", /mergeGate/.test(errOf(setupGate)) && !/mergeGateInterval/.test(errOf(setupGate)), JSON.stringify(setupGate).slice(0, 300));
    c.check("the Lead refuses to unset it", /mergeGateInterval/.test(errOf(await L.call("project_configure", { projectId: p.id, config: {}, unset: ["orchestration.mergeGateInterval"] }))));
    const prefixUnset = await L.call("project_configure", { projectId: p.id, config: {}, unset: ["orchestration"] });
    c.check("and the prefix that holds it, naming the key", /mergeGateInterval/.test(errOf(prefixUnset)), JSON.stringify(prefixUnset).slice(0, 300));
    const replaced = await L.call("project_configure", { projectId: p.id, config: { docLint: false }, replace: true });
    c.check("and a replace that would drop it, naming the key", /mergeGateInterval/.test(errOf(replaced)), JSON.stringify(replaced).slice(0, 300));
    c.eq("none of the refusals changed the stored config, a replace that carried docLint:false included", JSON.stringify(await cfgOf(c, p)), stored);
    const setupSibling = await S.call("project_configure", { projectId: p.id, config: { orchestration: { maxConcurrentWorkers: 3 } } });
    c.check("control: the Setup Assistant, whose validator refused the interval, accepts a sibling orchestration key", !errOf(setupSibling) && (await orchOf(c, p)).maxConcurrentWorkers === 3, JSON.stringify(setupSibling).slice(0, 300));
    const setSibling = await L.call("project_configure", { projectId: p.id, config: { orchestration: { maxConcurrentWorkers: 2 } } });
    c.check("precondition: the sibling key is set", !errOf(setSibling) && (await orchOf(c, p)).maxConcurrentWorkers === 2, JSON.stringify(setSibling).slice(0, 300));
    const sibling = await L.call("project_configure", { projectId: p.id, config: {}, unset: ["orchestration.maxConcurrentWorkers"] });
    const afterSibling = await orchOf(c, p);
    c.check("a sibling unset still works and the interval survives (the control)", !sibling.error && afterSibling.mergeGateInterval === 5 && afterSibling.maxConcurrentWorkers === undefined, JSON.stringify([sibling, afterSibling]));

    const q = await c.project();
    c.eq("a fresh project's cadence is every", (await status(c, q)).cadence, "every");
    c.status("gate off with interval 4", await patchCfg(c, q, { config: { orchestration: { mergeGate: "off", mergeGateInterval: 4 } } }), 200);
    c.eq("the status reports the interval cadence", await status(c, q), { repoKey: "primary", cadence: "interval", interval: 4, ungatedSinceLastPass: 0, nextLandingGated: false, gateOwed: false, lastPassAt: null, lastFailure: null, recent: [] });
    const owe = async () => { const r = await c.api.post(`/api/projects/${q.id}/merge-gate/gate-next`, {}); c.status("gate-next answers 200", r, 200); return r.json; };
    c.eq("gate-next owes the next landing a gate", [(await owe()).gateOwed, (await owe()).nextLandingGated], [true, true]);
    c.status("a PATCH that changes nothing in the cadence", await patchCfg(c, q, { config: { orchestration: { mergeGate: "off", mergeGateInterval: 4 } } }), 200);
    c.eq("leaves the owed flag set", (await status(c, q)).gateOwed, true);
    c.status("changing the interval 4 to 7", await patchCfg(c, q, { config: { orchestration: { mergeGateInterval: 7 } } }), 200);
    const cleared = await status(c, q);
    c.eq("clears it and writes a cleared ring row naming the cause", [cleared.gateOwed, lastRing(cleared)?.result, lastRing(cleared)?.reason, cleared.interval], [false, "cleared", "cadence-changed", 7]);
    await owe();
    c.status("unsetting the interval", await patchCfg(c, q, { unset: ["orchestration.mergeGateInterval"] }), 200);
    const never = await status(c, q);
    c.eq("moves the cadence to never, with no landing gated, and clears the owed flag", [never.cadence, never.interval, never.nextLandingGated, never.gateOwed], ["never", null, false, false]);
    const nowOwed = await owe();
    c.eq("gate-next works under the never cadence too: it owes the next landing a gate", [nowOwed.gateOwed, nowOwed.nextLandingGated, nowOwed.cadence], [true, true, "never"]);
    c.status("turning the gate on", await patchCfg(c, q, { config: { orchestration: { mergeGate: "on" } } }), 200);
    const every = await status(c, q);
    c.eq("moves the cadence to every and clears the owed flag", [every.cadence, every.interval, every.nextLandingGated, every.gateOwed], ["every", null, true, false]);
    await owe();
    c.status("editing the interval while the gate is on", await patchCfg(c, q, { config: { orchestration: { mergeGateInterval: 11 } } }), 200);
    c.eq("changes no effective cadence and keeps the owed flag", [(await status(c, q)).cadence, (await status(c, q)).gateOwed], ["every", true]);
    c.status("turning the gate off again", await patchCfg(c, q, { config: { orchestration: { mergeGate: "off" } } }), 200);
    c.eq("moves every to interval and clears the owed flag", [(await status(c, q)).cadence, (await status(c, q)).gateOwed], ["interval", false]);
  }),
];
