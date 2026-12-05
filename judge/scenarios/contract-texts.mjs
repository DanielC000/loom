// The texts the daemon delivers to an engine session: a worker's kickoff, a manager's startup prompt and recycle continuation,
// and a platform lead's handoff. Each is the prompt as the engine's own stdin received it (the first prompt that is not a daemon notice).
import { waitFor } from "../lib/client.mjs";
import { S, own } from "../lib/runner.mjs";
import { operator } from "../lib/surfaces.mjs";

const WORDING = { volatileKeys: false, epochs: false };
const delivered = (c, id, marker) => c.promptsOf(id).find((t) => !marker || t.includes(marker));
const received = (c, id, marker) => waitFor(() => delivered(c, id, marker), { what: `a prompt${marker ? ` carrying ${marker}` : ""} reaches session ${id}`, timeoutMs: 40000 });

export default [
  S("contract-worker-kickoff-text", "the kickoff a spawned worker's engine receives (daemon preamble plus the manager's kickoffPrompt) is pinned in full", ["worker_spawn (kickoff text)"], async (c) => {
    const mgr = await c.manager();
    const w = await c.worker(mgr, { title: "feat(judge): kickoff text", kickoffPrompt: "KICKOFF-BODY first line.\nKICKOFF-BODY second line." });
    const text = await received(c, w.id, "KICKOFF-BODY");
    c.golden("kickoff", text, WORDING);
  }),

  S("contract-worker-kickoff-full-text", "the kickoff of a worker whose agent has a startupPrompt, on a project with a reference repo, a registered second repo and a pinned memory note, is pinned in full", ["worker_spawn (kickoff text, every block)"], async (c) => {
    const p = await c.project();
    const ref = c.makeRepo();
    const side = c.makeRepo();
    c.status("register a reference repo and a second repo with its own gate", await c.api.patch(`/api/projects/${p.id}`, { referenceRepos: [ref], repos: [{ key: "side", path: side, gateCommand: "make check" }] }), 200);
    const note = c.mcp(await c.session((await c.agent(p.id)).id)); await note.init();
    const wrote = await note.call("memory_write", { key: "kickoff-note", title: "Kickoff note", text: "KICKOFF-MEMORY-BODY the note a new worker is handed.", pinned: true });
    c.check("the pinned memory note was written", !wrote.isError, JSON.stringify(wrote.data));
    const mgr = await c.manager(p);
    const task = (await c.api.post(`/api/projects/${p.id}/tasks`, { title: "feat(judge): full kickoff", body: "judge body" })).json;
    c.status("target the second repo", await c.api.post(`/api/tasks/${task.id}`, { repoKey: "side" }), 200);
    const agent = (await c.api.post(`/api/projects/${p.id}/agents`, { name: c.uniq("w"), startupPrompt: "STARTUP-BRIEF first line.\nSTARTUP-BRIEF second line." })).json;
    const spawn = await mgr.orch.call("worker_spawn", { agentId: agent.id, taskId: task.id, kickoffPrompt: "KICKOFF-BODY first line." });
    c.check("the worker spawned", !spawn.isError && !!spawn.data?.workerSessionId, JSON.stringify(spawn.data));
    const text = (await received(c, spawn.data.workerSessionId, "KICKOFF-BODY")).replace(/\d{4}-\d{2}-\d{2}/g, "<date>").replace(/(worktrees[\\/][0-9a-f-]{36}[\\/]side[\\/])[0-9a-f]{12}/g, "$1<branch>"); // the normaliser only folds a worktree id directly under the project dir; a second repo adds a key segment
    c.check("the startupPrompt, the reference repo, the registry block and the memory block are all present", ["STARTUP-BRIEF second line.", "**Also referenced", "**This task targets the `side` repo**", "KICKOFF-MEMORY-BODY"].every((s) => text.includes(s)), text.slice(0, 400));
    c.golden("kickoff", text, { ...WORDING, paths: { ...c.knownPaths, ref, side } });
  }),

  S("contract-manager-startup-text", "the startup prompt a manager's engine receives when its session starts is pinned in full", ["manager startup prompt"], async (c) => {
    const mgr = await c.manager();
    const text = await received(c, mgr.sess.id);
    c.golden("startup", text, WORDING);
  }),

  S("contract-manager-continuation-text", "the continuation a recycled manager's successor receives is pinned in full", ["recycle_me (manager continuation text)"], async (c) => {
    const mgr = await c.manager();
    const out = (await mgr.orch.call("recycle_me", { continuationPrompt: "CONTINUATION-BODY first line.\nCONTINUATION-BODY second line." })).data;
    const succ = out.newManagerSessionId ?? out.newSessionId;
    c.check("recycle_me names a successor", typeof succ === "string", JSON.stringify(out));
    const text = await received(c, succ, "CONTINUATION-BODY");
    c.golden("continuation", text, WORDING);
  }),

  own("contract-platform-handoff-text", "the continuation a recycled platform lead's successor receives is pinned in full", ["recycle_me (platform handoff text)"], async (c) => {
    const L = await operator(c, "platform");
    const out = await L.call("recycle_me", { continuationPrompt: "HANDOFF-BODY first line.\nHANDOFF-BODY second line." });
    c.check("recycle_me names a successor", typeof out.newPlatformSessionId === "string", JSON.stringify(out));
    const text = await received(c, out.newPlatformSessionId, "HANDOFF-BODY");
    c.golden("handoff", text, WORDING);
  }),
];
