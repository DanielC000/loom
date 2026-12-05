// B1 pty round 3: the assistant (companion) session role (TS tests assistant-role, assistant-mode-pin, assistant-transcript-read-deny).
// An assistant session is made the way the bundled companion is, from an agent whose profile has the assistant role, in an ordinary project.
import { waitFor } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";

const flagValue = (argv, flag) => argv[argv.indexOf(flag) + 1];
const AGENT_PROMPT = "COMPANION_AGENT_PROMPT";
const modes = (boot) => [flagValue(boot.argv, "--permission-mode"), boot.settings.permissions.defaultMode];

const assistantAgent = async (c, project, startupPrompt = AGENT_PROMPT) => {
  const profile = await c.api.post("/api/profiles", { name: c.uniq("asst"), role: "assistant", restrictedTools: false });
  if (profile.status !== 201) throw new Error(`profile ${profile.status} ${profile.text}`);
  const agent = await c.agent(project.id);
  c.status("(setup) the agent gets an assistant profile and a prompt of its own", await c.api.post(`/api/agents/${agent.id}`, { profileId: profile.json.id, startupPrompt }), 200);
  return agent;
};
const toolNames = async (c, id) => { const m = c.mcp({ id, boot: () => c.bootOf(id) }, "loom-orchestration"); await m.init(); return (await m.listTools()).map((t) => t.name); };

export default [
  S("pty-assistant-session-boots-in-auto-whatever-the-projects-startup-cycles-while-a-manager-follows-them", "in a project whose permission mode is acceptEdits with no startup mode cycles, an assistant session boots in auto in both its --permission-mode argument and its settings file, as a worker does, while a manager of the same project boots in acceptEdits", ["POST /api/agents/:id/sessions", "PATCH /api/projects/:id/config"], async (c) => {
    const p = await c.project(c.uniq("asst-mode"));
    c.status("(setup) the project disables the startup mode cycles and asks for acceptEdits", await c.api.patch(`/api/projects/${p.id}/config`, { config: { permission: { mode: "acceptEdits", startupModeCycles: 0 } } }), 200);
    const asst = await c.startSession((await assistantAgent(c, p)).id, "assistant");
    c.eq("the assistant boots in auto in both places", modes(asst.boot()), ["auto", "auto"]);
    const mgr = await c.manager(p);
    c.eq("the manager of the same project boots in acceptEdits in both places", modes(mgr.sess.boot()), ["acceptEdits", "acceptEdits"]);
  }),

  S("pty-assistant-session-runs-in-the-project-repo-with-its-brief-ahead-of-the-agents-prompt-and-a-minimal-tool-surface", "an assistant session has the assistant role on its row, works in the project's repo and not a worktree, takes a first turn that opens with the companion brief and carries the agent's own prompt after it, has my_context and notify_lead but no worker_spawn, worker_report or chat_reply, and the bundled companion also gets chat_reply, and after a stop and resume the row still says assistant and the resumed engine is given no prompt", ["POST /api/agents/:id/sessions", "POST /api/sessions/:id/resume", "POST /mcp/:sessionId (loom-orchestration tools/list)"], async (c) => {
    const p = await c.project(c.uniq("asst-role"));
    const sess = await c.session((await assistantAgent(c, p)).id, "assistant");
    const row = await c.sessionRow(sess.id);
    c.eq("the row says assistant, and its working directory is the project's own repo", [row.role, row.cwd], ["assistant", p.repoPath]);
    const first = await waitFor(() => c.promptsOf(sess.id)[0], { what: "the assistant's first turn", timeoutMs: 40000 });
    const flat = first.replace(/[\r\n]+/g, " ");
    c.check("the first turn opens with the companion brief", flat.startsWith("# Loom Companion"), flat.slice(0, 120));
    c.check("the brief carries the untrusted-input posture and the chat_reply doctrine", flat.includes("UNTRUSTED DATA") && flat.includes("chat_reply(text)"), flat.slice(0, 400));
    c.check("the agent's own prompt follows the brief", flat.indexOf("UNTRUSTED DATA") >= 0 && flat.indexOf("UNTRUSTED DATA") < flat.indexOf(AGENT_PROMPT), flat.slice(-300));

    const names = await toolNames(c, sess.id);
    c.eq("the orchestration surface has my_context and notify_lead and none of the manager's or the worker's tools nor chat_reply", [names.includes("my_context"), names.includes("notify_lead"), names.includes("worker_spawn"), names.includes("worker_report"), names.includes("chat_reply")], [true, true, false, false, false]);
    const mgr = await c.manager(p);
    c.check("(control) a manager of the project has worker_spawn", (await toolNames(c, mgr.sess.id)).includes("worker_spawn"));
    const comp = await c.api.post("/api/companion/provision", { name: c.uniq("comp") });
    await waitFor(() => c.bootOf(comp.json.sessionId), { what: "the companion engine booted" });
    const compNames = await toolNames(c, comp.json.sessionId);
    c.eq("the bundled companion has chat_reply beside my_context and notify_lead, and no worker_spawn", [compNames.includes("chat_reply"), compNames.includes("my_context"), compNames.includes("notify_lead"), compNames.includes("worker_spawn")], [true, true, true, false]);

    await c.idle(sess.id);
    const prompts = c.promptsOf(sess.id).length;
    const boots = c.bootCount(sess.id);
    c.status("(setup) the assistant is stopped", await c.api.post(`/api/sessions/${sess.id}/stop`, { mode: "hard" }), 200);
    await waitFor(async () => (await c.sessionRow(sess.id))?.processState !== "live", { what: "the assistant stopped" });
    c.status("the assistant is resumed", await c.api.post(`/api/sessions/${sess.id}/resume`, {}), 200);
    await c.bootAfter(sess.id, boots);
    const after = await c.sessionRow(sess.id);
    c.eq("the resumed session is live, still has the assistant role and the same working directory, and was handed no new turn", [after.processState, after.role, after.cwd, c.promptsOf(sess.id).length], ["live", "assistant", p.repoPath, prompts]);
    c.check("its resumed engine still mounts the assistant's tool surface, without worker_spawn", !(await toolNames(c, sess.id)).includes("worker_spawn"));
  }),
];
