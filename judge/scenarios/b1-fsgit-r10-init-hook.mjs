// fs-git B1 round 10: a session spawned in a project the setup route created carries the decision-record Read hook in its parsed --settings (boot record of the fake engine).
import fs from "node:fs";
import path from "node:path";
import { own } from "../lib/runner.mjs";

const slashes = (p) => String(p).replaceAll("\\", "/").toLowerCase();

export default [
  own("setup-project-init-project-spawns-a-session-whose-settings-wire-the-decision-record-read-hook-only-while-the-seeded-store-exists", "a plain session spawned in a git project and in a vault project created through the setup route has exactly one Read group under PostToolUse running decision-records.mjs with the home's dedupe directory, and the same project with its docs directory removed has none", ["POST /api/setup/project-init", "POST /api/agents/:id/sessions"], async (c) => {
    const name = c.uniq("hook");
    const git = await c.api.post("/api/setup/project-init", { name });
    const vault = await c.api.post("/api/setup/project-init", { name: `${name}-v`, kind: "vault" });
    const control = await c.api.post("/api/setup/project-init", { name: `${name}-c` });
    c.eq("(setup) the three creations answer 201", [git.status, vault.status, control.status], [201, 201, 201]);
    const readme = (r) => path.join(r.json.repoPath, "docs", "decisions", "README.md");
    c.eq("(setup) the git and the vault project hold the seeded store before their spawn", [fs.existsSync(readme(git)), fs.existsSync(readme(vault))], [true, true]);
    fs.rmSync(path.join(control.json.repoPath, "docs"), { recursive: true, force: true });
    c.eq("(setup) the control project's docs directory is gone before its spawn", fs.existsSync(path.join(control.json.repoPath, "docs")), false);

    const readGroups = async (r) => {
      const boot = (await c.startSession((await c.agent(r.json.id)).id, "plain")).boot();
      return (boot.settings.hooks.PostToolUse ?? []).filter((g) => g.matcher === "Read");
    };
    const dedupe = slashes(path.join(c.daemon.loomHome, "tmp", "decision-records"));
    for (const [label, r] of [["git", git], ["vault", vault]]) {
      const groups = await readGroups(r);
      c.eq(`(${label}) exactly one Read group under PostToolUse, holding one command hook`, [groups.length, groups[0]?.hooks.length, groups[0]?.hooks[0]?.type], [1, 1, "command"]);
      const m = /^node "([^"]+)" "([^"]+)"$/.exec(groups[0]?.hooks[0]?.command ?? "");
      c.eq(`(${label}) the command is node, the decision-records.mjs script and the home's decision-records dedupe directory`, [path.basename(m?.[1] ?? ""), slashes(m?.[2] ?? "")], ["decision-records.mjs", dedupe]);
      c.eq(`(${label}) the script the hook names exists`, fs.existsSync(m?.[1] ?? ""), true);
    }
    c.eq("(control) the same kind of project with its docs directory removed has no Read group", (await readGroups(control)).length, 0);
  }),
];
