// B1 REST round 8, hook row engine-session-rotation (TS test): a second SessionStart hook with another engine session id for the same live session, posted with the session's real hook token as the engine would, moves the tracked engine session id, files one durable event per rotation and makes the context measurement follow the new transcript. Events are read by the session's own manager id, which for a session with no parent is its own id, never through the kinds filter (that one is global).
import fs from "node:fs";
import path from "node:path";
import { postHook, waitFor } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";
import { setContext } from "../lib/usage.mjs";

const rotations = async (c, id) => (await c.api.get(`/api/orchestration/events?managerId=${id}`)).json.filter((e) => e.kind === "engine_session_rotated" && e.workerSessionId === id);

export default [
  S("hook-engine-session-rotation-moves-the-tracked-id-files-one-event-per-rotation-and-follows-the-new-transcript", "a second SessionStart hook with a different engine session id moves the session's tracked engine session id, files exactly one engine_session_rotated event naming the old and new ids under the session as its own manager with no card, a repeat of the same id files none, a further rotation files another naming the previous one, and after a rotation the daemon measures context from the new engine session's transcript rather than the abandoned one", ["POST /internal/hook", "GET /api/sessions", "GET /api/orchestration/events"], async (c) => {
    const p = await c.project();
    const sess = await c.session((await c.agent(p.id)).id);
    const token = c.hookToken(sess);
    const first = (await c.sessionRow(sess.id)).engineSessionId;
    const post = (hook) => postHook(c.daemon, sess.id, { cwd: p.repoPath, ...hook }, token);
    const settle = async (ok, ms) => { try { return await waitFor(async () => ((await ok()) || null), { what: "the daemon to settle", timeoutMs: ms }); } catch { return null; } };
    const trackedId = async (id) => { await settle(async () => (await c.sessionRow(sess.id))?.engineSessionId === id, 8000); return (await c.sessionRow(sess.id)).engineSessionId; };
    const eventsAfter = async (n) => { await settle(async () => (await rotations(c, sess.id)).length >= n, 8000); return rotations(c, sess.id); };
    c.check("(setup) the first SessionStart captured an engine session id", typeof first === "string" && first.length > 0, String(first));
    c.eq("(1) a first capture filed no rotation", await rotations(c, sess.id), []);

    await setContext(c, sess.id, { inputTokens: 1000, model: "claude-judge-model" });
    c.eq("(2) the context is measured from the first engine session's transcript", (await c.sessionRow(sess.id)).ctxInputTokens, 1000);

    const second = c.uniq("engine-b");
    c.eq("(3) the rotating hook is accepted", (await post({ hook_event_name: "SessionStart", session_id: second })).status, 200);
    const movedTo = await trackedId(second);
    const one = await eventsAfter(1);
    c.eq("(3) the tracked id moved and exactly one event names the old and the new id", [movedTo, one.length, one[0]?.detail], [second, 1, { previousEngineSessionId: first, newEngineSessionId: second, projectId: p.id }]);
    c.eq("(3) it is filed under the session as its own manager with no card", [one[0]?.managerSessionId, one[0]?.workerSessionId, one[0]?.taskId], [sess.id, sess.id, null]);

    const dir = (() => { const root = path.join(c.daemon.sandboxHome, ".claude", "projects"); return fs.readdirSync(root).map((d) => path.join(root, d)).find((d) => fs.existsSync(path.join(d, `${first}.jsonl`))); })();
    const line = { type: "assistant", uuid: c.uniq("usage"), timestamp: new Date().toISOString(), sessionId: second, message: { role: "assistant", model: "claude-judge-model", content: [{ type: "text", text: "judge rotated usage" }], usage: { input_tokens: 10, cache_read_input_tokens: 150000, cache_creation_input_tokens: 0, output_tokens: 1 } } };
    fs.writeFileSync(path.join(dir, `${second}.jsonl`), `${JSON.stringify(line)}\n`);
    c.eq("(4) a Stop for the rotated-to engine session is accepted", (await post({ hook_event_name: "Stop", session_id: second })).status, 200);
    await settle(async () => (await c.sessionRow(sess.id)).ctxInputTokens === 150010, 8000);
    c.eq("(4) the context is read from the rotated-to transcript, input plus cache read, not the abandoned one", (await c.sessionRow(sess.id)).ctxInputTokens, 150010);

    c.eq("(5) a repeat SessionStart with the same id is accepted", (await post({ hook_event_name: "SessionStart", session_id: second })).status, 200);
    const third = c.uniq("engine-c");
    c.eq("(5) a further rotation is accepted", (await post({ hook_event_name: "SessionStart", session_id: third })).status, 200);
    c.eq("(5) the tracked id moved to the third", await trackedId(third), third);
    const two = await eventsAfter(2);
    c.eq("(5) the repeat filed nothing: the two events are first-to-second and second-to-third, in that order", two.map((e) => e.detail), [{ previousEngineSessionId: first, newEngineSessionId: second, projectId: p.id }, { previousEngineSessionId: second, newEngineSessionId: third, projectId: p.id }]);
  }),
];
