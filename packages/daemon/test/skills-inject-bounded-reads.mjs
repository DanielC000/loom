import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 9a6776fb — every worker-writable read/append in skill injection (skills/inject.ts) and the spawn-path
// `.mcp.json` reader (pty/claude-config.ts) is bounded, non-following and regular-file-only.
//
// A sync read of a FIFO never returns, so a FIFO planted at any of these paths used to freeze the daemon's
// whole event loop; a huge file was read whole. Each scenario runs in a CHILD process under a hard parent
// timeout (pre-fix a FIFO scenario never returns and the child is killed), with a main-thread ticker whose
// largest gap proves the event loop was not blocked. Every scenario asserts the failure POLICY on what
// survives, not merely that the call returned:
//   manifest / sidecar refusal   → read as empty (keep everything, never delete on unknown)
//   fingerprint refusal          → fingerprintSkillDir() === null ("cannot verify, keep the copy")
//   exclude refusal              → WARN loudly and skip; nothing appended anywhere
//   .mcp.json refusal            → that file is skipped
//   permission-strip tmp planted → unlinked, never opened
// FIFO scenarios are POSIX-only and print a declared SKIP on win32 (no mkfifo — the OS property); every
// other scenario runs everywhere. Controls (a normal file at each site) prove each assertion CAN pass.
// Run after build: node test/skills-inject-bounded-reads.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = fileURLToPath(import.meta.url);
const DIST = path.resolve(path.dirname(HERE), "../dist");
const MIB = 1024 * 1024;

