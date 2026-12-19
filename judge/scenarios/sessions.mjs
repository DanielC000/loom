// Session lifecycle through the external fake engine.
import { postHook, waitFor, wsCollect, wsProtocols } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";
import { pick } from "../lib/normalize.mjs";

async function setup(c) {
  const p = await c.project();
  const a = await c.agent(p.id);
  const s = await c.session(a.id);
  return { p, a, s };
}
// The whole value: a strict parse that round-trips to the same text, never a substring or prefix match.
const isIsoInstant = (v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v) && new Date(v).toISOString() === v;
const sessionRow = async (c, id) => (await c.api.get("/api/sessions")).json.find((x) => x.id === id);

export default [
  S("session-start-ready", "a session boots the external engine, captures its engine id via the hook and reaches ready", ["POST /api/agents/:id/sessions", "SessionStart hook", "GET /api/sessions"], async (c) => {
    const { p, a, s } = await setup(c);
    const row = await sessionRow(c, s.id);
    c.eq("engine id came from the fake's SessionStart hook", row.engineSessionId, s.boot().engineSessionId);
    c.eq("process state live", row.processState, "live");
    c.eq("resumable once the engine id is known", row.resumability, "resumable");
    c.check("reachedReadyAt is one whole ISO instant, stamped by the first ready", isIsoInstant(row.reachedReadyAt), `got ${JSON.stringify(row.reachedReadyAt)}`);
    c.eq("session belongs to the agent and project", pick(row, ["agentId", "projectId"]), { agentId: a.id, projectId: p.id });
    c.golden("row-keys", Object.keys(row).sort());
  }),

  S("session-spawn-recipe", "the engine is spawned interactively with the load-bearing flag set (never headless)", ["spawn recipe invariant"], async (c) => {
    const { s } = await setup(c);
    const argv = s.boot().argv;
    const flags = argv.filter((x) => x.startsWith("-"));
    c.check("never -p / --print (headless)", !flags.includes("-p") && !flags.includes("--print"), flags.join(" "));
    c.check("never --dangerously-skip-permissions", !flags.includes("--dangerously-skip-permissions"));
    c.check("--permission-mode present", flags.includes("--permission-mode"));
    c.check("--strict-mcp-config present", flags.includes("--strict-mcp-config"));
    c.check("--mcp-config is the last real flag", flags[flags.length - 1] === "--mcp-config", flags.join(" "));
    c.check("--settings present", flags.includes("--settings"));
    c.check("--append-system-prompt present", flags.includes("--append-system-prompt"));
    c.check("no kickoff prompt rides argv", !argv.some((x) => /orchestration environment/.test(x) && x.length > 200 && !x.endsWith("…")), "a long prompt was on argv");
    c.golden("flag-names", flags);
  }),

  S("session-spawn-env-scrub-and-disallowed-tools", "the engine's env drops the daemon's inherited Claude and Anthropic variables, and each role gets its own --disallowedTools set", ["spawn recipe invariant (env scrub, per-role disallowedTools)"], async (c) => {
    const disallowed = (boot) => {
      const i = boot.argv.indexOf("--disallowedTools");
      if (i < 0) return null;
      const out = [];
      for (let j = i + 1; j < boot.argv.length && !boot.argv[j].startsWith("-"); j++) out.push(...boot.argv[j].split(/[\s,]+/).filter(Boolean));
      return out;
    };
    const plain = (await setup(c)).s;
    const pb = plain.boot();
    c.eq("inherited CLAUDECODE, CLAUDE_CODE_*, ANTHROPIC_* and the Bedrock bearer never reach the engine", pb.envNames.filter((n) => n !== "CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN" && n !== "CLAUDE_CODE_ALT_SCREEN_FULL_REPAINT"), []);
    c.eq("the alternate-screen switches are Loom's own", pb.altScreenEnv, ["1", "1"]);
    c.eq("a plain session has no tool disallow at all", disallowed(pb), null);

    const mgr = await c.manager();
    const m = disallowed(mgr.sess.boot());
    c.check("a manager may ask the human, so the prompt tools stay available", m && !m.includes("AskUserQuestion") && !m.includes("ExitPlanMode"), JSON.stringify(m));
    c.check("a manager cannot self-schedule", ["ScheduleWakeup", "CronCreate", "CronDelete", "CronList", "RemoteTrigger"].every((t) => m?.includes(t)), JSON.stringify(m));
    c.check("a manager keeps the heavy prompt-size tools", !m?.includes("Artifact") && !m?.includes("Workflow"));

    const w = await c.worker(mgr);
    const wd = disallowed(w.boot ? w.boot() : c.bootOf(w.id));
    c.check("a worker can never block on the human", ["AskUserQuestion", "ExitPlanMode", "EnterPlanMode"].every((t) => wd?.includes(t)), JSON.stringify(wd));
    c.check("a worker cannot self-schedule", ["ScheduleWakeup", "CronCreate", "CronDelete", "CronList", "RemoteTrigger"].every((t) => wd?.includes(t)), JSON.stringify(wd));
    c.check("only a worker also drops the prompt-size tools", ["Artifact", "Workflow"].every((t) => wd?.includes(t)));
    c.eq("the spawn env is scrubbed for a worker too", c.bootOf(w.id).envNames.filter((n) => !n.startsWith("CLAUDE_CODE_")), []);
    const wa = c.bootOf(w.id).argv;
    c.check("--disallowedTools sits before --strict-mcp-config so the variadic list ends there", wa.indexOf("--disallowedTools") >= 0 && wa.indexOf("--disallowedTools") < wa.indexOf("--strict-mcp-config"), wa.filter((x) => x.startsWith("-")).join(" "));
    const modeOf = (boot) => boot.argv[boot.argv.indexOf("--permission-mode") + 1];
    c.golden("permission-mode-by-role", { plain: modeOf(pb), manager: modeOf(mgr.sess.boot()), worker: modeOf(c.bootOf(w.id)) });
  }, { own: true, env: { ANTHROPIC_API_KEY: "judge-not-a-key", ANTHROPIC_BASE_URL: "http://127.0.0.1:1", CLAUDECODE: "1", CLAUDE_CODE_JUDGE_PROBE: "1", AWS_BEARER_TOKEN_BEDROCK: "judge-not-a-token" } }),

  S("session-kickoff-delivered-after-ready", "a worker's kickoff reaches the engine as its first prompt after the SessionStart hook, never on argv", ["kickoff post-ready delivery invariant"], async (c) => {
    const mgr = await c.manager();
    const w = await c.worker(mgr, { kickoffPrompt: "judge-kickoff-marker-42" });
    await c.idle(w.id);
    const boot = c.bootOf(w.id);
    c.check("the kickoff text is on no argv entry", !boot.argv.some((a) => a.includes("judge-kickoff-marker-42")), boot.argv.join(" ").slice(0, 200));
    const prompts = c.promptsOf(w.id);
    c.check("the first prompt the engine takes carries the kickoff text", prompts[0]?.includes("judge-kickoff-marker-42"), prompts[0]?.slice(0, 200));
    c.check("the kickoff is delivered once", prompts.filter((p) => p.includes("judge-kickoff-marker-42")).length === 1);
    c.check("the first prompt also carries the worker's worktree context", prompts[0]?.includes("Worktree"), prompts[0]?.slice(0, 100));
    const ev = c.eventsOfBoot(boot);
    const hookStart = ev.find((e) => e.ev === "hook-start" && e.event === "SessionStart");
    const rawKickoff = ev.find((e) => e.ev === "stdin-raw" && e.chunk.includes("judge-kickoff-marker-42"));
    c.check("the fake held SessionStart back and saw the kickoff bytes arrive on stdin", !!hookStart && !!rawKickoff, JSON.stringify([hookStart?.t, rawKickoff?.t]));
    c.check("no kickoff byte reached the engine's stdin before the SessionStart relay began", rawKickoff.t >= hookStart.t, JSON.stringify([hookStart.t, rawKickoff.t]));
  }),

  S("session-stop-escalates-and-reaps-descendants", "a graceful stop of an engine that ignores Ctrl-C escalates to a hard kill, and no process of the session survives", ["POST /api/sessions/:id/stop (hard-kill escalation)", "orphan-free stop invariant"], async (c) => {
    const { s } = await setup(c);
    const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
    await c.api.post(`/api/sessions/${s.id}/input`, { text: "FAKE:IGNORE_INT" });
    await waitFor(() => c.fakeEvents().some((e) => e.ev === "prompt" && e.prompt === "FAKE:IGNORE_INT"), { what: "engine armed to ignore Ctrl-C" });
    await waitFor(async () => (await sessionRow(c, s.id)).busy === false, { what: "idle again" });
    await c.api.post(`/api/sessions/${s.id}/input`, { text: "FAKE:SPAWN_CHILD" });
    const child = await waitFor(() => c.fakeEvents().find((e) => e.ev === "child-spawned"), { what: "engine left a long-lived child" });
    const enginePid = s.boot().pid;
    c.check("the probe is able to see a live process", alive(enginePid) && alive(child.childPid));
    c.status("graceful stop accepted", await c.api.post(`/api/sessions/${s.id}/stop`, {}), 200);
    c.check("the engine that ignores Ctrl-C is stopped anyway", await waitFor(async () => (await sessionRow(c, s.id))?.processState !== "live", { what: "process no longer live after escalation", timeoutMs: 40000 }).then(() => true, () => false));
    c.check("the engine was asked politely first", c.fakeEvents().some((e) => e.ev === "sigint-ignored"));
    await waitFor(async () => (await c.engineGone(enginePid)) && !alive(child.childPid), { what: "engine and its child both gone", timeoutMs: 20000 }).catch(() => {});
    c.eq("neither the engine nor its descendant survives the stop", [!(await c.engineGone(enginePid)), alive(child.childPid)], [false, false]);
    const engineId = s.row.engineSessionId;
    const bootsBefore = c.fakeEvents().filter((e) => e.ev === "boot").length;
    c.status("a hard-killed session still resumes", await c.api.post(`/api/sessions/${s.id}/resume`, {}), 200);
    await waitFor(() => c.fakeEvents().filter((e) => e.ev === "boot").length > bootsBefore, { what: "engine relaunched" });
    const boot = c.fakeEvents().filter((e) => e.ev === "boot").pop();
    c.eq("and resumes with the same engine id", boot.argv[boot.argv.indexOf("--resume") + 1], engineId);
  }),

  S("session-hook-token-required", "POST /internal/hook refuses a missing or wrong per-session token", ["POST /internal/hook"], async (c) => {
    const { s } = await setup(c);
    const none = await postHook(c.daemon, s.id, { hook_event_name: "Stop" }, undefined);
    c.check("missing token -> 403", none.status === 403, `${none.status}`);
    const bad = await postHook(c.daemon, s.id, { hook_event_name: "Stop" }, "not-the-token");
    c.check("wrong token -> 403", bad.status === 403, `${bad.status}`);
    const unknown = await postHook(c.daemon, "00000000-0000-4000-8000-000000000000", { hook_event_name: "Stop" }, "x");
    c.status("a hook for an unknown session is refused like a bad token", unknown, 403);
  }),

  S("session-input-busy-cycle", "composer input reaches the engine and the hook-driven busy flag cycles true -> false", ["POST /api/sessions/:id/input", "UserPromptSubmit/Stop hooks"], async (c) => {
    const { s } = await setup(c);
    c.status("empty text refused", await c.api.post(`/api/sessions/${s.id}/input`, { text: "   " }), 400);
    const r = await c.api.post(`/api/sessions/${s.id}/input`, { text: "judge-ping-1" });
    c.status("input accepted", r, 200);
    await waitFor(() => c.fakeEvents().some((e) => e.ev === "prompt" && e.prompt === "judge-ping-1"), { what: "engine saw the prompt" });
    c.eq("engine received exactly the composer text", c.fakeEvents().filter((e) => e.ev === "prompt").map((e) => e.prompt).filter((x) => x.startsWith("judge-ping")), ["judge-ping-1"]);
    await waitFor(async () => (await sessionRow(c, s.id)).busy === false && c.fakeEvents().some((e) => e.ev === "hook" && e.event === "Stop"), { what: "Stop hook returned the session to idle" });
    c.eq("idle after Stop", (await sessionRow(c, s.id)).busy, false);
  }),

  S("session-stop-resume", "graceful stop leaves a resumable session; resume restarts the engine with --resume <engine id>", ["POST /api/sessions/:id/stop", "POST /api/sessions/:id/resume"], async (c) => {
    const { s } = await setup(c);
    const engineId = s.row.engineSessionId;
    c.status("graceful stop", await c.api.post(`/api/sessions/${s.id}/stop`, {}), 200);
    await waitFor(async () => (await sessionRow(c, s.id))?.processState !== "live", { what: "process no longer live" });
    c.check("not live after stop", (await sessionRow(c, s.id))?.processState !== "live");
    const bootsBefore = c.fakeEvents().filter((e) => e.ev === "boot").length;
    const res = await c.api.post(`/api/sessions/${s.id}/resume`, {});
    c.status("resume", res, 200);
    await waitFor(() => c.fakeEvents().filter((e) => e.ev === "boot").length > bootsBefore, { what: "engine relaunched" });
    const boot = c.fakeEvents().filter((e) => e.ev === "boot").pop();
    c.eq("relaunched with --resume <engine id>", boot.argv[boot.argv.indexOf("--resume") + 1], engineId);
    await waitFor(async () => (await sessionRow(c, s.id))?.processState === "live", { what: "live again" });
  }),

  S("session-unknown-ids", "unknown session ids are refused cleanly across session routes", ["session 404s"], async (c) => {
    const bogus = "00000000-0000-4000-8000-000000000000";
    const stop = await c.api.post(`/api/sessions/${bogus}/stop`, {});
    c.eq("stop of an unknown session is an idempotent ok", [stop.status, stop.json], [200, { ok: true }]);
    const input = await c.api.post(`/api/sessions/${bogus}/input`, { text: "x" });
    c.eq("input to an unknown session is answered 200 but reported undelivered and dropped", [input.status, input.json], [200, { delivered: false, reason: "session-dead", queued: false, deliveryState: "dropped" }]);
    c.status("manager role cannot be forged as run", await c.api.post(`/api/agents/${bogus}/sessions`, { role: "run" }), 400);
  }),

  S("ws-term-attach", "/ws/term streams the engine's PTY bytes and control frames to an authenticated viewer", ["WS /ws/term/:sessionId"], async (c) => {
    const { s } = await setup(c);
    const url = `${c.daemon.wsBase}/ws/term/${s.id}`;
    const ok = await wsCollect(url, { protocols: wsProtocols(c.daemon.token), until: (f) => f.some((x) => x?.binary?.includes("Judge fake Claude Code")) && f.some((x) => x?.type === "geometry") });
    c.check("replay contains the engine's banner bytes", !ok.timedOut, JSON.stringify(ok.frames).slice(0, 300));
    const controls = ok.frames.filter((x) => x && typeof x === "object" && x.type).map((x) => x.type);
    c.check("a geometry control frame is sent", controls.includes("geometry"), controls.join(","));
    let rejected = false;
    try { await wsCollect(url, { timeoutMs: 4000 }); } catch { rejected = true; }
    c.check("unauthenticated upgrade is refused", rejected);
  }),

  S("ws-fleet-deltas", "/ws/fleet says hello then pushes session upserts as sessions start", ["WS /ws/fleet"], async (c) => {
    const p = await c.project();
    const a = await c.agent(p.id);
    const got = await wsCollect(`${c.daemon.wsBase}/ws/fleet`, {
      protocols: wsProtocols(c.daemon.token),
      timeoutMs: 20000,
      onOpen: () => { c.session(a.id).catch(() => {}); },
      until: (f) => f.some((x) => x?.t === "session:upsert" && x.session?.agentId === a.id),
    });
    c.eq("first frame is hello v1", got.frames[0], { t: "hello", v: 1 });
    const up = got.frames.find((x) => x?.t === "session:upsert");
    c.check("a session:upsert for the new session arrived", !!up, JSON.stringify(got.frames).slice(0, 300));
    c.golden("upsert-session-keys", Object.keys(up?.session ?? {}).sort());
  }),
];
