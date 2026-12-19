// Usage: node judge/ci/plan.mjs --request <run-request.json>
// Validates the request (request.mjs, fail-closed) and prints the job matrix JSON on stdout; with $GITHUB_OUTPUT set also writes `matrix=` and `retention=`.
// Exit 0 planned, 2 refused (the reasons go to stderr).
import fs from "node:fs";
import { planMatrix, validateRequest } from "./request.mjs";

const fail = (m) => { console.error(`plan: ${m}`); process.exit(2); };
const file = process.argv[2] === "--request" ? process.argv[3] : undefined;
if (!file || process.argv.length !== 4) fail("usage: plan.mjs --request <run-request.json>");
let req;
try { req = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { fail(`cannot read ${file}: ${e.message}`); }
const problems = validateRequest(req);
if (problems.length) fail(`refused ${file}:\n  ${problems.join("\n  ")}`);
let planned;
try { planned = planMatrix(req); } catch (e) { fail(e.message); }
const json = JSON.stringify({ include: planned.include });
console.log(json);
if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `matrix=${json}\nretention=${planned.retention_days}\n`);
