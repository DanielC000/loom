// Validates this card's committed Windows requests with the judge's own validator and lists the expected test names against the tree's test sources.
// Usage (from the worktree root): node judge/runs/bd882a5e/validate-requests.mjs
import fs from "node:fs";
import { validateRequest } from "../../ci/request.mjs";

const here = new URL(".", import.meta.url);
let bad = 0;
for (const name of ["request-cargo-1.json", "request-cargo-2.json", "request-cargo-r4.json", "request-scenarios.json"]) {
  const req = JSON.parse(fs.readFileSync(new URL(name, here), "utf8"));
  const reasons = validateRequest(req);
  console.log(`${name}: ${reasons.length ? `REFUSED ${JSON.stringify(reasons)}` : "valid"}`);
  bad += reasons.length;
  if (req.testFilter) console.log(`  testFilter ${req.testFilter.length} (max 8), expectTests ${req.expectTests.length} (max 16)`);
  if (req.scenarios) {
    const corpus = fs.readFileSync(new URL("../../scenarios/b1-db-r11-halted.mjs", import.meta.url), "utf8") + fs.readFileSync(new URL("../../scenarios/b1-db-r13-halted.mjs", import.meta.url), "utf8");
    for (const id of req.scenarios) if (!corpus.includes(`own("${id}"`)) { console.log(`  MISSING scenario ${id}`); bad += 1; }
  }
}
process.exit(bad ? 1 : 0);
