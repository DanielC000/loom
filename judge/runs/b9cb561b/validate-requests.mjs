// Validates this card's committed Windows requests with the judge's own validator and checks each expected test name against the tree's test sources.
// Usage (from the worktree root): node judge/runs/b9cb561b/validate-requests.mjs
import fs from "node:fs";
import { validateRequest } from "../../ci/request.mjs";

const here = new URL(".", import.meta.url);
const sources = {
  loom: ["crates/loom/src/resume/tests/recycle_settle/halted/finish.rs", "crates/loom/src/resume/tests/recycle_settle.rs", "crates/loom/src/recycle/settle/tests.rs", "crates/loom/src/recycle/finish/tests.rs", "crates/loom/src/resume/tests/recycle_settle/halted/owed.rs", "crates/loom/src/recycle/owed/tests.rs"],
  "loom-store": ["crates/loom-store/src/recycle_finish/tests.rs", "crates/loom-store/src/recycle_guard/tests.rs", "crates/loom-store/src/lineage/tests.rs", "crates/loom-store/src/event_reads/tests.rs"],
};
let bad = 0;
for (const name of ["request-cargo-loom.json", "request-cargo-loom-b.json", "request-cargo-loom-c.json", "request-cargo-loom-d.json", "request-cargo-loom-e.json","request-cargo-store.json", "request-cargo-store-b.json"]) {
  const req = JSON.parse(fs.readFileSync(new URL(name, here), "utf8"));
  const reasons = validateRequest(req);
  console.log(`${name}: ${reasons.length ? `REFUSED ${JSON.stringify(reasons)}` : "valid"}`);
  bad += reasons.length;
  console.log(`  testFilter ${req.testFilter.length} (max 8), expectTests ${req.expectTests.length} (max 16)`);
  const text = req.packages.flatMap((p) => sources[p]).map((f) => fs.readFileSync(new URL(`../../../${f}`, import.meta.url), "utf8")).join("\n");
  for (const test of req.expectTests) {
    const leaf = test.split("::").at(-1);
    if (!new RegExp(`fn ${leaf}\\b`).test(text)) {
      console.log(`  MISSING test ${test}`);
      bad += 1;
    }
  }
}
process.exit(bad ? 1 : 0);
