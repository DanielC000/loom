// node codemod-solo.mjs <file:line>...: rewrites the worker_merge_confirm callSettled on that scenario line to the REST soloVerdictOfOp wait (api source: c.api, or mgr.api in lib files), adding the import.
import fs from "node:fs";
import path from "node:path";
const root = path.resolve(import.meta.dirname, "..", "..");
const byFile = new Map();
for (const spec of process.argv.slice(2)) { const [f, l] = spec.split(":"); (byFile.get(f) ?? byFile.set(f, []).get(f)).push(Number(l)); }
for (const [f, lines] of byFile) {
  const p = path.join(root, f.startsWith("lib/") ? f : `scenarios/${f}`);
  const api = f.startsWith("lib/") ? "mgr.api" : "c.api";
  const eol = fs.readFileSync(p, "utf8").includes("\r\n") ? "\r\n" : "\n";
  const src = fs.readFileSync(p, "utf8").split(/\r?\n/);
  for (const l of lines) {
    const A = /\(await ([\w.]+)\.orch\.callSettled\("worker_merge_confirm", \{ workerSessionId: ([^,}]+?) \}\)\)\.data/;
    const B = /await ([\w.]+)\.orch\.callSettled\("worker_merge_confirm", \{ workerSessionId: ([^,}]+?) \}\)/;
    const near = [l - 1, l, l + 1, l - 2, l + 2].find((i) => /worker_merge_confirm/.test(src[i] ?? "") && /callSettled/.test(src[i]));
    if (near === undefined) throw new Error(`${f}:${l}: no callSettled nearby`);
    let t = src[near];
    if (A.test(t)) t = t.replace(A, `(await soloVerdictOfOp(${api}, $2))`);
    else if (B.test(t)) t = t.replace(B, `{ data: await soloVerdictOfOp(${api}, $2) }`);
    else throw new Error(`${f}:${l} has no worker_merge_confirm callSettled: ${t}`);
    src[near] = t;
  }
  let text = src.join(eol);
  const rel = f.startsWith("lib/") ? "./verdict-of-op.mjs" : "../lib/verdict-of-op.mjs";
  const imp = new RegExp(`import \{([^}]*)\} from "${rel.replace(/[./]/g, "\$&")}";`);
  if (imp.test(text)) text = text.replace(imp, (m, names) => names.includes("soloVerdictOfOp") ? m : `import {${names.trimEnd()}, soloVerdictOfOp } from "${rel}";`);
  else text = text.replace(/^(import [^\n]*\n)(?!import)/m, `$1import { soloVerdictOfOp } from "${rel}";${eol}`);
  fs.writeFileSync(p, text);
  console.log(`${f}: ${lines.join(",")}`);
}
