// B1 REST round 5, human project and agent management (TS test mgmt-project-agent): the vault-path edit rules, the live-session block on archive, delete and agent delete, and what a delete takes with it and leaves alone.
import fs from "node:fs";
import path from "node:path";
import { tempDir } from "../lib/daemon.mjs";
import { waitFor } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";

export default [
  S("rest-project-patch-edits-the-vault-path-and-refuses-a-vault-only-unbind-a-blank-name-and-a-non-string", "the project PATCH trims a name, unbinds a repo-bound project's vault with an empty vaultPath and leaves it when the field is omitted, and refuses a blank name, a non-string vaultPath and an unbind on a vault-only project, which stays unchanged", ["PATCH /api/projects/:id", "POST /api/projects"], async (c) => {
    const vault = tempDir("ljv-");
    c._cleanup.push(vault);
    const bound = await c.project(undefined, { vaultPath: vault });
    c.eq("(setup) a repo-bound project is created with its vault", [bound.vaultPath, bound.vaultOnly], [vault, false]);
    const renamed = await c.api.patch(`/api/projects/${bound.id}`, { name: "  Renamed project  " });
    c.eq("(A) a PATCH name is stored trimmed and leaves the vault and the repo as they were", [renamed.status, renamed.json?.name, renamed.json?.vaultPath, renamed.json?.repoPath], [200, "Renamed project", vault, bound.repoPath]);
    const blank = await c.api.patch(`/api/projects/${bound.id}`, { name: "   " });
    c.eq("(A) a blank name is refused with its message", [blank.status, blank.json], [400, { error: "name must be a non-empty string" }]);
    const nonString = await c.api.patch(`/api/projects/${bound.id}`, { vaultPath: 5 });
    c.eq("(A2) a non-string vaultPath is refused with its message", [nonString.status, nonString.json], [400, { error: "vaultPath must be a string" }]);
    const unbound = await c.api.patch(`/api/projects/${bound.id}`, { vaultPath: "" });
    c.eq("(A2) an empty vaultPath unbinds the vault of a repo-bound project and keeps its repo", [unbound.status, unbound.json?.vaultPath, unbound.json?.repoPath], [200, "", bound.repoPath]);
    const listed = (await c.api.get("/api/projects")).json.find((p) => p.id === bound.id);
    c.eq("(A2) and the project list reads the same, so the unbind was stored", [listed?.vaultPath, listed?.repoPath, listed?.name], ["", bound.repoPath, "Renamed project"]);

    const voDir = tempDir("ljv-");
    c._cleanup.push(voDir);
    const vo = (await c.api.post("/api/projects", { name: c.uniq("vault-only"), vaultPath: voDir })).json;
    c.eq("(setup) a project created with only a vault path is vault-only", vo.vaultOnly, true);
    const refused = await c.api.patch(`/api/projects/${vo.id}`, { vaultPath: "" });
    c.eq("(A2) unbinding the vault of a vault-only project is refused with its message", [refused.status, refused.json], [400, { error: "cannot unbind the vault of a vault-only project (it has no separate repoPath) — archive it instead" }]);
    const after = (await c.api.get("/api/projects")).json.find((p) => p.id === vo.id);
    c.eq("(A2) and its vault path and repo path are exactly as created", [after?.vaultPath, after?.repoPath], [vo.vaultPath, vo.repoPath]);
    const kept = await c.api.patch(`/api/projects/${vo.id}`, { name: c.uniq("vault-only-renamed") });
    c.eq("(A2) a PATCH that omits vaultPath leaves the vault-only project's vault untouched", [kept.status, kept.json?.vaultPath], [200, vo.vaultPath]);
  }),

  S("rest-project-and-agent-delete-are-blocked-while-a-session-is-live-then-take-their-own-rows-and-spare-a-sibling", "archive, permanent delete and agent delete each refuse with the stop-the-fleet text naming the live count while a session is live and remove nothing, and once it is stopped the archive reports its work dir, the agent delete reports its session count, the permanent delete reports its backup and takes the project and its session while a sibling project keeps its agent, session and card", ["DELETE /api/projects/:id", "DELETE /api/projects/:id/permanent", "DELETE /api/agents/:id", "GET /api/projects/archived"], async (c) => {
    const mk = async (name) => {
      const p = await c.project(name);
      const agent = (await c.api.post(`/api/projects/${p.id}/agents`, { name: "ag", startupPrompt: "judge turn" })).json;
      const s = await c.session(agent.id);
      await c.idle(s.id);
      const card = (await c.api.post(`/api/projects/${p.id}/tasks`, { title: "feat(judge): survives", body: "b" })).json;
      return { p, agent, s, card };
    };
    const doomed = await mk(c.uniq("doomed"));
    const sibling = await mk(c.uniq("sibling"));
    const live = `(1 still live)`;
    const archive = await c.api.del(`/api/projects/${doomed.p.id}`);
    c.eq("(D) archiving a project with a live session is refused with the stop-the-fleet text", [archive.status, archive.json], [400, { error: `cannot archive a project with live sessions — stop the fleet first ${live}` }]);
    const purge = await c.api.del(`/api/projects/${doomed.p.id}/permanent`);
    c.eq("(D) deleting it permanently is refused with its own text", [purge.status, purge.json], [400, { error: `cannot delete a project with live sessions — stop the fleet first ${live}` }]);
    const agentDel = await c.api.del(`/api/agents/${doomed.agent.id}`);
    c.eq("(D) deleting its agent is refused with its own text", [agentDel.status, agentDel.json], [400, { error: `cannot delete an agent with live sessions — stop the fleet first ${live}` }]);
    const row = async (id) => (await c.api.get("/api/sessions")).json.find((x) => x.id === id);
    const projectIds = async () => (await c.api.get("/api/projects")).json.map((p) => p.id);
    c.eq("(D) nothing was removed: the project is listed, the agent's session is still live", [(await projectIds()).includes(doomed.p.id), (await row(doomed.s.id))?.processState], [true, "live"]);

    c.status("(setup) the session is stopped hard", await c.api.post(`/api/sessions/${doomed.s.id}/stop`, { mode: "hard" }), 200);
    await waitFor(async () => (await row(doomed.s.id))?.processState !== "live", { what: "the session stops", timeoutMs: 20000 });
    const other = await c.agent(doomed.p.id, "other-ag");
    const otherSession = await c.session(other.id);
    c.status("(setup) a second agent's session in the doomed project is stopped hard", await c.api.post(`/api/sessions/${otherSession.id}/stop`, { mode: "hard" }), 200);
    await waitFor(async () => (await row(otherSession.id))?.processState !== "live", { what: "the second session stops", timeoutMs: 20000 });
    const archived = async (id) => { const r = await c.api.get(`/api/archived-sessions/${id}`); return [r.status, r.json?.agentId]; };
    await waitFor(async () => (await archived(otherSession.id))[0] === 200, { what: "the stopped second session reads from the archive", timeoutMs: 20000 });
    c.eq("(setup) the stopped sessions are both on the archive read, the second under the agent the agent delete does not own", [await archived(doomed.s.id), await archived(otherSession.id)], [[200, doomed.agent.id], [200, other.id]]);
    const delAgent = await c.api.del(`/api/agents/${doomed.agent.id}`);
    c.eq("(E) deleting the agent once stopped answers its id and the one session it took", [delAgent.status, delAgent.json], [200, { ok: true, deleted: { agent: doomed.agent.id, sessions: 1 } }]);
    c.eq("(E) the agent's session is gone from the archive read too, the second agent's is still there, and the sibling's is untouched", [(await archived(doomed.s.id))[0], (await archived(otherSession.id))[0], (await row(sibling.s.id))?.processState], [404, 200, "live"]);
    c.eq("(E) deleting an unknown agent is a 404", [(await c.api.del(`/api/agents/no-such-agent`)).status, (await c.api.del(`/api/agents/no-such-agent`)).json], [404, { error: "agent not found" }]);

    const soft = await c.api.del(`/api/projects/${doomed.p.id}`);
    c.eq("(G) the soft archive answers ok with a work dir size and no truncation", [soft.status, soft.json?.ok, typeof soft.json?.workDir?.bytes, soft.json?.workDir?.truncated], [200, true, "number", false]);
    c.eq("(B) the archived project leaves the project list and is on the archived list", [(await projectIds()).includes(doomed.p.id), (await c.api.get("/api/projects/archived")).json.some((p) => p.id === doomed.p.id)], [false, true]);
    const perm = await c.api.del(`/api/projects/${doomed.p.id}/permanent`);
    c.eq("(E) the permanent delete answers ok with the project id, that its agents went and the one session it still held (the agent delete took the other), and its backup under the pre-purge dir", [perm.status, { ...perm.json, backup: typeof perm.json?.backup }, path.dirname(perm.json?.backup ?? "")], [200, { ok: true, backup: "string", deleted: { project: doomed.p.id, agents: true, sessions: 1 } }, path.join(c.daemon.loomHome, "backups", "pre-purge")]);
    c.eq("(E) the backup file is on disk and the second agent's session row went with the project", [fs.existsSync(perm.json?.backup ?? ""), (await archived(otherSession.id))[0]], [true, 404]);
    c.eq("(E) the project is on neither list any more", [(await projectIds()).includes(doomed.p.id), (await c.api.get("/api/projects/archived")).json.some((p) => p.id === doomed.p.id)], [false, false]);
    c.eq("(E) the sibling project keeps its listing, its live session, its card and its agent", [(await projectIds()).includes(sibling.p.id), (await row(sibling.s.id))?.agentId, (await c.api.get(`/api/projects/${sibling.p.id}/board`)).json.tasks.map((t) => t.id)], [true, sibling.agent.id, [sibling.card.id]]);
  }),
];
