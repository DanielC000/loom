// B1 DB round 4, schedules (TS test schedule-update-recompute): a cron change recomputes the next fire time from now, never from the stored one.
import { S } from "../lib/runner.mjs";

export default [
  S("db-schedule-update-recomputes-the-next-fire-from-now-only-on-a-cron-change", "a manager's schedule_update with a new cron sets the next fire to the next matching minute after the edit, not after the previously stored time (a schedule stored a long way out is pulled in), a second cron edit anchors to its own moment, and an edit of only enabled, prompt or name leaves the stored next fire alone", ["schedule_create", "schedule_update", "schedule_get"], async (c) => {
    const mgr = await c.manager();
    const call = async (tool, args) => { const r = await mgr.orch.call(tool, args); if (r.isError) throw new Error(`${tool}: ${JSON.stringify(r.data)}`); return r.data; };
    const created = await call("schedule_create", { agentId: mgr.agent.id, cron: "0 0 1 1 *" });
    const stale = new Date(created.nextFireAt).getTime();
    c.check("(setup) the stored next fire is more than ten minutes out", stale - Date.now() > 10 * 60_000, created.nextFireAt);

    // the exact next matching minute after the daemon's own "now", which lies between the two reads: both candidates are accepted only when a minute boundary falls in between
    const nextMatch = (from, matches) => { let t = Math.floor(from / 60_000) * 60_000 + 60_000; while (!matches(new Date(t).getMinutes())) t += 60_000; return t; };
    const edit = async (cron, matches) => {
      const before = Date.now();
      const updated = await call("schedule_update", { scheduleId: created.id, cron });
      const after = Date.now();
      return { updated, got: new Date(updated.nextFireAt).getTime(), wanted: [...new Set([nextMatch(before, matches), nextMatch(after, matches)])] };
    };
    const first = await edit("0 * * * *", (m) => m === 0);
    c.eq("a cron change lands exactly on the next top of the hour after the edit, well before the stored time", [first.wanted.includes(first.got), first.got < stale, first.updated.cron], [true, true, "0 * * * *"]);
    c.eq("the stored schedule agrees", (await call("schedule_get", { scheduleId: created.id })).nextFireAt, first.updated.nextFireAt);
    const second = await edit("*/7 * * * *", (m) => m % 7 === 0);
    c.eq("a second cron change lands exactly on the next seven-minute mark after its own moment, not after the first result", [second.wanted.includes(second.got), second.updated.cron], [true, "*/7 * * * *"]);

    const kept = (await call("schedule_get", { scheduleId: created.id })).nextFireAt;
    c.eq("an edit of only enabled leaves the next fire alone", (await call("schedule_update", { scheduleId: created.id, enabled: false })).nextFireAt, kept);
    c.eq("an edit of only the prompt leaves it alone", (await call("schedule_update", { scheduleId: created.id, prompt: "custom prompt" })).nextFireAt, kept);
    c.eq("an edit of only the name leaves it alone", (await call("schedule_update", { scheduleId: created.id, name: "renamed" })).nextFireAt, kept);
  }),
];
