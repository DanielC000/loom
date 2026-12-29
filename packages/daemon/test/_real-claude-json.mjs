// Proves that THIS test run wrote nothing into the real .claude.json. Comparing its bytes before and after
// cannot say that: every live `claude` session on the host rewrites the file, so the test gets the blame for
// others' work. Instead this looks only for what a write of ours would leave:
//   - our scratch root's name (made anew per run) anywhere in the file, and
//   - a lock, set-aside lock or temp file beside it that carries the pid of this process or of a writer
//     child added to `pids`.
// NOT seen: a write of ours that only removes or reorders others' entries and leaves no file behind.
// ⛔ Never prints, returns or copies anything of the watched file's content.
//
// USAGE: call `watchRealClaudeJson(root)` BEFORE HOME/USERPROFILE are redirected, then at the very end
// `await watch.assertUntouched(check)`.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const HOME_KEYS = ["CLAUDE_CONFIG_DIR", "HOME", "USERPROFILE"];

function readIfThere(file) {
  for (let attempt = 0; ; attempt++) {
    try { return fs.readFileSync(file); } catch (err) {
      if (err.code === "ENOENT") return null;
      if (attempt >= 20) throw new Error(`cannot read ${path.basename(file)}: ${err.code}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); // a rename onto it is in flight
    }
  }
}

/** The kinds of trace (labels only) that `marker`/`pids` left in or beside `claudeJson` since `since`. */
function traces(claudeJson, marker, pids, since) {
  const found = [];
  if (readIfThere(claudeJson)?.includes(marker)) found.push("our scratch root inside the file");
  const dir = path.dirname(claudeJson);
  const base = path.basename(claudeJson);
  for (const name of fs.readdirSync(dir)) {
    if (!name.startsWith(`${base}.`)) continue;
    const rest = name.slice(base.length);
    const file = path.join(dir, name);
    // An older file cannot be ours, even under a pid number that we now hold.
    let mtimeMs;
    try { mtimeMs = fs.statSync(file).mtimeMs; } catch { continue; } // gone meanwhile
    if (mtimeMs < since) continue;
    const tmp = /^\.(\d+)\..*\.loom\.tmp$/.exec(rest);
    const aside = /^\.loom-lock\.aside-(\d+)-/.exec(rest);
    if (tmp && pids.has(Number(tmp[1]))) found.push("our temp file beside it");
    if (aside && pids.has(Number(aside[1]))) found.push("our set-aside lock beside it");
    if (rest === ".loom-lock") {
      let pid;
      try { pid = JSON.parse(readIfThere(file)?.toString("utf8") ?? "null")?.pid; } catch { /* not ours: we write JSON */ }
      if (pids.has(pid)) found.push("our lock beside it");
    }
  }
  return found;
}

export function watchRealClaudeJson(root) {
  if (!path.basename(root).includes(String(process.pid))) throw new Error("watchRealClaudeJson: the scratch root's name must be this run's own (carry its pid)");
  const real = path.join(process.env.CLAUDE_CONFIG_DIR || os.homedir(), ".claude.json");
  const since = Date.now() - 2_000; // file times are coarser than Date.now()
  const marker = path.basename(root);
  const pids = new Set([process.pid]);

  /** Control rows: the same search, on a stand-in of the file, sees our writes and not another's. */
  async function controls(check) {
    const { ensureTrusted } = await import("../dist/pty/claude-config.js");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lt-standin-"));
    const standIn = path.join(dir, ".claude.json");
    const saved = Object.fromEntries(HOME_KEYS.map((k) => [k, process.env[k]]));
    const look = () => traces(standIn, marker, pids, since);
    const beside = (name, text) => {
      const file = path.join(dir, name);
      fs.writeFileSync(file, text);
      const found = look();
      fs.rmSync(file);
      return found;
    };
    try {
      for (const k of HOME_KEYS) process.env[k] = dir;
      let other = 4;
      while (pids.has(other)) other += 4; // a pid that is not one of ours
      fs.writeFileSync(standIn, JSON.stringify({ projects: { "C:/someone/else": {} } }));
      const others = [
        ...look(),
        ...beside(".claude.json.loom-lock", JSON.stringify({ pid: other })),
        ...beside(`.claude.json.${other}.x.loom.tmp`, "{}"),
        ...beside(`.claude.json.loom-lock.aside-${other}-x`, "{}"),
      ];
      check("(real-file control) another session's write is not blamed on us", others.length === 0);
      const project = path.join(dir, marker, "proj"); // carries the marker, as everything under `root` does
      fs.mkdirSync(project, { recursive: true });
      ensureTrusted(project); // a real write of ours, through the product
      check("(real-file control) a write of ours into the file is seen", look().includes("our scratch root inside the file"));
      fs.rmSync(standIn);
      check("(real-file control) a lock of ours beside it is seen", beside(".claude.json.loom-lock", JSON.stringify({ pid: process.pid })).length === 1);
      check("(real-file control) a temp file of ours beside it is seen", beside(`.claude.json.${process.pid}.x.loom.tmp`, "{}").length === 1);
      check("(real-file control) a set-aside lock of ours beside it is seen", beside(`.claude.json.loom-lock.aside-${process.pid}-x`, "{}").length === 1);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  return {
    /** Add the pid of every child that runs the product's writers. */
    pids,
    async assertUntouched(check) {
      await controls(check);
      const found = traces(real, marker, pids, since);
      check(`this run left nothing in or beside the real .claude.json${found.length ? ` (found: ${found.join(", ")})` : ""}`, found.length === 0);
    },
  };
}
