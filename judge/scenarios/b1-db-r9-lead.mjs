// B1 DB round 9, the Platform lead upgrade of an existing install (TS test setup-home-lead-migration): which stored operator agents the boot upgrades, offers an upgrade card for or leaves alone, and which agent the lead guards then accept.
import { downgradeAndBoot, openRead } from "../lib/legacy-db.mjs";
import { waitFor } from "../lib/client.mjs";
import { own } from "../lib/runner.mjs";

const LEAD_KEY = "setup.platformLeadAgentId";
const DONE_KEY = "setup.platformLeadUpgradeApplied";
const OFFER = "Upgrade Platform to a full Platform Lead";
const NOT_SANCTIONED = "platform-role sessions are restricted to the seeded end-user Platform Lead on this install";
const ONE_LIVE = "a live Platform Lead session already exists — only one may run at a time on this install";

const meta = (c, key) => { const db = openRead(c.daemon.loomHome); try { return db.prepare("SELECT value FROM app_meta WHERE key = ?").get(key)?.value ?? null; } finally { db.close(); } };
const home = async (c) => (await c.api.get("/api/setup/home")).json;
const profiles = async (c) => (await c.api.get("/api/profiles")).json;
const offers = async (c, pid) => (await c.api.get(`/api/projects/${pid}/tasks`)).json.filter((t) => t.title === OFFER);
const agentRow = async (c, pid, id) => (await c.api.get(`/api/projects/${pid}/agents`)).json.find((a) => a.id === id);
const start = (c, agentId) => c.api.post(`/api/agents/${agentId}/sessions`, { role: "platform" });
const refusal = (r) => [r.status, r.json?.message ?? r.json?.error];
const toNonDev = (c) => { c.daemon.extraEnv = {}; };
const archivedRow = async (c, id) => { const r = await c.api.get(`/api/archived-sessions/${id}`); return r.status === 200 ? r.json : null; };
const stopped = async (c, id) => { await c.api.post(`/api/sessions/${id}/stop`, { mode: "hard" }); return waitFor(() => archivedRow(c, id), { what: `session ${id} archived` }); };

/** A dev boot seeds the Setup Assistant operator and upgrades nothing: the stored shape an install made before the upgrade shipped has. */
const preUpgrade = async (c) => {
  const h = await home(c);
  const op = h.agents.find((x) => x.name === "Platform");
  const ps = await profiles(c);
  return { h, pid: h.project.id, op, sa: ps.find((p) => p.name === "Setup Assistant"), lead: ps.find((p) => p.name === "Platform-lead") };
};

