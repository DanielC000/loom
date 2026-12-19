// B1 pty round 10, the project work directory a claude engine is handed (TS test pty-claude-spawn-env, its LOOM_PROJECT_WORK_DIR half): the variable names the project's own directory next to the daemon's home, and that directory exists on disk once the engine has booted.
import fs from "node:fs";
import { S } from "../lib/runner.mjs";

const norm = (p) => (process.platform === "win32" ? String(p).replaceAll("\\", "/").toLowerCase() : String(p));
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

export default [
  S("pty-claude-engine-is-handed-its-projects-own-work-directory-which-exists-and-a-second-project-gets-another", "a claude engine started for a project gets LOOM_PROJECT_WORK_DIR set to a directory named by that project's id beside the daemon's home, the directory exists on disk once the engine has booted (read after the boot record, so a directory made later than the boot but before the read is not told apart), and an engine of a second project is handed that project's own, different, existing directory", ["POST /api/agents/:id/sessions", "spawn recipe invariant (env scrub, per-role disallowedTools)"], async (c) => {
    const dirs = [];
    for (const label of ["first", "second"]) {
      const p = await c.project(c.uniq(label));
      const a = await c.agent(p.id);
      const env = (await c.startSession(a.id)).boot().spawnEnv;
      dirs.push({ id: p.id, env: env.LOOM_PROJECT_WORK_DIR });
    }
    c.eq("each engine's LOOM_PROJECT_WORK_DIR is its own project's directory beside the daemon's home", dirs.map((d) => norm(d.env)), dirs.map((d) => norm(`${c.daemon.loomHome}-projects/${d.id}`)));
    c.eq("both directories exist on disk and they are two different ones", [...dirs.map((d) => isDir(d.env)), norm(dirs[0].env) !== norm(dirs[1].env)], [true, true, true]);
  }),
];
