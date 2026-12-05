// B1 MCP round 2: strict arguments and the wake echo (TS tests mcp-strict-args and schedule-wake-time-echo, wake half).
import { S } from "../lib/runner.mjs";
import { waitFor } from "../lib/client.mjs";
import { lead } from "../lib/surfaces.mjs";

const errOf = (d) => (typeof d?.error === "string" ? d.error : "");

export default [
  S("mcp-tools-reject-an-unknown-argument-before-running", "memory_write, wake_me and the Lead's session_message reject an unknown argument with a schema error naming it and a real parameter, and run nothing (no memory written, no wake scheduled, no message queued), while the same call without it still works", ["memory_write", "wake_me", "session_message"], async (c) => {
    const p = await c.project();
    const sess = await c.session((await c.agent(p.id)).id);
    const mcp = c.mcp(sess);
    await mcp.init();
    const text = (r) => JSON.stringify(r.data);
    const keys = async () => (await mcp.call("memory_list", {})).data;

    const ok = await mcp.call("memory_write", { key: "k1", text: "a durable fact" });
    c.check("memory_write with only real arguments works and echoes the key and text", !ok.isError && !errOf(ok.data) && ok.data.key === "k1" && ok.data.text === "a durable fact", text(ok).slice(0, 300));
    const bad = await mcp.call("memory_write", { key: "k2", text: "should never be written", bogus: true });
    c.check("memory_write with an extra argument is a hard rejection", bad.isError === true, text(bad).slice(0, 300));
    c.check("and the rejection names the bad parameter and a real one", text(bad).includes("Unrecognized param(s): bogus. Valid params: key, text"), text(bad).slice(0, 400));
    c.check("and nothing was written under the rejected key", !JSON.stringify(await keys()).includes("k2"), JSON.stringify(await keys()).slice(0, 300));
    c.check("while the accepted write is there", JSON.stringify(await keys()).includes("k1"));

    const wakeOk = await mcp.call("wake_me", { delaySeconds: 60, note: "check the build" });
    c.check("wake_me with only real arguments works and returns a wake id", !wakeOk.isError && !errOf(wakeOk.data) && typeof wakeOk.data.wakeId === "string", text(wakeOk).slice(0, 300));
    const listBefore = await mcp.call("wake_list", {});
    const wakesBefore = listBefore.data;
    c.check("wake_list succeeds and shows exactly that wake", !listBefore.isError && text(listBefore).includes(wakeOk.data.wakeId) && (text(listBefore).match(new RegExp(wakeOk.data.wakeId, "g")) ?? []).length === 1, text(listBefore).slice(0, 400));
    const wakeBad = await mcp.call("wake_me", { delaySeconds: 60, note: "check the build", notes: "typo" });
    c.check("wake_me with an extra argument is a hard rejection", wakeBad.isError === true, text(wakeBad).slice(0, 300));
    c.check("and it names the bad parameter and a real one", text(wakeBad).includes("Unrecognized param(s): notes. Valid params:") && text(wakeBad).includes("delaySeconds"), text(wakeBad).slice(0, 400));
    const listAfter = await mcp.call("wake_list", {});
    c.check("and it scheduled no second wake (wake_list succeeds and is unchanged)", !listAfter.isError && text(listAfter) === text(listBefore), text(listAfter).slice(0, 400));

    const L = await lead(c);
    const target = await c.session((await c.agent(p.id)).id);
    await waitFor(async () => (await c.sessionRow(target.id))?.busy === false, { what: "the target session to be idle" });
    const smOk = await L.call("session_message", { sessionId: target.id, text: "hello from the lead" });
    c.check("control: a session_message with only real arguments is delivered live", !errOf(smOk) && smOk.deliveryStatus === "delivered-live", JSON.stringify(smOk).slice(0, 300));
    await waitFor(() => c.promptsOf(target.id).some((x) => x.includes("hello from the lead")), { what: "the Lead's message to reach the target" });
    await waitFor(async () => (await c.sessionRow(target.id))?.busy === false, { what: "the target session to be idle" });
    const before = c.promptsOf(target.id).length;
    const smBad = await L.raw("session_message", { sessionId: target.id, text: "should be dropped", body: "typo" });
    c.check("the Lead's session_message with an extra argument is a hard rejection", smBad.isError === true, JSON.stringify(smBad.data).slice(0, 300));
    c.check("and it names the bad parameter and a real one", JSON.stringify(smBad.data).includes("Unrecognized param(s): body. Valid params: sessionId, text"), JSON.stringify(smBad.data).slice(0, 400));
    await waitFor(async () => (await c.sessionRow(target.id))?.busy === false, { what: "the target session to be idle" });
    c.eq("and nothing more reached the target session", c.promptsOf(target.id).length, before);
  }),

  S("mcp-schedule-tools-echo-the-local-fire-time-and-the-server-clock", "a manager's schedule_create and schedule_update keep every stored field of the schedule as it is, and add the local rendering of the next fire time and the server's own now stamp (UTC and local), with no local last-fired time while the schedule has never fired", ["schedule_create", "schedule_update", "schedule_get"], async (c) => {
    const mgr = await c.manager();
    const t0 = Date.now();
    const created = (await mgr.orch.call("schedule_create", { agentId: mgr.agent.id, cron: "0 9 * * *", name: "Morning brief" })).data;
    const t1 = Date.now();
    c.check("the schedule is created", !errOf(created) && typeof created.id === "string", JSON.stringify(created).slice(0, 300));
    const stored = async () => (await mgr.orch.call("schedule_get", { scheduleId: created.id })).data;
    const fields = ["id", "agentId", "cron", "enabled", "kind", "prompt", "createdAt", "name"];
    const before = await stored();
    c.check("the echo keeps every stored field of the schedule as it is", fields.every((k) => created[k] === before[k]) && created.cron === "0 9 * * *" && created.name === "Morning brief", JSON.stringify([created, before]).slice(0, 500));
    c.check("it keeps the UTC next fire time as stored", typeof created.nextFireAt === "string" && created.nextFireAt === before.nextFireAt, JSON.stringify([created.nextFireAt, before.nextFireAt]));
    c.check("it adds a non-empty local rendering of the next fire time", typeof created.nextFireAtLocal === "string" && created.nextFireAtLocal.length > 0, JSON.stringify(created).slice(0, 300));
    const now = new Date(created.now).getTime();
    c.check("it adds the server's now as UTC ISO, within the span of the call", !Number.isNaN(now) && now >= t0 - 2000 && now <= t1 + 2000, JSON.stringify([created.now, t0, t1]));
    c.check("and a non-empty local rendering of it", typeof created.nowLocal === "string" && created.nowLocal.length > 0, JSON.stringify(created).slice(0, 300));
    c.check("a schedule that has never fired gets no local last-fired time", !("lastFiredAtLocal" in created), JSON.stringify(created).slice(0, 300));

    const updated = (await mgr.orch.call("schedule_update", { scheduleId: created.id, cron: "30 10 * * *" })).data;
    const after = await stored();
    c.check("schedule_update echoes the recomputed UTC next fire time as stored, which moved", !errOf(updated) && updated.nextFireAt === after.nextFireAt && updated.nextFireAt !== created.nextFireAt, JSON.stringify([updated.nextFireAt, after.nextFireAt, created.nextFireAt]));
    c.check("alongside its local twin", typeof updated.nextFireAtLocal === "string" && updated.nextFireAtLocal.length > 0, JSON.stringify(updated).slice(0, 300));
  }),

  S("mcp-wake-me-echoes-the-server-clock", "wake_me keeps its wake id and UTC time, adds a local rendering of the wake time and the server's own now stamp (UTC and local) that matches the moment of the call, and rejects a wake in the past with an error that carries the same stamp", ["wake_me"], async (c) => {
    const p = await c.project();
    const mcp = c.mcp(await c.session((await c.agent(p.id)).id));
    await mcp.init();
    const t0 = Date.now();
    const r = (await mcp.call("wake_me", { delaySeconds: 120, note: "echo" })).data;
    const t1 = Date.now();
    c.check("the wake keeps an id and its UTC time", typeof r.wakeId === "string" && r.wakeId.length > 0 && !Number.isNaN(new Date(r.wakeAt).getTime()), JSON.stringify(r).slice(0, 300));
    c.check("it adds a non-empty local rendering of the wake time", typeof r.wakeAtLocal === "string" && r.wakeAtLocal.length > 0, JSON.stringify(r).slice(0, 300));
    const now = new Date(r.now).getTime();
    c.check("it adds the server's now as UTC ISO, within the span of the call", !Number.isNaN(now) && now >= t0 - 2000 && now <= t1 + 2000, JSON.stringify([r.now, t0, t1]));
    c.check("and a non-empty local rendering of it", typeof r.nowLocal === "string" && r.nowLocal.length > 0, JSON.stringify(r).slice(0, 300));
    const delta = new Date(r.wakeAt).getTime() - now;
    c.check("the wake time is the requested delay after that stamp", Math.abs(delta - 120_000) < 3000, String(delta));
    const past = (await mcp.call("wake_me", { wakeAt: new Date(Date.now() - 3_600_000).toISOString(), note: "in the past" })).data;
    c.check("a wake in the past is refused saying how soon it must be", /at least/.test(errOf(past)), JSON.stringify(past).slice(0, 300));
    c.check("and the refusal carries the server-now stamp", typeof past.now === "string" && !Number.isNaN(new Date(past.now).getTime()) && typeof past.nowLocal === "string", JSON.stringify(past).slice(0, 300));
  }),
];
