// Card 84337c29, fix round 2 — the ONE post-condition on claudeCliProjectKeyVerified: a non-plain key is
// returned ONLY as the daemon's own `trustedMainRoot` string, and only when a single resolved root equals it.
// Everything else is the PLAIN spawn-cwd key. Covers: ancestor `.git` plant (A) and dangling junction (A2); a
// junction alias / case variant / 8.3 spelling of the main root (C/C2/C3: the daemon's own string comes back,
// never the worker's spelling); the equality check on its own (checkCommondirTrust not in play); a dir<->file
// `.git` swap between the shape observation and the resolve (deterministic, via the resolver seam); the
// named session->trustedMainRoot resolver; and PtyHost's createPty wiring of getTrustedMainRoot.
//
// Hermetic: temp CLAUDE_CONFIG_DIR + HOME/USERPROFILE + LOOM_HOME; never touches the real ~/.claude.json.
// Run after build: node test/claude-config-canonical-key-postcondition.mjs
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";

useOwnLoomHome("loom-ckp-");
const root = mkdtempManaged("loom-ckp-fx-");
const homeDir = path.join(root, "home");
fs.mkdirSync(homeDir, { recursive: true });
process.env.USERPROFILE = homeDir;
process.env.HOME = homeDir;
const configDir = path.join(root, "config");
fs.mkdirSync(configDir, { recursive: true });
process.env.CLAUDE_CONFIG_DIR = configDir;
process.env.LOOM_CLAUDE_BIN = process.execPath; // createPty's resolveExecutable only; never actually spawned here
const cfgJson = path.join(configDir, ".claude.json");

