// fs-git B1 round 3: how the skills a session is started with are placed into its working directory and hidden from git (TS tests
// skills-inject, skills-inject-worktree-exclude, skills-inject-worktree-exclude-settings, skills-inject-submodule-exclude,
// skills-inject-symlink-escape, skills-inject-manifest-validation, skills-e2e). A user skill is made through POST /api/skills; a plain session
// starts in the project's repository, a worker in its own linked worktree.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { waitFor } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";
import { tempDir } from "../lib/daemon.mjs";
import { git } from "../lib/fsgit.mjs";

const norm = (s) => String(s).replaceAll("\\", "/");
const skillsOf = (cwd) => path.join(cwd, ".claude", "skills");
const manifestOf = (cwd) => JSON.parse(fs.readFileSync(path.join(skillsOf(cwd), ".loom-skills.json"), "utf8"));
const excludeLines = (gitDir) => fs.readFileSync(path.join(gitDir, "info", "exclude"), "utf8").split(/\r?\n/);
const hasSkill = (cwd, name) => fs.existsSync(path.join(skillsOf(cwd), name, "SKILL.md"));
const untrackedSkills = (cwd) => git(cwd, "status", "--porcelain", "-uall").split(/\r?\n/).filter((l) => /^\?\? \.claude\/skills\//.test(l));
/** The private git directory a linked worktree's `.git` file points at. */
const privateGitDir = (wt) => fs.readFileSync(path.join(wt, ".git"), "utf8").trim().replace(/^gitdir:\s*/, "");

async function userSkill(c, label) {
  const name = c.uniq(label).toLowerCase().replace(/[^a-z0-9-]/g, "-");
  const r = await c.api.post("/api/skills", { name });
  if (r.status !== 201) throw new Error(`skill create failed ${r.status}: ${r.text}`);
  c.onDone(() => c.api.del(`/api/skills/${name}`));
  return name;
}
/** A plain session in `repo`'s project, started and booted (the skills are placed before the engine starts). */
async function plainIn(c, repo, { ready = false } = {}) {
  const p = await c.project(undefined, { repoPath: repo });
  const a = await c.agent(p.id);
  return { p, a, s: await (ready ? c.session(a.id, "plain") : c.startSession(a.id, "plain")) };
}

export default [
  S("skills-a-skill-added-mid-session-is-hidden-from-a-later-workers-worktree-and-git-never-stages-claudes-local-settings", "a user skill made after the manager started is delivered into a later worker's linked worktree and excluded through the repository's shared exclude file (the worktree has none of its own), the exclude file also names the local-settings file and the quarantine directory whatever skills exist, a file under that directory is ignored by git, and a local-settings file written afterwards is neither listed as untracked nor staged by git add -A while the repo's tracked settings file is left alone", ["POST /api/skills", "POST /api/agents/:id/sessions", "worker_spawn"], async (c) => {
    const repo = c.makeRepo();
    fs.mkdirSync(path.join(repo, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".claude", "settings.json"), "{}\n");
    git(repo, "add", ".claude/settings.json"); git(repo, "commit", "-q", "-m", "chore(judge): tracked settings");
    const p = await c.project(undefined, { repoPath: repo });
    const mgr = await c.manager(p);
    const w1 = await c.worker(mgr);
    c.eq("setup: a worker worktree's .git is a file, so it is a linked worktree", fs.statSync(path.join(w1.worktreePath, ".git")).isFile(), true);
    c.eq("the first worker's worktree lists no untracked skill file", untrackedSkills(w1.worktreePath), []);

    const late = await userSkill(c, "judge-late");
    const w2 = await c.worker(mgr);
    c.eq("the second worker's worktree got the late skill's SKILL.md", hasSkill(w2.worktreePath, late), true);
    c.eq("and git lists no untracked file under .claude/skills there", untrackedSkills(w2.worktreePath), []);
    const lines = excludeLines(path.join(repo, ".git"));
    c.eq("the repository's shared exclude file carries the late skill, the local-settings file and the quarantine directory", [`/.claude/skills/${late}`, "/.claude/settings.local.json", "/.claude/.loom-quarantined-skills/"].filter((l) => !lines.includes(l)), []);
    c.eq("the worker's private git directory has no exclude file of its own", fs.existsSync(path.join(privateGitDir(w2.worktreePath), "info", "exclude")), false);

    const probe = path.join(w2.worktreePath, ".claude", ".loom-quarantined-skills", "some-skill", "SKILL.md");
    fs.mkdirSync(path.dirname(probe), { recursive: true });
    fs.writeFileSync(probe, "probe");
    let ignored = "";
    try { ignored = execFileSync("git", ["check-ignore", "-v", norm(probe)], { cwd: w2.worktreePath, encoding: "utf8" }); } catch { /* not ignored: the check below fails by assertion */ }
    c.check("git check-ignore reports the quarantine path as ignored by the repository's exclude file", ignored.includes("info/exclude") && ignored.includes(".claude/.loom-quarantined-skills/"), ignored);
    c.eq("a file under the quarantine directory is not listed as untracked", git(w2.worktreePath, "status", "--porcelain", "-uall").split(/\r?\n/).filter((l) => l.includes(".loom-quarantined-skills")), []);

    fs.writeFileSync(path.join(w2.worktreePath, ".claude", "settings.local.json"), JSON.stringify({ disabledMcpjsonServers: ["docker"] }));
    const status = git(w2.worktreePath, "status", "--porcelain", "-uall").split(/\r?\n/);
    c.eq("the local-settings file written after the session started is not listed as untracked", status.filter((l) => l.includes("settings.local.json")), []);
    c.eq("the repository's tracked settings file is not listed either (nothing about it changed)", status.filter((l) => l.includes(".claude/settings.json")), []);
    git(w2.worktreePath, "add", "-A");
    c.eq("git add -A stages no file under .claude", git(w2.worktreePath, "diff", "--cached", "--name-only").split(/\r?\n/).filter((l) => l.startsWith(".claude/")), []);
  }),

  S("skills-a-submodule-shaped-repository-gets-its-exclude-file-in-its-own-git-directory", "a project whose repository's .git is a gitdir pointer file to an external directory with no commondir file still gets its skills delivered, an exclude file created in that external directory that names them, and git status lists no untracked skill file", ["POST /api/skills", "POST /api/agents/:id/sessions"], async (c) => {
    const repo = c.makeRepo();
    const external = tempDir("ljx-");
    c._cleanup.push(external);
    const gitDir = path.join(external, "gitdir");
    fs.renameSync(path.join(repo, ".git"), gitDir);
    fs.writeFileSync(path.join(repo, ".git"), `gitdir: ${gitDir}\n`);
    fs.rmSync(path.join(gitDir, "info", "exclude"), { force: true });
    c.eq("setup: .git is a pointer file, there is no commondir file and no exclude file", [fs.statSync(path.join(repo, ".git")).isFile(), fs.existsSync(path.join(gitDir, "commondir")), fs.existsSync(path.join(gitDir, "info", "exclude"))], [true, false, false]);
    c.eq("setup: git still sees a clean repository through the pointer", git(repo, "status", "--porcelain"), "");
    const name = await userSkill(c, "judge-sub");
    await plainIn(c, repo);
    c.eq("the skill is delivered", hasSkill(repo, name), true);
    c.eq("an exclude file now exists in the external git directory", fs.existsSync(path.join(gitDir, "info", "exclude")), true);
    c.eq("it names the skill", excludeLines(gitDir).includes(`/.claude/skills/${name}`), true);
    c.eq("git status lists no untracked file under .claude/skills", untrackedSkills(repo), []);
  }),

  S("skills-a-claude-directory-that-resolves-outside-the-repository-receives-nothing", "a session started in a repository whose .claude is a link to a directory outside it, or whose .claude/skills is, leaves the far side empty, while an ordinary repository gets its skills", ["POST /api/skills", "POST /api/agents/:id/sessions"], async (c) => {
    const name = await userSkill(c, "judge-esc");
    const outside = (label) => { const d = tempDir(`lje${label}-`); c._cleanup.push(d); return d; };

    const repoA = c.makeRepo();
    const farA = outside("a");
    fs.symlinkSync(farA, path.join(repoA, ".claude"), process.platform === "win32" ? "junction" : "dir");
    await plainIn(c, repoA);
    c.eq("(A) .claude linked outside: nothing landed in the far directory", fs.readdirSync(farA), []);

    const repoB = c.makeRepo();
    fs.mkdirSync(path.join(repoB, ".claude"), { recursive: true });
    const farB = outside("b");
    fs.symlinkSync(farB, path.join(repoB, ".claude", "skills"), process.platform === "win32" ? "junction" : "dir");
    await plainIn(c, repoB);
    c.eq("(B) .claude/skills linked outside: nothing landed in the far directory", fs.readdirSync(farB), []);

    const repoC = c.makeRepo();
    await plainIn(c, repoC);
    c.eq("(C) control: an ordinary repository gets the skill", hasSkill(repoC, name), true);
  }),

  S("skills-a-planted-manifest-cannot-delete-outside-the-skills-directory-or-turn-injection-off", "a manifest committed in the repository naming a path that climbs out of .claude/skills, an empty name or a dot is not pruned (a sibling directory and the repo's own skill survive, neither entry is written back), and a manifest holding a non-list record for another session does not stop the session's skills being delivered", ["POST /api/skills", "POST /api/agents/:id/sessions"], async (c) => {
    const name = await userSkill(c, "judge-man");
    const plant = (repo, body) => { fs.mkdirSync(skillsOf(repo), { recursive: true }); fs.writeFileSync(path.join(skillsOf(repo), ".loom-skills.json"), JSON.stringify(body)); };

    const repoA = c.makeRepo();
    const victim = path.join(path.dirname(repoA), `${path.basename(repoA)}-victim`);
    fs.mkdirSync(victim, { recursive: true });
    c._cleanup.push(victim);
    fs.writeFileSync(path.join(victim, "marker.txt"), "do-not-delete");
    plant(repoA, ["../../../" + path.basename(victim)]);
    c.eq("(A) setup: the entry climbs from .claude/skills to the repository's parent directory, where the sibling directory is", fs.existsSync(path.join(skillsOf(repoA), "..", "..", "..", path.basename(victim), "marker.txt")), true);
    await plainIn(c, repoA);
    const marker = path.join(victim, "marker.txt");
    c.eq("(A) the sibling directory survives", fs.existsSync(marker) ? fs.readFileSync(marker, "utf8") : null, "do-not-delete");
    c.eq("(A) the session's skills are still delivered", hasSkill(repoA, name), true);

    const repoB = c.makeRepo();
    fs.mkdirSync(path.join(skillsOf(repoB), "repo-own"), { recursive: true });
    fs.writeFileSync(path.join(skillsOf(repoB), "repo-own", "SKILL.md"), "---\nname: repo-own\ndescription: theirs\n---\nKEEP");
    plant(repoB, ["", "."]);
    const b = await plainIn(c, repoB);
    c.eq("(B) the repo's own skill survives an empty and a dot entry", fs.existsSync(path.join(skillsOf(repoB), "repo-own", "SKILL.md")), true);
    c.eq("(B) the session's skills are still delivered", hasSkill(repoB, name), true);
    const rewritten = fs.existsSync(path.join(skillsOf(repoB), ".loom-skills.json")) ? manifestOf(repoB)[b.s.id] : undefined;
    c.check("(B) the rewritten record for the session names the delivered skill and neither the empty nor the dot entry", Array.isArray(rewritten) && rewritten.includes(name) && !rewritten.includes("") && !rewritten.includes("."), JSON.stringify(rewritten));

    const repoC = c.makeRepo();
    plant(repoC, { "sess-other": { x: 5 } });
    await plainIn(c, repoC);
    c.eq("(C) a non-list record of another session does not stop the delivery", hasSkill(repoC, name), true);

    // (D) the dict form keyed by the session's own id: start, stop, plant, resume
    const repoD = c.makeRepo();
    fs.mkdirSync(path.join(skillsOf(repoD), "repo-own"), { recursive: true });
    fs.writeFileSync(path.join(skillsOf(repoD), "repo-own", "SKILL.md"), "---\nname: repo-own\ndescription: theirs\n---\nKEEP");
    const victimD = path.join(path.dirname(repoD), `${path.basename(repoD)}-victim`);
    fs.mkdirSync(victimD, { recursive: true });
    c._cleanup.push(victimD);
    fs.writeFileSync(path.join(victimD, "marker.txt"), "do-not-delete");
    const d = await plainIn(c, repoD, { ready: true });
    c.status("(D) stop the session", await c.api.post(`/api/sessions/${d.s.id}/stop`, {}), 200);
    await waitFor(async () => (await c.sessionRow(d.s.id))?.processState !== "live", { what: "process no longer live" });
    plant(repoD, { [d.s.id]: [...manifestOf(repoD)[d.s.id], "", ".", "../../../" + path.basename(victimD)] });
    const before = c.bootCount(d.s.id);
    c.status("(D) resume it over the planted record", await c.api.post(`/api/sessions/${d.s.id}/resume`, {}), 200);
    await c.bootAfter(d.s.id, before);
    const markerD = path.join(victimD, "marker.txt");
    c.eq("(D) the repo's own skill and the sibling directory survive and the skills are delivered", [fs.existsSync(path.join(skillsOf(repoD), "repo-own", "SKILL.md")), fs.existsSync(markerD) ? fs.readFileSync(markerD, "utf8") : null, hasSkill(repoD, name)], [true, "do-not-delete", true]);
    const recD = fs.existsSync(path.join(skillsOf(repoD), ".loom-skills.json")) ? manifestOf(repoD)[d.s.id] : undefined;
    c.check("(D) the rewritten record holds none of the three planted entries", Array.isArray(recD) && recD.includes(name) && !recD.includes("") && !recD.includes(".") && !recD.some((n) => n.includes("victim")), JSON.stringify(recD));
  }),

  S("skills-a-session-places-every-store-skill-keeps-the-repos-own-and-removes-a-deleted-skill-on-resume", "a plain session places each store skill with a readable SKILL.md, leaves the repo's own skill alone, records exactly the placed names under its own id in the manifest, lists each placed skill once in the exclude file and never the repo's own, a second session adds no duplicate line, and after the skill is deleted a resume of the first session removes its copy and keeps the others and the repo's own", ["POST /api/skills", "DELETE /api/skills/:name", "POST /api/sessions/:id/stop", "POST /api/sessions/:id/resume"], async (c) => {
    const a = await userSkill(c, "judge-in-a");
    const b = await userSkill(c, "judge-in-b");
    const repo = c.makeRepo();
    fs.mkdirSync(path.join(skillsOf(repo), "repo-own"), { recursive: true });
    fs.writeFileSync(path.join(skillsOf(repo), "repo-own", "SKILL.md"), "---\nname: repo-own\ndescription: theirs\n---\nKEEP");
    const { s, p } = await plainIn(c, repo, { ready: true });
    // loom-shadcn is delivered only to a project that has a components.json, so it is the one store skill this repository does not get
    const store = (await c.api.get("/api/skills")).json.map((x) => x.name).filter((n) => n !== "loom-shadcn").sort();
    c.eq("a readable SKILL.md is placed for the skill", fs.readFileSync(path.join(skillsOf(repo), a, "SKILL.md"), "utf8").includes(`name: ${a}`), true);
    c.eq("every store skill is placed", store.filter((n) => !hasSkill(repo, n)), []);
    c.eq("the bundled loom-doc-hygiene skill is among the placed ones", [store.includes("loom-doc-hygiene"), hasSkill(repo, "loom-doc-hygiene")], [true, true]);
    c.eq("the repo's own skill is untouched", fs.readFileSync(path.join(skillsOf(repo), "repo-own", "SKILL.md"), "utf8").includes("KEEP"), true);
    c.eq("the manifest records, under the session's id, exactly the store's skill names", [Object.keys(manifestOf(repo)), [...manifestOf(repo)[s.id]].sort()], [[s.id], store]);
    const lines = excludeLines(path.join(repo, ".git"));
    c.eq("each of the two user skills is listed once in the exclude file and the repo's own never", [lines.filter((l) => l === `/.claude/skills/${a}`).length, lines.filter((l) => l === `/.claude/skills/${b}`).length, lines.some((l) => l.includes("repo-own"))], [1, 1, false]);

    c.status("delete one of the two skills", await c.api.del(`/api/skills/${b}`), 200);
    c.status("stop the first session", await c.api.post(`/api/sessions/${s.id}/stop`, {}), 200);
    await waitFor(async () => (await c.sessionRow(s.id))?.processState !== "live", { what: "process no longer live" });
    const before = c.bootCount(s.id);
    c.status("resume it", await c.api.post(`/api/sessions/${s.id}/resume`, {}), 200);
    await c.bootAfter(s.id, before);
    c.eq("the deleted skill's copy is gone and the other skill, the repo's own one stay", [hasSkill(repo, b), hasSkill(repo, a), fs.existsSync(path.join(skillsOf(repo), "repo-own", "SKILL.md"))], [false, true, true]);

    await c.startSession((await c.agent(p.id)).id, "plain");
    c.eq("a second session in the same repository adds no duplicate exclude line", excludeLines(path.join(repo, ".git")).filter((l) => l === `/.claude/skills/${a}`).length, 1);
  }),
];