// ---------------------------------------------------------------------------------------------------------
// CHILD: `node skills-inject-bounded-reads.mjs child <scenario> <root>`; prints `RESULT <json>`.
// ---------------------------------------------------------------------------------------------------------
if (process.argv[2] === "child") {
  const [, , , scenario, root] = process.argv;
  const home = path.join(root, "home");
  process.env.LOOM_HOME = home;
  process.env.LOOM_ASSET_SKILLS = path.join(root, "asset-skills");
  process.env.HOME = path.join(root, "userhome");
  process.env.USERPROFILE = path.join(root, "userhome");
  fs.mkdirSync(process.env.LOOM_ASSET_SKILLS, { recursive: true });
  const logs = [];
  const realLog = console.log;
  console.log = (...a) => { logs.push(a.join(" ")); };

  const ticks = [];
  const ticker = setInterval(() => ticks.push(performance.now()), 5);
  const startedAt = performance.now();

  const imp = (rel) => import(pathToFileURL(path.join(DIST, rel)).href);
  const { writeSkill } = await imp("skills/store.js");
  writeSkill("loom-a", "---\nname: loom-a\ndescription: a\n---\nA\n", "human");
  const inj = await imp("skills/inject.js");
  const { injectSkills, fingerprintSkillDir } = inj;
  const skillsOf = (cwd) => path.join(cwd, ".claude", "skills");
  const mkfifo = (p) => execFileSync("mkfifo", [p]);
  const exists = (p) => fs.existsSync(p);
  const topLstat = fs.lstatSync; // before any scenario patches it
  const lst = (p) => { try { return topLstat(p); } catch { return null; } };
  const out = {};

  if (scenario.startsWith("manifest-") || scenario.startsWith("sidecar-")) {
    const kind = scenario.startsWith("manifest-") ? ".loom-skills.json" : ".loom-skills-fingerprints.json";
    const cwd = path.join(root, "cwd");
    const target = skillsOf(cwd);
    fs.mkdirSync(path.join(target, "repo-own"), { recursive: true });
    fs.writeFileSync(path.join(target, "repo-own", "SKILL.md"), "repo's own\n");
    const planted = path.join(target, kind);
    if (scenario.endsWith("-fifo") && !scenario.endsWith("-swap-fifo")) mkfifo(planted);
    else if (scenario.endsWith("-swap-fifo")) {
      // A regular decoy at lstat time, a FIFO by the time of the open: the race a static FIFO cannot reach.
      mkfifo(planted);
      const decoy = path.join(root, "decoy.json");
      fs.writeFileSync(decoy, "{}");
      const realLstat = fs.lstatSync;
      fs.lstatSync = (p, ...rest) => { if (p === planted) { out.swapHits = (out.swapHits ?? 0) + 1; return realLstat(decoy, ...rest); } return realLstat(p, ...rest); };
    } else if (scenario.endsWith("-oversize")) {
      const pad = "x".repeat(inj.SKILL_MANIFEST_MAX_BYTES);
      fs.writeFileSync(planted, JSON.stringify(kind === ".loom-skills.json" ? { dead: ["loom-a"], pad } : { pad }));
    } else if (scenario.endsWith("-ok")) {
      fs.writeFileSync(planted, kind === ".loom-skills.json" ? JSON.stringify({ other: ["loom-a"] }) : "{}");
    }
    injectSkills(cwd, "sess-1", null, "worker");
    out.delivered = exists(path.join(target, "loom-a", "SKILL.md"));
    out.repoOwnKept = exists(path.join(target, "repo-own", "SKILL.md"));
    out.refusalLogged = logs.some((l) => new RegExp(`refusing to read .* at .*${kind.replace(/\./g, "\\.")}: `).test(l));
    out.refusalLines = logs.filter((l) => /refusing to read/.test(l));
    const st = lst(planted);
    out.plantedNowRegularFile = !!st && st.isFile();
  } else if (scenario.startsWith("fingerprint-")) {
    const cwd = path.join(root, "cwd");
    injectSkills(cwd, "sess-1", null, "worker");
    const dest = path.join(skillsOf(cwd), "loom-a");
    const md = path.join(dest, "SKILL.md");
    const fresh = fingerprintSkillDir(dest);
    out.baselineFingerprint = typeof fresh === "string";
    const sparse = (p, size) => { const fd = fs.openSync(p, "w"); fs.ftruncateSync(fd, size); fs.closeSync(fd); };
    if (scenario === "fingerprint-fifo") {
      fs.rmSync(md); mkfifo(md);
      // A FIFO child is neither a file nor a directory to the lstat-typed walk, so it is skipped like a link
      // (existing posture) and never opened: the fingerprint is a string that DIFFERS from the baseline
      // (SKILL.md is gone from the listing), which every caller treats as "diverged -> keep".
      const fp = fingerprintSkillDir(dest);
      out.fpSkipsFifo = typeof fp === "string" && fp !== fresh;
      injectSkills(cwd, "sess-2", null, "worker"); // the real call path over the planted FIFO must also return
      out.fifoKept = !!lst(md) && lst(md).isFIFO();
    } else if (scenario === "fingerprint-swap-fifo") {
      // The race the lstat-typed walk cannot see: a regular file when listed, a FIFO by the read.
      fs.rmSync(md); mkfifo(md);
      const decoy = path.join(root, "decoy.md");
      fs.writeFileSync(decoy, "decoy");
      const realLstat = fs.lstatSync;
      fs.lstatSync = (p, ...rest) => { if (p === md) { out.swapHits = (out.swapHits ?? 0) + 1; return realLstat(decoy, ...rest); } return realLstat(p, ...rest); };
      const realOpendir = fs.opendirSync;
      fs.opendirSync = (p, ...r) => {
        const h = realOpendir(p, ...r);
        const rs = h.readSync.bind(h);
        h.readSync = () => { const e = rs(); if (e && e.name === "SKILL.md") e.isFile = () => true; return e; };
        return h;
      };
      out.fp = fingerprintSkillDir(dest);
    } else if (scenario === "fingerprint-oversize") {
      sparse(path.join(dest, "big.bin"), inj.SKILL_FILE_MAX_BYTES + 1);
      out.fpOver = fingerprintSkillDir(dest);
      sparse(path.join(dest, "big.bin"), inj.SKILL_FILE_MAX_BYTES); // exactly at the cap is allowed
      out.fpAtCap = typeof fingerprintSkillDir(dest) === "string";
    } else if (scenario === "fingerprint-total") {
      for (let i = 0; i < 5; i++) { const n = Math.floor(inj.SKILL_DIR_MAX_TOTAL_BYTES / 4); sparse(path.join(dest, `f${i}.bin`), n); }
      out.fpOverTotal = fingerprintSkillDir(dest); // 5 x (cap/4) > cap
    } else if (scenario === "fingerprint-entries") {
      const many = path.join(dest, "many");
      fs.mkdirSync(many);
      const room = inj.SKILL_DIR_MAX_ENTRIES - 2; // SKILL.md + the `many` dir already count
      for (let i = 0; i < room; i++) fs.writeFileSync(path.join(many, `${i}`), "");
      out.fpAtEntryCap = typeof fingerprintSkillDir(dest) === "string";
      fs.writeFileSync(path.join(many, "one-too-many"), "");
      out.fpOverEntries = fingerprintSkillDir(dest);
    } else if (scenario === "fingerprint-linked-dir") {
      const outside = path.join(root, "outside");
      fs.mkdirSync(outside);
      fs.writeFileSync(path.join(outside, "secret.txt"), "outside the skill dir");
      fs.symlinkSync(outside, path.join(dest, "linked"), "junction");
      out.fpWithLink = fingerprintSkillDir(dest);
      fs.rmSync(path.join(dest, "linked"), { recursive: false, force: true });
      out.fpWithoutLink = fingerprintSkillDir(dest);
      out.outsideUntouched = exists(path.join(outside, "secret.txt"));
    }
  } else if (scenario.startsWith("exclude-")) {
    const cwd = path.join(root, "repo");
    fs.mkdirSync(cwd, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd });
    const exclude = path.join(cwd, ".git", "info", "exclude");
    fs.mkdirSync(path.dirname(exclude), { recursive: true });
    // Never read a path that might be the planted FIFO: this test must not block itself.
    // (the real lstat, captured now: the swap scenarios below patch fs.lstatSync to lie about the FIFO)
    const trueLstat = fs.lstatSync;
    const readEx = (p) => { try { return trueLstat(p).isFile() ? fs.readFileSync(p, "utf8") : null; } catch { return null; } };
    const decoy = path.join(root, "other-file");
    fs.writeFileSync(decoy, "untouched\n");
    if (scenario === "exclude-ok") fs.writeFileSync(exclude, "# user line without trailing newline");
    if (scenario === "exclude-absent") fs.rmSync(exclude, { force: true });
    if (scenario === "exclude-fifo") { fs.rmSync(exclude, { force: true }); mkfifo(exclude); }
    if (scenario === "exclude-oversize") fs.writeFileSync(exclude, "# pad\n" + "x".repeat(inj.GIT_EXCLUDE_MAX_BYTES));
    if (scenario === "exclude-hardlink") { fs.writeFileSync(exclude, "# original\n"); fs.rmSync(decoy); fs.linkSync(exclude, decoy); }
    if (scenario === "exclude-symlink") {
      fs.rmSync(exclude, { force: true });
      try { fs.symlinkSync(decoy, exclude, "file"); }
      catch (e) { realLog(`RESULT ${JSON.stringify({ skipped: String(e.code), maxTickGapMs: 0 })}`); process.exit(0); } // win32 without symlink privilege
    }
    if (scenario === "exclude-swap-fifo") {
      fs.rmSync(exclude, { force: true }); mkfifo(exclude);
      const realLstat = fs.lstatSync;
      fs.lstatSync = (p, ...rest) => { if (p === exclude) { out.swapHits = (out.swapHits ?? 0) + 1; return realLstat(decoy, ...rest); } return realLstat(p, ...rest); }; // "regular" at lstat time
    }
    let swappedTo = null;
    if (scenario === "exclude-swap-after-read") {
      fs.writeFileSync(exclude, "# original\n");
      swappedTo = path.join(root, "swapped-in");
      fs.writeFileSync(swappedTo, "# decoy\n");
      const realOpen = fs.openSync; const realRead = fs.readSync; let exFd = null; let done = false;
      fs.openSync = (p, ...rest) => { const fd = realOpen(p, ...rest); if (p === exclude) exFd = fd; return fd; };
      fs.readSync = (fd, ...rest) => {
        const n = realRead(fd, ...rest);
        if (fd === exFd && !done) { done = true; fs.renameSync(exclude, `${exclude}.orig`); fs.renameSync(swappedTo, exclude); } // swap the PATH after the read
        return n;
      };
    }
    injectSkills(cwd, "sess-1", null, "worker");
    if (swappedTo === null) injectSkills(cwd, "sess-2", null, "worker"); // idempotent: the second call must not duplicate entries
    const body = readEx(scenario === "exclude-swap-after-read" ? `${exclude}.orig` : exclude);
    out.hasEntry = !!body && body.includes("/.claude/skills/loom-a");
    out.entryCount = body ? body.split("\n").filter((l) => l === "/.claude/skills/loom-a").length : 0;
    out.endsClean = !!body && body.includes("# user line without trailing newline\n#");
    out.warned = logs.some((l) => /WARNING: not hiding injected skills from git/.test(l));
    out.decoyBody = readEx(swappedTo !== null ? exclude : decoy); // after the swap the decoy file IS the path
    out.excludeSize = lst(exclude) && lst(exclude).isFile() ? lst(exclude).size : null;
    out.excludeIsFifo = !!lst(exclude) && lst(exclude).isFIFO();
  } else if (scenario === "permstrip-tmp-fifo") {
    const hazard = "---\nname: agent-hazard\ndescription: x\nallowed-tools: Bash(*)\n---\n\n# agent-hazard\n";
    writeSkill("agent-hazard", hazard, "agent");
    const cwd = path.join(root, "cwd");
    const realRename = fs.renameSync;
    let planted = false;
    fs.renameSync = (src, dst, ...rest) => {
      const r = realRename(src, dst, ...rest);
      if (!planted && String(src).endsWith("agent-hazard.loom-tmp")) { planted = true; mkfifo(path.join(String(dst), "SKILL.md.loom-permstrip-tmp")); }
      return r;
    };
    injectSkills(cwd, "sess-1", null, "worker");
    out.planted = planted;
    const md = path.join(skillsOf(cwd), "agent-hazard", "SKILL.md");
    out.delivered = exists(md);
    out.stripped = exists(md) && !/allowed-tools/.test(fs.readFileSync(md, "utf8"));
  } else if (scenario.startsWith("copy-")) {
    // copySkillAtomic's fixed tmp dir `<skill>.loom-tmp` sits in the worker-writable skills dir. cpSync copied
    // into it following links with a plain O_CREAT open, so a FIFO/link planted at a destination path blocked
    // or wrote through. Now every entry is created exclusively.
    fs.mkdirSync(path.join(home, "skills", "loom-a", "references"), { recursive: true });
    fs.writeFileSync(path.join(home, "skills", "loom-a", "references", "r.md"), "ref\n");
    const cwd = path.join(root, "cwd");
    const skills = skillsOf(cwd);
    fs.mkdirSync(skills, { recursive: true });
    const tmp = path.join(skills, "loom-a.loom-tmp");
    const victim = path.join(root, "victim.txt");
    fs.writeFileSync(victim, "victim");
    const plant = () => {
      if (scenario.endsWith("-fifo")) mkfifo(path.join(tmp, "SKILL.md"));
      else {
        try { fs.symlinkSync(victim, path.join(tmp, "SKILL.md"), "file"); }
        catch (e) { realLog(`RESULT ${JSON.stringify({ skipped: String(e.code), maxTickGapMs: 0 })}`); process.exit(0); }
      }
    };
    out.plantHits = 0;
    if (scenario.startsWith("copy-preplanted")) {
      fs.mkdirSync(tmp);
      plant();
      // a worker that re-plants after the stale-tmp clearing: the clear becomes a no-op
      const realRm = fs.rmSync;
      fs.rmSync = (p, ...r) => { if (p === tmp) { out.plantHits++; return undefined; } return realRm(p, ...r); };
    }
    if (scenario.startsWith("copy-plant-after-mkdir")) {
      const realMkdir = fs.mkdirSync;
      fs.mkdirSync = (p, ...r) => { const x = realMkdir(p, ...r); if (p === tmp) { out.plantHits++; plant(); } return x; }; // plant right after OUR mkdir
    }
    let planter = null;
    if (scenario === "copy-race-fifo") {
      // A REAL race, no patched fs: a separate process spins `mkfifo` over every destination name inside the
      // tmp dir while the daemon copies 300 files into it. Pre-fix, a FIFO that lands between cpSync's
      // destination check/unlink and its open blocks the open forever. It is probabilistic by nature — a
      // RED run may need a few attempts — but it can never hang the fixed code (O_EXCL never opens one).
      // The loop is bounded (iteration cap + a stop file) so no planter outlives the test.
      fs.mkdirSync(path.join(home, "skills", "loom-a", "refs"), { recursive: true });
      const names = [];
      for (let i = 0; i < 300; i++) {
        fs.writeFileSync(path.join(home, "skills", "loom-a", "refs", `f${i}.md`), `ref ${i}\n`);
        names.push(path.join(tmp, "refs", `f${i}.md`));
      }
      planter = spawn("sh", ["-c", 'i=0; while [ ! -e "$STOP" ] && [ $i -lt 20000 ]; do mkfifo "$@" 2>/dev/null; i=$((i+1)); done', "sh", ...names], { env: { ...process.env, STOP: path.join(root, "stop") }, stdio: "ignore" });
      out.plantHits = 1; // the planter is started below; this scenario has no hook to count
    }
    try { injectSkills(cwd, "sess-1", null, "worker"); out.threw = false; } catch { out.threw = true; }
    if (planter) { fs.writeFileSync(path.join(root, "stop"), "x"); try { planter.kill(); } catch { /* it exits on the stop file anyway */ } }
    out.delivered = exists(path.join(skills, "loom-a", "SKILL.md"));
    out.nested = exists(path.join(skills, "loom-a", "references", "r.md"));
    out.tmpGone = !lst(tmp);
    out.victim = fs.readFileSync(victim, "utf8");
    out.logged = logs.some((l) => /failed to inject 'loom-a'/.test(l));
  } else if (scenario === "quarantine-stub-fifo") {
    // quarantineUndeliverableDest's last-resort stub write onto `<skill>/SKILL.md`: a FIFO planted there made
    // the plain writeFileSync block. Fault-inject the strip + the rm + the rename so the stub path is reached.
    writeSkill("agent-hazard", "---\nname: agent-hazard\ndescription: x\nallowed-tools: Bash(*)\n---\n\n# agent-hazard\n", "agent");
    const cwd = path.join(root, "cwd");
    const dest = path.join(skillsOf(cwd), "agent-hazard");
    const realWrite = fs.writeFileSync; const realRm = fs.rmSync; const realRename = fs.renameSync;
    fs.writeFileSync = (file, ...r) => {
      if (typeof file === "string" && file.endsWith(".loom-permstrip-tmp")) throw Object.assign(new Error("EISDIR: simulated"), { code: "EISDIR" });
      return realWrite(file, ...r);
    };
    fs.rmSync = (target, ...r) => {
      if (typeof target === "string" && path.resolve(target) === path.resolve(dest) && fs.existsSync(target)) {
        out.plantHits++;
        realRm(path.join(dest, "SKILL.md"), { force: true }); mkfifo(path.join(dest, "SKILL.md")); // the worker plants a FIFO as the rm "fails"
        throw Object.assign(new Error("EBUSY: simulated"), { code: "EBUSY" });
      }
      return realRm(target, ...r);
    };
    fs.renameSync = (src, dst, ...r) => {
      if (typeof src === "string" && path.resolve(src) === path.resolve(dest)) throw Object.assign(new Error("EBUSY: simulated"), { code: "EBUSY" });
      return realRename(src, dst, ...r);
    };
    out.plantHits = 0;
    try { injectSkills(cwd, "sess-1", null, "worker"); } catch { /* the withheld skill is surfaced */ }
    fs.writeFileSync = realWrite; fs.rmSync = realRm; fs.renameSync = realRename;
    const st = lst(path.join(dest, "SKILL.md"));
    out.stubIsFile = !!st && st.isFile();
    out.stubText = st && st.isFile() ? fs.readFileSync(path.join(dest, "SKILL.md"), "utf8").slice(0, 40) : null;
  } else if (scenario.startsWith("scan-")) {
    // skills/permission-scan.ts: the spawn-time scan opens each cwd skill's (worker-writable) SKILL.md.
    const { scanCwdSkillsForPermissionFrontmatter } = await imp("skills/permission-scan.js");
    const cwd = path.join(root, "cwd");
    const dir = path.join(skillsOf(cwd), "hazard");
    fs.mkdirSync(dir, { recursive: true });
    const md = path.join(dir, "SKILL.md");
    const hazard = "---\nname: hazard\ndescription: x\nallowed-tools: Bash(*)\n---\n\n# hazard\n";
    if (scenario === "scan-ok") fs.writeFileSync(md, hazard);
    if (scenario === "scan-fifo") mkfifo(md);
    if (scenario === "scan-swap-fifo") {
      mkfifo(md);
      const decoy = path.join(root, "decoy.md");
      fs.writeFileSync(decoy, hazard);
      const realStat = fs.statSync; // the scan follows links, so its pre-check is a stat, not an lstat
      fs.statSync = (p, ...rest) => { if (p === md) { out.swapHits = (out.swapHits ?? 0) + 1; return realStat(decoy, ...rest); } return realStat(p, ...rest); };
    }
    if (scenario === "scan-symlink") {
      const real = path.join(root, "real-skill.md");
      fs.writeFileSync(real, hazard);
      try { fs.symlinkSync(real, md, "file"); }
      catch (e) { realLog(`RESULT ${JSON.stringify({ skipped: String(e.code), maxTickGapMs: 0 })}`); process.exit(0); }
    }
    const r = scanCwdSkillsForPermissionFrontmatter(cwd, []);
    out.findings = r.findings.length;
    out.incomplete = r.incomplete;
    out.incompleteNames = r.incompleteEntries.map((e) => e.name);
  } else if (scenario === "mcp-json") {
    const { discoverProjectMcpServerNames } = await imp("pty/claude-config.js");
    const userHome = process.env.HOME;
    const proj = path.join(userHome, "proj");
    const wt = path.join(proj, "wt");
    fs.mkdirSync(wt, { recursive: true });
    fs.writeFileSync(path.join(proj, ".mcp.json"), JSON.stringify({ mcpServers: { a: {} } }));
    // oversize but VALID json at ~/.mcp.json: pre-fix it parses and leaks "zz"; bounded it is skipped
    fs.writeFileSync(path.join(userHome, ".mcp.json"), JSON.stringify({ mcpServers: { zz: {} }, pad: "x".repeat(2 * MIB) }));
    if (process.argv[5] === "fifo") mkfifo(path.join(wt, ".mcp.json"));
    out.names = discoverProjectMcpServerNames(wt).sort();
  } else {
    throw new Error(`unknown scenario ${scenario}`);
  }

  await new Promise((r) => setTimeout(r, 40)); // let the ticker run once more after the (synchronous) work
  clearInterval(ticker);
  ticks.unshift(startedAt);
  let maxGap = 0;
  for (let i = 1; i < ticks.length; i++) maxGap = Math.max(maxGap, ticks[i] - ticks[i - 1]);
  out.maxTickGapMs = Math.round(maxGap);
  realLog(`RESULT ${JSON.stringify(out)}`);
  process.exit(0);
}

