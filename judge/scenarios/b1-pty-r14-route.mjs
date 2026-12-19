// B1 pty round 14 (TS test pty-route-coalesce, case E, in-app analogue): a usage-cap park of a companion's owner turn replays that turn with its original reply-to route and owner text.
// The cap is a StopFailure hook on the idle companion (the seam b1-rest-r4-ratelimit.mjs uses) and the watcher's own resume replays the held turn. The turn is a board_relocate the fake engine calls inside it: that tool refuses, on every call, a turn that has no owner text and then one that has no reply-to route, and only ever proposes, so the replay moves nothing and a replay that dropped either one answers an error instead of the proposal the first run got.
// The telegram route of the TS test needs a second channel that the judge cannot drive; cases A-D of that test stay not asserted.
import { postHook, waitFor } from "../lib/client.mjs";
import { rig } from "../lib/companion.mjs";
import { S } from "../lib/runner.mjs";

export default [
  S("pty-companion-turn-killed-by-a-usage-cap-is-replayed-with-its-reply-route-and-owner-text", "a companion's in-app owner turn that a usage-cap park interrupted is typed again by the watcher's resume and its tool call is proposed again, not refused for a missing route or missing owner text", ["POST /api/internal/hook", "PATCH /api/platform/config", "board_relocate", "GET /api/companion/messages/:sessionId"], async (c) => {
    c.status("(setup) a zero reset buffer", await c.api.patch("/api/platform/config", { config: { rateLimit: { resetBufferMs: 0 } } }), 200);
    const P = await c.project();
    const Q = await c.project();
    const card = (await c.api.post(`/api/projects/${P.id}/tasks`, { title: "feat(judge): card the replayed turn would move" })).json;
    const R = await rig(c, [{ capability: "board-reach", mode: "act", projectId: P.id }, { capability: "board-reach", mode: "act", projectId: Q.id }]);
    const results = () => c.eventsOfBoot(c.bootOf(R.sid)).filter((e) => e.ev === "mcp-result" && e.tool === "board_relocate");
    const verdict = (r) => { const text = r.out?.result?.content?.find((x) => x.type === "text")?.text; try { return JSON.parse(text); } catch { return text ?? r.out?.error ?? r.out; } };
    const typed = () => c.promptsOf(R.sid).filter((p) => p.startsWith("FAKE:MCP loom-orchestration board_relocate")).length;

    const first = await R.turn("board_relocate", { taskId: card.id, toProject: Q.id });
    c.eq("(setup) the first run of the owner's turn is only proposed", [first.status, first.error ?? null], ["proposed", null]);
    await waitFor(async () => (await c.sessionRow(R.sid)).busy === false, { what: "the companion's first turn ended" });
    c.eq("(setup) the owner's line was typed once", typed(), 1);

    const token = c.hookToken({ boot: () => c.bootOf(R.sid) });
    c.eq("(setup) the cap is accepted", (await postHook(c.daemon, R.sid, { hook_event_name: "StopFailure", error: "rate_limit", resetsAt: Math.floor(Date.now() / 1000) }, token)).status, 200);
    await waitFor(() => results().length >= 2, { what: "the replayed turn's tool result", timeoutMs: 60000 });
    c.eq("the owner's line was typed a second time by the resume", typed(), 2);
    const replayed = verdict(results().at(1));
    c.eq("the replayed turn's call reaches the pending proposal's confirm step, so it has its owner text and route", [replayed?.status, replayed?.error], ["confirm-mismatch", "that doesn't contain the exact confirm token — ask the owner to reply again with it verbatim"]);
    c.eq("and the card has not moved", [(await c.api.get(`/api/projects/${P.id}/tasks`)).json.some((t) => t.id === card.id), (await c.api.get(`/api/projects/${Q.id}/tasks`)).json.length], [true, 0]);
    await R.close();
  }, { own: true, env: { LOOM_RATE_LIMIT_WATCH_INTERVAL_MS: "5000" } }),
];
