#!/usr/bin/env node
// External fake `claude`, launched by the daemon via LOOM_CLAUDE_BIN. Fires the real hook relay from --settings,
// reads --mcp-config/LOOM_MCP_TOKEN, treats each stdin line as a prompt, and logs to $JUDGE_FAKE_CLAUDE_LOG.
// Prompts: `FAKE:MCP <server> <tool> <json>[ trailing words]` calls a daemon MCP tool (with JUDGE_FAKE_FRAMED_MCP=1, off by default, one leading `[loom:<tag>] ` frame tag the daemon puts on a proactive prompt is also accepted);`FAKE:SLEEP <ms>` holds the turn busy (no Stop
// hook until it ends); `FAKE:EXIT <n>` exits; `FAKE:IGNORE_INT` makes it ignore SIGINT; `FAKE:SPAWN_CHILD` leaves a long-lived child process;
// a prompt that is not itself a `FAKE:MCP` line and contains `FAKE:HOLD_CONFIRM <ms>` is read at once but its UserPromptSubmit hook is held back that long (the write stays unconfirmed meanwhile);
// a non-`FAKE:MCP` prompt that also contains `FAKE:LATE_TRANSCRIPT` has its user transcript record written after that hold instead of on receipt (so the daemon cannot read the turn as started from the transcript while the confirmation is held);
// (the real claude writes the transcript record after the hook, decision 5d068eec; the daemon's transcript-corroboration stand-down reads that record);
// a non-`FAKE:MCP` prompt that also contains `FAKE:ENTER_OUTPUT` prints a line for every Enter received during its `FAKE:HOLD_CONFIRM` hold (the daemon reads output after its own Enter as a turn that likely started);
// with `JUDGE_FAKE_NO_BOOT_TRANSCRIPT=1` in the daemon's own env the fake writes no boot records ("judge fake session start", "ready") into its transcript, so no transcript FILE exists until a prompt record is written (default off, `tools/fake-claude-boot-transcript-selftest.mjs` pins off, `=1` and `=empty`: every other scenario keeps both records; a session with no transcript file is marked dead at the next boot, so `JUDGE_FAKE_NO_BOOT_TRANSCRIPT=empty` instead creates the file with no records, which a boot still finds and reads as empty);
// a prompt containing `FAKE:NO_TRANSCRIPT` is not written to the engine's transcript, so the daemon finds no record of it there (with `FAKE:HOLD_CONFIRM` the text is then unconfirmed by hook AND by transcript; it also suppresses the late record of `FAKE:LATE_TRANSCRIPT`);
// a prompt containing `FAKE:REPORT_AS replay|fusion|remainder` has its UserPromptSubmit hook report not what was typed but the previous typed prompt (replay), the previous one followed by this one (fusion), or the previous one between stray text (remainder);
// `FAKE:FLOOD <mb> <marker>` writes that many MiB of numbered lines and then `FLOOD-END-<marker>` on its own line (the prompt's echo never contains it).
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";

const argv = process.argv.slice(2);
const flag = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const LOG = process.env.JUDGE_FAKE_CLAUDE_LOG;
const log = (o) => { if (LOG) try { fs.appendFileSync(LOG, JSON.stringify({ t: Date.now(), pid: process.pid, ...o }) + "\n"); } catch { /* ignore */ } };

// How this engine ended, so a session that died on its own is explained by its own log: the exit code, a fatal error's stack, and a hangup on stdin.
// No signal handlers on purpose: a SIGHUP listener changes how Windows' console-close is handled, which is part of what a stop's teardown relies on.
process.on("exit", (code) => log({ ev: "engine-exit", code }));
for (const kind of ["uncaughtException", "unhandledRejection"]) process.on(kind, (e) => { log({ ev: "engine-fatal", kind, err: String(e?.stack ?? e) }); process.exit(1); });
process.stdin.on("end", () => log({ ev: "stdin-end" })).on("error", (e) => log({ ev: "stdin-error", err: String(e) }));

