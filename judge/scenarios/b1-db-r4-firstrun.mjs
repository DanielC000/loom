// B1 DB round 4, the first-run auto-launch of the home operator (TS test setup-first-run): once per install, on an install with no ordinary project.
import { waitFor } from "../lib/client.mjs";
import { downgradeAndBoot, openRead } from "../lib/legacy-db.mjs";
import { own, S } from "../lib/runner.mjs";

const MARKER = "setup.firstRunLaunched";
const marker = (c) => { const db = openRead(c.daemon.loomHome); try { return db.prepare("SELECT value FROM app_meta WHERE key = ?").get(MARKER)?.value ?? null; } finally { db.close(); } };
const operators = async (c) => (await c.api.get("/api/sessions")).json.filter((s) => s.role === "platform" || s.role === "setup");
const operatorIds = (c) => { const db = openRead(c.daemon.loomHome); try { return db.prepare("SELECT id FROM sessions WHERE role IN ('platform', 'setup') ORDER BY created_at").all().map((r) => r.id); } finally { db.close(); } };
/** The window in which a launch must show: the absence reads below and the launching scenarios' own waits share it, so a launch that needs longer fails a launching scenario instead of passing an absence read. */
const LAUNCH_WINDOW_MS = 5000;
/** The marker-set, has-projects and agent-missing declines log nothing (the suppressed one logs a line but is not asserted from it), so a decline is a bounded poll: no new operator row appears within the window (the launch itself runs in the boot step, right after the server listens). */
const staysAt = async (c, ids) => { try { await waitFor(() => operatorIds(c).length > ids.length, { timeoutMs: LAUNCH_WINDOW_MS, intervalMs: 150, what: "an unwanted operator launch" }); return false; } catch { return true; } };
const launchOn = (c) => { c.daemon.extraEnv = { ...c.daemon.extraEnv, LOOM_SUPPRESS_FIRST_RUN_LAUNCH: "0" }; };

export default [
  own("db-first-run-launch-is-suppressed-but-still-spends-the-install-s-one-attempt", "on a fresh install with the suppress flag on the first boot stamps the first-run marker and starts no operator session, and a later boot with the flag off reads the marker and still starts none", ["GET /api/sessions"], async (c) => {
    const stamped = await waitFor(() => marker(c), { timeoutMs: 6000, what: "the first-run marker" }).catch(() => null);
    c.check("the first boot stamped the marker although it launched nothing", !!stamped && !Number.isNaN(Date.parse(stamped)), String(stamped));
    c.eq("no operator session exists", [operatorIds(c).length, await staysAt(c, [])], [0, true]);
    launchOn(c);
    await downgradeAndBoot(c, () => {});
    c.eq("a boot with the flag off keeps the marker and launches nothing", [marker(c), operatorIds(c).length, await staysAt(c, [])], [stamped, 0, true]);
  }),

  S("db-first-run-launch-starts-the-lead-once-and-never-again-after-a-restart-or-deleting-every-project", "on a fresh install with the flag off the first boot starts one live Platform Lead session on the home operator and stamps the marker, a restart starts no second one and keeps the marker, and neither does a restart after the owner creates and deletes a project", ["GET /api/sessions", "POST /api/projects", "DELETE /api/projects/:id/permanent"], async (c) => {
    const lead = await waitFor(async () => (await operators(c))[0], { timeoutMs: LAUNCH_WINDOW_MS, what: "the auto-launched operator session" }).catch(() => ({}));
    c.eq("the first boot started one live Platform Lead on the home operator", [lead.role, lead.processState, (await operators(c)).length], ["platform", "live", 1]);
    const stamped = await waitFor(() => marker(c), { timeoutMs: 6000, what: "the first-run marker" }).catch(() => null);
    c.check("and stamped the marker", !!stamped && !Number.isNaN(Date.parse(stamped)), String(stamped));
    const homeAgents = (await c.api.get("/api/setup/home")).json.agents;
    const operatorAgent = homeAgents.find((a) => a.name === "Platform");
    c.eq("the Lead runs the home's operator agent named Platform, never another agent of the home, on a fresh engine with no resume id", [!!operatorAgent, lead.agentId === operatorAgent?.id, homeAgents.length > 1, c.bootOf(lead.id)?.resumeId ?? null], [true, true, true, null]);
    await downgradeAndBoot(c, () => {});
    c.eq("a restart keeps the marker and the one operator session ever created, and starts no second", [marker(c), operatorIds(c), await staysAt(c, [lead.id])], [stamped, [lead.id], true]);
    const p = await c.project();
    c.status("(setup) the owner creates and deletes a project", await c.api.del(`/api/projects/${p.id}/permanent`), 200);
    await downgradeAndBoot(c, () => {});
    c.eq("a restart on an install with no ordinary project again launches nothing new", [marker(c), operatorIds(c), await staysAt(c, [lead.id])], [stamped, [lead.id], true]);
  }, { own: true, env: { LOOM_SUPPRESS_FIRST_RUN_LAUNCH: "0" } }),

  own("db-first-run-launch-needs-an-install-with-no-ordinary-project", "with the marker missing, a boot on an install that holds an ordinary project launches nothing and does not stamp the marker, and once that project is deleted the next boot launches the Lead on the reserved home even after the owner renamed it, and stamps the marker", ["GET /api/sessions", "DELETE /api/projects/:id/permanent", "PATCH /api/projects/:id"], async (c) => {
    const p = await c.project();
    launchOn(c);
    await downgradeAndBoot(c, (db) => db.prepare("DELETE FROM app_meta WHERE key = ?").run(MARKER));
    c.eq("a boot with a project present launches nothing and leaves the marker unset", [marker(c), operatorIds(c).length, await staysAt(c, [])], [null, 0, true]);
    c.status("(setup) the project is deleted", await c.api.del(`/api/projects/${p.id}/permanent`), 200);
    const home = (await c.api.get("/api/setup/home")).json.project;
    c.status("(setup) the owner renames the reserved home", await c.api.patch(`/api/projects/${home.id}`, { name: "My Renamed Home" }), 200);
    await downgradeAndBoot(c, () => {});
    const lead = await waitFor(async () => (await operators(c))[0], { timeoutMs: LAUNCH_WINDOW_MS, what: "the auto-launched operator session" }).catch(() => ({}));
    c.eq("the next boot launches the Platform Lead on the renamed home and stamps the marker", [lead.role, lead.projectId, !!marker(c)], ["platform", home.id, true]);
  }),
];
