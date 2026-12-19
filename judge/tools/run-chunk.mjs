#!/usr/bin/env node
// One chunk of a full judge pass: `node judge/tools/run-chunk.mjs <i>/<n>` runs scenarios k where k % n === i, one daemon, --jobs 1.
// Prints the chunk's exact scenario ids first, then the judge output, then the real exit code. Chunks i=0..n-1 cover every scenario once.
// Everything printed is scrubbed of the host's home path at the source, so a redirected log is safe to commit.
import { spawn, spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { daemonLine } from "../lib/daemon-command.mjs";
import { pipeScrubbed, scrubOwnOutput } from "../lib/scrub.mjs";
import { refuseUnknownFlags } from "../mutants/script-args.mjs";

refuseUnknownFlags(process.argv.slice(2), { positional: true, usage: "usage: run-chunk.mjs <i>/<n> [--help]" });

scrubOwnOutput();

const run = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "run.mjs");
const shard = process.argv[2];
if (!/^\d+\/\d+$/.test(shard ?? "")) { console.error("usage: run-chunk.mjs <i>/<n>"); process.exit(2); }
const [i, n] = shard.split("/").map(Number);
const all = spawnSync(process.execPath, [run, "--list"], { encoding: "utf8" }).stdout.trim().split("\n").map((l) => l.split("\t")[0]);
const mine = all.filter((_, k) => k % n === i);
console.log(daemonLine());
console.log(`chunk ${shard}: ${mine.length} of ${all.length} scenarios\n${mine.join("\n")}\n`);
const child = spawn(process.execPath, [run, "--jobs", "1", "--shard", shard, ...(process.env.JUDGE_COVERAGE ? ["--coverage", process.env.JUDGE_COVERAGE] : [])], { stdio: ["inherit", "pipe", "pipe"] });
const copied = Promise.all([pipeScrubbed(child.stdout, (s) => process.stdout.write(s)), pipeScrubbed(child.stderr, (s) => process.stderr.write(s))]);
child.on("close", async (code) => { await copied; console.log(`CHUNK ${shard} EXIT=${code}`); process.exit(code ?? 2); });