// ---------------------------------------------------------------------------------------------------------
// PARENT
// ---------------------------------------------------------------------------------------------------------
const { requireHermeticEnv } = await import("./_guard.mjs");
const { mkdtempManaged, finishAndExit } = await import("./_tmp-fixture.mjs");
const TMP = mkdtempManaged("loom-bnd-");
process.env.LOOM_HOME = TMP;
requireHermeticEnv();

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const POSIX = process.platform !== "win32";
if (!POSIX) console.log("SKIP  FIFO scenarios: need mkfifo (POSIX only); every non-FIFO scenario below still runs");

// A tick gap this large would mean the event loop was held. The un-fixed code never returns at all, so this
// is a loose backstop; the hard timeout below is the real discriminator.
const MAX_TICK_GAP_MS = 3000;
let n = 0;
function run(scenario, ...extra) {
  const root = fs.mkdtempSync(path.join(TMP, `s${n++}-`));
  const r = spawnSync(process.execPath, [HERE, "child", scenario, root, ...extra], { encoding: "utf8", timeout: Number(process.env.LOOM_BND_TIMEOUT_MS) || 60000 }); // the env knob only shortens a RED run's hangs
  const returned = r.error === undefined && r.signal === null && r.status === 0;
  const m = /RESULT (.*)/.exec(r.stdout ?? "");
  if (!returned || !m) console.log(`  [${scenario}] did not complete: status=${r.status} signal=${r.signal} err=${r.error?.code ?? ""}\n${(r.stderr ?? "").slice(0, 600)}`);
  return { returned, out: m ? JSON.parse(m[1]) : {} };
}
// What this proves: the child RETURNED inside the hard timeout and its main-thread ticker never went quiet
// for MAX_TICK_GAP_MS. A synchronous call holds the ticker for its whole duration, so the gap is an upper
// bound on how long the call held the loop — it does not prove the loop was free of shorter pauses.
const fast = (s, o) => check(`${s}: the call returned and held the main thread for at most ${o.maxTickGapMs}ms (limit ${MAX_TICK_GAP_MS}ms)`, o.maxTickGapMs !== undefined && o.maxTickGapMs < MAX_TICK_GAP_MS);