if (argv.includes("--version")) { log({ ev: "version-probe", argv }); console.log("2.1.999 (Claude Code) [judge-fake]"); process.exit(0); }

const settingsPath = flag("--settings");
const resumeId = flag("--resume");
const forkId = flag("--session-id");
const engineSessionId = forkId || resumeId || crypto.randomUUID();
const cwd = process.cwd();

let settings = {};
try { settings = JSON.parse(fs.readFileSync(settingsPath, "utf8")); } catch (e) { log({ ev: "settings-read-failed", err: String(e) }); }

let mcpServers = {};
try {
  const raw = flag("--mcp-config");
  const text = raw && raw.trim().startsWith("{") ? raw : fs.readFileSync(raw, "utf8");
  mcpServers = JSON.parse(text).mcpServers ?? {};
} catch (e) { log({ ev: "mcp-config-read-failed", err: String(e) }); }

// The daemon refuses to resume a session without a transcript under <config home>/projects/<cwd, non-alphanumerics -> '-'>/.
const configHome = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
const transcriptFile = path.join(configHome, "projects", path.resolve(cwd).replace(/[^a-zA-Z0-9]/g, "-"), `${engineSessionId}.jsonl`);
function transcript(role, text) {
  try {
    fs.mkdirSync(path.dirname(transcriptFile), { recursive: true });
    const message = role === "user" ? { role, content: text } : { role, content: [{ type: "text", text }] };
    fs.appendFileSync(transcriptFile, JSON.stringify({ type: role, uuid: crypto.randomUUID(), timestamp: new Date().toISOString(), sessionId: engineSessionId, cwd, message }) + "\n");
  } catch (e) { log({ ev: "transcript-write-failed", err: String(e) }); }
}
if (process.env.JUDGE_FAKE_NO_BOOT_TRANSCRIPT === "empty") {
  try { fs.mkdirSync(path.dirname(transcriptFile), { recursive: true }); fs.appendFileSync(transcriptFile, ""); } catch (e) { log({ ev: "transcript-write-failed", err: String(e) }); }
} else if (process.env.JUDGE_FAKE_NO_BOOT_TRANSCRIPT !== "1") {
  transcript("user", "judge fake session start");
  transcript("assistant", "ready");
}

const hookCommand = settings.hooks?.SessionStart?.[0]?.hooks?.[0]?.command ?? null;
const SCRUB_PROBE = /^(CLAUDECODE$|CLAUDE_CODE_|ANTHROPIC_|AWS_BEARER_TOKEN_BEDROCK$)/;
const envNames = Object.keys(process.env).filter((k) => SCRUB_PROBE.test(k)).sort();
const probeEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("JUDGE_PROBE_")));
const SPAWN_ENV_NAME = /^(GIT_PAGER|PAGER|GIT_TERMINAL_PROMPT|PYTHONIOENCODING|PYTHONUTF8|LOOM_WORKTREE|LOOM_PROJECT_WORK_DIR|CLAUDE_CONFIG_DIR|(HTTP|HTTPS|ALL|NO)_PROXY|OPENAI_.*|CODEX_.*)$/i;
const spawnEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => SPAWN_ENV_NAME.test(k)).sort(([a], [b]) => a.localeCompare(b)));
log({ ev: "boot", ptySize: [process.stdout.columns ?? null, process.stdout.rows ?? null], spawnEnv, settings, envNames, probeEnv, permissionAllow: settings.permissions?.allow ?? null, altScreenEnv: [process.env.CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN, process.env.CLAUDE_CODE_ALT_SCREEN_FULL_REPAINT], hookCommand, argv: argv.map((a) => (a.length > 200 ? a.slice(0, 60) + "…" : a)), resumeId, engineSessionId, mcpServers: Object.fromEntries(Object.entries(mcpServers).map(([k, v]) => [k, v.url])), mcpToken: (expandEnv(Object.values(mcpServers)[0]?.headers?.Authorization ?? "").replace(/^Bearer /, "") || process.env.LOOM_MCP_TOKEN || null), mcpTokenEnv: process.env.LOOM_MCP_TOKEN ?? null });

