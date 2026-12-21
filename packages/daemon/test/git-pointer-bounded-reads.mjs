import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card d7b1c969 — every read of a worker-writable git POINTER file (`<worktree>/.git`, `<entry>/commondir`,
// `<entry>/gitdir`) and of the shared `info/exclude` is bounded (4096 B / 1 MiB), non-following and
// regular-file-only. A worker can write all of them: a FIFO there blocked the daemon's event loop forever in a
// plain `readFileSync` (and survived a restart, because boot-reconcile reads the same file), and a `/dev/zero`
// symlink read without bound.
//
// SHAPE (kept cheap on purpose — a first version built a git repo per child and took 300 s on Windows):
//  * Fixtures are plain fs trees that mimic what `git worktree add` writes (the entry's HEAD/commondir/gitdir
//    and the worktree's `.git` file). ONE child builds a REAL `git worktree add` fixture and runs the controls
//    over it, so the fake shape is pinned to what real git writes.
//  * Everything that cannot hang (control, exact-cap, oversize, absent, link, hardlink) runs in ONE "safe"
//    child that imports dist once. Only the scenarios that BLOCK pre-fix (FIFO, /dev/zero link, swap-after-
//    lstat) get a child each, under a hard parent timeout (pre-fix they never return and the child is killed).
//  * The main-thread ticker window opens immediately before the call under test and closes right after it
//    settles — fixture setup and the dist import are NOT inside it. `callMs` is the call's own duration.
// Failure POLICY is asserted on what survives, not merely that the call returned:
//   A resolveGitDirsSync      refused .git / refused-but-present commondir -> null; ABSENT commondir keeps privateDir
//   B resolveGitDirs (async)  the same, byte-for-byte
//   C resolveGitMainCheckoutRootSync   any refusal -> the toplevel itself (a key derivation, never a trust call)
//   D classifyWorktreeIntegrity        refusal -> indeterminate/unrecognized-git-content; ABSENT -> at-risk
//   E checkCommondirTrust     refusal at .git / commondir / the entry's gitdir -> ok:false kind "redirect"
//                             (the message names the refusal class); a hardlinked `.git` -> refused
//   F resolveLeaseGitDir      refusal -> null (no lease)
//   X codex info/exclude      append + stale-line prune (the first read AND the commit-time re-read) leave a
//                             non-regular/oversize/linked exclude UNTOUCHED
// FIFO / symlink scenarios are POSIX-only (declared SKIP on win32: no mkfifo / unprivileged symlink — the OS
// property); the oversize, exact-cap, absent, hardlink and win32-only scenarios run everywhere. Windows-only
// legs: a `\\.\pipe\` path is refused, and a compressed (non-link) file stays readable.
// Run after build: node test/git-pointer-bounded-reads.mjs   (LOOM_PTR_TIMEOUT_MS / LOOM_PTR_ULIMIT_KB only
// shorten / bound a RED run's hangs)
import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = fileURLToPath(import.meta.url);
const DIST = path.resolve(path.dirname(HERE), "../dist");
const CAP = 4096;
const EXCLUDE_CAP = 1024 * 1024;
const POSIX = process.platform !== "win32";
const imp = (rel) => import(pathToFileURL(path.join(DIST, rel)).href);

// Which site/target pairs exist, and which kinds apply (shared by child and parent so they cannot drift).
const SITES = {
  A: { name: "resolveGitDirsSync", targets: ["gitfile", "commondir"] },
  B: { name: "resolveGitDirs (async twin)", targets: ["gitfile", "commondir"] },
  C: { name: "resolveGitMainCheckoutRootSync", targets: ["gitfile", "commondir"] },
  D: { name: "classifyWorktreeIntegrity", targets: ["gitfile"] },
  E: { name: "checkCommondirTrust", targets: ["gitfile", "commondir", "backptr"] },
  F: { name: "resolveLeaseGitDir", targets: ["gitfile"] },
};
const ABSENT_SITES = new Set(["A|commondir", "B|commondir", "C|commondir", "D|gitfile", "E|commondir"]);
const SAFE_REFUSED = ["big", ...(POSIX ? ["link"] : [])]; // refused kinds that cannot block pre-fix
const HANG_KINDS = POSIX ? ["fifo", "swap", ...(process.env.LOOM_PTR_SKIP_ZERO === "1" ? [] : ["zero"])] : [];
const CODEX_SAFE_APPEND = ["ok", "absent", "big", "hardlink", ...(POSIX ? ["link"] : [])];
const CODEX_SAFE_PRUNE = ["ok", "absent", "big", "swapbig", ...(POSIX ? ["link"] : [])];
const CODEX_HANG = POSIX ? ["fifo", ...(process.env.LOOM_PTR_SKIP_ZERO === "1" ? [] : ["zero"])] : [];

// ---------------------------------------------------------------------------------------------------------
// CHILD: `node git-pointer-bounded-reads.mjs child <scenario> <root>`; prints `RESULT <json>`.
// scenario = safe | realgit | codex-safe | hostile-<site>-<target>-<kind> | codex-hostile-<append|prune>-<kind>
//          | codex-hostile-prune-swapfifo | winpipe | wof
// ---------------------------------------------------------------------------------------------------------
if (process.argv[2] === "child") {
  const [, , , scenario, root] = process.argv;
  process.env.LOOM_HOME = path.join(root, "home");
  process.env.HOME = path.join(root, "userhome");
  process.env.USERPROFILE = path.join(root, "userhome");
  fs.mkdirSync(process.env.LOOM_HOME, { recursive: true });
  const logs = [];
  const realLog = console.log;
  console.log = (...a) => { logs.push(a.join(" ")); };

  const topLstat = fs.lstatSync;
  const mkfifo = (p) => execFileSync("mkfifo", [p]);
  const real = (p) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
  const norm = (p) => (p == null ? p : (process.platform === "win32" ? real(p).toLowerCase() : real(p)));
  const fwd = (p) => p.replace(/\\/g, "/");
  const results = {};
  let seq = 0;

  // Run `fn` with a main-thread ticker whose window opens right before the call and closes right after it
  // settles. `callMs` is the call's own duration; `gapMs` the largest gap between ticks inside the window.
  async function timed(fn) {
    const ticks = [performance.now()];
    const iv = setInterval(() => ticks.push(performance.now()), 5);
    const t0 = ticks[0];
    const value = await fn();
    const callMs = performance.now() - t0;
    await new Promise((r) => setTimeout(r, 15)); // let the ticker run once more after a synchronous call
    clearInterval(iv);
    ticks.push(performance.now());
    let gap = 0;
    for (let i = 1; i < ticks.length; i++) gap = Math.max(gap, ticks[i] - ticks[i - 1]);
    return { value, callMs: Math.round(callMs), gapMs: Math.round(gap) };
  }

  // A fixture shaped like `git worktree add` output, built with fs only (milliseconds, no git process).
  function mkFixture() {
    const dir = path.join(root, `fx${seq++}`);
    const main = path.join(dir, "main");
    const wt = path.join(dir, "wt");
    const mg = path.join(main, ".git");
    const entry = path.join(mg, "worktrees", "wt");
    fs.mkdirSync(entry, { recursive: true });
    fs.mkdirSync(path.join(mg, "refs", "heads"), { recursive: true });
    fs.mkdirSync(path.join(mg, "objects"), { recursive: true });
    fs.mkdirSync(wt, { recursive: true });
    fs.writeFileSync(path.join(mg, "HEAD"), "ref: refs/heads/main\n");
    fs.writeFileSync(path.join(entry, "HEAD"), "ref: refs/heads/br\n");
    fs.writeFileSync(path.join(entry, "commondir"), "../..\n");
    fs.writeFileSync(path.join(entry, "gitdir"), `${fwd(wt)}/.git\n`);
    fs.writeFileSync(path.join(wt, ".git"), `gitdir: ${fwd(entry)}\n`);
    return describeFixture(main, wt, entry);
  }
  function describeFixture(main, wt, entry) {
    const t = {
      gitfile: path.join(wt, ".git"),
      commondir: path.join(entry, "commondir"),
      backptr: path.join(entry, "gitdir"),
    };
    const body = Object.fromEntries(Object.entries(t).map(([k, p]) => [k, fs.readFileSync(p, "utf8")]));
    return { main, wt, entry, t, body };
  }

  // Plant `kind` at `fx.t[target]`. `ok`/`none` leave it alone.
  function plant(fx, target, kind, out) {
    const p = fx.t[target];
    const validBody = fx.body[target];
    const padTo = (n) => validBody + "\n".repeat(Math.max(0, n - validBody.length));
    if (kind === "none" || kind === "ok") return;
    fs.rmSync(p, { force: true });
    if (kind === "absent") return;
    if (kind === "edge") fs.writeFileSync(p, padTo(CAP)); // EXACTLY the cap: still accepted
    else if (kind === "big") fs.writeFileSync(p, padTo(CAP + 1)); // one byte over
    else if (kind === "fifo") mkfifo(p);
    else if (kind === "zero") fs.symlinkSync("/dev/zero", p);
    else if (kind === "link") { const dest = `${p}.real`; fs.writeFileSync(dest, validBody); fs.symlinkSync(dest, p, "file"); }
    else if (kind === "hardlink") { fs.writeFileSync(p, validBody); fs.linkSync(p, `${p}.hl`); }
    else if (kind === "swap") {
      // A regular decoy at lstat time, a FIFO by the open: the race a static FIFO cannot reach.
      mkfifo(p);
      const decoy = `${p}.decoy`;
      fs.writeFileSync(decoy, validBody);
      const realLstat = fs.lstatSync; const realFspLstat = fs.promises.lstat;
      fs.lstatSync = (q, ...r) => { if (q === p) { out.swapHits = (out.swapHits ?? 0) + 1; return realLstat(decoy, ...r); } return realLstat(q, ...r); };
      fs.promises.lstat = async (q, ...r) => { if (q === p) { out.swapHits = (out.swapHits ?? 0) + 1; return realFspLstat(decoy, ...r); } return realFspLstat(q, ...r); };
    } else throw new Error(`unknown kind ${kind}`);
  }

  // Load only what a site needs (a hostile child pays for one import, not six).
  const loaders = {
    A: async () => (await imp("git/repo-lock.js")).resolveGitDirsSync,
    B: async () => (await imp("git/worktrees.js")).resolveGitDirs,
    C: async () => (await imp("git/repo-lock.js")).resolveGitMainCheckoutRootSync,
    D: async () => (await imp("orchestration/worktree-vanished-watcher.js")).classifyWorktreeIntegrity,
    E: async () => (await imp("git/bounded.js")).checkCommondirTrust,
    F: async () => (await imp("vault/versioner.js")).resolveLeaseGitDir,
  };
  // Invoke one site over a fixture and summarise (small, JSON-safe).
  async function callSite(site, fn, fx) {
    const t = await timed(async () => {
      if (site === "A") return fn(fx.wt);
      if (site === "B") return await fn(fx.wt);
      if (site === "C") return fn(fx.wt);
      if (site === "D") return fn(fx.wt);
      if (site === "E") return fn(fx.wt, fx.main);
      return fn(fx.wt);
    });
    const r = t.value;
    const o = { callMs: t.callMs, gapMs: t.gapMs };
    if (site === "A" || site === "B") { o.isNull = r === null; o.commonIsMainGit = !!r && norm(r.commonDir) === norm(path.join(fx.main, ".git")); o.commonIsPrivate = !!r && r.commonDir === r.privateDir; }
    else if (site === "C") { o.isMain = norm(r) === norm(fx.main); o.isToplevel = norm(r) === norm(fx.wt); }
    else if (site === "D") { o.status = r.status; o.detail = r.detail ?? null; o.reason = r.reason ?? null; }
    else if (site === "E") { o.ok = r.ok; o.kind = r.ok ? null : r.kind; o.hardlinked = !r.ok && /hardlinked/.test(r.reason); o.namesRefusal = !r.ok && /\((not-regular|link|oversize|unreadable)\)/.test(r.reason); }
    else if (site === "F") { o.isNull = r === null; o.isEntry = !!r && norm(r) === norm(fx.entry); }
    return o;
  }

  if (scenario === "safe") {
    for (const [site, { targets }] of Object.entries(SITES)) {
      const fn = await loaders[site]();
      for (const target of targets) {
        const kinds = ["none", "edge", ...SAFE_REFUSED, ...(ABSENT_SITES.has(`${site}|${target}`) ? ["absent"] : []), ...(site === "E" && target === "gitfile" ? ["hardlink"] : [])];
        for (const kind of kinds) {
          const fx = mkFixture();
          const out = {};
          plant(fx, target, kind, out);
          results[`${site}|${target}|${kind}`] = await callSite(site, fn, fx);
        }
      }
    }
  } else if (scenario === "realgit") {
    // The fake fixture shape is only trustworthy if real git's own output behaves identically: control only.
    const dir = path.join(root, "real");
    const main = path.join(dir, "main");
    const wt = path.join(dir, "wt");
    fs.mkdirSync(main, { recursive: true });
    const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    git(main, "init", "-q");
    fs.writeFileSync(path.join(main, "f.txt"), "x\n");
    git(main, "add", "f.txt");
    git(main, "-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "-m", "init");
    git(main, "-c", "worktree.useRelativePaths=false", "worktree", "add", "-q", wt, "-b", "br");
    const entry = fs.readFileSync(path.join(wt, ".git"), "utf8").trim().replace(/^gitdir:\s*/, "");
    const fx = describeFixture(main, wt, entry);
    for (const site of Object.keys(SITES)) results[`${site}|real|none`] = await callSite(site, await loaders[site](), fx);
  } else if (scenario.startsWith("hostile-")) {
    const [, site, target, kind] = scenario.split("-");
    const fn = await loaders[site]();
    const fx = mkFixture();
    const out = {};
    plant(fx, target, kind, out);
    results.one = { ...(await callSite(site, fn, fx)), swapHits: out.swapHits ?? 0 };
  } else if (scenario === "codex-safe" || scenario.startsWith("codex-hostile-")) {
    const doc = await imp("pty/codex-doctrine.js");
    const header = "# loom-managed exclusions (injected per session; do not commit)\n";
    const stale = `${header}/AGENTS.md\n`;
    // A plain repo shape (a `.git` directory): all the codex helpers need is resolveGitDirsSync to succeed.
    async function codexRun(mode, kind) {
      const dir = path.join(root, `cx${seq++}`);
      const repo = path.join(dir, "repo");
      const gd = path.join(repo, ".git");
      const exclude = path.join(gd, "info", "exclude");
      fs.mkdirSync(path.dirname(exclude), { recursive: true });
      fs.writeFileSync(path.join(gd, "HEAD"), "ref: refs/heads/main\n");
      const decoy = path.join(dir, "other-file");
      fs.writeFileSync(decoy, "untouched\n");
      const body = mode === "prune" ? stale : "# user line\n";
      let swapState = null;
      if (kind === "ok" || kind === "swapbig" || kind === "swapfifo") fs.writeFileSync(exclude, body);
      else if (kind === "absent") { /* none */ }
      else if (kind === "big") fs.writeFileSync(exclude, body + "x".repeat(EXCLUDE_CAP));
      else if (kind === "fifo") mkfifo(exclude);
      else if (kind === "zero") fs.symlinkSync("/dev/zero", exclude);
      else if (kind === "link") fs.symlinkSync(decoy, exclude, "file");
      else if (kind === "hardlink") { fs.writeFileSync(exclude, body); fs.rmSync(decoy); fs.linkSync(exclude, decoy); }
      else throw new Error(`unknown kind ${kind}`);
      const snap = () => { const s = (() => { try { return topLstat(exclude); } catch { return null; } })(); return s && s.isFile() ? fs.readFileSync(exclude, "utf8") : null; };
      const before = snap();
      const o = {};
      if (mode === "append") {
        const t = await timed(() => doc.injectCodexDoctrine(repo, "worker"));
        Object.assign(o, { callMs: t.callMs, gapMs: t.gapMs });
        const after = snap();
        o.appended = after !== null && after !== before && after.includes("/AGENTS.md");
        o.entryCount = after ? after.split("\n").filter((l) => l === "/AGENTS.md").length : 0;
        o.warned = logs.some((l) => /not hiding the injected/.test(l));
        logs.length = 0;
      } else {
        const meta = new Map();
        const store = { getMeta: (k) => meta.get(k), setMeta: (k, v) => { meta.set(k, v); } };
        // The live-session callback runs just BEFORE the commit-time re-read (the second bounded read of the
        // exclude): a swap here is the only way to reach that read with a hostile file.
        let cbCalls = 0;
        const cb = (kind === "swapbig" || kind === "swapfifo")
          ? () => {
              cbCalls++;
              fs.rmSync(exclude, { force: true });
              if (kind === "swapfifo") mkfifo(exclude); else fs.writeFileSync(exclude, stale + "x".repeat(EXCLUDE_CAP));
              return false;
            }
          : undefined;
        const t = await timed(() => doc.pruneStaleCodexDoctrineExclude(gd, store, cb));
        Object.assign(o, { callMs: t.callMs, gapMs: t.gapMs, outcome: t.value, cbCalls });
        const after = snap();
        o.removedLine = after !== null && !after.includes("/AGENTS.md");
        o.warned = logs.some((l) => /leaving .* untouched/.test(l));
        o.tmpGone = !fs.existsSync(`${exclude}.loom-tmp`);
        swapState = (kind === "swapbig" || kind === "swapfifo");
        logs.length = 0;
      }
      const st = (() => { try { return topLstat(exclude); } catch { return null; } })();
      o.stillFifo = !!st && st.isFIFO();
      o.stillLink = !!st && st.isSymbolicLink();
      o.size = st && st.isFile() ? st.size : null;
      o.unchanged = swapState ? undefined : snap() === before; // never echo a (possibly 1 MiB) body back through the pipe
      o.decoyIsBody = before !== null && fs.readFileSync(decoy, "utf8") === before;
      o.decoyIntact = fs.readFileSync(decoy, "utf8") === "untouched\n";
      return o;
    }
    if (scenario === "codex-safe") {
      for (const kind of CODEX_SAFE_APPEND) results[`append|${kind}`] = await codexRun("append", kind);
      for (const kind of CODEX_SAFE_PRUNE) results[`prune|${kind}`] = await codexRun("prune", kind);
    } else {
      const [, , mode, kind] = scenario.split("-");
      results.one = await codexRun(mode, kind);
    }
  } else if (scenario === "winpipe") {
    const { readGitPointerFileSync, readGitPointerFile } = await imp("git/repo-lock.js");
    // A pipe server serves ONE client instance: the first open of the path succeeds, every later open sees a busy
    // pipe (EBUSY). So each probe gets its OWN fresh server, or the second probe measures the busy pipe instead.
    let pipeSeq = 0;
    const withPipe = async (fn) => {
      const pipePath = `\\\\.\\pipe\\loom-d7b1c969-${process.pid}-${pipeSeq++}`;
      const srv = net.createServer((s) => { s.on("error", () => {}); });
      await new Promise((res, rej) => { srv.once("error", rej); srv.listen(pipePath, res); });
      try { return await fn(pipePath); } finally { await new Promise((res) => srv.close(res)); }
    };
    const lst = await withPipe((p) => { try { const s = topLstat(p); return { isFile: s.isFile(), isFIFO: s.isFIFO(), isSymlink: s.isSymbolicLink() }; } catch (e) { return { threw: e.code }; } });
    const rawOpen = await withPipe((p) => { try { const fd = fs.openSync(p, "r"); const s = fs.fstatSync(fd); fs.closeSync(fd); return { opened: true, fstatIsFile: s.isFile() }; } catch (e) { return { opened: false, code: e.code }; } });
    const r = await withPipe((p) => readGitPointerFileSync(p));
    const ra = await withPipe((p) => readGitPointerFile(p));
    results.one = { lstatOfPipePath: lst, rawOpen, syncOk: r.ok, syncReason: r.ok ? null : r.reason, asyncOk: ra.ok, asyncReason: ra.ok ? null : ra.reason };
  } else if (scenario === "wof") {
    // A compressed, non-link file (the closest REAL non-name-surrogate file a plain host can create; see parent).
    const { readBoundedRegularFileSync, readBoundedRegularFile } = await imp("fs-bounded-read.js");
    const f = path.join(root, "compressed.txt");
    fs.writeFileSync(f, "gitdir: C:/x/y/.git/worktrees/z\n".repeat(400)); // 12800 B, compressible
    const c = spawnSync("compact", ["/c", "/exe:lzx", f], { encoding: "utf8" });
    const l = topLstat(f);
    const r = readBoundedRegularFileSync(f, 16384);
    const ra = await readBoundedRegularFile(f, 16384);
    results.one = { compactStatus: c.status, lstat: { isFile: l.isFile(), isSymlink: l.isSymbolicLink(), size: l.size }, syncOk: r.ok && r.bytes.length === 12800, asyncOk: ra.ok && ra.bytes.length === 12800 };
  } else {
    throw new Error(`unknown scenario ${scenario}`);
  }

  realLog(`RESULT ${JSON.stringify(results)}`);
  process.exit(0);
}

// ---------------------------------------------------------------------------------------------------------
// PARENT
// ---------------------------------------------------------------------------------------------------------
const { requireHermeticEnv } = await import("./_guard.mjs");
const { mkdtempManaged } = await import("./_tmp-fixture.mjs");
const TMP = mkdtempManaged("loom-ptr-");
process.env.LOOM_HOME = TMP;
requireHermeticEnv();

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
if (!POSIX) console.log("SKIP  FIFO / symlink / swap scenarios: need mkfifo + unprivileged symlinks (POSIX only — the OS property); everything else below still runs");

// The loop is held for the CALL's own duration, so this bounds how long the call held it. Pre-fix a FIFO never
// returns at all (the hard timeout is the real discriminator); this catches a call that returns but is slow.
const MAX_GAP_MS = 2000;
let n = 0;
function run(scenario) {
  const root = fs.mkdtempSync(path.join(TMP, `s${n++}-`));
  // LOOM_PTR_ULIMIT_KB (POSIX, RED runs only): cap each child's address space so the PRE-FIX unbounded read of a
  // `/dev/zero` link fails fast instead of eating host RAM until the timeout. Unset in a normal run.
  const ulimit = POSIX ? Number(process.env.LOOM_PTR_ULIMIT_KB) || 0 : 0;
  const argv = [HERE, "child", scenario, root];
  const [cmd, args] = ulimit ? ["sh", ["-c", `ulimit -v ${ulimit}; exec "$0" "$@"`, process.execPath, ...argv]] : [process.execPath, argv];
  // A hanging scenario is killed at the short bound; the batched children do real work and get a long one.
  const batched = scenario === "safe" || scenario === "realgit" || scenario === "codex-safe";
  const timeout = batched ? 240000 : (Number(process.env.LOOM_PTR_TIMEOUT_MS) || 30000);
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout });
  const returned = r.error === undefined && r.signal === null && r.status === 0;
  const m = /RESULT (.*)/.exec(r.stdout ?? "");
  if (!returned || !m) console.log(`  [${scenario}] did not complete: status=${r.status} signal=${r.signal} err=${r.error?.code ?? ""}\n${(r.stderr ?? "").slice(0, 400)}`);
  return { returned, res: m ? JSON.parse(m[1]) : {} };
}
const fast = (tag, o) => check(`${tag}: the call took ${o?.callMs}ms and held the main thread for at most ${o?.gapMs}ms (limit ${MAX_GAP_MS}ms)`, !!o && o.gapMs < MAX_GAP_MS && o.callMs < MAX_GAP_MS);

