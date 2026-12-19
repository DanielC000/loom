#!/usr/bin/env node
// Derives the independent mutant set's confirmed kill count from the committed records, so no headline is typed by hand.
// A kill is CONFIRMED when its recorded killing scenario, run alone, fails by assertion against the mutant 2 of 2 times with the same check
// label as the original red, and passes alone unmutated 2 of 2 times ON THE SAME HOST (independent-confirmations.json; a run with no `host` field is win32). Rows without both stay unconfirmed.
//   node judge/mutants/independent-summary.mjs [--json]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decideFromRuns } from "./confirm.mjs";
import { refuseUnknownFlags } from "./script-args.mjs";

refuseUnknownFlags(process.argv.slice(2), { bool: ["--json"], usage: "usage: node judge/mutants/independent-summary.mjs [--json] [--help]" });

const here = path.dirname(fileURLToPath(import.meta.url));
const load = (name) => JSON.parse(fs.readFileSync(path.join(here, name), "utf8"));
const rows = load("independent-report.json").filter((r) => !r.id.includes("control"));
const runs = load("independent-confirmations.json");

// A row graded inline by run-independent carries its own confirmation; an older row is graded from independent-confirmations.json. Both use decide().
export function confirmation(row) {
  if (row.confirmation) return { status: row.confirmation.status, confirmed: row.confirmation.status === "confirmed" };
  if (row.class !== "assertion") return { status: "not-a-first-pass-kill", confirmed: false };
  const status = decideFromRuns(row, runs);
  return { status, confirmed: status === "confirmed" };
}

const confirmed = rows.filter((r) => confirmation(r).confirmed);
const count = (cls) => rows.filter((r) => r.class === cls).length;
const summary = {
  mutants: rows.length,
  confirmedKills: confirmed.length,
  confirmedRatePct: Math.round((confirmed.length / rows.length) * 1000) / 10,
  unconfirmedAssertionRows: rows.filter((r) => (r.class === "assertion" || r.confirmation) && !confirmation(r).confirmed).map((r) => `${r.id}${r.confirmation ? `(${r.confirmation.status})` : ""}`),
  survived: count("survived"), timeout: count("timeout"), other: count("other"), bootFailure: count("boot-failure"), inconclusiveTeardown: count("inconclusive-teardown"),
  confirmed: confirmed.map((r) => r.id.split("-")[0]),
};

if (process.argv.includes("--json")) console.log(JSON.stringify(summary, null, 1));
else {
  console.log(`mutants ${summary.mutants}: confirmed kills ${summary.confirmedKills} (${summary.confirmedRatePct}%), survived ${summary.survived}, timeout ${summary.timeout}, other ${summary.other}, boot-failure ${summary.bootFailure}, inconclusive-teardown ${summary.inconclusiveTeardown}`);
  const equivalent = rows.filter((r) => r.equivalentOn);
  if (equivalent.length) console.log(`equivalent on this host (${equivalent.map((r) => `${r.id.split("-")[0]}/${r.equivalentOn}`).join(", ")}): excluding them ${confirmed.length}/${rows.length - equivalent.length} = ${Math.round((confirmed.length / (rows.length - equivalent.length)) * 1000) / 10}%`);
  console.log(`confirmed: ${summary.confirmed.join(" ")}`);
  console.log(`assertion rows not confirmed: ${summary.unconfirmedAssertionRows.join(" ") || "none"}`);
}