// A real engine exits when its terminal hangs up; once the daemon is gone the pty's own teardown can lag for good, so the fake follows the
// DAEMON's pid (written by the judge, removed when the judge sees the daemon exit), never its own parent: that is the cmd shim on Windows and
// would fire while the daemon is alive. The file is re-read every tick: an engine exits when it names no live daemon (removed, dead, or missing/
// unparsable past the start grace) or a DIFFERENT one than it started with, so a crashed daemon's engine never latches onto its successor
// written after the file's gap. Only an engine that started with no pid adopts the first one it sees, within the grace.
const FOLLOW_GRACE_MS = 3000;
const followedDaemon = () => { try { const pid = Number(fs.readFileSync(path.join(path.dirname(LOG), "daemon.pid"), "utf8")); return Number.isInteger(pid) && pid > 0 ? pid : 0; } catch { return 0; } };
const followStart = Date.now();
let followed = followedDaemon();
const startedWithDaemon = followed !== 0;
setInterval(() => {
  const pid = followedDaemon();
  if (!pid) { if (startedWithDaemon || Date.now() - followStart > FOLLOW_GRACE_MS) process.exit(0); return; }
  if (!followed) followed = pid;
  if (pid !== followed) process.exit(0);
  try { process.kill(pid, 0); } catch (e) { if (e.code !== "EPERM") process.exit(0); }
}, 500);

function fireHook(event, extra = {}) {
  const groups = settings.hooks?.[event] ?? [];
  const payload = JSON.stringify({ session_id: engineSessionId, hook_event_name: event, cwd, transcript_path: "", ...extra });
  const jobs = [];
  for (const g of groups) {
    if (g.matcher && !(extra.tool_name && new RegExp(g.matcher).test(extra.tool_name))) continue;
    for (const h of g.hooks ?? []) {
      if (h.type !== "command") continue;
      if (!/hook-relay/.test(h.command)) continue;
      jobs.push(new Promise((resolve) => {
        const child = spawn(h.command, { shell: true, stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
        child.on("exit", resolve); child.on("error", resolve);
        child.stdin.end(payload);
      }));
    }
  }
  return Promise.all(jobs).then(() => log({ ev: "hook", event, relays: jobs.length }));
}

function expandEnv(s) { return String(s).replace(/\$\{([A-Za-z0-9_]+)\}/g, (_, k) => process.env[k] ?? ""); }

// The JSON object at the start of a directive's argument text; words after it stay in the prompt (the owner's turn text) but are not arguments.
function parseDirectiveArgs(text) {
  try { return JSON.parse(text); } catch { /* trailing words: cut at the object's own closing brace */ }
  let depth = 0, inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) { if (ch === "\\") i++; else if (ch === '"') inString = false; continue; }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) return JSON.parse(text.slice(0, i + 1));
  }
  throw new Error("directive arguments are not a JSON object");
}

async function mcpCall(server, tool, args) {
  const def = mcpServers[server];
  if (!def?.url) throw new Error(`no such mcp server ${server}`);
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  for (const [k, v] of Object.entries(def.headers ?? {})) headers[k] = expandEnv(v);
  const rpc = async (body, sid) => {
    const r = await fetch(def.url, { method: "POST", headers: { ...headers, ...(sid ? { "mcp-session-id": sid } : {}) }, body: JSON.stringify(body) });
    const text = await r.text();
    const m = /^data: (.*)$/m.exec(text);
    return { sid: r.headers.get("mcp-session-id"), json: m ? JSON.parse(m[1]) : text ? JSON.parse(text) : null };
  };
  const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "judge-fake-claude", version: "0" } } });
  await rpc({ jsonrpc: "2.0", method: "notifications/initialized" }, init.sid);
  const res = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: tool, arguments: args } }, init.sid);
  return res.json;
}

