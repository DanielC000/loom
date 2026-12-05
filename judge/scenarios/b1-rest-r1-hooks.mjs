// B1 REST round 1, hook rows: what the daemon makes of the engine's own hook posts (TS tests instructions-loaded-hook, tool-attribution-join). Posted with the session's real hook token.
import { postHook, waitFor } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";

const loaded = async (c, managerId) => (await c.api.get(`/api/orchestration/events?managerId=${managerId}&kinds=instructions_loaded`)).json;
const loadedBy = async (c, workerId) => (await loaded(c, workerId)).filter((e) => e.workerSessionId === workerId);
const hookOf = (c, id) => c.hookToken({ boot: () => c.bootOf(id) });
const subagentCall = (sessionId, tool) => ({ hook_event_name: "PreToolUse", session_id: "eng", tool_name: tool, tool_use_id: "toolu_judge", agent_id: "sub-judge", agent_type: "Explore" });

export default [
  S("hook-instructions-loaded-files-one-event-per-distinct-load", "an InstructionsLoaded hook files one instructions_loaded event naming the session, its manager and card with exactly the loaded file's fields, a repeat of the same file, memory type and reason files nothing, a different reason or file files another, optional fields the hook omits are absent, and a parentless session is its own manager", ["POST /internal/hook", "GET /api/orchestration/events"], async (c) => {
    const mgr = await c.manager();
    const w = await c.worker(mgr);
    const token = hookOf(c, w.id);
    const post = (hook) => postHook(c.daemon, w.id, { hook_event_name: "InstructionsLoaded", session_id: "eng-judge", ...hook }, token);
    const base = { file_path: "/repo/CLAUDE.md", memory_type: "Project", load_reason: "session_start" };
    const full = { ...base, globs: ["**/*.md"], trigger_file_path: "/repo/src/x.ts", parent_file_path: "/repo/.claude/rules/x.md", agent_id: "agent-1", agent_type: "general-purpose", transcript_path: "/t/x.jsonl", cwd: "/repo", scratchpad_dir: "/s", prompt_id: "p1", effort: "high" };
    c.eq("the hook is accepted", (await post(full)).status, 200);
    const rows = await waitFor(async () => { const r = await loaded(c, mgr.sess.id); return r.length >= 1 ? r : null; }, { what: "the instructions_loaded event" });
    c.eq("exactly one event is filed", rows.length, 1);
    c.eq("it is filed against the worker, its manager and its card", [rows[0].workerSessionId, rows[0].managerSessionId, rows[0].taskId], [w.id, mgr.sess.id, w.task.id]);
    c.eq("its detail is exactly the loaded file's fields, none of the hook's other base fields", rows[0].detail, { filePath: "/repo/CLAUDE.md", memoryType: "Project", loadReason: "session_start", globs: ["**/*.md"], triggerFilePath: "/repo/src/x.ts", parentFilePath: "/repo/.claude/rules/x.md", agentId: "agent-1", agentType: "general-purpose" });

    c.eq("a repeat of the same file, type and reason is accepted", (await post(base)).status, 200);
    c.eq("a different load reason for the same file is accepted", (await post({ ...base, load_reason: "compact" })).status, 200);
    c.eq("a different file is accepted", (await post({ ...base, file_path: "/repo/nested/CLAUDE.md" })).status, 200);
    c.eq("a different memory type is accepted", (await post({ ...base, memory_type: "User" })).status, 200);
    const minimal = await post({ file_path: "/x/AGENTS.md", memory_type: "Local", load_reason: "include" });
    c.eq("a hook with no optional fields is accepted", minimal.status, 200);
    const after = await waitFor(async () => { const r = await loaded(c, mgr.sess.id); return r.length >= 5 ? r : null; }, { what: "the later events", timeoutMs: 6000 }).catch(() => loaded(c, mgr.sess.id));
    c.eq("the repeat filed nothing: one event per distinct (file, type, reason)", after.map((e) => `${e.detail.filePath}|${e.detail.memoryType}|${e.detail.loadReason}`).sort(), ["/repo/CLAUDE.md|Project|compact", "/repo/CLAUDE.md|Project|session_start", "/repo/CLAUDE.md|User|session_start", "/repo/nested/CLAUDE.md|Project|session_start", "/x/AGENTS.md|Local|include"]);
    c.eq("with no optional fields the detail has exactly the three required keys", Object.keys(after.find((e) => e.detail.filePath === "/x/AGENTS.md").detail).sort(), ["filePath", "loadReason", "memoryType"]);

    const plain = await c.session((await c.agent(mgr.p.id)).id);
    const own = await postHook(c.daemon, plain.id, { hook_event_name: "InstructionsLoaded", session_id: "eng-plain", ...base }, c.hookToken(plain));
    c.eq("a plain session's hook is accepted", own.status, 200);
    const mine = await waitFor(async () => { const r = await loaded(c, plain.id); return r.length >= 1 ? r : null; }, { what: "the plain session's event" });
    c.eq("a session with no parent is filed as its own manager, with no card", [mine[0].workerSessionId, mine[0].managerSessionId, mine[0].taskId], [plain.id, plain.id, null]);

    const quiet = await c.session((await c.agent(mgr.p.id)).id);
    for (const name of ["SessionStart", "UserPromptSubmit"]) c.eq(`a ${name} hook is accepted`, (await postHook(c.daemon, quiet.id, { hook_event_name: name, session_id: "eng-quiet" }, c.hookToken(quiet))).status, 200);
    c.eq("and the hook after them is the first the session files an event for: SessionStart and UserPromptSubmit filed none", (await postHook(c.daemon, quiet.id, { hook_event_name: "InstructionsLoaded", session_id: "eng-quiet", ...base }, c.hookToken(quiet))).status, 200);
    const quietRows = await waitFor(async () => { const r = await loadedBy(c, quiet.id); return r.length >= 1 ? r : null; }, { what: "the quiet session's event" });
    c.eq("the session has exactly the one instructions_loaded event", quietRows.length, 1);

    const reborn = await c.session((await c.agent(mgr.p.id)).id);
    const firstPid = c.bootOf(reborn.id).pid;
    c.eq("a first load is filed", (await postHook(c.daemon, reborn.id, { hook_event_name: "InstructionsLoaded", session_id: "eng-reborn", ...base }, c.hookToken(reborn))).status, 200);
    await waitFor(async () => { const r = await loadedBy(c, reborn.id); return r.length >= 1 ? r : null; }, { what: "the first event" });
    c.status("the session is stopped", await c.api.post(`/api/sessions/${reborn.id}/stop`, { mode: "hard" }), 200);
    await waitFor(async () => (await c.sessionRow(reborn.id))?.processState !== "live", { what: "the session no longer live", timeoutMs: 40000 });
    c.status("and resumed", await c.api.post(`/api/sessions/${reborn.id}/resume`, {}), 200);
    await waitFor(() => { const b = c.bootOf(reborn.id); return b && b.pid !== firstPid ? b : null; }, { what: "the resumed engine boot", timeoutMs: 40000 });
    c.eq("the resumed incarnation's hook is accepted", (await postHook(c.daemon, reborn.id, { hook_event_name: "InstructionsLoaded", session_id: "eng-reborn-2", ...base }, c.hookToken({ boot: () => c.bootOf(reborn.id) }))).status, 200);
    const both = await waitFor(async () => { const r = await loadedBy(c, reborn.id); return r.length >= 2 ? r : null; }, { what: "the second event after the respawn", timeoutMs: 10000 }).catch(() => loadedBy(c, reborn.id));
    c.eq("a respawn files the same (file, type, reason) again: the dedupe does not outlive the incarnation", both.length, 2);
  }),

  S("hook-tool-attribution-joins-a-subagent-pre-tool-hook-to-the-mcp-call-it-names", "a PreToolUse hook from a subagent naming mcp__loom-tasks__memory_write makes that session's next loom-tasks memory_write refuse naming the subagent type, while the same hook naming the other router's memory_write does not", ["POST /internal/hook", "memory_write"], async (c) => {
    const p = await c.project();
    const a = await c.session((await c.agent(p.id)).id);
    const b = await c.session((await c.agent(p.id)).id);
    const first = c.mcp(a, "loom-tasks");
    await first.init();
    const clean = (await first.call("memory_write", { key: c.uniq("control"), text: "hello" })).data;
    c.check("a write with no hook before it is accepted (the control)", !clean?.error, JSON.stringify(clean).slice(0, 200));

    const pos = await postHook(c.daemon, a.id, subagentCall(a.id, "mcp__loom-tasks__memory_write"), c.hookToken(a));
    c.eq("the subagent's PreToolUse hook is accepted", pos.status, 200);
    const m = c.mcp(a, "loom-tasks");
    await m.init();
    const refused = (await m.call("memory_write", { key: c.uniq("sub"), text: "hello" })).data;
    c.check("the next loom-tasks memory_write is refused naming the subagent type", typeof refused?.error === "string" && refused.error.includes("Explore"), JSON.stringify(refused).slice(0, 300));
    const again = (await m.call("memory_write", { key: c.uniq("after"), text: "hello" })).data;
    c.check("and the one after it is accepted (one hook vouches for one call)", !again?.error, JSON.stringify(again).slice(0, 300));

    const neg = await postHook(c.daemon, b.id, subagentCall(b.id, "mcp__loom-orchestration__memory_write"), c.hookToken(b));
    c.eq("a hook naming the other router's tool is accepted too", neg.status, 200);
    const mb = c.mcp(b, "loom-tasks");
    await mb.init();
    const notRefused = (await mb.call("memory_write", { key: c.uniq("neg"), text: "hello" })).data;
    c.check("but does not refuse this router's memory_write", !notRefused?.error, JSON.stringify(notRefused).slice(0, 300));
  }),
];
