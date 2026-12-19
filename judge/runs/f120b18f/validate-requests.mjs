// Validates this card's committed Windows requests with the judge's own validator.
// Usage (from the worktree root): node judge/runs/f120b18f/validate-requests.mjs
import fs from "node:fs";
import { validateRequest } from "../../ci/request.mjs";

const here = new URL(".", import.meta.url);
let bad = 0;
for (const name of [
  "windows-cargo-request.json",
  "windows-cargo-request-r3.json",
  "windows-cargo-request-mutants-1.json",
  "windows-cargo-request-mutants-2.json",
  "windows-cargo-request-mutants-3.json",
]) {
  const req = JSON.parse(fs.readFileSync(new URL(name, here), "utf8"));
  const reasons = validateRequest(req);
  console.log(`${name}: ${reasons.length ? `REFUSED ${JSON.stringify(reasons)}` : "valid"}`);
  bad += reasons.length;
}
process.exit(bad ? 1 : 0);
