// One real `claude` session calls the candidate daemon's loom-tasks tools (tasks_list, then tasks_get) over its own /mcp/<sessionId> mount.
// Usage: LOOM_ALLOW_REAL_ENGINE=1 node judge/tools/slice-real-claude.mjs --candidate "<JUDGE_DAEMON_CMD form>" [--claude <path>] [--out judge/slice-runs]
// It spawns the real engine exactly once, against a hermetic LOOM_HOME and a copy of the slice fixture. The shipped excerpt is built by selection
// (tool calls, tool results, the final answer), never by scrubbing the raw stream, and the script refuses to write it if a privacy pattern is present.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { DaemonProcess, JUDGE_ROOT, parseCommand, tempDir } from "../lib/daemon.mjs";
import { refuseUnknownFlags } from "../mutants/script-args.mjs";

refuseUnknownFlags(process.argv.slice(2), { value: ["--candidate", "--claude", "--out"], usage: "usage: LOOM_ALLOW_REAL_ENGINE=1 node judge/tools/slice-real-claude.mjs --candidate \"<JUDGE_DAEMON_CMD form>\" [--claude <path>] [--out judge/slice-runs] [--help]" });
if (process.env.LOOM_ALLOW_REAL_ENGINE !== "1") {
  console.error("refusing to spawn a real claude: set LOOM_ALLOW_REAL_ENGINE=1 for this one run");
  process.exit(2);
}
const arg = (name, dflt) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? dflt : process.argv[i + 1]; };
const candidate = arg("candidate");
if (!candidate) { console.error("--candidate is required"); process.exit(2); }
const claudeBin = arg("claude", "claude");
const outDir = path.resolve(arg("out", path.join(JUDGE_ROOT, "slice-runs")));
const fixtureDir = path.join(JUDGE_ROOT, "fixtures", "slice");
const ids = JSON.parse(fs.readFileSync(path.join(fixtureDir, "ids.json"), "utf8"));
const token = `slice-real-${Math.random().toString(16).slice(2)}`;

const d = new DaemonProcess();
d.cmd = parseCommand(candidate);
d.root = tempDir("lj-");
fs.mkdirSync(path.join(d.root, "h"), { recursive: true });
fs.copyFileSync(path.join(fixtureDir, "loom.db"), path.join(d.root, "h", "loom.db"));
fs.writeFileSync(path.join(d.root, "h", "slice-mcp-tokens.json"), JSON.stringify({ [ids.alphaSessionId]: token }));
d.extraEnv.LOOM_TEST = "1"; // the static MCP token file is read in test mode only (card 63f8207b)

let child;
try {
  await d.start();
  const cfgPath = path.join(d.root, "mcp.json");
  fs.writeFileSync(cfgPath, JSON.stringify({ mcpServers: { "loom-tasks": { type: "http", url: `${d.base}/mcp/${ids.alphaSessionId}`, headers: { Authorization: `Bearer ${token}` } } } }));
  const prompt = "Call the tasks_list tool with no arguments. Then call tasks_get with the id of the first card it returned. Then answer with only that card's title.";
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDECODE|CLAUDE_CODE_|ANTHROPIC_|OPENAI_|CODEX_|LOOM_)/.test(k)));
  const cwd = tempDir("ljc-");
  const argv = ["-p", prompt, "--mcp-config", cfgPath, "--strict-mcp-config", "--allowedTools", "mcp__loom-tasks__tasks_list,mcp__loom-tasks__tasks_get", "--output-format", "stream-json", "--verbose", "--max-budget-usd", "0.5"];
  child = spawn(claudeBin, argv, { cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let stdout = "", stderr = "";
  child.stdout.on("data", (c) => { stdout += c; });
  child.stderr.on("data", (c) => { stderr += c; });
  const timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, 240000);
  const code = await new Promise((res) => child.on("exit", res));
  clearTimeout(timer);
  fs.rmSync(cwd, { recursive: true, force: true });

  const events = stdout.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const excerpt = [];
  for (const ev of events) {
    for (const part of ev.message?.content ?? []) {
      if (part.type === "tool_use") excerpt.push({ toolCall: part.name, input: part.input });
      if (part.type === "tool_result") excerpt.push({ toolResult: typeof part.content === "string" ? part.content : (part.content ?? []).map((c) => c.text ?? "").join(""), isError: !!part.is_error });
    }
    if (ev.type === "result") excerpt.push({ finalAnswer: ev.result, isError: !!ev.is_error, turns: ev.num_turns });
  }
  const text = JSON.stringify({ exitCode: code, excerpt }, null, 2) + "\n";
  const hits = [os.userInfo().username, "Users\\", "/home/"].filter((n) => text.includes(n)).concat(/session_[0-9a-f]{8,}/.test(text) ? ["session id"] : []);
  const calls = excerpt.filter((e) => e.toolCall).map((e) => e.toolCall);
  const results = excerpt.filter((e) => "toolResult" in e);
  console.log(`exit ${code}; tool calls: ${calls.join(", ") || "none"}; tool results: ${results.length}, errors: ${results.filter((r) => r.isError).length}`);
  if (hits.length) { console.error(`not writing the excerpt: it contains ${hits.join(", ")}`); process.exit(2); }
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, "real-claude.json"), text);
  const ok = code === 0 && calls.some((c) => c.endsWith("tasks_list")) && calls.some((c) => c.endsWith("tasks_get")) && results.length >= 2 && results.every((r) => !r.isError);
  if (!ok) console.error(stderr.slice(-800));
  process.exitCode = ok ? 0 : 1;
} finally {
  await d.stop();
}