// What each site must answer for a REFUSED pointer, and for the controls.
function expectRefused(site, o, target, kind) {
  if (!o) return false;
  // A symlink at `.git` is refused by checkCommondirTrust's own earlier symlink check (it never reaches the
  // pointer read), so that one message does not carry the pointer-read refusal class.
  if (site === "E" && target === "gitfile" && (kind === "link" || kind === "zero")) return o.ok === false && o.kind === "redirect";
  if (site === "A" || site === "B") return o.isNull === true;
  if (site === "C") return o.isToplevel === true && o.isMain === false;
  if (site === "D") return o.status === "indeterminate" && o.detail === "unrecognized-git-content";
  if (site === "E") return o.ok === false && o.kind === "redirect" && o.namesRefusal === true;
  return o.isNull === true; // F
}
function expectControl(site, o) {
  if (!o) return false;
  if (site === "A" || site === "B") return o.commonIsMainGit === true;
  if (site === "C") return o.isMain === true;
  if (site === "D") return o.status === "intact";
  if (site === "E") return o.ok === true;
  return o.isEntry === true; // F
}

// ---- git sites: one batched child for everything that cannot block, plus the real-git control ----
const safe = run("safe");
check("the batched safe child completed", safe.returned);
const S = safe.res;
for (const [site, { name, targets }] of Object.entries(SITES)) {
  for (const target of targets) {
    const get = (k) => S[`${site}|${target}|${k}`];
    check(`${name} ${target} control (untouched): resolves/trusts as a real worktree would`, expectControl(site, get("none")));
    check(`${name} ${target} control (exactly ${CAP} B): still accepted`, expectControl(site, get("edge")));
    for (const kind of SAFE_REFUSED) {
      check(`${name} ${target} ${kind}: refused (${site === "A" || site === "B" ? "null, fail closed" : site === "C" ? "the toplevel itself" : site === "D" ? "indeterminate" : site === "E" ? "redirect naming the refusal class" : "no lease"})`, expectRefused(site, get(kind), target, kind));
      fast(`${name} ${target} ${kind}`, get(kind));
    }
    if (ABSENT_SITES.has(`${site}|${target}`)) {
      const o = get("absent");
      if (site === "A" || site === "B") check(`${name} commondir ABSENT: keeps the privateDir fallback (submodule / --separate-git-dir shape; decision 472f14d1)`, !!o && o.commonIsPrivate === true);
      if (site === "C") check(`${name} commondir ABSENT: falls back to the toplevel (unchanged)`, !!o && o.isToplevel === true);
      if (site === "D") check(`${name} .git ABSENT: still at-risk git_file_missing (unchanged)`, !!o && o.status === "at-risk" && o.reason === "git_file_missing");
      if (site === "E") check(`${name} commondir ABSENT: still refused (unchanged)`, !!o && o.ok === false && o.kind === "redirect");
    }
  }
}
{ const o = S["E|gitfile|hardlink"];
  check("checkCommondirTrust: a hardlinked `.git` is refused (nlink, taken from fstat on a no-follow handle) and the message says so", !!o && o.ok === false && o.kind === "redirect" && o.hardlinked === true); }

