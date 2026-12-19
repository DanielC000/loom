// Validates this card's committed Windows requests with the judge's own validator.
// Usage (from the worktree root): node judge/runs/b9aa738d/validate-requests.mjs
import fs from "node:fs";
import { validateRequest } from "../../ci/request.mjs";

const here = new URL(".", import.meta.url);
let bad = 0;
for (const name of ["request-cargo.json", "request-cargo-3.json", "request-scenarios.json"]) {
  const req = JSON.parse(fs.readFileSync(new URL(name, here), "utf8"));
  const reasons = validateRequest(req);
  console.log(`${name}: ${reasons.length ? `REFUSED ${JSON.stringify(reasons)}` : "valid"}`);
  bad += reasons.length;
  if (req.scenarios) {
    const corpus = fs.readFileSync(new URL("../../scenarios/b1-db-r11-halted.mjs", import.meta.url), "utf8") + fs.readFileSync(new URL("../../scenarios/b1-db-r13-halted.mjs", import.meta.url), "utf8");
    for (const id of req.scenarios) if (!corpus.includes(`own("${id}"`)) { console.log(`  MISSING scenario ${id}`); bad += 1; }
  }
}
process.exit(bad ? 1 : 0);
