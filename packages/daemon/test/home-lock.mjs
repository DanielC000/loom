// Home-lock test (card 0fc40bfd, docs/decisions/0fc40bfd-single-daemon-home-lock.md). A second real daemon
// (dist/index.js) booted against a LOOM_HOME that a live process already holds must refuse BEFORE any boot
// write: non-zero exit, the "another Loom daemon (pid N) owns <home>" line, and the DB rows + home file
// listing byte-identical before and after. Also: a hard-killed owner never blocks the next boot, a second
// daemon on a DIFFERENT port is still refused, and a different home is independent.
// NO claude spawn (LOOM_SUPPRESS_FIRST_RUN_LAUNCH, sandboxed HOME/USERPROFILE/CLAUDE_CONFIG_DIR).
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { spawn, execFileSync } from "node:child_process";
import "./_guard.mjs";
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";
import { hermeticSpawnEnv } from "./_hermetic-spawn-env.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const __filename = fileURLToPath(import.meta.url);

// Sandbox BEFORE any dist import.
if (process.env.HL_OWNER !== "1") { // the owner child inherits the parent's sandbox env
  const SANDBOX = mkdtempManaged("hl-sb-");
  process.env.HOME = SANDBOX;
  process.env.USERPROFILE = SANDBOX;
  process.env.CLAUDE_CONFIG_DIR = path.join(SANDBOX, "claude-config");
}
const LOOM_HOME = useOwnLoomHome("hl-");
requireHermeticEnv();

const { acquireHomeLock } = await import("../dist/home-lock.js");