const real = run("realgit");
for (const [site, { name }] of Object.entries(SITES)) check(`REAL git worktree control — ${name}: the fake-fixture shape matches what git writes`, expectControl(site, real.res[`${site}|real|none`]));

// ---- scenarios that BLOCK pre-fix: one child each ----
for (const [site, { name, targets }] of Object.entries(SITES)) {
  for (const target of targets) {
    for (const kind of HANG_KINDS) {
      const { returned, res } = run(`hostile-${site}-${target}-${kind}`);
      const o = res.one;
      const tag = `${name} ${target} ${kind}`;
      check(`${tag}: the call RETURNS (pre-fix a FIFO never returns and the child is killed by the timeout)`, returned && !!o);
      if (!returned || !o) continue;
      if (kind === "swap") check(`${tag}: the lstat lie actually fired (else this run proved nothing)`, o.swapHits >= 1);
      check(`${tag}: refused with the right policy`, expectRefused(site, o, target, kind));
      fast(tag, o);
    }
  }
}

// ---- the codex shared info/exclude ----
const cx = run("codex-safe");
check("the batched codex child completed", cx.returned);
const C = cx.res;
check("codex exclude append control (ok): the entry is appended exactly once", C["append|ok"]?.appended === true && C["append|ok"]?.entryCount === 1);
check("codex exclude append control (absent): the entry is appended exactly once", C["append|absent"]?.appended === true && C["append|absent"]?.entryCount === 1);
check("codex exclude prune control: the stale /AGENTS.md line is removed", C["prune|ok"]?.outcome === "removed" && C["prune|ok"]?.removedLine === true);
check("codex exclude prune control (absent): no-file", C["prune|absent"]?.outcome === "no-file");
for (const kind of CODEX_SAFE_APPEND.filter((k) => !["ok", "absent"].includes(k))) {
  const o = C[`append|${kind}`];
  check(`codex exclude append ${kind}: nothing appended, warned, the file left exactly as planted`, !!o && o.appended === false && o.warned === true && o.unchanged === true);
  if (kind === "link") check("codex exclude append link: the link's target was not written", !!o && o.decoyIntact === true && o.stillLink === true);
  if (kind === "hardlink") check("codex exclude append hardlink: the other name of the file was not modified", !!o && o.decoyIsBody === true);
  fast(`codex exclude append ${kind}`, o);
}
for (const kind of ["big", ...(POSIX ? ["link"] : [])]) {
  const o = C[`prune|${kind}`];
  check(`codex exclude prune ${kind}: outcome "error", warned, nothing rewritten (refused at the FIRST read)`, !!o && o.outcome === "error" && o.warned === true && o.unchanged === true);
  fast(`codex exclude prune ${kind}`, o);
}
{ const o = C["prune|swapbig"];
  check("codex exclude prune swap-to-oversize at the commit-time re-read: the swap fired, the prune aborts as lost-update and does NOT rename over the file", !!o && o.cbCalls === 1 && o.outcome === "lost-update" && o.size > EXCLUDE_CAP && o.tmpGone === true);
  fast("codex exclude prune swapbig", o); }
