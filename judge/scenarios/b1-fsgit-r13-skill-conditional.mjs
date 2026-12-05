// fs-git B1 round 13: the Obsidian preflight text a session's loom-pickup and loom-session-end copies carry only when the project's sessions run with LOOM_OBSIDIAN_AUTOSTART=1 (TS test skills-conditional, which calls injectSkills directly).
// The judge starts plain sessions in projects with and without that session variable and reads the skill copies placed in the session's working directory against the store text and the repository's own fragment asset.
import fs from "node:fs";
import path from "node:path";
import { S } from "../lib/runner.mjs";

const read = (...p) => fs.readFileSync(path.join(...p), "utf8");

export default [
  S("skills-the-obsidian-preflight-text-is-appended-to-pickup-and-session-end-copies-only-when-obsidian-autostart-is-on", "a session in a project whose sessions run with LOOM_OBSIDIAN_AUTOSTART=1 gets loom-pickup and loom-session-end with the preflight text appended once; every other skill, a repository's own skill and a session with the variable off are byte for byte as stored", ["PATCH /api/projects/:id/config", "POST /api/agents/:id/sessions"], async (c) => {
    const FRAGMENT = read(import.meta.dirname, "..", "..", "packages", "daemon", "assets", "skill-fragments", "obsidian-preflight.md");
    const stored = (name) => read(c.daemon.loomHome, "skills", name, "SKILL.md");
    const copy = (cwd, name) => read(cwd, ".claude", "skills", name, "SKILL.md");
    const withFragment = (name) => { const b = stored(name); return `${b.endsWith("\n") ? b : `${b}\n`}\n${FRAGMENT}`; };
    const repoOwn = (repo) => { fs.mkdirSync(path.join(repo, ".claude", "skills", "repo-own"), { recursive: true }); fs.writeFileSync(path.join(repo, ".claude", "skills", "repo-own", "SKILL.md"), "---\nname: repo-own\ndescription: theirs\n---\nKEEP"); };
    c.check("(setup) the stored copies are the bundled ones, which carry no preflight text", !stored("loom-pickup").includes(FRAGMENT.slice(0, 40)) && stored("loom-task-start").length > 0);

    const offRepo = c.makeRepo(); repoOwn(offRepo);
    const off = await c.project(undefined, { repoPath: offRepo });
    await c.startSession((await c.agent(off.id)).id, "plain");
    c.eq("(off) loom-pickup and loom-session-end are byte for byte the stored text, and so is another skill", [copy(offRepo, "loom-pickup"), copy(offRepo, "loom-session-end"), copy(offRepo, "loom-task-start")], [stored("loom-pickup"), stored("loom-session-end"), stored("loom-task-start")]);

    const onRepo = c.makeRepo(); repoOwn(onRepo);
    const on = await c.project(undefined, { repoPath: onRepo });
    c.status("(on) the project's sessions are given LOOM_OBSIDIAN_AUTOSTART=1", await c.api.patch(`/api/projects/${on.id}/config`, { sessionEnv: { LOOM_OBSIDIAN_AUTOSTART: "1" } }), 200);
    const agent = await c.agent(on.id);
    await c.startSession(agent.id, "plain");
    c.eq("(on) loom-pickup and loom-session-end are the stored text, one blank line, and the real fragment", [copy(onRepo, "loom-pickup"), copy(onRepo, "loom-session-end")], [withFragment("loom-pickup"), withFragment("loom-session-end")]);
    c.eq("(on) another skill and the repository's own skill are untouched", [copy(onRepo, "loom-task-start"), copy(onRepo, "repo-own").includes("KEEP"), copy(offRepo, "repo-own").includes("KEEP")], [stored("loom-task-start"), true, true]);
    await c.startSession(agent.id, "plain");
    c.eq("(on) a second session in the same directory still has exactly one fragment", copy(onRepo, "loom-pickup"), withFragment("loom-pickup"));
    c.status("(flip) the variable is turned off", await c.api.patch(`/api/projects/${on.id}/config`, { sessionEnv: { LOOM_OBSIDIAN_AUTOSTART: "0" } }), 200);
    await c.startSession(agent.id, "plain");
    c.eq("(flip) the next session's copy is the stored text again", copy(onRepo, "loom-pickup"), stored("loom-pickup"));
  }),
  S("skills-a-session-gets-its-own-copy-of-each-skill-so-removing-the-working-directory-copies-leaves-the-store-whole", "the skill a plain session finds in its working directory is a real directory with a real SKILL.md (not a symlink or junction), and removing the directory's .claude/skills leaves the store copy in place and unchanged", ["POST /api/agents/:id/sessions", "POST /api/projects", "daemon skill injection"], async (c) => {
    const repo = c.makeRepo();
    const p = await c.project(undefined, { repoPath: repo });
    await c.startSession((await c.agent(p.id)).id, "plain");
    const dir = path.join(repo, ".claude", "skills", "loom-pickup");
    const placed = fs.lstatSync(dir);
    c.eq("(copy) the placed skill is a real directory holding a real SKILL.md, not a symlink or junction", [placed.isDirectory(), placed.isSymbolicLink(), fs.lstatSync(path.join(dir, "SKILL.md")).isFile()], [true, false, true]);
    const stored = path.join(c.daemon.loomHome, "skills", "loom-pickup", "SKILL.md");
    const before = fs.readFileSync(stored, "utf8");
    fs.rmSync(path.join(repo, ".claude", "skills"), { recursive: true, force: true });
    c.eq("(store) after the working directory's skills are removed the store copy is still there and unchanged", [fs.existsSync(stored), fs.existsSync(stored) && fs.readFileSync(stored, "utf8") === before, before.length > 0], [true, true, true]);
  }),
];