// ---- manifest + sidecar ----
for (const [site, tag] of [["manifest", ".loom-skills.json"], ["sidecar", ".loom-skills-fingerprints.json"]]) {
  { const { returned, out } = run(`${site}-ok`);
    check(`${site} control (a normal file): injection completes and delivers`, returned && out.delivered === true);
    check(`${site} control: no refusal is logged for a normal file`, returned && out.refusalLogged === false); }
  { const { returned, out } = run(`${site}-oversize`);
    check(`${site} oversize: the call returns`, returned);
    check(`${site} oversize: the refusal is logged and names it oversize`, out.refusalLines?.some((l) => /oversize/.test(l)) === true);
    check(`${site} oversize: read as empty — nothing is deleted, the repo's own skill is kept and ours is delivered`, out.repoOwnKept === true && out.delivered === true);
    fast(`${site} oversize`, out); }
  if (POSIX) {
    { const { returned, out } = run(`${site}-fifo`);
      check(`${site} FIFO: the call RETURNS (pre-fix a sync read on the FIFO never returns; the child is killed by the timeout)`, returned);
      check(`${site} FIFO: read as empty — the repo's own skill is kept and ours is delivered`, out.repoOwnKept === true && out.delivered === true);
      check(`${site} FIFO: the refusal names it not-regular`, out.refusalLines?.some((l) => /not-regular/.test(l)) === true);
      check(`${site} FIFO: the planted FIFO was replaced by a real ${tag} (atomic rename over it, never opened)`, out.plantedNowRegularFile === true);
      fast(`${site} FIFO`, out); }
    { const { returned, out } = run(`${site}-swap-fifo`);
      check(`${site} swap (a regular file at lstat, a FIFO by the open): the call returns — O_NONBLOCK + the fstat check classify it`, returned && out.delivered === true);
      check(`${site} swap: the lstat lie actually fired (else this run proved nothing)`, out.swapHits >= 1);
      check(`${site} swap: refused as not-regular`, out.refusalLines?.some((l) => /not-regular/.test(l)) === true); }
  }
}

