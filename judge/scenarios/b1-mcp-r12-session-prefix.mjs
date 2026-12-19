// B1 MCP round 12: the Lead's session_message, session_reap and session_stop take a full session id or an unambiguous 8-character prefix (TS test platform-session-id-prefix).
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { tempDir } from "../lib/daemon.mjs";
import { editLive } from "../lib/legacy-db.mjs";
import { lead } from "../lib/surfaces.mjs";
import { waitFor } from "../lib/client.mjs";
import { own } from "../lib/runner.mjs";

const TOO_SHORT = "ambiguous or too-short session id-prefix — pass the full session UUID";
const ONE = "dddddddd-aaaa-4a1a-8000-000000000001";
const TWO = "dddddddd-bbbb-4a1a-8000-000000000002";
const AMBIGUOUS = `ambiguous session id-prefix 'dddddddd' — it matches ${ONE}, ${TWO}; pass more characters or the full id`;

export default [
  own("mcp-the-lead-resolves-an-eight-character-session-prefix-for-message-reap-and-stop-and-names-an-ambiguous-one", "session_message, session_reap and session_stop on the Lead each act on the session an eight-character prefix names, refuse a prefix two sessions share with an error naming both in id order, refuse a prefix shorter than eight characters with the too-short error, and answer session not found for an unknown id", ["session_message", "session_reap", "session_stop", "GET /api/sessions/:id"], async (c) => {
    const L = await lead(c);
    const mgr = await c.manager();
    const worker = await c.worker(mgr, { title: "feat(judge): prefix reap target" });
    await c.idle(worker.id);
    await c.idle(mgr.sess.id);
    const target = mgr.sess;
    editLive(c, (db) => {
      const base = db.prepare("SELECT * FROM sessions WHERE id = ?").get(target.id);
      for (const id of [ONE, TWO]) {
        const row = { ...base, id, engine_session_id: null, process_state: "exited" };
        const cols = Object.keys(row);
        db.prepare(`INSERT INTO sessions (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`).run(...cols.map((k) => row[k]));
      }
    });
    const listed = (await c.api.get("/api/sessions")).json;
    c.eq("(setup) the two planted sessions share the prefix and exist", [ONE.slice(0, 8) === TWO.slice(0, 8), ...[ONE, TWO].map((id) => listed.some((s) => s.id === id))], [true, true, true]);

    const msg = await L.call("session_message", { sessionId: target.id.slice(0, 8), text: "hello via prefix" });
    await waitFor(() => c.promptsOf(target.id).some((p) => p.includes("hello via prefix")), { what: "the prefixed message reaching the full-id session's engine", timeoutMs: 30000 }).catch(() => null);
    c.eq("session_message: the prefix reaches the session it names, answered delivered-live with no error", [msg.error ?? null, msg.deliveryStatus, c.promptsOf(target.id).filter((p) => p.includes("hello via prefix")).length], [null, "delivered-live", 1]);

    const strays = [];
    const controlDir = tempDir("judge-r13-reap-control-");
    const stray = (cwd, tag) => {
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", tag], { cwd, stdio: "ignore", windowsHide: true });
      strays.push(child);
      return child;
    };
    const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    try {
      const inside = stray(worker.worktreePath, path.join(worker.worktreePath, "judge-r13-stray-marker"));
      const outside = stray(controlDir, path.join(controlDir, "judge-r13-stray-marker"));
      await waitFor(() => inside.pid && outside.pid && alive(inside.pid) && alive(outside.pid), { what: "both stray children running", timeoutMs: 10000 });
      const reapByPrefix = await L.call("session_reap", { sessionId: worker.id.slice(0, 8) });
      await waitFor(() => !alive(inside.pid), { what: "the stray inside the worker's worktree ended", timeoutMs: 15000 }).catch(() => null);
      const reapByFull = await L.call("session_reap", { sessionId: worker.id });
      c.eq("prefix reap names the in-worktree stray (read dead after the later full-id reap) and not the stray rooted elsewhere (read alive)", [reapByPrefix.error ?? null, reapByPrefix.killedPids?.includes(inside.pid), alive(inside.pid), reapByPrefix.killedPids?.includes(outside.pid), alive(outside.pid)], [null, true, false, false, true]);
      c.eq("session_reap: the full-id call answers without an error and the same keys, and names no pid the prefix call already killed", [reapByFull.error ?? null, Object.keys(reapByFull).sort(), reapByFull.killedPids?.includes(inside.pid)], [null, Object.keys(reapByPrefix).sort(), false]);
    } finally {
      await Promise.all(strays.map((child) => new Promise((resolve) => {
        if (!child.pid || !alive(child.pid)) return resolve();
        child.once("exit", resolve);
        child.kill();
      })));
      fs.rmSync(controlDir, { recursive: true, force: true });
    }

    const stop = await L.call("session_stop", { sessionId: target.id.slice(0, 8), mode: "hard" });
    await waitFor(async () => (await c.sessionRow(target.id)).processState !== "live", { what: "the prefixed stop ending the session", timeoutMs: 40000 }).catch(() => null);
    c.eq("session_stop: the prefix stops the session it names, answers its full id and the session leaves live", [stop.error ?? null, stop.stopped, stop.sessionId, (await c.sessionRow(target.id)).processState !== "live"], [null, true, target.id, true]);

    for (const tool of ["session_message", "session_reap", "session_stop"]) {
      const extra = tool === "session_message" ? { text: "x" } : {};
      c.eq(`${tool}: a prefix two sessions share errors naming both, a prefix under eight characters errors too-short, and an unknown id errors session not found`, [
        (await L.call(tool, { sessionId: "dddddddd", ...extra })).error,
        (await L.call(tool, { sessionId: worker.id.slice(0, 4), ...extra })).error,
        (await L.call(tool, { sessionId: "ffffffff-doesnotexist", ...extra })).error,
      ], [AMBIGUOUS, TOO_SHORT, "session not found"]);
    }
  }),
];
