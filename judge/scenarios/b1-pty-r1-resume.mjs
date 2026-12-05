// B1 pty round 1: what a resume, a fork and a recycle hand the new engine (TS tests resume-already-live-guard, resume-fork-plain-role-not-widened,
// worker-session-name-collision), read from the fake engine's argv (`-n` is the session name) and parsed settings file.
import { waitFor } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";

const flagValue = (argv, flag) => argv[argv.indexOf(flag) + 1];
const BASELINE = "mcp__loom-tasks";
const PROFILE_ALLOW = "Bash(echo PROFILE_OK:*)";
const allowOf = (b) => b.settings.permissions.allow;
const nameOf = (b) => flagValue(b.argv, "-n");

export default [
  S("pty-resume-and-fork-of-a-plain-session-are-not-widened-by-the-agents-profile-and-a-live-resume-starts-nothing", "a session started plain on an agent whose profile is a worker with an extra allow entry resumes and forks without that entry and in the project's own mode (acceptEdits, not auto) while keeping the task board baseline, whereas a real worker of the same agent resumes with the profile's entry and in auto; a resume of a session that is already live answers with that session and starts no second engine", ["POST /api/sessions/:id/resume", "POST /api/sessions/:id/fork", "POST /api/agents/:id/sessions", "POST /api/profiles", "PATCH /api/projects/:id/config"], async (c) => {
    const p = await c.project();
    c.status("(setup) the project disables the startup mode cycles and asks for acceptEdits", await c.api.patch(`/api/projects/${p.id}/config`, { config: { permission: { mode: "acceptEdits", startupModeCycles: 0 } } }), 200);
    const prof = await c.api.post("/api/profiles", { name: c.uniq("widen-prof"), role: "worker", allowDelta: [PROFILE_ALLOW] });
    c.status("(setup) a worker profile that adds one allow entry", prof, 201);
    const agent = await c.agent(p.id);
    c.status("(setup) the profile is bound to the agent", await c.api.post(`/api/agents/${agent.id}`, { profileId: prof.json.id }), 200);
    const stop = async (id) => { await c.api.post(`/api/sessions/${id}/stop`, { mode: "hard" }); await waitFor(async () => (await c.sessionRow(id))?.processState !== "live", { what: `${id} stopped` }); };

    const plain = await c.startSession(agent.id, "plain");
    const plainEngine = await waitFor(async () => (await c.sessionRow(plain.id))?.engineSessionId, { what: "plain engine session id" });
    c.eq("(setup) the plain pin is the row's role and the fresh engine has neither the profile's entry nor the worker mode", [plain.start.role ?? null, allowOf(plain.boot()).includes(PROFILE_ALLOW), flagValue(plain.boot().argv, "--permission-mode")], [null, false, "acceptEdits"]);

    const bootsBefore = c.bootCount(plain.id);
    const again = await c.api.post(`/api/sessions/${plain.id}/resume`, {});
    c.eq("a resume of the live session answers 200 with that session", [again.status, again.json?.id, again.json?.processState], [200, plain.id, "live"]);
    const PROBE = "PROBE-AFTER-LIVE-RESUME";
    c.status("a line is typed into the session after that resume", await c.api.post(`/api/sessions/${plain.id}/input`, { text: PROBE }), 200);
    const received = await waitFor(() => c.fakeEvents().find((e) => e.ev === "prompt" && e.prompt.includes(PROBE)), { what: "the typed line reaches an engine" });
    c.eq("the line reaches the original engine process and no second engine was started", [received.pid, c.bootCount(plain.id)], [plain.boot().pid, bootsBefore]);

    await stop(plain.id);
    const resumed = await c.api.post(`/api/sessions/${plain.id}/resume`, {});
    c.eq("a resume after the stop starts the engine again", [resumed.status, resumed.json?.processState], [200, "live"]);
    const resumedBoot = await c.bootAfter(plain.id, bootsBefore);
    c.eq("the resumed plain session is a resume of its engine session, in the project's mode, with the baseline once and without the profile's entry", [resumedBoot.resumeId, flagValue(resumedBoot.argv, "--permission-mode"), allowOf(resumedBoot).filter((x) => x === BASELINE).length, allowOf(resumedBoot).includes(PROFILE_ALLOW)], [plainEngine, "acceptEdits", 1, false]);

    await stop(plain.id);
    const fork = await c.api.post(`/api/sessions/${plain.id}/fork`, {});
    c.status("the stopped plain session is forked", fork, 200);
    const forkBoot = await waitFor(() => c.bootOf(fork.json.id), { what: "fork booted" });
    c.eq("the fork of a plain session is an engine fork in the project's mode, plain, with the baseline once and without the profile's entry", [forkBoot.argv.includes("--fork-session"), flagValue(forkBoot.argv, "--permission-mode"), fork.json.role ?? null, allowOf(forkBoot).filter((x) => x === BASELINE).length, allowOf(forkBoot).includes(PROFILE_ALLOW)], [true, "acceptEdits", null, 1, false]);

    const mgr = await c.manager(p);
    const task = (await c.api.post(`/api/projects/${p.id}/tasks`, { title: "feat(judge): widening control", body: "judge body" })).json;
    const spawn = await mgr.orch.call("worker_spawn", { agentId: agent.id, taskId: task.id, kickoffPrompt: "judge kickoff" });
    const wid = spawn.data?.workerSessionId;
    c.check("(setup) a real worker is spawned on the profiled agent", !!wid, JSON.stringify(spawn.data).slice(0, 300));
    const workerBoot = await waitFor(() => c.bootOf(wid), { what: "worker engine booted" });
    c.eq("the control worker has the profile's entry and boots in auto", [allowOf(workerBoot).includes(PROFILE_ALLOW), flagValue(workerBoot.argv, "--permission-mode")], [true, "auto"]);
    const before = c.bootCount(wid);
    await waitFor(async () => (await c.sessionRow(wid))?.engineSessionId, { what: "worker engine session id" });
    await stop(wid);
    c.status("the stopped worker is resumed", await c.api.post(`/api/sessions/${wid}/resume`, {}), 200);
    const workerResumed = await c.bootAfter(wid, before);
    c.eq("the resumed worker keeps the profile's entry and auto", [allowOf(workerResumed).includes(PROFILE_ALLOW), flagValue(workerResumed.argv, "--permission-mode"), workerResumed.resumeId != null], [true, "auto", true]);
  }),

  S("pty-worker-session-names-stay-clean-across-a-recycle-and-only-a-real-collision-gets-a-suffix", "a lone worker's engine session name is loom-<project>-<agent>-<first three words of the card title> with no suffix, the recycled successor of that worker has exactly the same name, and of two live workers of one agent whose card titles slug alike the first keeps the clean name and the second gets it with a dash and four lowercase letters or digits", ["POST /api/agents/:id/sessions", "worker_spawn", "worker_recycle"], async (c) => {
    const p = await c.project(c.uniq("nm"));
    const mgr = await c.manager(p);
    const agent = await c.agent(p.id, "Dev");
    const spawn = async (title) => {
      const task = (await c.api.post(`/api/projects/${p.id}/tasks`, { title, body: "judge body" })).json;
      const r = await mgr.orch.call("worker_spawn", { agentId: agent.id, taskId: task.id, kickoffPrompt: "judge kickoff" });
      if (!r.data?.workerSessionId) throw new Error(`worker_spawn failed: ${JSON.stringify(r.data)}`);
      return { id: r.data.workerSessionId, boot: await waitFor(() => c.bootOf(r.data.workerSessionId), { what: "worker booted" }) };
    };
    const lone = await spawn("Fix the thing");
    const loneName = nameOf(lone.boot);
    const shape = /^loom-(.+)-dev-fix-the-thing$/.exec(loneName ?? "");
    c.check("a lone worker's name is loom-<project>-dev-fix-the-thing with nothing after the card words", !!shape, loneName);
    const project = shape?.[1];
    const before = c.bootCount(lone.id);
    const recycled = (await mgr.orch.call("worker_recycle", { workerSessionId: lone.id, handoffSummary: "carry on from here" })).data;
    c.check("(setup) the worker is recycled into a successor", typeof recycled?.newWorkerSessionId === "string", JSON.stringify(recycled).slice(0, 300));
    const successor = await waitFor(() => c.bootOf(recycled.newWorkerSessionId), { what: "successor booted" });
    c.eq("the successor has exactly the retired worker's name", nameOf(successor), loneName);
    c.eq("(setup) the retired worker did not boot again", c.bootCount(lone.id), before);

    const a = await spawn("Tidy the docs");
    const b = await spawn("Tidy the docs!!");
    const nameA = nameOf(a.boot);
    const nameB = nameOf(b.boot);
    c.eq("the first of two workers whose card titles slug alike keeps the clean name", nameA, `loom-${project}-dev-tidy-the-docs`);
    c.check("the second gets that name with a dash and four lowercase letters or digits", typeof nameB === "string" && nameB.startsWith(`${nameA}-`) && /^[0-9a-z]{4}$/.test(nameB.slice(nameA.length + 1)), nameB);
  }),
];
