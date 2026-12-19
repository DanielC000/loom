// Scratch: every name host.ts exports (declaration exports AND `export { ... }` brace re-exports, aliases included),
// and which TS test files use each one. Usage: node sweep-e04dc5a8.mjs <host.ts> <test dir> [--control]
import fs from "node:fs";
import path from "node:path";

const [hostPath, testDir, flag] = process.argv.slice(2);
const src = fs.readFileSync(hostPath, "utf8");
const declared = [...src.matchAll(/^export (?:async )?(?:function|const|class|let|enum|interface|type) ([A-Za-z0-9_]+)/gm)].map((m) => m[1]);
const braced = [];
for (const block of src.matchAll(/^export\s*\{([^}]*)\}/gm)) {
  for (const raw of block[1].split(",")) {
    const item = raw.replace(/\/\/.*$/gm, "").trim().replace(/^type\s+/, "");
    if (!item) continue;
    const m = item.match(/^([A-Za-z0-9_$]+)(?:\s+as\s+([A-Za-z0-9_$]+))?$/);
    if (!m) { console.error("UNPARSED brace item:", JSON.stringify(item)); continue; }
    braced.push({ local: m[1], exported: m[2] ?? m[1] });
  }
}
const names = new Set(declared);
for (const b of braced) { names.add(b.local); names.add(b.exported); }
console.log(`declaration exports: ${declared.length}; brace export items: ${braced.length} (aliased: ${braced.filter((b) => b.local !== b.exported).map((b) => `${b.local} as ${b.exported}`).join("; ") || "none"}); distinct names to sweep: ${names.size}`);
if (flag === "--control") {
  const alias = braced.find((b) => b.local !== b.exported);
  console.log(`CONTROL brace re-export alias: ${alias?.local} as ${alias?.exported}; present in set: ${alias ? names.has(alias.exported) && names.has(alias.local) : false}`);
}
const files = fs.readdirSync(testDir).filter((f) => f.endsWith(".mjs")).map((f) => path.join(testDir, f));
const uses = new Map();
for (const f of files) {
  const text = fs.readFileSync(f, "utf8");
  for (const n of names) {
    if (new RegExp(`(?<![A-Za-z0-9_$])${n.replace(/\$/g, "\\$")}(?![A-Za-z0-9_$])`).test(text)) {
      if (!uses.has(n)) uses.set(n, []);
      uses.get(n).push(path.basename(f));
    }
  }
}
console.log(`test files scanned: ${files.length}`);
const wanted = process.env.NAMES ? process.env.NAMES.split(",") : [...uses.keys()];
for (const n of wanted) console.log(`${n}\t${(uses.get(n) ?? []).length}\t${(uses.get(n) ?? []).join(" ")}`);
