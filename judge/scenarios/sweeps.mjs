// Inventory-driven sweeps: one scenario walks every route of a class in the reference inventory. They pin status and
// body kind per route (so an unimplemented route cannot hide), not each route's behaviour; the matrix lists them as "swept only".
import fs from "node:fs";
import path from "node:path";
import { concretePath } from "../lib/inventory.mjs";
import { GOLDEN_DIR, sweep } from "../lib/runner.mjs";
import { selectedRoutes, sweepRoutesChecked } from "../lib/sweeps.mjs";

const kindOf = (text, contentType) => {
  if (!contentType?.includes("json")) return text.length ? "non-json" : "empty";
  try { const v = JSON.parse(text); return Array.isArray(v) ? "array" : v === null ? "null" : typeof v; } catch { return "bad-json"; }
};

export default [
  sweep("rest-parameterless-reads-answer", "every parameterless GET route in the reference inventory answers without a server error, with a pinned status and body kind", ["parameterless GET routes (read sweep)"], async (c) => {
    const reads = sweepRoutesChecked(c, "rest-parameterless-reads-answer");
    const swept = new Set(reads.map(([, p]) => p));
    const golden = JSON.parse(fs.readFileSync(path.join(GOLDEN_DIR, "rest-parameterless-reads-answer.status-and-kind.json"), "utf8"));
    c.check("the sweep covers a realistic number of read routes", reads.length > 40, `${reads.length}`);
    const seen = {};
    const errors = [];
    for (const [, p] of selectedRoutes("rest-parameterless-reads-answer")) {
      if (!swept.has(p)) { seen[p] = golden[p]; continue; }
      const r = await fetch(c.daemon.base + concretePath(p));
      const text = await r.text();
      seen[p] = [r.status, kindOf(text, r.headers.get("content-type"))];
      if (r.status >= 500) errors.push(`${p} -> ${r.status}`);
    }
    c.eq("no read route answers 5xx", errors, []);
    c.golden("status-and-kind", seen);
  }),
];