if (process.env.HL_OWNER === "1") {
  // ───── OWNER MODE: claim the home, announce, idle until killed ─────
  const lock = await acquireHomeLock(process.env.LOOM_HOME);
  process.stdout.write(`LOCKED ${process.pid}\n`);
  void lock;
  setInterval(() => {}, 1 << 30);
} else {
  const { Db } = await import("../dist/db.js");
  const { default: Database } = await import("better-sqlite3");
  const { waitForOwnDaemon, captureStderrTail } = await import("./_daemon-ready.mjs");
  const { reserveHermeticPort } = await import("./_hermetic-port.mjs");

  let failures = 0;
  const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

  const spawnOwner = (home) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [__filename], { env: hermeticSpawnEnv({ loomHome: home, extra: { HL_OWNER: "1" } }), stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => { out += d; const m = /LOCKED (\d+)/.exec(out); if (m) resolve({ child, pid: Number(m[1]) }); });
    child.once("exit", (c) => reject(new Error(`owner exited early (${c})`)));
  });
  const exited = (child) => new Promise((r) => (child.exitCode !== null || child.signalCode ? r() : child.once("exit", () => r())));

  // The ONE real-daemon spawn site. LOOM_SUPPRESS_FIRST_RUN_LAUNCH keeps it from launching a real claude.
  const spawnDaemon = (home, port) => spawn(process.execPath, [path.join(__dirname, "..", "dist", "index.js")], {
    env: hermeticSpawnEnv({ loomHome: home, port, extra: { LOOM_SUPPRESS_FIRST_RUN_LAUNCH: "1" } }),
    stdio: ["ignore", "ignore", "pipe"],
  });
  // Wait for exit up to timeoutMs; if it is still running (guard absent), kill THAT captured child.
  const exitCodeWithin = async (child, timeoutMs) => {
    let timedOut = false;
    const t = setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs);
    await exited(child);
    clearTimeout(t);
    return { code: child.exitCode, timedOut };
  };

  // Name + size + mtime of every entry under the home (db files excluded: dbDump covers their rows). An append
  // to an existing file before the claim changes size/mtime, so a names-only comparison would miss it.
  const listing = (dir) => fs.readdirSync(dir, { recursive: true }).map(String).filter((n) => !/loom\.db(-wal|-shm)?$/.test(n)).sort()
    .map((n) => { const st = fs.statSync(path.join(dir, n)); return st.isDirectory() ? `${n}/` : `${n}|${st.size}|${st.mtimeMs}`; });
  const dbDump = (home) => {
    const d = new Database(path.join(home, "loom.db"), { readonly: true });
    try {
      return JSON.stringify({ sessions: d.prepare("SELECT * FROM sessions ORDER BY id").all(), events: d.prepare("SELECT * FROM orchestration_events ORDER BY id").all() });
    } finally { d.close(); }
  };

  // ── seed: a LIVE session row a booting daemon's recovery prefix would flip to exited + archive ──
  {
    const db = new Db(path.join(LOOM_HOME, "loom.db"));
    const now = new Date().toISOString();
    db.insertProject({ id: "hl-proj", name: "HL", repoPath: LOOM_HOME, vaultPath: LOOM_HOME, config: {}, createdAt: now, archivedAt: null });
    db.insertAgent({ id: "hl-agent", projectId: "hl-proj", name: "t", startupPrompt: "x", position: 0 });
    db.insertSession({
      id: "hl-live", projectId: "hl-proj", agentId: "hl-agent", engineSessionId: "eng-hl", title: null, cwd: LOOM_HOME,
      processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null,
      role: "manager", parentSessionId: null, taskId: null, ctxInputTokens: null, ctxTurns: null, model: null,
    });
    db.close();
  }

  // ═════════ (1) owner holds the home → a real second daemon (different port) refuses, writes nothing ═════════
  const owner = await spawnOwner(LOOM_HOME);
  const beforeRows = dbDump(LOOM_HOME);
  const beforeList = listing(LOOM_HOME);
  check("(setup) seeded session is live before the contender boots", JSON.parse(beforeRows).sessions[0]?.process_state === "live");
  {
    const port = await reserveHermeticPort();
    const c = spawnDaemon(LOOM_HOME, port);
    const tail = captureStderrTail(c);
    const { code, timedOut } = await exitCodeWithin(c, 25_000);
    check("(1) the contender did NOT stay up (guard refused rather than booting)", !timedOut);
    check("(1) the contender exits non-zero", code !== null && code !== 0);
    check(`(1) stderr names the owner pid and the home: "${tail().trim().slice(0, 120)}"`,
      tail().includes(`another Loom daemon (pid ${owner.pid}) owns ${LOOM_HOME}`));
    check("(1) DB rows (sessions + events) byte-identical after the refused boot", dbDump(LOOM_HOME) === beforeRows);
    check("(1) the live session is still 'live' and not archived", (() => { const s = JSON.parse(dbDump(LOOM_HOME)).sessions[0]; return s.process_state === "live" && !s.archived_at; })());
    check("(1) nothing new was written under LOOM_HOME (names + size + mtime unchanged: no crash.log, backup, snapshot, append)", JSON.stringify(listing(LOOM_HOME)) === JSON.stringify(beforeList));
  }

  // ═════════ (2) a different LOOM_HOME is independent ═════════
  {
    const other = mkdtempManaged("hl-other-");
    const l = await acquireHomeLock(other);
    check("(2) a different home can be claimed while the first is held", !!l.endpoint);
    l.release();
  }

  // ═════════ (2b) alias spellings of a held home are REFUSED (junction / 8.3 / trailing slash / case) ═════════
  {
    const container = mkdtempManaged("hl-alias-");
    const real = path.join(container, "LongHomeDirectoryNameForAliasing");
    fs.mkdirSync(real);
    const held = await acquireHomeLock(real);
    const expectRefused = async (label, spelling) => {
      let refused = false, other = null;
      try { other = await acquireHomeLock(spelling); } catch (e) { refused = e?.name === "HomeOwnedError"; }
      other?.release();
      check(label, refused);
    };
    await expectRefused("(2b) a trailing-slash spelling of the held home is refused", real + path.sep);
    const link = path.join(container, "link-to-home");
    fs.symlinkSync(real, link, process.platform === "win32" ? "junction" : "dir");
    await expectRefused(`(2b) a ${process.platform === "win32" ? "junction" : "symlink"} to the held home is refused`, link);
    if (process.platform === "win32") {
      await expectRefused("(2b) a different-case spelling of the held home is refused", real.toUpperCase());
      const out = execFileSync("cmd.exe", ["/c", "dir", "/x", container], { encoding: "utf8" });
      let alias = null;
      for (const line of out.split(/\r?\n/)) {
        const i = line.indexOf("<DIR>");
        if (i === -1) continue;
        const t = line.slice(i + 5).trim().split(/\s+/).filter(Boolean);
        if (t[t.length - 1] === path.basename(real) && t.length >= 2) alias = t[0];
      }
      if (!alias) console.log("SKIP  (2b) 8.3 short-name case: no distinct 8.3 alias was generated (8.3 name generation is off on this volume)");
      else await expectRefused(`(2b) the 8.3 short spelling (${alias}) of the held home is refused`, path.join(container, alias));
    }
    held.release();
  }

  // ═════════ (3) hard-killed owner does not block the next boot (a real daemon boots + serves) ═════════
  owner.child.kill(); // TerminateProcess / SIGTERM: no cleanup code runs on Windows
  await exited(owner.child);
  let live;
  {
    const port = await reserveHermeticPort();
    live = spawnDaemon(LOOM_HOME, port);
    const tail = captureStderrTail(live);
    let ready = false;
    try { ready = await waitForOwnDaemon({ child: live, base: `http://127.0.0.1:${port}`, loomHome: LOOM_HOME, getStderrTail: tail, label: "home-lock: boot after hard-killed owner" }); }
    catch (e) { console.log(`    ${e.message}`); }
    check("(3) a daemon boots against the home right after its previous owner was hard-killed", ready === true);

    // ═════════ (4) second daemon, DIFFERENT port, same home → refused, naming the live daemon's pid ═════════
    const port2 = await reserveHermeticPort();
    const c2 = spawnDaemon(LOOM_HOME, port2);
    const tail2 = captureStderrTail(c2);
    const r2 = await exitCodeWithin(c2, 25_000);
    check("(4) a second daemon on another port is refused (non-zero, did not stay up)", !r2.timedOut && r2.code !== null && r2.code !== 0);
    check("(4) the refusal names the live daemon's pid", tail2().includes(`(pid ${live.pid})`));
    check("(4) the first daemon is still alive after the refusal", live.exitCode === null && live.signalCode === null);

    // ═════════ (5) the owner releases (hard kill) → the home is immediately claimable in-process ═════════
    live.kill();
    await exited(live);
    let reclaimed = null;
    try { reclaimed = await acquireHomeLock(LOOM_HOME); } catch { /* checked below */ }
    check("(5) after the daemon dies the claim is released at once (handover window)", reclaimed !== null);
    reclaimed?.release();
  }

  console.log(failures === 0 ? "\n✅ ALL PASS — a live LOOM_HOME owner makes a second daemon refuse before any boot write." : `\n❌ ${failures} FAILURE(S).`);
  process.exit(failures === 0 ? 0 : 1);
}
