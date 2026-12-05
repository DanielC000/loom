// B1 pty round 2: the repo blocks of a manager's and a worker's first turn in a project with a repo registry (TS test multi-repo-prompt), read off the fake engine's first turn.
import { waitFor } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";

const firstTurn = (c, id) => waitFor(() => c.promptsOf(id)[0]?.replace(/[\r\n]/g, ""), { what: `the first turn of ${id}`, timeoutMs: 40000 });

async function spawnOn(c, mgr, title, repoKey) {
  const made = await c.api.post(`/api/projects/${mgr.p.id}/tasks`, { title, body: "judge body", ...(repoKey ? { repoKey } : {}) });
  c.status("(setup) the card is created", made, 201);
  const agent = await c.agent(mgr.p.id);
  const spawn = await mgr.orch.call("worker_spawn", { agentId: agent.id, taskId: made.json.id, kickoffPrompt: "JUDGE-KICKOFF" });
  if (!spawn.data?.workerSessionId) throw new Error(`worker_spawn: ${JSON.stringify(spawn.data)}`);
  const turn = await firstTurn(c, spawn.data.workerSessionId);
  c.status("(setup) the worker is stopped again to free its slot", (await c.api.post(`/api/sessions/${spawn.data.workerSessionId}/stop`, { mode: "hard" })), 200);
  return turn;
}

export default [
  S("pty-manager-and-worker-turns-name-the-registered-repos-and-the-target-repos-gate", "in a project with a repo registry the manager's first turn lists primary and each registered repo with its gate or the note that it has none, and teaches routing by repoKey and one repo per task, while a worker's first turn names the repo its card targets, says the worktree was cut from it, names that repo's own gate command or says the merge is unverified (or deliberately gateless), lists the other repos as not its own, and keeps the one-task-one-repo rule; a worker on a primary card still gets the block without a redundant primary line, and a project without a registry gets none of it", ["worker_spawn", "POST /api/projects/:id/tasks"], async (c) => {
    const api = c.makeRepo(), docs = c.makeRepo(), tools = c.makeRepo();
    const p = await c.project(c.uniq("mr"), { repos: [{ key: "api", path: api, gateCommand: "pytest -q" }, { key: "docs", path: docs }, { key: "tools", path: tools, noGateByDesign: true }] });
    const mgr = await c.manager(p);
    const m = await firstTurn(c, mgr.sess.id);
    c.check("the manager's turn lists primary first, as the default target and its own cwd", /\*\*Registered repos \(this project is multi-repo\):\*\*- `primary` — `[^`]+` \(the default target, and your own cwd\)- `api`/.test(m), m);
    c.check("a gated repo is listed with its own gate command", m.includes(`- \`api\` — \`${api}\` · gate: \`pytest -q\``), m);
    c.check("a repo without a gate is flagged as merging unverified, flagged or not", m.includes(`- \`docs\` — \`${docs}\` · **no gate configured** — merges here report as unverified`) && m.includes(`- \`tools\` — \`${tools}\` · **no gate configured** — merges here report as unverified`), m);
    c.check("it teaches routing at creation time by repoKey, that a worker cannot set it, two sibling cards for a cross-repo change and the no-inherit gate rule", m.includes("Route each card at CREATION time by setting its `repoKey`") && m.includes("a worker cannot set or change its own card's repo") && m.includes("is TWO sibling cards you sequence") && m.includes("does NOT inherit this project's gate"), m);

    const wApi = await spawnOn(c, mgr, "feat(judge): card for the api repo", "api");
    c.check("a worker on the gated repo is told it targets that repo, where it was cut from, and which gate its run_gate and merge use", wApi.includes(`**This task targets the \`api\` repo** (\`${api}\`) — the worktree above was cut FROM that repo, and your branch, your gate and your merge all land there.`) && wApi.includes("THIS repo's own gate command (`pytest -q`)"), wApi);
    c.check("it lists the other registered repos, primary included, as not its own, and not itself", wApi.includes("**Other repos registered on this project (NOT yours for this task):**- `primary` — the project's primary repo") && wApi.includes(`- \`docs\` — \`${docs}\``) && !wApi.includes(`- \`api\` — \`${api}\``), wApi);
    c.check("it teaches that the repo is the manager's dispatch decision and that cross-repo work is a separate card escalated up", wApi.includes("**One task = one repo.** You never choose or change which repo a task targets — that is your manager's dispatch decision.") && wApi.includes("that is a SEPARATE card: report it up via `worker_report`"), wApi);
    c.check("the block comes before the kickoff text", wApi.indexOf("This task targets") < wApi.indexOf("JUDGE-KICKOFF"), wApi);

    const wDocs = await spawnOn(c, mgr, "feat(judge): card for the docs repo", "docs");
    c.check("a worker on a repo with no gate is told the merge is unverified, never falls back to another gate, and to say what it did not verify", wDocs.includes("This repo has NO gate command configured, so a merge here is reported as **unverified** (it never falls back to another repo's gate).") && /say plainly in your report what you ran and what is unverified/.test(wDocs) && !wDocs.includes("deliberately"), wDocs);
    const wTools = await spawnOn(c, mgr, "feat(judge): card for the tools repo", "tools");
    c.check("a worker on a repo flagged as gateless by design gets the deliberately-gateless wording instead", wTools.includes("**deliberately** (`noGateByDesign`)") && !wTools.includes("**unverified**") && /say plainly in your report what you checked/.test(wTools), wTools);
    const wPrimary = await spawnOn(c, mgr, "feat(judge): card for the primary repo", null);
    c.check("a worker on a primary card still gets the block, listing the registered repos and no redundant primary line, and the one-task-one-repo rule", wPrimary.includes("**One task = one repo.**") && wPrimary.includes("- `api` —") && wPrimary.includes("- `docs` —") && !/Other repos[^]*- `primary` —/.test(wPrimary), wPrimary);

    const plain = await c.manager();
    const pm = await firstTurn(c, plain.sess.id);
    const pw = await spawnOn(c, plain, "feat(judge): card in a project without a registry", null);
    c.check("a project without a registry has neither the manager's registry block nor the worker's repo block", !pm.includes("Registered repos") && !pw.includes("This task targets") && !pw.includes("Other repos registered"), pm.slice(0, 200) + pw.slice(0, 200));
  }, { own: true }),
];
