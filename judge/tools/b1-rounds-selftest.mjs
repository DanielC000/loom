#!/usr/bin/env node
// Self-test of traceability/b1-rounds.mjs, the check build-matrix.mjs --check runs on it: the committed round files reproduce
// in b1-tests.tsv, and each way of breaking that (a tampered round row, two same-round files disagreeing) is caught.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describeSuperseded, loadRoundRows, roundRowDrift, shadowedReviewRows } from "../traceability/b1-rounds.mjs";

const trace = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "traceability");
let failures = 0;
const t = (label, ok, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${label}${ok ? "" : ` ${detail}`}`); if (!ok) failures++; };

const committed = fs.readFileSync(path.join(trace, "b1-tests.tsv"), "utf8").replaceAll("\r\n", "\n").trim().split("\n");
const real = loadRoundRows(trace);
t("real tree: round files load without error", real.errors.length === 0, real.errors.join("; "));
t("real tree: every round row is already in b1-tests.tsv", roundRowDrift(committed, real.rows).length === 0, roundRowDrift(committed, real.rows).join(", "));
t("real tree: round rows are numerous enough to be the real corpus", real.rows.size > 150, String(real.rows.size));

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "b1r-"));
process.on("exit", () => fs.rmSync(scratch, { recursive: true, force: true }));
const copy = () => { for (const f of fs.readdirSync(scratch)) fs.rmSync(path.join(scratch, f)); for (const f of fs.readdirSync(trace).filter((x) => /^b1-.*\.tsv$/.test(x))) fs.copyFileSync(path.join(trace, f), path.join(scratch, f)); };
const edit = (file, from, to) => { const p = path.join(scratch, file); const s = fs.readFileSync(p, "utf8"); if (!s.includes(from)) throw new Error(`${file} lacks ${from}`); fs.writeFileSync(p, s.replace(from, to)); };

copy();
const victim = [...real.rows].find(([, r]) => r.file === "b1-db-round1.tsv");
edit("b1-db-round1.tsv", victim[1].note, `${victim[1].note} TAMPERED`);
const tampered = loadRoundRows(scratch);
t("a tampered round note is reported as drift on exactly that test", JSON.stringify(roundRowDrift(committed, tampered.rows)) === JSON.stringify([victim[0]]), JSON.stringify(roundRowDrift(committed, tampered.rows)));

copy();
const l1 = [...real.rows].find(([, r]) => r.file === "b1-mcp-round1.tsv" && r.status === "scenario");
const body = fs.readFileSync(path.join(scratch, "b1-mcp-round1.tsv"), "utf8").replaceAll("\r\n", "\n").trim().split("\n");
const head = body[0].split("\t");
const row = body.find((l) => l.startsWith(`${l1[0]}\t`)).split("\t");
row[head.indexOf("row_status")] = "dropped";
row[head.indexOf("row_scenarios")] = "-";
fs.writeFileSync(path.join(scratch, "b1-mcp-round1.tsv"), [body[0], ...body.slice(1).filter((l) => !l.startsWith(`${l1[0]}\t`)), row.join("\t")].join("\n") + "\n");
fs.writeFileSync(path.join(scratch, "b1-mcp-round7.tsv"), `${body[0]}\n${body.find((l) => l.startsWith(`${l1[0]}\t`))}\n`);
const later = loadRoundRows(scratch);
const won = later.rows.get(l1[0]);
t("the later round of the same family wins, with its own row content", won.file === "b1-mcp-round7.tsv" && won.status === l1[1].status && won.scenarios.join() === l1[1].scenarios.join() && won.note === l1[1].note && later.errors.length === 0, JSON.stringify(won));
const mine = later.superseded.filter((s) => s.test === l1[0]).map(describeSuperseded);
t("the superseded earlier row is listed with old and new status and round", mine.length === 1 && mine[0] === `${l1[0]}: dropped (b1-mcp-round1.tsv, round 1) -> ${l1[1].status} (b1-mcp-round7.tsv, round 7)`, JSON.stringify(mine));

fs.writeFileSync(path.join(scratch, "b1-mcp-round1.tsv"), [body[0], ...body.slice(1).filter((l) => !l.startsWith(`${l1[0]}\t`)), row.join("\t")].join("\n") + "\n");
fs.rmSync(path.join(scratch, "b1-mcp-round7.tsv"));
fs.writeFileSync(path.join(scratch, "b1-zzz-round1.tsv"), `${body[0]}\n${body.find((l) => l.startsWith(`${l1[0]}\t`))}\n`);
const conflict = loadRoundRows(scratch);
t("a test whose rows disagree across two families is an error", conflict.errors.some((e) => e.includes(l1[0]) && e.includes("different families") && e.includes("disagree")), JSON.stringify(conflict.errors));
fs.rmSync(path.join(scratch, "b1-zzz-round1.tsv"));
fs.writeFileSync(path.join(scratch, "b1-zzz-round9.tsv"), `${body[0]}\n${body.find((l) => l.startsWith(`${l1[0]}\t`))}\n`);
const crossRound = loadRoundRows(scratch);
t("a later round number in another family does not override: it is still an error", crossRound.errors.some((e) => e.includes(l1[0]) && e.includes("different families")), JSON.stringify(crossRound.errors));
t("a b1-review row for a test a round owns is reported as shadowed", shadowedReviewRows([l1[0], "not-owned.mjs"], real.rows).length === 1 && shadowedReviewRows([l1[0]], real.rows)[0].includes(l1[0]));
const reviewTests = fs.readFileSync(path.join(trace, "b1-review.tsv"), "utf8").replaceAll("\r\n", "\n").trim().split("\n").slice(1).map((l) => l.split("\t")[0]);
t("real tree: no b1-review row is shadowed by a round", shadowedReviewRows(reviewTests, real.rows).length === 0, shadowedReviewRows(reviewTests, real.rows).join("; "));

{
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "b1d-"));
  const row = (disp) => `test\tdisposition\tscenarios\tmutants\tnote\trow_status\trow_scenarios\trow_note\nx.mjs\t${disp}\t-\t-\tn\tnot yet\t-\tn\n`;
  fs.writeFileSync(path.join(d, "b1-fam-round1.tsv"), row("pinned"));
  fs.writeFileSync(path.join(d, "b1-fam-round2.tsv"), row("reasoned"));
  t("a later round of one family that differs only in disposition supersedes the earlier row", loadRoundRows(d).superseded.length === 1);
  fs.rmSync(d, { recursive: true, force: true });
}
process.exit(failures ? 1 : 0);