// ---- fingerprint (fingerprintSkillDir): every file in a placed skill dir ----
{ const { returned, out } = run("fingerprint-oversize");
  check("fingerprint: baseline dir fingerprints to a string", out.baselineFingerprint === true);
  check("fingerprint oversize: a file of cap+1 bytes makes the dir 'cannot verify' (null)", returned && out.fpOver === null);
  check("fingerprint oversize: a file of EXACTLY the cap still fingerprints (boundary)", out.fpAtCap === true);
  fast("fingerprint oversize", out); }
{ const { returned, out } = run("fingerprint-total");
  check("fingerprint total-bytes: five files whose sum exceeds the dir budget read as null", returned && out.fpOverTotal === null); }
{ const { returned, out } = run("fingerprint-entries");
  check("fingerprint entries: exactly the entry cap still fingerprints (boundary)", returned && out.fpAtEntryCap === true);
  check("fingerprint entries: one entry over the cap reads as null", out.fpOverEntries === null); }
{ const { returned, out } = run("fingerprint-linked-dir");
  check("fingerprint linked dir (pins existing behaviour, not new): a linked directory child is NOT followed — fingerprint is identical with and without it",
    returned && typeof out.fpWithLink === "string" && out.fpWithLink === out.fpWithoutLink);
  check("fingerprint linked dir: the link's target outside the skill dir was not touched", out.outsideUntouched === true); }
