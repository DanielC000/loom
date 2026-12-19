// Usage: node measure-node-verbatim.mjs <an empty or missing directory on a local drive>
// Makes <dir>\repo as a real git repository, then asks Node about the spellings below under the `\\?\` and `\\?\UNC\` prefixes
// (plain as a control). existsSync/statSync and realpathSync.native are what setup/bootstrap.ts isExistingDir, git/reader.ts isGitRepo and
// projects/repos.ts canonicalizeExistingPath call; the git row spawns git with cwd = the path, as simple-git does after its own folder check.
// Prints labels and results only, never a path.
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";

const base = path.resolve(process.argv[2]);
fs.mkdirSync(path.join(base, "repo"), { recursive: true });
execFileSync("git", ["init", "-q", path.join(base, "repo")]);
const drive = base.slice(0, 2);
const rest = base.slice(3);
const kinds = {
  plain: (tail) => `${base}\\${tail}`,
  "verbatim \\\\?\\": (tail) => `\\\\?\\${drive}\\${rest}\\${tail}`,
  "verbatim UNC \\\\?\\UNC\\localhost\\C$": (tail) => `\\\\?\\UNC\\localhost\\${drive[0]}$\\${rest}\\${tail}`,
};
const tails = ["repo", "x.\\..\\repo", "repo\\.", "repo\\.\\"];
for (const [kind, make] of Object.entries(kinds)) {
  for (const tail of tails) {
    const p = make(tail);
    let exists, isDir, real, git;
    try { exists = fs.existsSync(p); } catch (e) { exists = e.code; }
    try { isDir = fs.statSync(p).isDirectory(); } catch (e) { isDir = e.code; }
    try { real = fs.realpathSync.native(p) ? "ok" : "empty"; } catch (e) { real = e.code; }
    try {
      const r = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: p, encoding: "utf8" });
      git = r.error ? r.error.code : `exit${r.status}:${r.stdout.trim()}`;
    } catch (e) { git = e.code; }
    console.log(`${kind.padEnd(40)} ${JSON.stringify(tail).padEnd(16)} existsSync=${exists} statIsDir=${isDir} realpathSync.native=${real} gitCwd=${git}`);
  }
}