const { ensureTrusted, claudeCliProjectKey, claudeCliProjectKeyVerified, __setGitMainCheckoutRootResolverForTest } = await import("../dist/pty/claude-config.js");
const { resolveGitMainCheckoutRootSync } = await import("../dist/git/repo-lock.js");
const { registerCommondirTrustPinLookup, resolveTrustedToplevel } = await import("../dist/git/bounded.js");
const { literalRepoPathKey } = await import("../dist/git/repo-lock.js");
const { trustedMainRootForSession } = await import("../dist/projects/resolve-repo.js");
const { PtyHost } = await import("../dist/pty/host.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const k = (p) => path.resolve(p).replace(/\\/g, "/");
const readCfg = () => (fs.existsSync(cfgJson) ? JSON.parse(fs.readFileSync(cfgJson, "utf8")) : {});
const entryFor = (key) => readCfg().projects?.[key];
const declined = (key) => entryFor(key)?.hasClaudeMdExternalIncludesApproved === false && entryFor(key)?.hasClaudeMdExternalIncludesWarningShown === true;
const git = (cmd, cwd) => execSync(`git ${cmd}`, { cwd, stdio: "pipe" }).toString().trim();
const setGitFile = (wt, text) => { const f = path.join(wt, ".git"); fs.rmSync(f, { force: true, recursive: true }); fs.writeFileSync(f, text); };

const R = path.join(root, "legit-repo");
const O = path.join(root, "other-victim-repo");
for (const d of [R, O]) {
  fs.mkdirSync(d, { recursive: true });
  git(`init -q`, d); git(`config user.email t@loom`, d); git(`config user.name t`, d); git(`commit -q -m init --allow-empty`, d);
}
const rReal = fs.realpathSync.native(R);
const oKey = k(fs.realpathSync.native(O));
const rKey = k(rReal); // the canonical (realpath, forward-slash, no trailing separator) spelling the CLI reads for R
let n = 0;
const addWt = (parent = root) => { const name = `w${n++}`; const wt = path.join(parent, name); git(`worktree add -q -b ${name} "${wt}" HEAD`, R); return wt; };

try {
  // ---- (A) ancestor plant: the worktree's own `.git` deleted, an empty `.git` DIR planted in an ancestor.
  {
    const anc = path.join(root, "anc"); fs.mkdirSync(anc);
    const wt = addWt(anc);
    fs.rmSync(path.join(wt, ".git"), { force: true });
    fs.mkdirSync(path.join(anc, ".git"));
    check("(A) ancestor `.git` dir plant → PLAIN key, not the ancestor's", claudeCliProjectKeyVerified(wt, R) === k(wt));
    ensureTrusted(wt, R);
    check("(A) ensureTrusted writes NOTHING under the ancestor's key", entryFor(k(fs.realpathSync.native(anc))) === undefined);
    check("(A) ensureTrusted writes the decline under the plain key", declined(k(wt)));
  }
  // ---- (A2) dangling junction as `.git` (existsSync treats it as absent) + an ancestor `.git` dir.
  {
    const anc = path.join(root, "anc2"); fs.mkdirSync(anc);
    const wt = addWt(anc);
    fs.rmSync(path.join(wt, ".git"), { force: true });
    const gone = path.join(root, "gone"); fs.mkdirSync(gone);
    let linked = true;
    try { fs.symlinkSync(gone, path.join(wt, ".git"), "junction"); } catch { linked = false; }
    fs.rmSync(gone, { recursive: true });
    fs.mkdirSync(path.join(anc, ".git"));
    if (linked) check("(A2) dangling junction `.git` + ancestor `.git` dir → PLAIN key", claudeCliProjectKeyVerified(wt, R) === k(wt));
    else console.log("SKIP  (A2) the host refused to create a junction/symlink");
  }

  // ---- (C) junction alias of the main root in the pointer text: the DAEMON's string comes back, verbatim.
  {
    const wt = addWt(); const name = path.basename(wt);
    const J = path.join(root, "J-alias");
    let linked = true;
    try { fs.symlinkSync(R, J, "junction"); } catch { linked = false; }
    if (linked) {
      setGitFile(wt, `gitdir: ${path.join(J, ".git", "worktrees", name).replace(/\\/g, "/")}\n`);
      check("(C) junction-aliased pointer → exactly the daemon's trustedMainRoot string", claudeCliProjectKeyVerified(wt, R) === rKey);
    } else console.log("SKIP  (C) the host refused to create a junction/symlink");
  }
  // ---- (C2) case-variant spelling of the main root (case-insensitive hosts only).
  {
    const probe = path.join(root, "CaseProbe"); fs.mkdirSync(probe);
    const insensitive = fs.existsSync(path.join(root, "caseprobe"));
    if (insensitive) {
      const wt = addWt(); const name = path.basename(wt);
      const flipped = rReal.replace(/legit-repo$/, "LEGIT-REPO");
      setGitFile(wt, `gitdir: ${path.join(flipped, ".git", "worktrees", name).replace(/\\/g, "/")}\n`);
      check("(C2) case-variant pointer → exactly the daemon's trustedMainRoot string", claudeCliProjectKeyVerified(wt, R) === rKey);
    } else console.log("SKIP  (C2) case-sensitive filesystem");
  }
  // ---- (C3) 8.3 short name of the main root (Windows with short names enabled only).
  {
    let short = "";
    if (process.platform === "win32") { try { short = execSync(`cmd /c for %I in ("${rReal}") do @echo %~sI`, { stdio: "pipe" }).toString().trim(); } catch { short = ""; } }
    if (short && short.toLowerCase() !== rReal.toLowerCase()) {
      const wt = addWt(); const name = path.basename(wt);
      setGitFile(wt, `gitdir: ${path.join(short, ".git", "worktrees", name).replace(/\\/g, "/")}\n`);
      check("(C3) 8.3-short-name pointer → exactly the daemon's trustedMainRoot string", claudeCliProjectKeyVerified(wt, R) === rKey);
    } else console.log("SKIP  (C3) 8.3 short names unavailable on this host");
  }

  // ---- (N) a non-canonical STORED spelling of the trusted root (project create does not canonicalise repoPath):
  // the key must be the canonical form the CLI reads (claudeCliProjectKey of a legit worktree), derived from the
  // daemon's value only. Trailing separator, `\.` suffix, lowercase drive (win32), junction-bound.
  {
    const wt = addWt();
    const cliKey = claudeCliProjectKey(wt); // models what the CLI reads for this worktree
    check("(N) fixture: the CLI-read key for a legit worktree is R's canonical key", cliKey === rKey);
    check("(N) trailing-separator trusted root → the canonical key", claudeCliProjectKeyVerified(wt, R + path.sep) === cliKey);
    check("(N) `\\.`-suffixed trusted root → the canonical key", claudeCliProjectKeyVerified(wt, path.join(R, ".")) === cliKey && claudeCliProjectKeyVerified(wt, `${R}${path.sep}.`) === cliKey);
    if (process.platform === "win32") {
      const lower = R.replace(/^[A-Za-z]:/, (m) => m.toLowerCase());
      check("(N) lowercase-drive trusted root → the canonical key (on-disk case)", claudeCliProjectKeyVerified(wt, lower) === cliKey);
    } else console.log("SKIP  (N) lowercase-drive — win32 only");
    const Jx = path.join(root, "Jx-bound");
    let linked = true;
    try { fs.symlinkSync(R, Jx, "junction"); } catch { linked = false; }
    if (linked) check("(N) junction-bound trusted root → the canonical key (not the junction spelling)", claudeCliProjectKeyVerified(wt, Jx) === cliKey);
    else console.log("SKIP  (N) the host refused to create a junction/symlink");
    // the end-to-end effect: ensureTrusted with an aliased binding writes the decline where the CLI reads it.
    fs.rmSync(cfgJson, { force: true });
    ensureTrusted(wt, R + path.sep);
    check("(N) ensureTrusted with a trailing-separator binding → the decline lands under the CLI-read key", declined(cliKey));
  }
  // ---- (E) the equality check ON ITS OWN: a dir-shaped `.git` never reaches checkCommondirTrust, so only the
  // root==trusted comparison rejects a repo that is not the trusted one.
  {
    const sub = path.join(O, "pkg"); fs.mkdirSync(sub, { recursive: true });
    check("(E) cwd inside a DIFFERENT repo than trustedMainRoot (dir-shaped `.git`) → PLAIN key", claudeCliProjectKeyVerified(sub, R) === k(sub));
    check("(E) ...and the same cwd with ITS repo trusted → that repo's daemon string", claudeCliProjectKeyVerified(sub, O) === k(O));
    // checkCommondirTrust passes for a legit worktree; a stubbed resolver returning another root must STILL be refused.
    const wt = addWt();
    check("(E) control: legit worktree → main", claudeCliProjectKeyVerified(wt, R) === rKey);
    __setGitMainCheckoutRootResolverForTest(() => fs.realpathSync.native(O));
    try { check("(E) commondir check passes but the resolved root is another repo → PLAIN key", claudeCliProjectKeyVerified(wt, R) === k(wt)); }
    finally { __setGitMainCheckoutRootResolverForTest(undefined); }
  }
  // ---- unset trustedMainRoot is always the plain key, even for the main checkout's own subdir.
  {
    const sub = path.join(R, "pkg2"); fs.mkdirSync(sub, { recursive: true });
    check("(U) unset trustedMainRoot → plain key", claudeCliProjectKeyVerified(sub, undefined) === k(sub));
    check("(U) trusted main checkout subdir → main", claudeCliProjectKeyVerified(sub, R) === rKey);
  }

  // ---- (S) dir<->file `.git` swap between the shape observation and the resolve. The resolver seam runs AFTER
  // the shape lstat, so swapping inside it is exactly the TOCTOU window — deterministic, no racing process.
  {
    const X = path.join(root, "swapped"); fs.mkdirSync(X); fs.mkdirSync(path.join(X, ".git"));
    const fake = path.join(X, "fake-private"); fs.mkdirSync(fake);
    fs.writeFileSync(path.join(fake, "commondir"), `${path.join(O, ".git").replace(/\\/g, "/")}\n`);
    fs.writeFileSync(path.join(fake, "HEAD"), "ref: refs/heads/main\n");
    let swapped = 0;
    __setGitMainCheckoutRootResolverForTest((dir) => {
      swapped++;
      fs.rmSync(path.join(X, ".git"), { recursive: true, force: true });
      fs.writeFileSync(path.join(X, ".git"), `gitdir: ${fake.replace(/\\/g, "/")}\n`);
      return resolveGitMainCheckoutRootSync(dir);
    });
    try {
      const got = claudeCliProjectKeyVerified(X, R);
      check("(S) the swap really happened inside the window (fixture proof)", swapped >= 1 && fs.lstatSync(path.join(X, ".git")).isFile());
      check("(S) swap to a decoy-pointing `.git` file between observation and resolve → PLAIN key (never the decoy)", got === k(X) && got !== oKey);
    } finally { __setGitMainCheckoutRootResolverForTest(undefined); }
  }

  // ---- (W) source-text wiring check: index.ts boots the whole daemon, so it cannot be imported here; pin that
  // it hands PtyHost the named resolver (an `undefined`-returning stub there would silently fail every spawn closed).
  {
    const indexSrc = fs.readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
    check("(W) index.ts wires getTrustedMainRoot to trustedMainRootForSession(db, sessionId)",
      /getTrustedMainRoot:\s*\(sessionId: string\)\s*=>\s*trustedMainRootForSession\(db, sessionId\)/.test(indexSrc));
  }
  // ---- (T) trustedMainRootForSession: the named resolver index.ts wires into PtyHost.
  {
    const B = path.join(root, "second-repo"); fs.mkdirSync(B);
    git(`init -q`, B); git(`config user.email t@loom`, B); git(`config user.name t`, B); git(`commit -q -m init --allow-empty`, B);
    const S = path.join(root, "subdir-host"); fs.mkdirSync(path.join(S, "inner"), { recursive: true });
    git(`init -q`, S); git(`config user.email t@loom`, S); git(`config user.name t`, S); git(`commit -q -m init --allow-empty`, S);
    const innerDir = path.join(S, "inner");
    const pins = new Map();
    registerCommondirTrustPinLookup((p) => pins.get(literalRepoPathKey(p)) ?? null);
    try {
      const project = { id: "p1", repoPath: R, repos: [{ key: "b", path: B }, { key: "sub", path: innerDir }], config: {} };
      const sessions = { s1: { projectId: "p1" }, s2: { projectId: "p1", repoKey: "b" }, s3: { projectId: "p1", repoKey: "sub" }, s4: { projectId: "p1", repoKey: "gone" }, s5: { projectId: "nope" } };
      const db = { getSession: (id) => sessions[id], getProject: (id) => (id === "p1" ? project : undefined) };
      check("(T) primary repo (no repoKey) → the project's repoPath", trustedMainRootForSession(db, "s1") === R);
      check("(T) NON-primary repoKey → THAT repo's path, not the primary's", trustedMainRootForSession(db, "s2") === B);
      check("(T) subdir-bound repo with NO pin → the bound path itself (never a guessed toplevel)", trustedMainRootForSession(db, "s3") === innerDir);
      const top = resolveTrustedToplevel(innerDir);
      pins.set(literalRepoPathKey(innerDir), { toplevel: top.toplevel, pinnedAt: new Date().toISOString(), source: "bind", projectId: "p1", repoKey: "sub" });
      check("(T) subdir-bound repo WITH a live pin → the pinned toplevel (the dir that holds `.git`)", top.ok && trustedMainRootForSession(db, "s3") === top.toplevel && top.toplevel !== innerDir);
      check("(T) a removed repoKey → undefined (fail closed)", trustedMainRootForSession(db, "s4") === undefined);
      check("(T) unknown project → undefined", trustedMainRootForSession(db, "s5") === undefined);
      check("(T) unknown session → undefined", trustedMainRootForSession(db, "zzz") === undefined);
    } finally { registerCommondirTrustPinLookup(undefined); }
  }

  // ---- (H) PtyHost.createPty hands its getTrustedMainRoot(sessionId) to ensureTrusted: the decline lands at MAIN.
  {
    // An instance-level override (not a subclass): the real method runs, then the spawn is aborted.
    const makeProbe = (events, opts) => {
      const host = new PtyHost(events, opts);
      host.lastRoot = "unset";
      const real = PtyHost.prototype.ensureTrustedAndReportDegrade;
      host.ensureTrustedAndReportDegrade = function (cwd, sessionId, trustedMainRoot) {
        this.lastRoot = trustedMainRoot;
        real.call(this, cwd, sessionId, trustedMainRoot);
        throw new Error("STOP-BEFORE-SPAWN"); // never reach the real pty spawn
      };
      return host;
    };
    const events = { onEngineSessionId() {}, onBusy() {}, onContextStats() {}, onRateLimited() {}, onExit() {} };
    const run = (host, cwd) => { try { host.createPty({ sessionId: "sess-h", cwd }); } catch (e) { if (!/STOP-BEFORE-SPAWN/.test(String(e?.message))) throw e; } };
    const resetCfg = () => fs.rmSync(cfgJson, { force: true });

    resetCfg();
    const wtOk = addWt();
    const withRoot = makeProbe(events, { getTrustedMainRoot: (sid) => (sid === "sess-h" ? R : undefined) });
    run(withRoot, wtOk);
    check("(H) createPty passes the resolver's root through", withRoot.lastRoot === R);
    check("(H) createPty with a resolver → the decline lands under the MAIN checkout's key", declined(rKey));

    resetCfg();
    const wtNo = addWt();
    const noResolver = makeProbe(events);
    run(noResolver, wtNo);
    check("(H) no resolver → unset root, decline under the PLAIN key, main untouched", noResolver.lastRoot === undefined && declined(k(wtNo)) && entryFor(rKey) === undefined);

    resetCfg();
    const wtThrow = addWt();
    const throwing = makeProbe(events, { getTrustedMainRoot: () => { throw new Error("db gone"); } });
    run(throwing, wtThrow);
    check("(H) a throwing resolver fails CLOSED (plain key)", throwing.lastRoot === undefined && declined(k(wtThrow)) && entryFor(rKey) === undefined);
  }
} finally {
  __setGitMainCheckoutRootResolverForTest(undefined);
}
console.log(failures === 0 ? "\nALL PASSED" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
