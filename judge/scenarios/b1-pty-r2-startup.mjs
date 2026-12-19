// B1 pty round 2: the "Where things live" and orchestration-config blocks of a manager's first turn, the resume-doc size note, the reference-repo block, a recycle successor's turn, and a worker's turn
// without any of it (TS tests manager-context-block, worker-prompt in part), read off the fake engine's first turn of each session.
import fs from "node:fs";
import path from "node:path";
import { waitFor } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";

const firstTurn = (c, id) => waitFor(() => c.promptsOf(id)[0]?.replace(/[\r\n]/g, ""), { what: `the first turn of ${id}`, timeoutMs: 40000 });
const RESUME_DOC_WARN_BYTES = 45 * 1024;

async function managerOn(c, project, doctrine) {
  const agent = await c.agent(project.id, c.uniq("mgr"));
  c.status("(setup) the manager agent gets its own startup prompt", await c.api.post(`/api/agents/${agent.id}`, { startupPrompt: doctrine }), 200);
  return { agent, sess: await c.session(agent.id, "manager") };
}

export default [
  S("pty-manager-turn-carries-the-project-paths-resume-doc-config-reference-repos-and-the-size-note-and-a-recycle-successor-keeps-them", "a manager's first turn names the repo and vault paths, the resume doc under the project's own filename override, the resolved worker cap and gate timeout and no gate-slot number, the reference repos as read-only, the agent's own prompt, and a size note naming the oversized resume doc ahead of the paths block; a recycle successor's turn carries the paths block, the resume doc path, the handoff text and the agent's own prompt again", ["POST /api/agents/:id/sessions", "recycle_me", "PATCH /api/projects/:id/config"], async (c) => {
    const vault = c.makeRepo(), refA = c.makeRepo(), refB = c.makeRepo();
    const repo = c.makeRepo();
    const p = await c.project(c.uniq("ctx"), { repoPath: repo, vaultPath: vault, referenceRepos: [refA, refB] });
    c.status("(setup) the project overrides the worker cap, the gate timeout and the resume doc name", await c.api.patch(`/api/projects/${p.id}/config`, { config: { orchestration: { maxConcurrentWorkers: 4, gateCommandTimeoutMs: 900000, resumeDocFilename: "Custom Log.md" } } }), 200);
    const resumeDoc = path.join(vault, "Custom Log.md");
    fs.writeFileSync(resumeDoc, "resume doc line\n".repeat(Math.ceil(RESUME_DOC_WARN_BYTES / 16) + 100));
    const mgr = await managerOn(c, p, "AGENT_MGR_DOCTRINE");
    const turn = await firstTurn(c, mgr.sess.id);

    c.check("the turn carries the paths block with the repo path and the vault path", turn.includes("## Where things live") && turn.includes(repo) && turn.includes(vault), turn);
    c.check("the resume doc line is the project's own filename under the vault, and the default filename is not named", turn.includes(resumeDoc) && !turn.includes(path.join(vault, "Orchestrator Log.md")), turn);
    c.check("the block tells the agent never to Glob for these paths", /never Glob/i.test(turn), turn);
    c.check("the reference repos are listed in an Also referenced block that says never to commit there", turn.includes("Also referenced") && turn.includes(refA) && turn.includes(refB) && /never commit there/i.test(turn), turn);
    c.check("the orchestration block names the project's own worker cap (4) and gate timeout (900000), not the platform defaults", /Max concurrent workers[^`]*:\*\* `4`/.test(turn) && turn.includes("`900000`") && !/Max concurrent workers[^`]*:\*\* `3`/.test(turn), turn);
    c.check("it prints no number for the daemon-wide gate slots and points at gate_queue instead", !/Max concurrent gates[^`]*`\d+`/.test(turn) && /gate_queue/.test(turn) && /worker_spawn/.test(turn) && /LIVE/.test(turn), turn);
    c.check("the agent's own prompt is in the turn, after the paths block", turn.includes("AGENT_MGR_DOCTRINE") && turn.indexOf("## Where things live") < turn.indexOf("AGENT_MGR_DOCTRINE"), turn);
    c.check("an oversized resume doc draws the size note naming the doc's path, ahead of the paths block", turn.includes("[loom:resume-doc-size]") && turn.indexOf("[loom:resume-doc-size]") < turn.indexOf("## Where things live") && turn.slice(turn.indexOf("[loom:resume-doc-size]")).includes(resumeDoc), turn);
    c.check("the size note names the move commands, says a write to the vacated path needs no prior read, and carries a measured-at timestamp", turn.includes("Move-Item") && /needs no prior read/i.test(turn) && /measured-at/i.test(turn) && /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/.test(turn), turn);
    c.check("a clean project would carry no deploy-status line", !turn.includes("Deploy status"), turn);

    await c.idle(mgr.sess.id);
    const orch = c.mcp(mgr.sess, "loom-orchestration");
    await orch.init();
    const recycled = (await orch.call("recycle_me", { continuationPrompt: "successor: pick up the fleet from here." })).data;
    const next = await waitFor(async () => (await c.api.get("/api/sessions")).json.find((s) => s.recycledFrom === mgr.sess.id), { what: "the recycle successor", timeoutMs: 60000 }).catch(() => null);
    c.check("the manager recycled itself into a successor", !!next, JSON.stringify(recycled).slice(0, 300));
    const succ = next ? await firstTurn(c, next.id) : "";
    c.check("the successor's turn carries the paths block, the resume doc path, the handoff text and the agent's own prompt", succ.includes("## Where things live") && succ.includes(resumeDoc) && succ.includes("successor: pick up the fleet from here.") && succ.includes("AGENT_MGR_DOCTRINE"), succ);
  }, { own: true }),

  S("pty-manager-turn-without-a-vault-says-so-and-a-worker-turn-is-its-brief-then-the-kickoff-without-the-manager-blocks", "a manager of a project with no vault bound gets the repo path and the work dir, is told no vault is bound instead of a resume doc line, names the platform's default worker cap (3) and gate timeout, and carries no reference-repo block, while a worker's turn is the agent's own brief and then the kickoff and carries none of the manager's blocks", ["POST /api/agents/:id/sessions", "worker_spawn"], async (c) => {
    const repo = c.makeRepo();
    const p = await c.project(c.uniq("novault"), { repoPath: repo });
    const mgr = await managerOn(c, p, "AGENT_MGR_NOVAULT_DOCTRINE");
    const turn = await firstTurn(c, mgr.sess.id);
    c.check("the paths block carries the repo path and no vault or resume doc line, and says no vault is bound", turn.includes(repo) && !turn.includes("Project vault dir") && !turn.includes("Resume doc") && /no vault bound/i.test(turn), turn);
    c.check("it names the platform defaults for the worker cap (3) and the gate timeout (600000) and carries no reference-repo block", /Max concurrent workers[^`]*:\*\* `3`/.test(turn) && turn.includes("`600000`") && !turn.includes("Also referenced"), turn);
    c.check("the agent's own prompt is still in the turn", turn.includes("AGENT_MGR_NOVAULT_DOCTRINE"), turn);

    await c.idle(mgr.sess.id);
    const orch = c.mcp(mgr.sess, "loom-orchestration");
    await orch.init();
    const wAgent = await c.agent(p.id, c.uniq("wrk"));
    c.status("(setup) the worker agent gets its own brief", await c.api.post(`/api/agents/${wAgent.id}`, { startupPrompt: "AGENT_WORKER_PROMPT" }), 200);
    const task = (await c.api.post(`/api/projects/${p.id}/tasks`, { title: "feat(judge): worker prompt card", body: "judge body" })).json;
    const spawn = await orch.call("worker_spawn", { agentId: wAgent.id, taskId: task.id, kickoffPrompt: "WORKER_KICKOFF" });
    const workerTurn = await firstTurn(c, spawn.data.workerSessionId);
    c.check("the worker's turn is its own brief and then the kickoff, in that order", workerTurn.includes("AGENT_WORKER_PROMPT") && workerTurn.includes("WORKER_KICKOFF") && workerTurn.indexOf("AGENT_WORKER_PROMPT") < workerTurn.indexOf("WORKER_KICKOFF"), workerTurn);
    c.check("it carries none of the manager's blocks", !workerTurn.includes("Where things live") && !workerTurn.includes("Orchestration config") && !workerTurn.includes("Also referenced"), workerTurn);

    const recycled = (await orch.call("worker_recycle", { workerSessionId: spawn.data.workerSessionId, handoffSummary: "WORKER_HANDOFF carry on" })).data;
    const successorId = recycled.workerSessionId ?? recycled.newWorkerSessionId ?? recycled.successorSessionId ?? recycled.id;
    c.check("the worker was recycled into a successor", !!successorId, JSON.stringify(recycled).slice(0, 300));
    const successorTurn = successorId ? await firstTurn(c, successorId) : "";
    c.check("the successor's turn is the agent's own brief and then the handoff", successorTurn.includes("AGENT_WORKER_PROMPT") && successorTurn.includes("WORKER_HANDOFF carry on") && successorTurn.indexOf("AGENT_WORKER_PROMPT") < successorTurn.indexOf("WORKER_HANDOFF"), successorTurn);

    const bare = await c.agent(p.id, c.uniq("bare"));
    const task2 = (await c.api.post(`/api/projects/${p.id}/tasks`, { title: "feat(judge): worker without a brief", body: "judge body" })).json;
    const bareSpawn = await orch.call("worker_spawn", { agentId: bare.id, taskId: task2.id, kickoffPrompt: "BARE_KICKOFF" });
    const bareTurn = await firstTurn(c, bareSpawn.data.workerSessionId);
    c.check("a worker whose agent has no brief gets the kickoff and no brief text", bareTurn.includes("BARE_KICKOFF") && !bareTurn.includes("AGENT_WORKER_PROMPT"), bareTurn);
  }, { own: true }),
];
