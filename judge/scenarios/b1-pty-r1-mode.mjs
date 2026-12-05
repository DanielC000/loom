// B1 pty round 1: the permission mode an engine boots in and the allowlist it is given (TS tests boot-mode-settings-argv-coupling, worker-mode-default,
// spawn-allow-baseline, fork-allow-baseline), read from the fake engine's argv and parsed settings file.
import { waitFor } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";

const flagValue = (argv, flag) => argv[argv.indexOf(flag) + 1];
const BASELINE = "mcp__loom-tasks";
const CUSTOM = "Bash(echo CUSTOM_OK:*)";
const PROFILE_ALLOW = "Bash(echo PROFILE_OK:*)";
const DEFAULT_ALLOW = [BASELINE, "Bash(obsidian:*)", "Bash(git status:*)", "Bash(git log:*)", "Bash(git diff:*)"];
const patch = (c, p, config) => c.api.patch(`/api/projects/${p.id}/config`, { config });
const modes = (boot) => [flagValue(boot.argv, "--permission-mode"), boot.settings.permissions.defaultMode];
const allowOf = (b) => b.settings.permissions.allow;
const countIn = (list, x) => list.filter((e) => e === x).length;

export default [
  S("pty-boot-mode-is-written-to-the-settings-and-the-argv-alike-and-a-worker-is-pinned-to-auto", "the permission mode in the engine's settings file is the one on its --permission-mode argument: auto for a plain session of a default project, acceptEdits for a manager of a project that disabled the startup mode cycles, plan for a plan project; a worker of that acceptEdits project still boots in auto in both places while its manager stays on acceptEdits", ["POST /api/agents/:id/sessions", "PATCH /api/projects/:id/config"], async (c) => {
    const def = await c.project();
    c.eq("a plain session of a default project boots in auto with the settings file saying the same", modes((await c.startSession((await c.agent(def.id)).id)).boot()), ["auto", "auto"]);

    const accept = await c.project();
    c.status("(setup) the project disables the startup mode cycles and asks for acceptEdits", await patch(c, accept, { permission: { mode: "acceptEdits", startupModeCycles: 0 } }), 200);
    const mgr = await c.manager(accept);
    c.eq("its manager boots in acceptEdits in both places", modes(mgr.sess.boot()), ["acceptEdits", "acceptEdits"]);
    const w = await c.worker(mgr);
    c.eq("a worker of the same project is pinned to auto in both places", modes(c.bootOf(w.id)), ["auto", "auto"]);

    const plan = await c.project();
    c.status("(setup) a plan project with no startup mode cycles", await patch(c, plan, { permission: { mode: "plan", startupModeCycles: 0 } }), 200);
    const planBoot = (await c.startSession((await c.agent(plan.id)).id)).boot();
    c.eq("a plain session of a plan project boots in plan in both places", modes(planBoot), ["plan", "plan"]);
    c.eq("the prompt-skip key and the auto-mode-setup switch are in the settings file in the acceptEdits and plan modes too", [mgr.sess.boot(), planBoot].map((b) => [b.settings.skipAutoPermissionPrompt, b.settings.skillOverrides]), [[true, { "auto-mode-setup": "off" }], [true, { "auto-mode-setup": "off" }]]);
  }),

  S("pty-allowlist-keeps-the-task-board-baseline-for-a-custom-allow-and-a-fork", "a project whose own permission.allow omits the task board gets mcp__loom-tasks exactly once beside its own entry in the settings file of a plain session, a manager and a worker, and the default project's list is the fixed default with the baseline once; a fork of a manager bound to a profile that adds an allow entry carries the baseline once, the profile's entry, the project's entry and the orchestration mount, boots as a fork of the source engine session, and a fork in the default project carries the default list", ["POST /api/agents/:id/sessions", "POST /api/sessions/:id/fork", "PATCH /api/projects/:id/config", "POST /api/profiles"], async (c) => {
    const def = await c.project();
    const plain = (await c.startSession((await c.agent(def.id)).id)).boot();
    c.eq("the default project's plain session has the fixed default list, the baseline once", allowOf(plain), DEFAULT_ALLOW);

    const custom = await c.project();
    c.status("(setup) the project's own allow omits the task board", await patch(c, custom, { permission: { allow: [CUSTOM] } }), 200);
    const cPlain = (await c.startSession((await c.agent(custom.id)).id)).boot();
    c.eq("a plain session of the custom project has the baseline once and its own entry", [countIn(allowOf(cPlain), BASELINE), countIn(allowOf(cPlain), CUSTOM)], [1, 1]);
    const mgr = await c.manager(custom);
    c.eq("a manager of the custom project has the baseline once, its own entry and the orchestration mount", [countIn(allowOf(mgr.sess.boot()), BASELINE), countIn(allowOf(mgr.sess.boot()), CUSTOM), allowOf(mgr.sess.boot()).includes("mcp__loom-orchestration")], [1, 1, true]);
    const w = await c.worker(mgr);
    c.eq("a worker of the custom project has the baseline once and its own entry", [countIn(allowOf(c.bootOf(w.id)), BASELINE), countIn(allowOf(c.bootOf(w.id)), CUSTOM)], [1, 1]);

    const prof = await c.api.post("/api/profiles", { name: c.uniq("fork-prof"), role: "manager", allowDelta: [PROFILE_ALLOW] });
    c.status("(setup) a manager profile that adds one allow entry", prof, 201);
    const forkAgent = await c.agent(custom.id);
    c.status("(setup) the profile is bound to a second agent of the custom project", await c.api.post(`/api/agents/${forkAgent.id}`, { profileId: prof.json.id }), 200);
    const started = await c.api.post(`/api/agents/${forkAgent.id}/sessions`, {});
    c.status("(setup) a session with no role is started on the profile's agent", started, 200);
    const src = { id: started.json.id, start: started.json, boot: () => c.bootOf(started.json.id) };
    await waitFor(() => src.boot(), { what: "source engine booted" });
    c.eq("(setup) the profile's agent boots as a manager carrying the profile's entry", [src.start.role, allowOf(src.boot()).includes(PROFILE_ALLOW)], ["manager", true]);
    const srcEngineId = await waitFor(async () => (await c.sessionRow(src.id))?.engineSessionId, { what: "source engine session id" });
    await c.api.post(`/api/sessions/${src.id}/stop`, { mode: "hard" });
    await waitFor(async () => (await c.sessionRow(src.id))?.processState !== "live", { what: "source stopped" });
    const fork = await c.api.post(`/api/sessions/${src.id}/fork`, {});
    c.status("the stopped manager is forked", fork, 200);
    const forkBoot = await waitFor(() => c.bootOf(fork.json.id), { what: "forked engine booted" });
    c.eq("the fork carries the baseline once, the profile's entry, the project's entry and the orchestration mount", [countIn(allowOf(forkBoot), BASELINE), countIn(allowOf(forkBoot), PROFILE_ALLOW), countIn(allowOf(forkBoot), CUSTOM), allowOf(forkBoot).includes("mcp__loom-orchestration"), fork.json.role], [1, 1, 1, true, "manager"]);
    c.eq("the fork is an engine fork of the source's engine session", [forkBoot.argv.includes("--fork-session"), forkBoot.resumeId], [true, srcEngineId]);

    const dPlain = await c.startSession((await c.agent(def.id)).id);
    await waitFor(async () => (await c.sessionRow(dPlain.id))?.engineSessionId, { what: "default source engine session id" });
    await c.api.post(`/api/sessions/${dPlain.id}/stop`, { mode: "hard" });
    await waitFor(async () => (await c.sessionRow(dPlain.id))?.processState !== "live", { what: "default source stopped" });
    const dFork = await c.api.post(`/api/sessions/${dPlain.id}/fork`, {});
    c.status("a plain session of the default project is forked", dFork, 200);
    c.eq("the default project's fork carries exactly the default list", allowOf(await waitFor(() => c.bootOf(dFork.json.id), { what: "default fork booted" })), DEFAULT_ALLOW);
  }),
];