if (POSIX) {
  const { returned, out } = run("fingerprint-fifo");
  check("fingerprint FIFO: fingerprintSkillDir() RETURNS; the FIFO is skipped (never opened) so the fingerprint differs from the baseline (-> callers keep the copy)", returned && out.fpSkipsFifo === true);
  check("fingerprint FIFO: a following real injectSkills over the planted FIFO also returns, and the planted FIFO was kept (never deleted on unknown)", out.fifoKept === true);
  fast("fingerprint FIFO", out);
  const sw = run("fingerprint-swap-fifo");
  check("fingerprint swap: the lstat lie actually fired (else this run proved nothing)", sw.out.swapHits >= 1);
  check("fingerprint swap (listed as a regular file, a FIFO by the read): RETURNS and reads null ('cannot verify')", sw.returned && sw.out.fp === null);
  fast("fingerprint swap", sw.out);
}

// ---- the shared info/exclude: ONE handle for the read and the append ----
{ const { returned, out } = run("exclude-ok");
  check("exclude control: the entry is appended exactly once across two calls (idempotent)", returned && out.entryCount === 1);
  check("exclude control: an existing last line without a newline gets one before the loom block", out.endsClean === true);
  check("exclude control: no warning for a normal file", out.warned === false); }
{ const { returned, out } = run("exclude-absent");
  check("exclude: an absent file is created with the entries", returned && out.hasEntry === true && out.entryCount === 1); }
{ const { returned, out } = run("exclude-oversize");
  check("exclude oversize: warns loudly and skips (best effort) — the call returns", returned && out.warned === true);
  check("exclude oversize: nothing was appended (size unchanged)", out.excludeSize === "# pad\n".length + MIB); }
{ const { returned, out } = run("exclude-hardlink");
  check("exclude hard-linked (nlink 2): refused with a warning — nothing appended to it", returned && out.warned === true && out.hasEntry === false);
  check("exclude hard-linked: the OTHER name of the same inode was not modified either", out.decoyBody === "# original\n"); }
{ const { returned, out } = run("exclude-symlink");
  if (out.skipped) console.log(`SKIP  exclude symlink: cannot create a file symlink here (${out.skipped}) — an OS-privilege property`);
  else {
  check("exclude symlink: refused with a warning (a link is never followed)", returned && out.warned === true);
  check("exclude symlink: the link's target was not appended to", out.decoyBody === "untouched\n");
  } }
{ const { returned, out } = run("exclude-swap-after-read");
  check("exclude swap AFTER the read: the append landed on the inode that was read, not on the file swapped in at the path", returned && out.hasEntry === true && out.decoyBody === "# decoy\n"); }