export default [
  own("db-setup-home-lead-upgrade-rebinds-a-pristine-operator-once-and-the-lead-guard-accepts-only-that-agent-while-it-runs-the-lead-profile", "a dev boot leaves the Setup Assistant operator and writes no upgrade marker, the next non-dev boot rebinds the pristine operator to the platform-lead profile with the lead prompt, pins it as the lead and files no card, a Lead start on that agent works and on another agent is refused, and after the owner puts the operator back on the Setup Assistant profile a boot upgrades nothing again and the marker alone no longer lets it start until it is rebound", ["GET /api/setup/home", "POST /api/agents/:id/sessions", "POST /api/agents/:id"], async (c) => {
    const { pid, op, sa, lead } = await preUpgrade(c);
    c.eq("(dev) the operator runs the Setup Assistant profile and neither the upgrade marker nor a lead pin exists", [op.profileId === sa.id, meta(c, DONE_KEY), meta(c, LEAD_KEY)], [true, null, null]);
    toNonDev(c);
    await downgradeAndBoot(c, () => {});
    const after = await agentRow(c, pid, op.id);
    c.eq("the non-dev boot rebinds the operator to the platform-lead profile", after.profileId, lead.id);
    c.check("and replaces its prompt with the lead prompt", after.startupPrompt !== op.startupPrompt && after.startupPrompt.includes("/platform-lead"), after.startupPrompt.slice(0, 100));
    c.eq("it is pinned as the lead, the upgrade is marked done, and no upgrade card was filed", [meta(c, LEAD_KEY), !Number.isNaN(Date.parse(meta(c, DONE_KEY))), (await offers(c, pid)).length], [op.id, true, 0]);
    const lead1 = await c.session(op.id, "platform");
    c.eq("a Lead start on the upgraded operator mints a platform session", lead1.start.role, "platform");
    const other = (await c.api.post(`/api/projects/${pid}/agents`, { name: "Some Other Agent" })).json;
    c.eq("a Lead start on another agent of the home is refused", refusal(await start(c, other.id)), [500, NOT_SANCTIONED]);
    await stopped(c, lead1.id);

    const sa2 = { profile: sa.id, prompt: op.startupPrompt };
    await downgradeAndBoot(c, (db) => db.prepare("UPDATE agents SET profile_id = ?, startup_prompt = ? WHERE id = ?").run(sa2.profile, sa2.prompt, op.id));
    const dirty = await agentRow(c, pid, op.id);
    c.eq("a later boot does not upgrade it again: it is still the Setup Assistant profile with its old prompt", [dirty.profileId, dirty.startupPrompt], [sa2.profile, sa2.prompt]);
    c.eq("the pin still names it, yet a Lead start on it is refused while its profile is not the platform one", [meta(c, LEAD_KEY), refusal(await start(c, op.id))], [op.id, [500, NOT_SANCTIONED]]);
    c.status("(setup) the owner rebinds it to the platform-lead profile", await c.api.post(`/api/agents/${op.id}`, { profileId: lead.id }), 200);
    c.eq("after the rebind a Lead start works again", (await c.session(op.id, "platform")).start.role, "platform");
  }, { own: true, env: { LOOM_DEV: "1" } }),

  own("db-setup-home-lead-upgrade-offers-a-card-once-for-an-edited-operator-and-never-rewrites-it", "a stored operator with an edited prompt is not rebound or rewritten by the upgrade boot, one card titled for the upgrade names it with the opt-in steps, the lead pin still lands on it, deleting the card and booting again files none, and after the owner rebinds it by hand a Lead start on it works", ["GET /api/setup/home", "GET /api/projects/:id/tasks", "DELETE /api/tasks/:id", "POST /api/agents/:id/sessions"], async (c) => {
    const { pid, op, sa, lead } = await preUpgrade(c);
    const edited = `${op.startupPrompt}\n\nMy own appended house rule — do not touch.`;
    toNonDev(c);
    await downgradeAndBoot(c, (db) => db.prepare("UPDATE agents SET startup_prompt = ? WHERE id = ?").run(edited, op.id));
    const after = await agentRow(c, pid, op.id);
    c.eq("the operator keeps its edited prompt and its Setup Assistant profile", [after.startupPrompt, after.profileId], [edited, sa.id]);
    const cards = await offers(c, pid);
    c.eq("exactly one upgrade card was filed and the lead pin names the operator", [cards.length, meta(c, LEAD_KEY)], [1, op.id]);
    c.check("the card names the operator and gives the profile and prompt steps", cards[0].body.includes('"Platform" agent') && cards[0].body.includes('to the "Platform-lead" profile') && cards[0].body.includes("**/platform-lead**"), cards[0].body.slice(0, 200));
    c.status("(setup) the owner deletes the card", await c.api.del(`/api/tasks/${cards[0].id}`), 200);
    await downgradeAndBoot(c, () => {});
    c.eq("a later boot files no second card", (await offers(c, pid)).length, 0);
    c.status("(setup) the owner rebinds the operator by hand", await c.api.post(`/api/agents/${op.id}`, { profileId: lead.id }), 200);
    c.eq("a Lead start on it now works", (await c.session(op.id, "platform")).start.role, "platform");
  }, { own: true, env: { LOOM_DEV: "1" } }),

  own("db-setup-home-lead-upgrade-files-a-generic-card-when-no-operator-resolves-and-a-hand-rebind-of-the-renamed-agent-is-found-and-pinned", "when the stored operator was renamed before the upgrade boot, the boot files one generic card that names no agent and pins no lead, a Lead start on the renamed agent is refused, and after the owner rebinds it to the platform-lead profile the home reports it as the lead, a start works and the pin is written", ["GET /api/setup/home", "GET /api/projects/:id/tasks", "POST /api/agents/:id/sessions"], async (c) => {
    const { pid, op, lead } = await preUpgrade(c);
    toNonDev(c);
    await downgradeAndBoot(c, (db) => db.prepare("UPDATE agents SET name = 'Renamed Before Migration Ever Ran' WHERE id = ?").run(op.id));
    const cards = await offers(c, pid);
    c.eq("one card was filed and it names no agent", [cards.length, (cards[0]?.body ?? "").includes("Renamed Before Migration Ever Ran"), (cards[0]?.body ?? "").includes("We couldn't identify your workspace operator agent")], [1, false, true]);
    c.eq("no lead is pinned and a Lead start on the renamed agent is refused", [meta(c, LEAD_KEY), refusal(await start(c, op.id))], [null, [500, NOT_SANCTIONED]]);
    c.status("(setup) the owner rebinds the renamed agent", await c.api.post(`/api/agents/${op.id}`, { profileId: lead.id }), 200);
    c.eq("the home now reports the renamed agent as the platform lead", (await home(c)).resolvedLead, { agentId: op.id, role: "platform" });
    c.eq("a Lead start works and the pin names the agent", [(await c.session(op.id, "platform")).start.role, meta(c, LEAD_KEY)], ["platform", op.id]);
  }, { own: true, env: { LOOM_DEV: "1" } }),

  own("db-setup-home-lead-pin-of-a-deleted-operator-is-repaired-onto-the-one-agent-the-owner-rebinds", "after the upgrade boot pins the operator, deleting the operator leaves the home with no lead and the pin dangling, and once the owner rebinds a different agent of the home to the platform-lead profile the home reports it, a Lead start works and the pin moves to it", ["GET /api/setup/home", "DELETE /api/agents/:id", "POST /api/agents/:id/sessions"], async (c) => {
    const { pid, op, lead } = await preUpgrade(c);
    toNonDev(c);
    await downgradeAndBoot(c, () => {});
    c.eq("(setup) the upgrade boot pinned the operator", meta(c, LEAD_KEY), op.id);
    const other = (await c.api.post(`/api/projects/${pid}/agents`, { name: "A Different Agent" })).json;
    c.status("(setup) the owner deletes the operator", await c.api.del(`/api/agents/${op.id}`), 200);
    c.eq("the home reports no lead while the pin dangles", (await home(c)).resolvedLead, { agentId: null, role: null });
    c.status("(setup) the owner rebinds the other agent", await c.api.post(`/api/agents/${other.id}`, { profileId: lead.id }), 200);
    c.eq("the home reports the other agent as the lead", (await home(c)).resolvedLead, { agentId: other.id, role: "platform" });
    c.eq("a Lead start on it works and the pin moves to it", [(await c.session(other.id, "platform")).start.role, meta(c, LEAD_KEY)], ["platform", other.id]);
  }, { own: true, env: { LOOM_DEV: "1" } }),

  own("db-setup-home-lead-resume-and-recycle-are-refused-after-the-agent-leaves-the-platform-profile-and-a-second-live-lead-blocks-a-resume", "a Lead whose agent is rebound off the platform profile cannot recycle itself and stays live without a successor, a stopped Lead row cannot be resumed while its agent is off the profile, and with the agent back a stopped Lead cannot be resumed while another Lead of the same agent is live", ["POST /api/agents/:id/sessions", "POST /api/sessions/:id/resume", "recycle_me (platform)"], async (c) => {
    const { pid, op, sa, lead } = await preUpgrade(c);
    toNonDev(c);
    await downgradeAndBoot(c, () => {});
    const bind = async (profile) => c.api.post(`/api/agents/${op.id}`, { profileId: profile });
    const a = await c.session(op.id, "platform");
    const tools = c.mcp(a, "loom-platform");
    await tools.init();
    c.status("(setup) the owner rebinds the agent off the platform profile", await bind(sa.id), 200);
    const rec = await tools.call("recycle_me", { continuationPrompt: "successor: carry on" });
    c.eq("the Lead's recycle is refused with the guard's reason", rec.data?.error, NOT_SANCTIONED);
    const rows = (await c.api.get("/api/sessions")).json;
    c.eq("the predecessor is still live and has no successor", [rows.find((s) => s.id === a.id)?.processState, rows.some((s) => s.recycledFrom === a.id)], ["live", false]);
    c.status("(setup) the owner rebinds it back", await bind(lead.id), 200);
    c.check("(setup) the stopped Lead keeps its engine session id", !!(await stopped(c, a.id)).engineSessionId);
    c.status("(setup) the owner rebinds it off again", await bind(sa.id), 200);
    const off = await c.api.post(`/api/sessions/${a.id}/resume`, {});
    c.eq("a resume of the stopped Lead is refused while the agent is off the platform profile", refusal(off), [500, NOT_SANCTIONED]);
    c.status("(setup) the owner rebinds it back", await bind(lead.id), 200);
    const b = await c.session(op.id, "platform");
    const two = await c.api.post(`/api/sessions/${a.id}/resume`, {});
    c.eq("a resume of the first Lead while the second is live is refused", [refusal(two), (await c.sessionRow(b.id))?.processState, (await archivedRow(c, a.id))?.processState], [[500, ONE_LIVE], "live", "exited"]);
  }, { own: true, env: { LOOM_DEV: "1" } }),
];
