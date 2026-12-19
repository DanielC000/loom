// Validates this card's committed Windows requests with the judge's own validator.
// Usage (from the worktree root): node judge/runs/d19b16a8/validate-requests.mjs
import fs from "node:fs";
import { validateRequest } from "../../ci/request.mjs";

const here = new URL(".", import.meta.url);
let bad = 0;
for (const name of fs.readdirSync(here).filter((n) => n.startsWith("windows-cargo-request") && n.endsWith(".json"))) {
  const req = JSON.parse(fs.readFileSync(new URL(name, here), "utf8"));
  const reasons = validateRequest(req);
  console.log(`${name}: ${reasons.length ? `REFUSED ${JSON.stringify(reasons)}` : "valid"}`);
  bad += reasons.length;
}
process.exit(bad ? 1 : 0);
