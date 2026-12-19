const fs = require("fs");
const norm = (p) => p
  .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<id>")
  .replace(/\/tmp\/[A-Za-z0-9_-]+/g, "/tmp/<d>")
  .replace(/\b[0-9a-f]{8,40}\b/g, "<hex>")
  .replace(/\b[A-Z]+-\d+-[A-Z0-9]+-\d+\b/g, "TAG").replace(/turnSeq=\d+/g, "turnSeq=N").replace(/~\d+ min/g, "~N min")
  .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<ts>");
const load = (f) => fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map(JSON.parse).filter((e) => e.ev === "prompt").map((e) => norm(e.prompt));
const a = load(process.argv[2]), b = load(process.argv[3]);
console.log("old prompts", a.length, "new prompts", b.length);
const bag = (x) => { const m = new Map(); for (const p of x) m.set(p, (m.get(p) ?? 0) + 1); return m; };
const A = bag(a), B = bag(b);
let onlyOld = 0, onlyNew = 0;
for (const [p, n] of A) if ((B.get(p) ?? 0) < n) { onlyOld++; if (onlyOld <= 8) console.log("ONLY-OLD", n - (B.get(p) ?? 0), JSON.stringify(p.slice(0, 200)), p.length); }
for (const [p, n] of B) if ((A.get(p) ?? 0) < n) { onlyNew++; if (onlyNew <= 8) console.log("ONLY-NEW", n - (A.get(p) ?? 0), JSON.stringify(p.slice(0, 200)), p.length); }
console.log({ onlyOld, onlyNew });
