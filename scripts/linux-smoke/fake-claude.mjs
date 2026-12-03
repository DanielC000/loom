#!/usr/bin/env node
// loom:not-a-test: a standalone stub CHILD PROCESS the Linux smoke (scripts/linux-smoke.mjs) substitutes for the real `claude` via LOOM_CLAUDE_BIN.
//
// A minimal fake engine: prints the banner the daemon's ready detection reads, fires the SessionStart hook from the --settings file it was given
// (the real hook relay, so the daemon sees a genuine session start), then treats every stdin line as a prompt: it logs it, fires UserPromptSubmit
// then Stop, and stays up. Every event is appended as one JSON line to a log file, including this process's
// pid, so the smoke can prove the kickoff arrived and that this process is gone after `loom stop`. Needs no network and no real claude.
// (The log is fake-claude.jsonl beside this file.)
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const argv = process.argv.slice(2);
const flag = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
// The daemon hands its engine a curated environment, so the log path is NOT an env var: it is a fixed file beside this script (inside the run dir).
const LOG = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-claude.jsonl");
const log = (o) => { if (LOG) try { fs.appendFileSync(LOG, JSON.stringify({ t: Date.now(), pid: process.pid, ...o }) + "\n"); } catch { /* the log is best effort */ } };

if (argv.includes("--version")) { console.log("2.1.999 (Claude Code) [linux-smoke-fake]"); process.exit(0); }

let settings = {};
try { settings = JSON.parse(fs.readFileSync(flag("--settings"), "utf8")); } catch (e) { log({ ev: "settings-read-failed", err: String(e) }); }
const engineSessionId = flag("--session-id") || flag("--resume") || crypto.randomUUID();
const cwd = process.cwd();
log({ ev: "boot", argvCount: argv.length, cwd, engineSessionId });

function fireHook(event, extra = {}) {
  const payload = JSON.stringify({ session_id: engineSessionId, hook_event_name: event, cwd, transcript_path: "", ...extra });
  const jobs = [];
  for (const group of settings.hooks?.[event] ?? []) {
    for (const h of group.hooks ?? []) {
      if (h.type !== "command" || !/hook-relay/.test(h.command)) continue;
      jobs.push(new Promise((resolve) => {
        const child = spawn(h.command, { shell: true, stdio: ["pipe", "ignore", "ignore"] });
        child.on("exit", (code) => { log({ ev: "hook-relay-exit", event, code }); resolve(); });
        child.on("error", (e) => { log({ ev: "hook-relay-error", event, err: String(e) }); resolve(); });
        child.stdin.end(payload);
      }));
    }
  }
  return Promise.all(jobs).then(() => log({ ev: "hook", event, relays: jobs.length }));
}

process.stdin.setEncoding("utf8");
let buf = "";
let chain = Promise.resolve();
process.stdin.on("data", (chunk) => {
  buf += chunk;
  for (;;) {
    const m = /[\r\n]/.exec(buf);
    if (!m) return;
    const line = buf.slice(0, m.index).replace(/\x1b\[[0-9;?]*[A-Za-z~]/g, "").trim();
    buf = buf.slice(m.index + 1);
    if (!line) continue;
    chain = chain.then(async () => {
      log({ ev: "prompt", prompt: line });
      await fireHook("UserPromptSubmit", { prompt: line });
      await fireHook("Stop", { stop_hook_active: false });
    });
  }
});
// A real engine exits when its terminal hangs up.
process.stdin.on("end", () => { log({ ev: "stdin-end" }); process.exit(0); });
process.on("SIGINT", () => { log({ ev: "sigint" }); process.exit(130); });
process.on("exit", (code) => log({ ev: "engine-exit", code }));

process.stdout.write("Linux smoke fake Claude Code\r\n? for shortcuts\r\n");
await new Promise((r) => setTimeout(r, 400));
await fireHook("SessionStart", { source: flag("--resume") ? "resume" : "startup" });
process.stdout.write("> ");
setInterval(() => {}, 1 << 30);