for (const kind of CODEX_HANG) {
  for (const mode of ["append", "prune"]) {
    const { returned, res } = run(`codex-hostile-${mode}-${kind}`);
    const o = res.one;
    check(`codex exclude ${mode} ${kind}: the call RETURNS`, returned && !!o);
    if (returned && o) {
      if (mode === "append") check(`codex exclude append ${kind}: nothing appended, warned, left as planted`, o.appended === false && o.warned === true && (kind === "fifo" ? o.stillFifo === true : o.stillLink === true));
      else check(`codex exclude prune ${kind}: outcome "error", warned, nothing rewritten`, o.outcome === "error" && o.warned === true && (kind === "fifo" ? o.stillFifo === true : o.stillLink === true));
      fast(`codex exclude ${mode} ${kind}`, o);
    }
  }
}
if (POSIX) {
  // The commit-time re-read (the second bounded read): a FIFO swapped in from the live-session callback, after the
  // first read already passed. Pre-fix this is a plain readFileSync on the FIFO.
  const { returned, res } = run("codex-hostile-prune-swapfifo");
  const o = res.one;
  check("codex exclude prune swap-to-FIFO at the commit-time re-read: the call RETURNS (pre-fix a plain readFileSync blocks)", returned && !!o);
  if (returned && o) {
    check("codex exclude prune swap-to-FIFO: the swap fired, the prune aborts as lost-update, the FIFO is left alone and the tmp file is gone", o.cbCalls === 1 && o.outcome === "lost-update" && o.stillFifo === true && o.tmpGone === true);
    fast("codex exclude prune swapfifo", o);
  }
}

