#!/usr/bin/env node
// Draws the adversarial sample from b1-tests.tsv: rows whose status is "scenario" or "covered-by", sorted by test name,
// mulberry32(seed) driving a partial Fisher-Yates shuffle; the first n are the sample.
//   node judge/traceability/sample-b1.mjs <seed> <n>
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { refuseUnknownFlags } from "../mutants/script-args.mjs";

refuseUnknownFlags(process.argv.slice(2), { positional: true, usage: "usage: sample-b1.mjs <seed> <n> [--help]" });
const here = path.dirname(fileURLToPath(import.meta.url));
const [seed, n] = process.argv.slice(2).map(Number);
if (!Number.isInteger(seed) || !Number.isInteger(n)) { console.error("usage: sample-b1.mjs <seed> <n>"); process.exit(2); }

const mulberry32 = (a) => () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const population = fs.readFileSync(path.join(here, "b1-tests.tsv"), "utf8").replaceAll("\r\n", "\n").trim().split("\n").slice(1)
  .map((l) => l.split("\t")).filter((r) => r[3] === "scenario" || r[3] === "covered-by").map((r) => r[0]).sort();
const rand = mulberry32(seed);
const xs = [...population];
for (let i = 0; i < Math.min(n, xs.length); i++) { const j = i + Math.floor(rand() * (xs.length - i)); [xs[i], xs[j]] = [xs[j], xs[i]]; }
console.log(`population ${population.length}`);
for (const f of xs.slice(0, n)) console.log(f);
