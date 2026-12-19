// Usage: node measure-node-prefix-kinds.mjs <an existing directory on a local drive>
// Creates <dir>\repo (and repo\sub), then asks Node about the spellings below in every prefix kind. Prints labels and results only, never a path.
import fs from "node:fs";
import path from "node:path";

const base = path.resolve(process.argv[2]);
fs.mkdirSync(path.join(base, "repo", "sub"), { recursive: true });
const drive = base.slice(0, 2);
const rest = base.slice(3);
const kinds = {
  plain: (tail) => `${base}\\${tail}`,
  "device \\\\.\\": (tail) => `\\\\.\\${drive}\\${rest}\\${tail}`,
  "verbatim \\\\?\\": (tail) => `\\\\?\\${drive}\\${rest}\\${tail}`,
  "verbatim UNC \\\\?\\UNC\\localhost\\C$": (tail) => `\\\\?\\UNC\\localhost\\${drive[0]}$\\${rest}\\${tail}`,
  "UNC \\\\localhost\\C$": (tail) => `\\\\localhost\\${drive[0]}$\\${rest}\\${tail}`,
};
const tails = ["repo", "repo.", "repo ", "repo.\\sub", "x.\\..\\repo"];
for (const [kind, make] of Object.entries(kinds)) {
  for (const tail of tails) {
    const p = make(tail);
    let exists, real;
    try { exists = fs.existsSync(p); } catch (e) { exists = e.code; }
    try { real = fs.realpathSync.native(p) ? "ok" : "empty"; } catch (e) { real = e.code; }
    console.log(`${kind.padEnd(40)} ${JSON.stringify(tail).padEnd(16)} existsSync=${exists} realpathSync.native=${real}`);
  }
}
