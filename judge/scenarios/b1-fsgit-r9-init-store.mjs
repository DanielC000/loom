// fs-git B1 round 9: the decision-record store a freshly created project is seeded with, read from the project directory the setup route created.
import fs from "node:fs";
import path from "node:path";
import { own } from "../lib/runner.mjs";

export default [
  own("setup-project-init-seeds-the-decision-record-store-of-a-git-and-a-vault-project-with-one-generic-readme", "creating a git project and a vault project through the setup route each leaves docs/decisions/README.md as a real file with generic text that points at the worker doctrine, the same bytes for both kinds, and only the git project is a repository", ["POST /api/setup/project-init"], async (c) => {
    const name = c.uniq("seed");
    const git = await c.api.post("/api/setup/project-init", { name });
    const vault = await c.api.post("/api/setup/project-init", { name: `${name}-v`, kind: "vault" });
    c.eq("both creations answer 201", [git.status, vault.status], [201, 201]);
    const isDir = (p) => fs.existsSync(p) && fs.statSync(p).isDirectory();
    const readme = (r) => { const p = path.join(r.json.repoPath, "docs", "decisions", "README.md"); return { file: fs.existsSync(p) && fs.statSync(p).isFile(), text: fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "" }; };
    const [g, v] = [readme(git), readme(vault)];
    c.eq("(git) docs/decisions is a directory and README.md in it a real file, not just an empty directory", [isDir(path.join(git.json.repoPath, "docs", "decisions")), g.file], [true, true]);
    c.eq("(vault) docs/decisions is a directory and README.md in it a real file too", [isDir(path.join(vault.json.repoPath, "docs", "decisions")), v.file], [true, true]);
    c.eq("(git) the project is a repository, the vault project is not one", [fs.existsSync(path.join(git.json.repoPath, ".git")), fs.existsSync(path.join(vault.json.repoPath, ".git"))], [true, false]);
    c.eq("(git) the README is non-trivial, names no Loom product and points at the worker doctrine", [g.text.length > 40, /\bLoom\b/.test(g.text), /\/worker\b/.test(g.text)], [true, false, true]);
    c.eq("(vault) the README names no Loom product and points at the worker doctrine", [/\bLoom\b/.test(v.text), /\/worker\b/.test(v.text)], [false, true]);
    c.eq("(vault) the README is byte for byte the git project's README", v.text === g.text, true);
  }),
];