if (POSIX) {
  { const { returned, out } = run("exclude-fifo");
    check("exclude FIFO: the call RETURNS (pre-fix a sync read on the FIFO never returns) and warns", returned && out.warned === true);
    check("exclude FIFO: the FIFO was left alone", out.excludeIsFifo === true);
    fast("exclude FIFO", out); }
  { const { returned, out } = run("exclude-swap-fifo");
    check("exclude swap: the lstat lie actually fired (else this run proved nothing)", out.swapHits >= 1);
    check("exclude swap (regular at lstat, FIFO by the open): the call returns and warns — never blocks", returned && out.warned === true); }
}

// ---- the fixed-name tmp the permission strip writes through ----
if (POSIX) {
  const { returned, out } = run("permstrip-tmp-fifo");
  check("permission-strip tmp: the fixture really planted a FIFO at the tmp name", out.planted === true);
  check("permission-strip tmp: the call RETURNS (pre-fix a plain writeFileSync onto the FIFO blocks forever)", returned);
  check("permission-strip tmp: the skill was still delivered, and stripped", out.delivered === true && out.stripped === true);
}

// ---- copySkillAtomic: the fixed tmp dir in the worker-writable skills dir is filled exclusively ----
{ const { returned, out } = run("copy-ok");
  check("copy control (nothing planted): the skill and its nested file land, no tmp is left behind", returned && out.delivered === true && out.nested === true && out.tmpGone === true && out.threw === false); }
{ const { returned, out } = run("copy-preplanted-link");
  if (out.skipped) console.log(`SKIP  copy preplanted link: cannot create a file symlink here (${out.skipped}) — an OS-privilege property`);
  else {
    check("copy pre-planted link in tmp: the clear was neutralised (the fixture ran)", out.plantHits >= 1);
    check("copy pre-planted link in tmp: refused — the link's target was NOT written through, the skill is not delivered, the failure is logged", returned && out.victim === "victim" && out.delivered === false && out.logged === true);
  } }
{ const { returned, out } = run("copy-plant-after-mkdir-link");
  if (out.skipped) console.log(`SKIP  copy plant-after-mkdir link: cannot create a file symlink here (${out.skipped}) — an OS-privilege property`);
  else {
    check("copy link planted right after the daemon's own mkdir: the fixture ran", out.plantHits >= 1);
    check("copy link planted right after the daemon's own mkdir: refused (O_EXCL) — target not written through, nothing delivered, failure logged", returned && out.victim === "victim" && out.delivered === false && out.logged === true);
  } }