// stdin is read from process start and every raw arrival is logged, so a write made before the daemon saw SessionStart is visible;
// processing of those bytes waits until the (deliberately delayed) SessionStart relay has finished.
const SESSION_START_DELAY_MS = Number(process.env.JUDGE_FAKE_SESSIONSTART_DELAY_MS ?? 400);
const early = [];
let consume = (chunk) => early.push(chunk);
// A cooked read drops a pasted LF on Windows and cuts a line at 4095 characters on POSIX; raw mode keeps both, but then Ctrl-C arrives as the byte 0x03 and Enter is only `\r`.
const RAW = process.stdin.isTTY;
if (RAW) process.stdin.setRawMode(true);
const ENTER = RAW ? /\r/ : /[\r\n]/;
process.stdin.setEncoding("utf8");
let rawIn = "";
let composer = "";
let pasting = false;
let enterOutput = false;
// No scenario reads the exit code; the cooked-mode value on Windows was never measured (likely STATUS_CONTROL_C_EXIT), 130 is the POSIX one.
function interrupt() {
  log({ ev: "ctrl-c-byte" });
  if (!process.listenerCount("SIGINT")) process.exit(130);
  process.emit("SIGINT");
  rawIn = "";
  composer = "";
  pasting = false;
}
process.stdin.on("data", (chunk) => {
  log({ ev: "stdin-raw", chunk });
  if (!RAW || !chunk.includes("\x03")) return consume(chunk);
  const parts = chunk.split("\x03");
  parts.forEach((part, i) => {
    consume(part);
    if (i < parts.length - 1) interrupt();
  });
});

process.stdout.write(`Judge fake Claude Code\r\n? for shortcuts\r\njudge-pid ${process.pid}\r\n`);
await new Promise((r) => setTimeout(r, SESSION_START_DELAY_MS));
// An engine that boots while the judge's `withhold-sessionstart` file sits beside its log never sends SessionStart (a successor that dies before it started).
if (!fs.existsSync(path.join(path.dirname(LOG ?? ""), "withhold-sessionstart"))) {
  log({ ev: "hook-start", event: "SessionStart" });
  await fireHook("SessionStart", { source: resumeId ? "resume" : "startup" });
} else log({ ev: "sessionstart-withheld" });
process.stdout.write("> ");

