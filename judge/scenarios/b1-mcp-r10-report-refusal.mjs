// B1 MCP round 10: how a refused done report words its preview of queued direction (TS test worker-report-refusal-preview).
import { eventsOf } from "../lib/never-started.mjs";
import { waitFor } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";

const PREVIEW = "[preview only — full text arrives when you end this turn; do not act on this fragment]";
const HEADER = "[loom:from-manager]";
const BODY = "STOP — the design changed, redo the auth flow against the new schema";
const TAIL = "TAILMARKER-BEYOND-THE-CUT";

export default [
  S("mcp-refused-done-report-previews-queued-direction-as-a-marked-fragment-without-the-delivery-header-and-leaves-the-queue-untouched", "a done report refused while manager direction is queued previews each queued instruction marked as a preview only, cut with an ellipsis, without the manager frame header and with the instruction's own words, names the live queue depth beside the manager-authored count, words the same unchanged set again as refused again and a changed set as a new refusal, and leaves the queued entries byte for byte as they were and still framed", ["worker_report", "worker_message", "GET /api/sessions/:id/queue", "GET /api/orchestration/events"], async (c) => {
    const mgr = await c.manager();
    const w = await c.worker(mgr, { title: "feat(judge): refusal preview" });
    const wmcp = await w.mcp("loom-orchestration");
    await c.idle(w.id);
    c.status("(setup) the worker is given a long turn", await c.api.post(`/api/sessions/${w.id}/input`, { text: "FAKE:SLEEP 120000" }), 200);
    await waitFor(() => c.eventsOfBoot(c.bootOf(w.id)).some((e) => e.ev === "sleep-start"), { what: "the worker in its long turn" });
    const queued = async () => (await c.api.get(`/api/sessions/${w.id}/queue`)).json.pending.map((q) => q.text);
    const long = `LONGDIRECTION ${"x".repeat(520)} ${TAIL}`;
    for (const text of [BODY, long]) c.check("(setup) the direction is queued behind the turn", (await mgr.orch.call("worker_message", { workerSessionId: w.id, text })).data.queued === true, text.slice(0, 40));
    c.status("(setup) the human composer adds an entry from another sender", await c.api.post(`/api/sessions/${w.id}/input`, { text: "HUMAN ENTRY FROM THE COMPOSER" }), 200);
    const before = await queued();
    c.eq("(setup) the queue holds both framed directions and the human entry", before.length, 3);
    c.check("(control) the queued directions do carry the manager header, so its absence below is the preview's doing", before.filter((t) => t.startsWith(HEADER)).length === 2, JSON.stringify(before.map((t) => t.slice(0, 30))));
    const eventTexts = async () => (await eventsOf(c, "session_message_queued")).filter((e) => e.workerSessionId === w.id).map((e) => e.detail?.text).sort();
    const recordsBefore = await eventTexts();

    const first = (await wmcp.call("worker_report", { status: "done", summary: "premature", noChanges: true })).data;
    c.eq("(1) the report is refused", [first.reported, first.refused], [false, true]);
    const err = String(first.error);
    c.eq("(1) each of the two queued instructions is previewed with the preview-only marker", err.split(PREVIEW).length - 1, 2);
    c.check("(2) the preview carries no manager frame header", !err.includes(HEADER), err);
    c.check("(3) the instruction's own words are shown", err.includes(BODY), err);
    c.check("(3) a long instruction is cut with an ellipsis before its tail", err.includes("LONGDIRECTION") && err.includes("…") && !err.includes(TAIL), err);
    c.check("(4) the error names the live queue depth and the entries beyond the manager's", err.includes("holds 3 entries right now (1 more from other senders or Loom's own nudges"), err);
    c.check("(5) the first refusal of this set is not worded as a repeat", !err.includes("(again)"), err);

    const second = (await wmcp.call("worker_report", { status: "done", summary: "premature again", noChanges: true })).data;
    c.check("(5) the same set refused again is worded as refused again, unchanged since the last refusal", second.refused === true && String(second.error).includes("REFUSED (again)") && String(second.error).includes("unchanged since your last refusal"), JSON.stringify(second).slice(0, 400));
    c.check("(5) and still previews the instructions without the header", String(second.error).split(PREVIEW).length - 1 === 2 && !String(second.error).includes(HEADER), String(second.error));

    c.eq("(6) the queued entries are exactly as they were after two refusals", await queued(), before);
    c.eq("(6) and so are the durable records of the queued messages", await eventTexts(), recordsBefore);

    c.check("(setup) a third direction is queued", (await mgr.orch.call("worker_message", { workerSessionId: w.id, text: "A THIRD DIRECTION" })).data.queued === true, "third");
    const third = (await wmcp.call("worker_report", { status: "done", summary: "premature once more", noChanges: true })).data;
    c.check("(5) a changed set is refused as a new refusal, not as a repeat", third.refused === true && !String(third.error).includes("(again)") && String(third.error).includes("A THIRD DIRECTION"), JSON.stringify(third).slice(0, 400));
  }),
];