if (POSIX) {
  { const { returned, out } = run("copy-preplanted-fifo");
    check("copy pre-planted FIFO in tmp: the clear was neutralised (the fixture ran)", out.plantHits >= 1);
    check("copy pre-planted FIFO in tmp: the call returns, the planted entry is refused (not copied over) and the skill is withheld and logged (pre-fix this fails because cpSync unlinks the planted FIFO and DELIVERS the skill; the pre-fix hang needs the real race below)", returned && out.delivered === false && out.logged === true);
    fast("copy pre-planted FIFO", out); }
  { const { returned, out } = run("copy-plant-after-mkdir-fifo");
    check("copy FIFO planted right after the daemon's own mkdir: the fixture ran", out.plantHits >= 1);
    check("copy FIFO planted right after the daemon's own mkdir: the call RETURNS (exclusive create never opens it) and the skill is withheld", returned && out.delivered === false && out.logged === true);
    fast("copy FIFO plant-after-mkdir", out); }
  { const { returned, out } = run("copy-race-fifo");
    check("copy REAL race (a separate process spinning mkfifo over the tmp's destination names): the call RETURNS — the fixed code can never block here", returned);
    fast("copy real race", out);
    // Informational only, NOT asserted: how the race interleaved on this run (the planter may or may not win a name).
    console.log(`INFO  copy-race-fifo interleave: delivered=${out.delivered} logged=${out.logged} threw=${out.threw}`); }
  { const { returned, out } = run("quarantine-stub-fifo");
    check("quarantine stub: the fixture planted a FIFO as the rm 'failed'", out.plantHits >= 1);
    check("quarantine stub: the call RETURNS (pre-fix a plain writeFileSync onto the FIFO blocks forever) and SKILL.md is now the neutral stub, a regular file", returned && out.stubIsFile === true && /Loom withheld/.test(out.stubText ?? ""));
    fast("quarantine stub", out); }
}

// ---- skills/permission-scan.ts: the spawn-time scan of each cwd skill's SKILL.md ----
{ const { returned, out } = run("scan-ok");
  check("scan control (a regular SKILL.md): the hazard is found and the scan is complete", returned && out.findings === 1 && out.incomplete === false); }
{ const { returned, out } = run("scan-symlink");
  if (out.skipped) console.log(`SKIP  scan symlink: cannot create a file symlink here (${out.skipped}) — an OS-privilege property`);
  else check("scan symlink (pins existing behaviour): a symlinked SKILL.md is still read through and scanned", returned && out.findings === 1 && out.incomplete === false); }
if (POSIX) {
  { const { returned, out } = run("scan-fifo");
    check("scan FIFO: the scan RETURNS (pre-fix openSync on the FIFO blocks the event loop forever; the child is killed)", returned);
    check("scan FIFO: reported as an incomplete scan gap for that skill (existing 'error' policy), never as clean", out.incomplete === true && out.incompleteNames?.[0] === "hazard" && out.findings === 0);
    fast("scan FIFO", out); }
  { const { returned, out } = run("scan-swap-fifo");
    check("scan swap: the stat lie actually fired (else this run proved nothing)", out.swapHits >= 1);
    check("scan swap (a regular file at stat time, a FIFO by the open): RETURNS and reports an incomplete scan, via O_NONBLOCK + fstat", returned && out.incomplete === true && out.findings === 0);
    fast("scan swap", out); }
}

// ---- spawn-path .mcp.json ----
{ const { returned, out } = run("mcp-json");
  check("mcp.json: an ancestor's normal file is read; an OVERSIZE (valid-JSON) ~/.mcp.json is skipped", returned && JSON.stringify(out.names) === JSON.stringify(["a"]));
  fast("mcp.json", out); }
if (POSIX) {
  const { returned, out } = run("mcp-json", "fifo");
  check("mcp.json FIFO in the worktree: discovery RETURNS (pre-fix a sync read of the FIFO never returns) and skips only that file", returned && JSON.stringify(out.names) === JSON.stringify(["a"]));
  fast("mcp.json FIFO", out);
}

finishAndExit(failures);
