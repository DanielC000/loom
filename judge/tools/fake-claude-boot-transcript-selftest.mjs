// Selftest of the fake engine's JUDGE_FAKE_NO_BOOT_TRANSCRIPT knob: unset keeps the two boot records, `1` writes no transcript file at all, `empty` creates the file with no records.
// Each case boots the real fixture (no daemon) in its own temp directory and reads the transcript file it leaves; nothing outside the temp directory is touched.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "fake-claude.mjs");
let failures = 0;
const check = (label, ok, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${label}${ok ? "" : ` -- ${detail}`}`); if (!ok) failures++; };
const wait = async (fn, what, ms = 20000) => { const t0 = Date.now(); for (;;) { const v = fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 50)); } };
const filesUnder = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).map((f) => path.join(dir, String(f))).filter((f) => fs.statSync(f).isFile()) : []);

async function boot(knob, fakePath = fake) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-boot-transcript-"));
  const log = path.join(dir, "fake.log");
  const cfg = path.join(dir, "cfg");
  const env = { ...process.env, JUDGE_FAKE_CLAUDE_LOG: log, CLAUDE_CONFIG_DIR: cfg, JUDGE_FAKE_SESSIONSTART_DELAY_MS: "0" };
  delete env.JUDGE_FAKE_NO_BOOT_TRANSCRIPT;
  if (knob !== undefined) env.JUDGE_FAKE_NO_BOOT_TRANSCRIPT = knob;
  const child = spawn(process.execPath, [fakePath], { cwd: dir, stdio: ["pipe", "ignore", "ignore"], windowsHide: true, env });
  try {
    await wait(() => fs.existsSync(log) && fs.readFileSync(log, "utf8").includes('"ev":"hook-start"'), "the fake engine started");
    return filesUnder(path.join(cfg, "projects")).filter((f) => f.endsWith(".jsonl")).map((f) => fs.readFileSync(f, "utf8").split("\n").filter(Boolean).length);
  } finally {
    child.kill();
    await new Promise((r) => (child.exitCode !== null ? r() : child.once("exit", r)));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

check("unset: one transcript file with the two boot records", JSON.stringify(await boot(undefined)) === "[2]");
check("0 (any other value): treated as unset, the two boot records", JSON.stringify(await boot("0")) === "[2]");
check("1: no transcript file at all", JSON.stringify(await boot("1")) === "[]");
check("empty: the transcript file exists with no records", JSON.stringify(await boot("empty")) === "[0]");
// Negative control: a copy of the fixture whose `empty` branch is broken must make the `empty` case read differently, or the case above proves nothing.
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-boot-transcript-mutant-"));
  const src = fs.readFileSync(fake, "utf8");
  const broken = src.replace('process.env.JUDGE_FAKE_NO_BOOT_TRANSCRIPT === "empty"', 'process.env.JUDGE_FAKE_NO_BOOT_TRANSCRIPT === "never"');
  check("(control) the seeded break is present in the copy", broken !== src);
  const copy = path.join(dir, "fake-claude.mjs");
  fs.writeFileSync(copy, broken);
  try { check("(control) with the empty branch broken the empty case no longer reads [0]", JSON.stringify(await boot("empty", copy)) !== "[0]"); } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
}
console.log(failures === 0 ? "\nfake-claude boot transcript knob selftest passed" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