// ---- Windows-only legs ----
if (process.platform === "win32") {
  const { returned, res } = run("winpipe");
  const o = res.one ?? {};
  console.log(`  [info] node on a \\\\.\\pipe\\ path: lstat ${JSON.stringify(o.lstatOfPipePath)}, raw open ${JSON.stringify(o.rawOpen)}, bounded read sync=${o.syncReason} async=${o.asyncReason}`);
  check("win32: a named-pipe path is REFUSED by the pointer reader (sync) as not-regular — the open succeeds and fstat on the handle is what refuses it", returned && o.syncOk === false && o.syncReason === "not-regular" && o.rawOpen?.opened === true && o.rawOpen?.fstatIsFile === false);
  check("win32: a named-pipe path is REFUSED by the pointer reader (async), as a classified refusal and not 'absent'", returned && o.asyncOk === false && o.asyncReason !== "absent");
  const w = run("wof");
  const wo = w.res.one ?? {};
  check("win32: a compressed (non-link) file reports isFile and not a symlink, and the bounded reader reads it (sync)", w.returned && wo.lstat?.isFile === true && wo.lstat?.isSymlink === false && wo.syncOk === true);
  check("win32: the same compressed file reads through the async twin", w.returned && wo.asyncOk === true);
  console.log(`  [info] compact /exe:lzx exit=${wo.compactStatus}. NOTE: on this class of host this produced an NTFS-compressed file, NOT a WOF reparse point; a real WOF file or OneDrive placeholder could not be created here, so the 'non-name-surrogate reparse file stays readable' claim is only PARTLY covered (the code treats a reparse point as a link ONLY when libuv reports S_IFLNK, which it does for symlink and mount-point tags, never for cloud/WOF tags).`);
} else {
  console.log("SKIP  win32-only legs (named-pipe refusal, compressed-file read): they exercise Windows file types");
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