// Like the real composer: a bracketed paste (ESC[200~ ... ESC[201~) is ONE prompt however many lines it has; Enter submits.
const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
const typed = (s) => s.replace(/\x1b(?!\[)/g, "");
// Raw mode delivers backspace/DEL (0x08/0x7f) and Ctrl-U as bytes the cooked console and POSIX tty would have applied: erase one, kill the line.
const append = (base, s) => {
  if (!RAW) return base + typed(s);
  let out = base;
  for (const ch of typed(s)) out = ch === "\b" || ch === "\x7f" ? out.slice(0, -1) : ch === "\x15" ? "" : out + ch;
  return out;
};
const rl = new EventEmitter();
function onChunk(chunk) {
  rawIn += chunk;
  for (;;) {
    if (pasting) {
      const end = rawIn.indexOf(PASTE_END);
      if (end < 0) { composer += rawIn; rawIn = ""; return; }
      composer += rawIn.slice(0, end);
      rawIn = rawIn.slice(end + PASTE_END.length);
      pasting = false;
      continue;
    }
    const start = rawIn.indexOf(PASTE_START);
    const enter = rawIn.search(ENTER);
    if (start >= 0 && (enter < 0 || start < enter)) {
      composer = append(composer, rawIn.slice(0, start));
      rawIn = rawIn.slice(start + PASTE_START.length);
      pasting = true;
      continue;
    }
    if (enter < 0) {
      const held = !RAW && rawIn.endsWith("\x1b"); // not raw (a pipe): a trailing ESC is held for the next chunk so a split Shift+Tab is one key; raw mode holds nothing
      composer = append(composer, held ? rawIn.slice(0, -1) : rawIn);
      rawIn = held ? "\x1b" : "";
      return;
    }
    const line = append(composer, rawIn.slice(0, enter));
    rawIn = rawIn.slice(enter + 1);
    composer = "";
    if (enterOutput) setTimeout(() => { log({ ev: "enter-output" }); process.stdout.write("enter seen\r\n"); }, 150);
    rl.emit("line", line);
  }
}
process.stdin.on("end", () => rl.emit("close"));
let chain = Promise.resolve();
let lastTyped = null;
rl.on("line", (line) => {
  chain = chain.then(async () => {
    const prompt = line.replace(/\x1b\[[0-9;?]*[A-Za-z~]/g, "").trim();
    if (!prompt) return;
    log({ ev: "prompt", prompt });
    const noTranscript = /FAKE:NO_TRANSCRIPT\b/.test(prompt);
    const m = (process.env.JUDGE_FAKE_FRAMED_MCP === "1" ? /^(?:\[loom:[a-z-]+\] )?FAKE:MCP (\S+) (\S+)(?: (.*))?$/ : /^FAKE:MCP (\S+) (\S+)(?: (.*))?$/).exec(prompt);
    const hold = m ? null : /FAKE:HOLD_CONFIRM (\d+)/.exec(prompt);
    const late = !m && /FAKE:LATE_TRANSCRIPT/.test(prompt);
    if (!late && !noTranscript) transcript("user", prompt);
    if (hold) {
      log({ ev: "confirm-held", ms: Number(hold[1]) });
      enterOutput = !m && /FAKE:ENTER_OUTPUT/.test(prompt);
      await new Promise((r) => setTimeout(r, Number(hold[1])));
      enterOutput = false;
    }
    if (late && !noTranscript) transcript("user", prompt);
    const as = /FAKE:REPORT_AS (replay|fusion|remainder)/.exec(prompt);
    const reported = !as || lastTyped === null ? prompt : as[1] === "replay" ? lastTyped : as[1] === "fusion" ? lastTyped + prompt : `stray lead ${lastTyped} stray trail`;
    lastTyped = prompt;
    await fireHook("UserPromptSubmit", { prompt: reported });
    let reply = "ok";
    if (m) {
      try {
        const out = await mcpCall(m[1], m[2], m[3] ? parseDirectiveArgs(m[3]) : {});
        log({ ev: "mcp-result", server: m[1], tool: m[2], out });
        reply = "mcp-done";
      } catch (e) { log({ ev: "mcp-error", err: String(e) }); reply = "mcp-failed"; }
    }
    if (/^FAKE:IGNORE_INT\b/.test(prompt)) process.on("SIGINT", () => log({ ev: "sigint-ignored" }));
    if (/^FAKE:SPAWN_CHILD\b/.test(prompt)) { const kid = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore", windowsHide: true }); log({ ev: "child-spawned", childPid: kid.pid }); }
    const z = /^FAKE:SLEEP (\d+)/.exec(prompt);
    if (z) { log({ ev: "sleep-start", ms: Number(z[1]) }); await new Promise((r) => setTimeout(r, Number(z[1]))); log({ ev: "sleep-end" }); }
    const fl = /^FAKE:FLOOD (\d+) (\S+)/.exec(prompt);
    if (fl) {
      let n = 0;
      for (let i = 0; i < Number(fl[1]) * 16; i++) { let chunk = ""; while (chunk.length < 65536) chunk += `L${n++} ${"a".repeat(90)}\r\n`; process.stdout.write(chunk); }
      process.stdout.write(`\r\nFLOOD-END-${fl[2]}\r\n`);
      log({ ev: "flooded", mb: Number(fl[1]), lines: n });
    }
    const x = /^FAKE:EXIT (\d+)/.exec(prompt);
    if (x) process.exit(Number(x[1]));
    process.stdout.write(`\r\n${reply}\r\n`);
    await fireHook("Stop", { stop_hook_active: false });
    process.stdout.write("> ");
  });
});
rl.on("close", () => process.exit(0));
consume = onChunk;
for (const chunk of early.splice(0)) onChunk(chunk);
