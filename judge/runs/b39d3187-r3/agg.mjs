import fs from "node:fs";
const L = fs.readFileSync("calls.txt", "utf8").trim().split("\n");
const m = {}; let bad = 0;
for (const l of L) {
  const r = /^(?:\[shard \d\]\s+)?(\S+) (\S+): (answered|went pending)(?: \(op [^)]*\))? (\d+)ms/.exec(l);
  if (!r) { bad++; continue; }
  const o = (m[`${r[1]} ${r[2]}`] ??= { n: 0, pending: 0, max: 0 });
  o.n++; if (r[3] !== "answered") o.pending++; o.max = Math.max(o.max, +r[4]);
}
const rows = Object.entries(m).sort((a, b) => b[1].max - a[1].max);
console.log(`sites ${rows.length} calls ${rows.reduce((s, [, v]) => s + v.n, 0)} pending ${rows.reduce((s, [, v]) => s + v.pending, 0)} unparsed ${bad}`);
fs.writeFileSync("site-elapsed.txt", rows.map(([k, v]) => `${String(v.max).padStart(6)} ms max  x${v.n}  pending ${v.pending}  ${k}`).join("\n") + "\n");
