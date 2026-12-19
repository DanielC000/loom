// Keeps what a red scenario's daemon and fake engines did, because the temp home is deleted at teardown.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scrubHome } from "./scrub.mjs";

const SECRET_KEYS = new Set(["mcpToken", "mcpTokenEnv", "hookCommand", "spawnEnv", "settings", "probeEnv", "envNames", "mcpServers", "argv", "permissionAllow"]);

/** One fake-engine event reduced to its timing and shape: credentials, env and settings of a boot record never leave the temp home. */
export function redactEvent(e) {
  const out = {};
  for (const [k, v] of Object.entries(e)) {
    if (SECRET_KEYS.has(k)) continue;
    out[k] = k === "prompt" || k === "chunk" ? `${String(v).slice(0, 120)}${String(v).length > 120 ? "…" : ""}` : v;
  }
  if (e.mcpServers) out.mcpSessions = Object.values(e.mcpServers).map((u) => /\/mcp\/([^/]+)/.exec(u)?.[1]).filter(Boolean);
  return out;
}

export function failureDir() {
  return process.env.JUDGE_KEEP_FAILURES_DIR || path.join(os.tmpdir(), "judge-failures");
}

/** Writes `<dir>/<scenario>-<time>.log` (scrubbed) with the scenario's fake-engine events and every daemon output chunk, each with its wall-clock time. */
export function keepFailure({ scenarioId, error, daemon, events, dir = failureDir() }) {
  const t0 = Date.now();
  const lines = [`scenario ${scenarioId}`, `error ${error ?? ""}`, `daemon pid=${daemon?.child?.pid} exited=${JSON.stringify(daemon?.exited)} startedAt=${daemon?.startedAt}`, "--- fake engine events (t = epoch ms)"];
  for (const e of events) lines.push(JSON.stringify(redactEvent(e)));
  lines.push("--- daemon output (epoch ms, stream, text)");
  for (const [t, s, text] of daemon?.outLog ?? []) lines.push(`${t} ${s} ${text.trimEnd()}`);
  try { lines.push("--- crash.log of the daemon's home", fs.readFileSync(path.join(daemon.loomHome, "crash.log"), "utf8").slice(-8000)); } catch { lines.push("--- no crash.log"); }
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${scenarioId.slice(0, 80)}-${t0}.log`);
  fs.writeFileSync(file, scrubHome(lines.join("\n")) + "\n");
  pruneFailures(dir);
  return file;
}

const DUMP_NAME = /-\d{13}\.log$/;
export const MAX_DUMPS = 50;
export const MAX_DUMP_BYTES = 200 * 1024 * 1024;

/** Deletes the oldest dumps (only files named like ours) until at most `maxFiles` and `maxBytes` remain. Never throws. */
export function pruneFailures(dir, { maxFiles = MAX_DUMPS, maxBytes = MAX_DUMP_BYTES } = {}) {
  try {
    const dumps = fs.readdirSync(dir).filter((n) => DUMP_NAME.test(n)).map((n) => ({ file: path.join(dir, n), ...fs.statSync(path.join(dir, n)) })).sort((a, b) => b.mtimeMs - a.mtimeMs);
    let bytes = 0;
    dumps.forEach((d, i) => {
      bytes += d.size;
      if (i > 0 && (i >= maxFiles || bytes > maxBytes)) fs.rmSync(d.file, { force: true }); // the newest dump always stays
    });
  } catch { /* pruning only bounds the directory */ }
}
