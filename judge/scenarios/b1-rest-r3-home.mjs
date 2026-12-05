// B1 REST round 3, the setup home's resolved lead and the lazy ship-state of a done card (TS tests setup-home-resolved-lead, task-merged-lazy-backfill).
import { createHash } from "node:crypto";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { S } from "../lib/runner.mjs";

const git = (dir, ...a) => execFileSync("git", ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", "-c", "commit.gpgsign=false", ...a], { cwd: dir }).toString().trim();

export default [
  S("rest-setup-home-resolves-the-lead-from-the-seeded-marker-not-the-current-role", "GET /api/setup/home names the seeded operator agent as resolvedLead with role platform on a fresh install, still names that same agent with role setup once its profile is switched to the Setup Assistant profile, and reads {agentId: null, role: null} on a dev install", ["GET /api/setup/home", "POST /api/agents/:id"], async (c) => {
    const home = async () => (await c.api.get("/api/setup/home")).json;
    const fresh = await home();
    const ids = (fresh.agents ?? []).map((a) => a.id);
    c.eq("(1) a fresh non-dev install resolves one of the home's own agents as a platform-role lead", [typeof fresh.resolvedLead, ids.includes(fresh.resolvedLead?.agentId), fresh.resolvedLead?.role], ["object", true, "platform"]);
    const leadId = fresh.resolvedLead.agentId;
    const setupProfile = (await c.api.get("/api/profiles")).json.find((p) => p.name === "Setup Assistant");
    c.eq("(2 setup) the Setup Assistant profile exists with role setup", setupProfile?.role, "setup");
    c.status("(2 setup) the agent is bound to it", await c.api.post(`/api/agents/${leadId}`, { profileId: setupProfile.id }), 200);
    const after = await home();
    c.eq("(2) the same agent still resolves, now with role setup, because the marker and not the current role names it", [after.resolvedLead?.agentId, after.resolvedLead?.role], [leadId, "setup"]);
  }, { own: true }),

  S("rest-setup-home-has-no-resolved-lead-on-a-dev-install", "on a LOOM_DEV install the setup home still seeds its operator agent but GET /api/setup/home reads resolvedLead {agentId: null, role: null}, with no fallback to the dev Lead", ["GET /api/setup/home"], async (c) => {
    const body = (await c.api.get("/api/setup/home")).json;
    c.check("(4 setup) a setup-home operator agent exists on this dev install", (body.agents ?? []).length > 0, JSON.stringify(body.agents));
    c.eq("(4) resolvedLead is {agentId: null, role: null}", body.resolvedLead, { agentId: null, role: null });
  }, { own: true, env: { LOOM_DEV: "1" } }),

  S("rest-done-card-backfills-its-ship-state-on-first-open-and-serves-it-from-the-column-after", "GET /api/tasks/:id on a done card whose branch's Loom-Worker-Branch trailer is on main resolves mergedSha (short), a null mergedRepoKey and a parseable mergedDate without touching updatedAt, keeps serving it after the repository directory is gone, answers a never-landed card with mergedSha null, and a project whose repository is gone with 200 and null", ["GET /api/tasks/:id"], async (c) => {
    const p = await c.project();
    const mk = async (project, title, columnKey) => (await c.api.post(`/api/projects/${project.id}/tasks`, { title, columnKey })).json;
    const t1 = await mk(p, "feat(judge): landed before the ship-state column", "done");
    const branch = `loom/${createHash("sha256").update(t1.id).digest("hex").slice(0, 12)}`;
    git(p.repoPath, "commit", "--allow-empty", "-q", "-m", "feat(x): landed", "-m", `Loom-Worker-Branch: ${branch}`);
    const landed = git(p.repoPath, "log", "-1", "--format=%H").slice(0, 7);
    const first = await c.api.get(`/api/tasks/${t1.id}`);
    c.eq("(1) the first GET answers 200 with the resolved short sha, a null repo key and an unchanged updatedAt", [first.status, first.json?.mergedSha, first.json?.mergedRepoKey, first.json?.updatedAt], [200, landed, null, t1.updatedAt]);
    c.eq("(1) and a parseable mergedDate", Number.isNaN(Date.parse(first.json?.mergedDate ?? "")), false);
    fs.renameSync(p.repoPath, `${p.repoPath}-moved-away`);
    c._cleanup.push(`${p.repoPath}-moved-away`);
    const second = await c.api.get(`/api/tasks/${t1.id}`);
    c.eq("(1) with the repository directory gone the second GET still answers 200 with the same sha, served from the stored column", [second.status, second.json?.mergedSha], [200, landed]);
    fs.renameSync(`${p.repoPath}-moved-away`, p.repoPath);

    const t2 = await mk(p, "chore(judge): never landed", "backlog");
    const never = await c.api.get(`/api/tasks/${t2.id}`);
    c.eq("(2) a card that never landed answers 200 with mergedSha null", [never.status, never.json?.mergedSha], [200, null]);

    const gone = await c.project();
    const t3 = await mk(gone, "chore(judge): project repository moved", "done");
    fs.renameSync(gone.repoPath, `${gone.repoPath}-gone`);
    c._cleanup.push(`${gone.repoPath}-gone`);
    const missing = await c.api.get(`/api/tasks/${t3.id}`);
    c.eq("(3) a card whose project repository is gone still answers 200 with mergedSha null", [missing.status, missing.json?.mergedSha], [200, null]);
    fs.renameSync(`${gone.repoPath}-gone`, gone.repoPath);
  }),
];
