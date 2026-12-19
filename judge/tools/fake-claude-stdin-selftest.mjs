#!/usr/bin/env node
// Drives the fake engine through a real pty (ConPTY on Windows) and checks what its composer does with erase and interrupt bytes, and that a line longer than a POSIX canonical line (4095 characters) arrives whole.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const pty = createRequire(path.join(here, "..", "..", "packages", "daemon", "package.json"))("node-pty");
const fake = path.join(here, "..", "fixtures", "fake-claude.mjs");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fc-"));
const LOG = path.join(dir, "fake.log");
fs.writeFileSync(path.join(dir, "daemon.pid"), String(process.pid));

const events = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const prompts = () => events().filter((e) => e.ev === "prompt").map((e) => e.prompt);
async function until(pred, what) {
  for (let i = 0; i < 300; i++) { if (pred()) return; await new Promise((r) => setTimeout(r, 50)); }
  throw new Error(`timed out waiting for ${what}`);
}

const term = pty.spawn(process.execPath, [fake], { cwd: dir, cols: 120, rows: 30, env: { ...process.env, JUDGE_FAKE_CLAUDE_LOG: LOG, CLAUDE_CONFIG_DIR: path.join(dir, "cfg"), JUDGE_FAKE_SESSIONSTART_DELAY_MS: "0" } });
let out = "";
let exitCode = null;
term.onData((d) => { out += d; });
term.onExit((e) => { exitCode = e.exitCode; });

// Mirrors host.ts writeChunked (the human raw-stdin path, writeStdin, host.ts:15663-15690; writeChunked itself :15738-15772): 1024-unit chunks 8 ms apart (PTY_WRITE_CHUNK_UNITS / PTY_WRITE_CHUNK_DELAY_MS). Its stated rationale is ConPTY truncation of large writes, not reproduced here. Not mirrored: the programmatic submit path (bracketed paste + a separate Enter, :13380-13386), which shares writeChunked for the body only. The slice is not surrogate-safe (host.ts:1072 is); all inputs are ASCII.
const CHUNK = 1024;
const CHUNK_DELAY_MS = 8;
async function writeChunked(bytes) {
  for (let i = 0; i < bytes.length; i += CHUNK) {
    if (i > 0) await new Promise((r) => setTimeout(r, CHUNK_DELAY_MS));
    term.write(bytes.slice(i, i + CHUNK));
  }
}

let failed = 0;
async function check(label, bytes, expected) {
  const before = prompts().length;
  await writeChunked(bytes);
  try { await until(() => prompts().length > before, label); assert.equal(prompts()[before], expected); console.log(`ok   ${label}`); }
  catch (e) { failed++; console.log(`FAIL ${label}: ${e.message}`); }
}

try {
  await until(() => out.includes("> "), "the fake engine's first prompt");
  // ConPTY swaps 0x7f and 0x08 on input (the byte written with 0x7f is the one the fake reads as BS, and the reverse); a POSIX pty passes both through. Both erase, so the checks hold on either.
  await check("a line of 9000 characters arrives whole", `${"L".repeat(9000)}\r`, "L".repeat(9000));
  await check("a written 0x7f (read by the fake as BS) erases one character each", "abc\x7f\x7fX\r", "aX");
  await check("a written 0x08 (read by the fake as DEL) erases one character each", "abc\b\bX\r", "aX");
  await check("Ctrl-U kills the line", "abc\x15X\r", "X");
  await check("an erase never reaches into a previous prompt", "\x7f\x7fY\r", "Y");
  await check("(setup) a turn that ignores SIGINT", "FAKE:IGNORE_INT\r", "FAKE:IGNORE_INT");
  await check("an ignored Ctrl-C clears what was typed before it, and the text after it submits", "ab\x03cd\r", "cd");
  const interrupts = events().filter((e) => e.ev === "ctrl-c-byte").length;
  const ignored = events().filter((e) => e.ev === "sigint-ignored").length;
  if (interrupts === 1 && ignored === 1) console.log("ok   one Ctrl-C byte is one interrupt");
  else { failed++; console.log(`FAIL one Ctrl-C byte is one interrupt: ctrl-c-byte=${interrupts} sigint-ignored=${ignored}`); }
  await check("two Ctrl-C bytes in one chunk are two interrupts, the text between them is cleared", "x\x03y\x03z\r", "z");
  const ignored2 = events().filter((e) => e.ev === "sigint-ignored").length;
  if (ignored2 === 3) console.log("ok   two Ctrl-C bytes in one chunk interrupt twice");
  else { failed++; console.log(`FAIL two Ctrl-C bytes in one chunk interrupt twice: sigint-ignored=${ignored2}`); }
  // JUDGE_FAKE_FRAMED_MCP: a FAKE:MCP line behind a leading `[loom:<tag>] ` frame is an MCP call only when the flag is 1; the named server does not exist, so a call shows as one mcp-error event.
  for (const [flag, calls] of [[undefined, false], ["1", true]]) {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "fc-"));
    const log = path.join(d, "fake.log");
    fs.writeFileSync(path.join(d, "daemon.pid"), String(process.pid));
    const env = { ...process.env, JUDGE_FAKE_CLAUDE_LOG: log, CLAUDE_CONFIG_DIR: path.join(d, "cfg"), JUDGE_FAKE_SESSIONSTART_DELAY_MS: "0" };
    delete env.JUDGE_FAKE_FRAMED_MCP;
    if (flag) env.JUDGE_FAKE_FRAMED_MCP = flag;
    const t = pty.spawn(process.execPath, [fake], { cwd: d, cols: 120, rows: 30, env });
    let o = "";
    let gone = false;
    t.onData((x) => { o += x; });
    t.onExit(() => { gone = true; });
    const label = `a framed FAKE:MCP line is ${calls ? "" : "not "}an MCP call with JUDGE_FAKE_FRAMED_MCP ${flag ? "set to 1" : "unset"}`;
    try {
      await until(() => o.includes("> "), "the framed-probe engine's first prompt");
      t.write("[loom:heartbeat] FAKE:MCP nosuchserver tool {}\r");
      await until(() => o.split("> ").length > 2, "the framed probe's turn to end");
      const evs = (fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []).filter((e) => e.ev === "mcp-error" || e.ev === "mcp-result");
      assert.equal(evs.length, calls ? 1 : 0);
      console.log(`ok   ${label}`);
    } catch (e) { failed++; console.log(`FAIL ${label}: ${e.message}`); }
    finally {
      fs.rmSync(path.join(d, "daemon.pid"), { force: true });
      await until(() => gone, "the framed-probe engine to follow its daemon out").catch(() => null);
      if (!gone) try { t.kill(); } catch { /* already gone */ }
      fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }
} finally {
  fs.rmSync(path.join(dir, "daemon.pid"), { force: true });
  await until(() => exitCode !== null, "the fake engine to follow its daemon out").catch(() => null);
  if (exitCode === null) try { term.kill(); } catch { /* already gone */ }
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
console.log(failed ? `${failed} check(s) failed` : "all fake-claude stdin checks passed");
process.exit(failed ? 1 : 0);
