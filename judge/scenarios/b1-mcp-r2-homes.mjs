// B1 MCP round 2: a non-reserved project whose repo is Loom's own operational home (TS tests operational-home-manager-profile-guard and platform-reserved-home-git-refusal).
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { own } from "../lib/runner.mjs";
import { lead } from "../lib/surfaces.mjs";

const errOf = (d) => (typeof d?.error === "string" ? d.error : "");
const git = (cwd, ...a) => execFileSync("git", ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", "-c", "commit.gpgsign=false", ...a], { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString();
// the home holds the daemon's own state files, so only the README is ever staged
const initHome = (home) => {
  git(home, "init", "-q");
  git(home, "checkout", "-q", "-b", "main");
  fs.writeFileSync(path.join(home, "README.md"), "# judge home\n");
  git(home, "add", "README.md");
  git(home, "commit", "-q", "-m", "seed");
};

export default [
  own("mcp-operational-home-project-refuses-manager-profiles-like-the-reserved-home", "a project whose repo path is the operational home refuses a manager-role profile by the Lead's agent_update, profile_assign, a profile role flip and a template, while worker-role profiles and an ordinary project are unaffected and no manager session can start there", ["agent_update", "profile_assign", "profile_update", "template_apply", "agent_assign_profile"], async (c) => {
    const L = await lead(c);
    const home = c.daemon.loomHome;
    initHome(home);
    const exactHome = await c.project("operational-home-path", { repoPath: home });
    const root = c.daemon.root;
    git(root, "init", "-q");
    fs.writeFileSync(path.join(root, "README.md"), "# judge root\n");
    git(root, "add", "README.md");
    git(root, "commit", "-q", "-m", "seed");
    const opHome = await c.project("ancestor-of-the-operational-home", { repoPath: root });
    const ordinary = await c.project("ordinary");
    const prof = async (role) => (await c.api.post("/api/profiles", { name: c.uniq(`r-${role}`), role, description: `a ${role} profile` })).json.id;
    const managerProfile = await prof("manager");
    const workerProfile = await prof("worker");
    const agentsOf = async (pid) => (await c.api.get(`/api/projects/${pid}/agents`)).json;
    const profileIdOf = async (pid, id) => (await agentsOf(pid)).find((a) => a.id === id)?.profileId ?? null;
    const barred = (r) => /manager/i.test(errOf(r));

    const a1 = await c.agent(exactHome.id);
    const a1r = await L.call("agent_update", { agentId: a1.id, profileId: managerProfile });
    c.check("A1-exact: agent_update refuses a manager-role profile on an agent of a project whose repo is the operational home itself", barred(a1r), JSON.stringify(a1r).slice(0, 300));
    c.eq("A1-exact: and wrote nothing", await profileIdOf(exactHome.id, a1.id), null);
    const a2 = await c.agent(opHome.id);
    const a2r = await L.call("agent_update", { agentId: a2.id, profileId: workerProfile });
    c.check("control: a worker-role profile on an agent of the same project is accepted", !barred(a2r) && (await profileIdOf(opHome.id, a2.id)) === workerProfile, JSON.stringify(a2r).slice(0, 300));
    const a3 = await c.agent(ordinary.id);
    const a3r = await L.call("agent_update", { agentId: a3.id, profileId: managerProfile });
    c.check("control: a manager-role profile on an agent of an ordinary project is accepted", !barred(a3r) && (await profileIdOf(ordinary.id, a3.id)) === managerProfile, JSON.stringify(a3r).slice(0, 300));

    const aAgent = await c.agent(opHome.id);
    const aRes = await L.call("agent_update", { agentId: aAgent.id, profileId: managerProfile });
    c.check("A1: agent_update refuses a manager-role profile on an agent of a project whose repo is an ANCESTOR of the operational home", barred(aRes), JSON.stringify(aRes).slice(0, 300));
    c.eq("A1: and wrote nothing", await profileIdOf(opHome.id, aAgent.id), null);
    const aStart = await c.api.post(`/api/agents/${(await c.agent(opHome.id)).id}/sessions`, { role: "manager" });
    c.check("A1: and no manager session starts there", aStart.status === 500 && /a manager session can never start in this project/.test(aStart.text), `${aStart.status} ${aStart.text.slice(0, 200)}`);
    const nested = path.join(home, "ordinary-repo");
    fs.mkdirSync(nested, { recursive: true });
    git(nested, "init", "-q");
    fs.writeFileSync(path.join(nested, "README.md"), "# nested\n");
    git(nested, "add", "README.md");
    git(nested, "commit", "-q", "-m", "seed");
    const under = await c.project("ordinary-repo-under-the-home", { repoPath: nested });
    const uAgent = await c.agent(under.id);
    const uRes = await L.call("agent_update", { agentId: uAgent.id, profileId: managerProfile });
    c.check("control (TS :62): an ordinary repo UNDER the home is not barred, a manager-role profile is accepted", !barred(uRes) && (await profileIdOf(under.id, uAgent.id)) === managerProfile, JSON.stringify(uRes).slice(0, 300));

    const b1 = await c.agent(opHome.id);
    const b1r = await L.call("profile_assign", { agentId: b1.id, profileId: managerProfile });
    c.check("profile_assign refuses a manager-role profile on the operational-home-path project", barred(b1r), JSON.stringify(b1r).slice(0, 300));
    c.eq("and wrote nothing", await profileIdOf(opHome.id, b1.id), null);
    const b2 = await c.agent(opHome.id);
    c.check("control: profile_assign of a worker-role profile into it works", !barred(await L.call("profile_assign", { agentId: b2.id, profileId: workerProfile })) && (await profileIdOf(opHome.id, b2.id)) === workerProfile);
    const b3 = await c.agent(ordinary.id);
    c.check("control: profile_assign of a manager-role profile into an ordinary project works", !barred(await L.call("profile_assign", { agentId: b3.id, profileId: managerProfile })) && (await profileIdOf(ordinary.id, b3.id)) === managerProfile);

    const flipHome = await prof("worker");
    const boundHome = await c.agent(opHome.id);
    await c.api.post(`/api/agents/${boundHome.id}`, { profileId: flipHome });
    const flip = await L.call("profile_update", { profileId: flipHome, patch: { role: "manager" } });
    c.check("flipping a profile bound to an agent of the operational-home-path project to manager is refused, naming the agent and the project", barred(flip) && errOf(flip).includes(boundHome.id) && errOf(flip).includes(opHome.id), JSON.stringify(flip).slice(0, 400));
    c.eq("and its role is unchanged", (await c.api.get(`/api/profiles/${flipHome}`)).json.role, "worker");
    const flipOrd = await prof("worker");
    const boundOrd = await c.agent(ordinary.id);
    await c.api.post(`/api/agents/${boundOrd.id}`, { profileId: flipOrd });
    const flipOk = await L.call("profile_update", { profileId: flipOrd, patch: { role: "manager" } });
    c.check("control: the same flip is allowed when bound only to an ordinary project", !barred(flipOk) && (await c.api.get(`/api/profiles/${flipOrd}`)).json.role === "manager", JSON.stringify(flipOk).slice(0, 300));

    const nHome = (await agentsOf(opHome.id)).length;
    const tpl = await L.call("template_apply", { projectId: opHome.id, templateName: "Solo builder" });
    c.check("a template whose roster has a manager is refused on the operational-home-path project", barred(tpl), JSON.stringify(tpl).slice(0, 300));
    c.eq("and created no agent", (await agentsOf(opHome.id)).length, nHome);
    const nOrd = (await agentsOf(ordinary.id)).length;
    const tplOk = await L.call("template_apply", { projectId: ordinary.id, templateName: "Solo builder" });
    c.check("control: the same template applies to an ordinary project", !errOf(tplOk) && Array.isArray(tplOk.agents) && tplOk.agents.length === 3 && (await agentsOf(ordinary.id)).length === nOrd + 3, JSON.stringify(tplOk).slice(0, 300));

    const mgrAgent = await c.agent(opHome.id);
    const start = await c.api.post(`/api/agents/${mgrAgent.id}/sessions`, { role: "manager" });
    c.check("no manager session can even start in the operational-home-path project, so a manager there cannot assign a profile", start.status === 500 && /a manager session can never start in this project/.test(start.text) && /workspace home or an ancestor/.test(start.text), `${start.status} ${start.text.slice(0, 300)}`);
    const mOrd = await c.manager(ordinary);
    const target2 = await c.agent(ordinary.id);
    const e2 = await mOrd.orch.call("agent_assign_profile", { agentId: target2.id, profileId: managerProfile });
    c.check("control: a manager of an ordinary project can", !barred(e2.data) && (await profileIdOf(ordinary.id, target2.id)) === managerProfile, JSON.stringify(e2.data).slice(0, 300));
  }),

  own("mcp-lead-git-writes-refuse-a-project-whose-repo-is-the-operational-home", "the Lead's git_checkout, git_create_branch, git_commit and git_push refuse a project whose repo path is the operational home or a folder inside it, before git runs (no branch, no commit, the new file left untracked), while the same tools work on an ordinary repo", ["git_checkout", "git_create_branch", "git_commit", "git_push"], async (c) => {
    const L = await lead(c);
    const home = c.daemon.loomHome;
    initHome(home);
    const headBefore = git(home, "rev-parse", "HEAD").trim();
    const branchesBefore = git(home, "branch", "--list").trim();
    const opHome = await c.project("operational-home-repo", { repoPath: home });
    const ordinary = await c.project("ordinary");
    for (const dir of [home, ordinary.repoPath]) { git(dir, "config", "user.email", "judge@loom.test"); git(dir, "config", "user.name", "judge"); git(dir, "config", "commit.gpgsign", "false"); }
    const refusal = (label, r) => c.check(`${label} is refused naming the operational home directory`, r.ok === false && /operational home directory/i.test(errOf(r)), JSON.stringify(r).slice(0, 300));

    refusal("git_checkout", await L.call("git_checkout", { projectId: opHome.id, branch: "main" }));
    refusal("git_create_branch", await L.call("git_create_branch", { projectId: opHome.id, name: "pwned-branch" }));
    c.eq("and no branch was created", git(home, "branch", "--list").trim(), branchesBefore);
    fs.writeFileSync(path.join(home, "pwned.txt"), "should never be committed\n");
    refusal("git_commit", await L.call("git_commit", { projectId: opHome.id, message: "should never land" }));
    c.eq("and HEAD is unchanged", git(home, "rev-parse", "HEAD").trim(), headBefore);
    c.check("and the new file is still untracked (nothing was staged)", git(home, "status", "--porcelain").includes("?? pwned.txt"), git(home, "status", "--porcelain"));
    refusal("git_push", await L.call("git_push", { projectId: opHome.id }));

    const inner = path.join(home, "inner-checkout");
    fs.mkdirSync(inner, { recursive: true });
    const innerProject = await c.project("inside-the-operational-home", { repoPath: inner });
    refusal("git_create_branch on a project whose repo path is a folder inside the operational home (its git toplevel is the home)", await L.call("git_create_branch", { projectId: innerProject.id, name: "inner-branch" }));
    c.eq("and still no branch exists", git(home, "branch", "--list").trim(), branchesBefore);
    refusal("git_commit on that project", await L.call("git_commit", { projectId: innerProject.id, message: "should never land from the inner folder" }));
    c.eq("and HEAD is still unchanged", git(home, "rev-parse", "HEAD").trim(), headBefore);

    const multi = await c.project("multi-repo-with-the-home", { repos: [{ key: "secondary", path: home }] });
    fs.writeFileSync(path.join(home, "pwned2.txt"), "should never be committed via repoKey\n");
    refusal("git_commit through a repoKey that resolves to the operational home", await L.call("git_commit", { projectId: multi.id, repoKey: "secondary", message: "should never land via repoKey" }));
    c.eq("and HEAD is still unchanged after the repoKey attempt", git(home, "rev-parse", "HEAD").trim(), headBefore);
    git(multi.repoPath, "config", "user.email", "judge@loom.test");
    git(multi.repoPath, "config", "user.name", "judge");
    git(multi.repoPath, "config", "commit.gpgsign", "false");
    fs.writeFileSync(path.join(multi.repoPath, "ok.txt"), "fine\n");
    const primaryCommit = await L.call("git_commit", { projectId: multi.id, message: "an ordinary primary-repo commit" });
    c.check("control: the same project's primary repo (repoKey omitted) still commits", primaryCommit.ok === true && typeof primaryCommit.hash === "string", JSON.stringify(primaryCommit).slice(0, 300));

    const ordCreate = await L.call("git_create_branch", { projectId: ordinary.id, name: "feature" });
    c.check("control: git_create_branch on an ordinary repo works", ordCreate.ok === true && ordCreate.branch === "feature", JSON.stringify(ordCreate).slice(0, 300));
    const ordCheckout = await L.call("git_checkout", { projectId: ordinary.id, branch: "feature" });
    c.check("control: git_checkout on an ordinary repo works", ordCheckout.ok === true && ordCheckout.branch === "feature", JSON.stringify(ordCheckout).slice(0, 300));
    fs.writeFileSync(path.join(ordinary.repoPath, "ok.txt"), "fine\n");
    const ordCommit = await L.call("git_commit", { projectId: ordinary.id, message: "an ordinary commit" });
    c.check("control: git_commit on an ordinary repo works", ordCommit.ok === true && typeof ordCommit.hash === "string", JSON.stringify(ordCommit).slice(0, 300));
    c.eq("and the commit landed", git(ordinary.repoPath, "log", "-1", "--pretty=%s").trim(), "an ordinary commit");

    fs.rmSync(path.join(home, ".git"), { recursive: true, force: true });
    refusal("git_commit once the home holds no git repository, so only the path check can recognise it", await L.call("git_commit", { projectId: opHome.id, message: "should never land without a repository" }));
  }),
];
