// node codemod-batch.mjs <file:line>...: rewrites the merge_batch call on that line (callSettled, or a bare call) to batchResultOfLanded, adding the import.
import fs from "node:fs";
import path from "node:path";
const root = path.resolve(import.meta.dirname, "..", "..");
const byFile = new Map();
for (const spec of process.argv.slice(2)) { const [f, l] = spec.split(":"); (byFile.get(f) ?? byFile.set(f, []).get(f)).push(Number(l)); }
for (const [f, lines] of byFile) {
  const p = path.join(root, f.startsWith("lib/") ? f : `scenarios/${f}`);
  const raw = fs.readFileSync(p, "utf8");
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const src = raw.split(/\r?\n/);
  for (const l of lines) {
    const re = /(?:await )?([\w.]+)\.(?:callSettled|call)\("merge_batch", \{ workerSessionIds: (.+?) \}\)/;
    const at = [l - 1, l, l + 1, l - 2, l + 2].find((i) => re.test(src[i] ?? ""));
    if (at === undefined) throw new Error(`${f}:${l}: ${src[l - 1]}`);
    src[at] = src[at].replace(re, (m, orch, ids) => `await batchResultOfLanded(${orch}, ${ids})`);
  }
  let text = src.join(eol);
  const rel = f.startsWith("lib/") ? "./verdict-of-op.mjs" : "../lib/verdict-of-op.mjs";
  const imp = new RegExp(`import \{([^}]*)\} from "${rel.replace(/[./]/g, "\$&")}";`);
  if (imp.test(text)) text = text.replace(imp, (m, names) => names.includes("batchResultOfLanded") ? m : `import {${names.trimEnd()}, batchResultOfLanded } from "${rel}";`);
  else text = text.replace(/^(import [^\n]*\n)(?!import)/m, `$1import { batchResultOfLanded } from "${rel}";${eol}`);
  fs.writeFileSync(p, text);
  console.log(`${f}: ${lines.join(",")}`);
}
