// B1 REST/hook round 5, usage-limit detection (TS test usage-limit-detect, part 2 and the detection and park maths it pins in process): which StopFailure hooks park a live session, for how long, and what the account-wide latch records.
import fs from "node:fs";
import path from "node:path";
import { postHook, waitFor } from "../lib/client.mjs";
import { own } from "../lib/runner.mjs";

const HOUR_MS = 3600 * 1000;
const FIVE_HOURS_MS = 5 * HOUR_MS;
const RESET_BUFFER_MS = 10_000;
const CLOCK_SLACK_MS = 1000;

export default [
  own("hook-usage-limit-detect-parks-only-a-rate-limit-failure-for-the-default-window-or-the-reset-plus-buffer", "a billing-error StopFailure and a clean Stop park nothing and arm no latch, a StopFailure whose error text only mentions a 429 parks its session for exactly the five-hour default and arms the latch, and one that carries a reset parks it until the reset plus ten seconds and records that reset", ["POST /api/internal/hook", "GET /api/usage/limits", "GET /api/sessions"], async (c) => {
    const p = await c.project();
    const mk = async (name) => {
      const agent = (await c.api.post(`/api/projects/${p.id}/agents`, { name, startupPrompt: "judge usage turn" })).json;
      const s = await c.session(agent.id);
      await c.idle(s.id);
      return { ...s, token: c.hookToken(s) };
    };
    const [a, b, d, e] = [await mk("limit-clean"), await mk("limit-text"), await mk("limit-reset"), await mk("limit-far-reset")];
    const latchFile = path.join(c.daemon.loomHome, "tmp", "claude-usage.json");
    const latch = () => { try { return JSON.parse(fs.readFileSync(latchFile, "utf8")); } catch { return {}; } };
    const armed = async () => (await c.api.get("/api/usage/limits")).json.usageHoldArmed;
    const state = async (s) => { const r = await c.sessionRow(s.id); return [r.rateLimitedUntil ?? null, r.busy, r.lastError ?? null]; };
    const parkOf = (s) => waitFor(async () => { const r = await c.sessionRow(s.id); return r.rateLimitedUntil ? r : null; }, { what: `${s.id} parks`, timeoutMs: 8000 }).catch(() => c.sessionRow(s.id));
    const fire = (s, hook) => postHook(c.daemon, s.id, hook, s.token);
    const before = await state(a);
    c.eq("(setup) an idle session reads no park and no error, and no latch is armed and no latch file exists", [before[0], before[1], before[2], await armed(), fs.existsSync(latchFile)], [null, false, null, false, false]);

    const busyThen = async (hook) => {
      await fire(a, { hook_event_name: "UserPromptSubmit", prompt: "judge usage probe" });
      await waitFor(async () => (await c.sessionRow(a.id)).busy === true, { what: "the probe turn marks the session busy", timeoutMs: 10000 });
      const accepted = (await fire(a, hook)).status;
      await waitFor(async () => (await c.sessionRow(a.id)).busy === false, { what: `the ${hook.hook_event_name} hook is processed and ends the turn`, timeoutMs: 10000 });
      return accepted;
    };
    c.eq("(1) a billing-error StopFailure is accepted and ends the turn it was sent into", await busyThen({ hook_event_name: "StopFailure", error: "billing_error" }), 200);
    c.eq("(1) a clean Stop is accepted and ends the turn it was sent into", await busyThen({ hook_event_name: "Stop" }), 200);
    c.eq("(1) neither parks the session, leaves an error on it, arms the latch or writes the latch file", [await state(a), await armed(), fs.existsSync(latchFile)], [before, false, false]);

    const t0 = Date.now();
    c.eq("(2) a StopFailure whose error is only the text 429 too many requests is accepted", (await fire(b, { hook_event_name: "StopFailure", error: "429 too many requests" })).status, 200);
    const parked = await parkOf(b);
    const t1 = Date.now();
    const untilMs = Date.parse(parked.rateLimitedUntil ?? "");
    c.check("(2) the text-matched failure parks the session for the five-hour default from the hook, to within a second of the window of the call", untilMs >= t0 - CLOCK_SLACK_MS + FIVE_HOURS_MS && untilMs <= t1 + CLOCK_SLACK_MS + FIVE_HOURS_MS, `${parked.rateLimitedUntil} vs ${new Date(t0 + FIVE_HOURS_MS).toISOString()}..${new Date(t1 + FIVE_HOURS_MS).toISOString()}`);
    c.eq("(2) the parked session stays not busy and its error names the usage limit and its resume instant", [parked.busy, parked.lastError], [false, `usage limit — resumes ${parked.rateLimitedUntil}`]);
    c.eq("(2) the latch is armed and the file records a hit time but no reset", [await armed(), typeof latch().lastRateLimitAt, "lastResetsAt" in latch()], [true, "string", false]);
    c.eq("(2) the other session is still not parked", (await state(a))[0], null);

    const resetsAt = Math.floor(Date.now() / 1000) + 2 * 3600;
    c.eq("(3) a rate_limit StopFailure carrying a reset is accepted", (await fire(d, { hook_event_name: "StopFailure", error: "rate_limit", resetsAt })).status, 200);
    const withReset = await parkOf(d);
    c.eq("(3) it parks the session until exactly the reset plus the ten second buffer", withReset.rateLimitedUntil, new Date(resetsAt * 1000 + RESET_BUFFER_MS).toISOString());
    c.eq("(3) a reset inside the six hour recency window is not written to the latch file, which stays armed by its hit time", [await armed(), "lastResetsAt" in latch()], [true, false]);

    const farReset = Math.floor(Date.now() / 1000) + 8 * 3600;
    c.eq("(4) a rate_limit StopFailure carrying a reset eight hours out is accepted", (await fire(e, { hook_event_name: "StopFailure", error: "rate_limit", resetsAt: farReset })).status, 200);
    c.eq("(4) it parks that session until exactly the reset plus the ten second buffer", (await parkOf(e)).rateLimitedUntil, new Date(farReset * 1000 + RESET_BUFFER_MS).toISOString());
    c.eq("(4) the latch file now records that far reset, exactly, and the latch is armed", [latch().lastResetsAt, await armed()], [new Date(farReset * 1000).toISOString(), true]);
  }),
];
