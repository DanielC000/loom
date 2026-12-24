import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// @decision cb762c4b — what git calls clean is clean to the cleanup, and "absent" is a state it knows: a
// failed landing leaves none of these staged, which would refuse every later one.
//
// Real git through mergeBranch (solo) and runBatchedMerge (batch), no claude/daemon. A solo landing fails at
// its commit (a hook); a batch at its fast-forward, stood in for by one that writes everything and stops.
// Run: build the daemon, then node test/canonical-landing-known-states.mjs
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";

useOwnLoomHome("clk-home-"); // temp SHORT LOOM_HOME, set BEFORE the dist imports below
const { g, put, read, lines, hook, makeRepo, land, state, pool, trustedFor } = await import("./_canonical-landing-fixture.mjs");
const { canonicalGit, registerCommondirTrustPinLookup, resolveTrustedToplevel } = await import("../dist/git/bounded.js");
const { literalRepoPathKey } = await import("../dist/git/repo-lock.js");

// A project bound to a subfolder lands only with the trust pin that registering the project records.
const pins = new Map();
registerCommondirTrustPinLookup((repoPath) => pins.get(literalRepoPathKey(repoPath)) ?? null);
const pin = (repoPath) => {
  const found = resolveTrustedToplevel(repoPath);
  if (!found.ok) throw new Error(found.reason);
  pins.set(literalRepoPathKey(repoPath), { toplevel: found.toplevel, pinnedAt: new Date().toISOString(), source: "bind", projectId: "p", repoKey: "primary" });
};

let failures = 0;
const check = (label, cond, detail) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) { failures++; if (detail !== undefined) console.log(`      ${JSON.stringify(detail).slice(0, 700)}`); } };
const jobs = [];
const job = (name, fn) => jobs.push(async () => { try { await fn(name); } catch (e) { check(`${name} (ran)`, false, e.stack); } });

/** Lands `c` so that it fails after git has written: `{ r, before }`, `before` being the owner's state just ahead. */
async function fail(mode, c, owner = () => {}) {
  const repo = makeRepo(c);
  let before;
  const stopping = { gitFactory: (p, ms) => { const real = canonicalGit(p, ms, undefined, undefined, undefined, trustedFor(p, repo.main)); return { raw: async (args) => {
    if (args[0] !== "merge" || !args.includes("--ff-only")) return real.raw(args);
    g(p, "read-tree", "-m", "-u", "HEAD", args.at(-1));
    throw new Error("the fast-forward stopped half-way");
  } }; } };
  const r = await land(mode, { ...c, deps: mode === "batch" ? stopping : undefined, owner: (m, o) => {
    owner(m, o);
    if (mode === "solo") hook(m, "pre-commit", "echo refused by the hook >&2; exit 1");
    before = { status: g(m, "status", "--porcelain"), staged: g(m, "diff", "--cached", "--name-only"), marks: g(m, "ls-files", "-v") };
  } }, repo);
  return { r, before };
}
/** Everything as the owner had it: index, what status says and the marks. */
const asBefore = ({ r, before }) => !r.ok && state(r).commits === 0 && state(r).staged === before.staged && state(r).status === before.status && g(r.main, "ls-files", "-v") === before.marks;
const both = (name, fn) => { for (const mode of ["solo", "batch"]) job(`${name} [${mode}]`, (label) => fn(mode, label)); };

// ---- 1: line endings and filters. git calls these clean, so the cleanup must.
const rewrite = (m) => { g(m, "rm", "--cached", "-rq", "."); g(m, "reset", "-q", "--hard"); };
const ENDINGS = {
  "a CRLF file in the repository, core.autocrlf=true": ["one\r\ntwo\r\n", "one\r\nTWO\r\n"],
  "mixed line endings": ["one\r\ntwo\nthree\r\n", "one\r\nTWO\nthree\r\n"],
  "an LF file checked out CRLF": ["one\ntwo\n", "one\nTWO\n"],
};
for (const [name, [was, now]] of Object.entries(ENDINGS)) {
  both(name, async (mode, label) => {
    const out = await fail(mode, { base: { "e.txt": was }, branch: (m) => put(m, "e.txt", now) }, (m) => { g(m, "config", "core.autocrlf", "true"); rewrite(m); });
    check(`${label}: taken back, nothing left staged`, asBefore(out) && read(out.r.main, "e.txt").replace(/\r/g, "") === was.replace(/\r/g, ""), { why: out.r.why, s: state(out.r), e: read(out.r.main, "e.txt") });
  });
}
both("a clean filter set up after the file was committed", async (mode, label) => {
  const out = await fail(mode, { base: { "f.txt": "SECRET\n", ".gitattributes": "f.txt filter=strip\n" }, branch: (m) => put(m, "f.txt", "SECRET two\n") },
    (m) => g(m, "config", "filter.strip.clean", "sed s/SECRET/x/"));
  check(`${label}: taken back, nothing left staged`, asBefore(out) && read(out.r.main, "f.txt") === "SECRET\n", { why: out.r.why, s: state(out.r), f: read(out.r.main, "f.txt") });
});

// ---- 2: a sparse checkout, the landing changes an excluded file
both("an excluded file of a sparse checkout", async (mode, label) => {
  const out = await fail(mode, { base: { "out/x.txt": "x\n" }, branch: (m) => { put(m, "out/x.txt", "X\n"); put(m, "a.txt", lines({ 2: "branch2" })); } },
    (m) => g(m, "sparse-checkout", "set", "--no-cone", "/*", "!/out/"));
  check(`${label}: (control) it is excluded`, /^S out\/x\.txt$/m.test(out.before.marks) && !out.before.status, out.before);
  check(`${label}: taken back, the file stays absent and marked`, asBefore(out) && read(out.r.main, "out/x.txt") === "<none>", { why: out.r.why, s: state(out.r), marks: g(out.r.main, "ls-files", "-v") });
});

// ---- 3: the owner deleted a planned tracked file and staged nothing
for (const [name, branch] of [["changes it", (m) => put(m, "b.txt", "branch\n")], ["deletes it", (m) => g(m, "rm", "-q", "b.txt")]]) {
  both(`a file the owner deleted, the branch ${name}`, async (mode, label) => {
    const out = await fail(mode, { branch: (m) => { branch(m); put(m, "a.txt", lines({ 2: "branch2" })); } }, (m) => fs.rmSync(path.join(m, "b.txt")));
    check(`${label}: taken back, the file stays deleted`, asBefore(out) && read(out.r.main, "b.txt") === "<none>", { why: out.r.why, s: state(out.r) });
  });
}

// ---- 4: names git would quote
const NAMES = ["ä.txt", "sp ace.txt", ...(process.platform === "win32" ? [] : ['qu"ote.txt'])];
for (const name of NAMES) {
  job(`${name}: the owner's staged file beside a half-written fast-forward`, async (label) => {
    const out = await fail("batch", { base: { [name]: "base\n" }, branch: (m) => put(m, "a.txt", lines({ 2: "branch2" })) }, (m) => { put(m, name, "OWNER\n"); g(m, "add", "--", name); });
    check(`${label}: the landing's file is taken back and theirs stays staged`, asBefore(out) && read(out.r.main, "a.txt") === lines() && read(out.r.main, name) === "OWNER\n", { why: out.r.why, s: state(out.r) });
  });
  job(`${name}: the owner's staged change to a file the batch writes`, async (label) => {
    const r = await land("batch", { base: { [name]: "base\n" }, branch: (m) => put(m, name, "branch\n"), owner: (m) => { put(m, name, "branch\n"); g(m, "add", "--", name); } });
    check(`${label}: refused before anything is written, as staged`, !r.ok && state(r).commits === 0 && /STAGED, uncommitted changes/.test(r.why), { why: r.why, s: state(r) });
  });
}

job("an unedited assume-unchanged CRLF file", async (label) => {
  const r = await land("solo", { base: { "w.txt": "one\r\ntwo\r\n" }, branch: (m) => put(m, "w.txt", "one\r\nTWO\r\n"), owner: (m) => { g(m, "config", "core.autocrlf", "true"); g(m, "update-index", "--assume-unchanged", "w.txt"); } });
  check(`${label}: is no private edit`, r.ok && state(r).commits === 1, { why: r.why });
});

// ---- the refusal after a daemon died during a landing: it never repeats git's advice, which destroys or lands
const advises = (why) => /commit your changes|stash them|move or remove|commit or discard|commit\/discard/i.test(why);
const two = { branch: (m) => { put(m, "a.txt", "W\n"); put(m, "new.txt", "W\n"); } };
both("files a dead squash had written", async (mode, label) => {
  const r = await land(mode, { ...two, owner: (m) => { put(m, "a.txt", "W\n"); put(m, "new.txt", "W\n"); } });
  check(`${label}: refused, asks the owner, no step named`, !r.ok && !advises(r.why) && /interrupted landing/.test(r.why) && /ask the owner/i.test(r.why), { why: r.why });
});
job("what a dead squash had staged, met by a batch", async (label) => {
  const r = await land("batch", { ...two, owner: (m) => { put(m, "a.txt", "W\n"); put(m, "new.txt", "W\n"); g(m, "add", "a.txt", "new.txt"); } });
  check(`${label}: says it may be an interrupted landing's, never that the owner staged it`,
    !r.ok && /STAGED, uncommitted/.test(r.why) && /interrupted landing/.test(r.why) && !/the owner has a change staged/.test(r.why) && /ask the owner/i.test(r.why), { why: r.why });
});

// ---- an operation the owner opens while the cleanup is moving files
job("a merge opened in the middle of the cleanup", async (label) => {
  const repo = makeRepo();
  let opened = false, committed = false;
  const deps = { gitFactory: (p, ms) => { const real = canonicalGit(p, ms, undefined, undefined, undefined, trustedFor(p, repo.main)); return { raw: async (args) => {
    if (args[0] === "commit") committed = true;
    // The call that finds the folder to move files into: before the index is put back.
    if (committed && !opened && args.includes("--git-common-dir")) { opened = true; put(repo.main, ".git/MERGE_HEAD", `${g(repo.main, "rev-parse", "loom/x")}\n`); }
    return real.raw(args);
  } }; } };
  const r = await land("solo", { deps, owner: (m) => hook(m, "pre-commit", "echo refused by the hook >&2; exit 1") }, repo);
  check(`${label}: the index is left as it is, and the text says why`,
    opened && !r.ok && /merge in progress/.test(r.why) && g(r.main, "diff", "--cached", "--name-only") !== "" && fs.existsSync(path.join(r.main, ".git", "MERGE_HEAD")), { why: r.why, s: state(r) });
});

// ---- a hook that refuses the ref update: the only failing hook that stops a batch's fast-forward
both("a reference-transaction hook refuses main", async (mode, label) => {
  const out = await (async () => {
    const r = await land(mode, { owner: (m) => hook(m, "reference-transaction", "[ \"$1\" = prepared ] && grep -q ' refs/heads/main$' && exit 1\nexit 0") });
    return r;
  })();
  check(`${label}: nothing lands and the checkout is as before`, !out.ok && state(out).commits === 0 && state(out).staged === "" && state(out).status === "", { why: out.why, s: state(out) });
});

// ---- a project bound to a subfolder of its repository
both("a project bound to a subfolder", async (mode, label) => {
  const c = { base: { "sub/s.txt": "s\n" }, branch: (m) => { put(m, "a.txt", lines({ 2: "branch2" })); put(m, "sub/s.txt", "S\n"); } };
  const bound = () => { const repo = makeRepo(c); const main = path.join(repo.main, "sub"); pin(main); return { ...repo, main }; };
  const ok = await land(mode, c, bound());
  check(`${label}: lands`, ok.ok && state(ok).commits === 1 && state(ok).status === "", { why: ok.why, s: state(ok) });
  const refusing = await land(mode, { ...c, owner: (m) => hook(path.dirname(m), "reference-transaction", "[ \"$1\" = prepared ] && grep -q ' refs/heads/main$' && exit 1\nexit 0") }, bound());
  check(`${label}: a failed one is taken back`, !refusing.ok && state(refusing).staged === "" && state(refusing).status === "", { why: refusing.why, s: state(refusing) });
});

// ---- merge.renormalize, with main moved so that the landing really merges. A batch cannot land under such a
// filter: the files its own worktree has just written look changed to git, and it refuses before the gate.
both("merge.renormalize with a filter in info/attributes", async (mode, label) => {
  // Files written and re-indexed an hour ago, so that setting the filter up does not itself make them look changed.
  const age = (dir) => { const then = new Date(Date.now() - 3600e3); for (const f of ["a.txt", "b.txt"]) fs.utimesSync(path.join(dir, f), then, then); g(dir, "update-index", "-q", "--refresh"); };
  const r = await land(mode, { mainMoves: (m) => put(m, "a.txt", lines({ 9: "main9" })), owner: (m) => {
    age(m);
    if (mode === "batch") age(path.join(path.dirname(m), "wt"));
    g(m, "config", "merge.renormalize", "true"); g(m, "config", "filter.up.clean", "sed s/line5/EVIL/");
    fs.writeFileSync(path.join(m, ".git", "info", "attributes"), "a.txt filter=up\n");
  } });
  const landed = r.ok && g(r.main, "show", "main:a.txt") === lines({ 2: "branch2", 9: "main9" }).trim();
  check(mode === "solo" ? `${label}: lands, and what lands was not rewritten by the filter` : `${label}: refused before anything reaches main`,
    mode === "solo" ? landed : !r.ok && state(r).commits === 0 && /uncommitted changes before the gate/.test(r.why), { why: r.why, s: state(r) });
  // The refusal says what was found, not that somebody tampered: here it is the filter.
  if (mode === "batch") check(`${label}: says a file differs from what was committed, and that a filter can do that`, /differs from what was committed/.test(r.why) && /filter/.test(r.why) && !/tampered/.test(r.why), { why: r.why });
});

// ---- the admission preflights see a name git would quote
job("the admission preflights and a name with a space", async (label) => {
  const { detectCanonicalDirtyOverlap, detectCanonicalUntrackedOverlap } = await import("../dist/git/worktrees.js");
  const changed = makeRepo({ base: { "sp ace.txt": "base\n" }, branch: (m) => put(m, "sp ace.txt", "branch\n") });
  put(changed.main, "sp ace.txt", "OWNER\n");
  const dirty = await detectCanonicalDirtyOverlap(changed.main, "loom/x");
  check(`${label}: an unstaged edit is named`, dirty.overlap === true && dirty.paths?.join() === "sp ace.txt", dirty);
  const added = makeRepo({ branch: (m) => put(m, "ne w.txt", "branch\n") });
  put(added.main, "ne w.txt", "OWNER\n");
  const untracked = await detectCanonicalUntrackedOverlap(added.main, "loom/x");
  check(`${label}: an untracked file is named`, untracked.overlap === true && untracked.paths?.join() === "ne w.txt", untracked);
});

// ---- a CRLF file and a fast-forward or squash that really stops half-way, on a file another program holds
if (process.platform === "win32") {
  for (const mode of ["solo", "batch"]) {
    job(`a CRLF file, core.autocrlf=true, and a held file [${mode}]`, async (label) => {
      const repo = makeRepo({ base: { "w.txt": "one\r\ntwo\r\n", "z.txt": "z\n" }, branch: (m) => { put(m, "w.txt", "one\r\nTWO\r\n"); put(m, "z.txt", "Z\n"); } });
      g(repo.main, "config", "core.autocrlf", "true");
      const held = path.join(repo.main, "z.txt").replace(/'/g, "''");
      const lock = spawn("pwsh", ["-NoProfile", "-Command", `$h=[IO.File]::Open('${held}','Open','Read','ReadWrite'); 'locked'; Start-Sleep 90`], { stdio: ["ignore", "pipe", "inherit"] });
      let r;
      try {
        await new Promise((resolve, reject) => { lock.stdout.once("data", resolve); lock.once("error", reject); lock.once("exit", () => reject(new Error("the lock holder exited"))); });
        r = await land(mode, {}, repo);
      } finally {
        if (lock.exitCode === null) { const gone = new Promise((resolve) => lock.once("exit", resolve)); lock.kill(); await gone; }
      }
      check(`${label}: refused, and everything is as before`,
        !r.ok && state(r).commits === 0 && state(r).staged === "" && state(r).status === "" && read(r.main, "w.txt").replace(/\r/g, "") === "one\ntwo\n", { why: r.why, s: state(r) });
    });
  }
} else console.log("SKIP  a held file cannot be produced on this platform");

// ---- a file's own bytes are hashed in pieces: a large planned file must not stop the daemon's event loop
job("hashing a large file", async (label) => {
  const { bytesId } = await import("../dist/git/own-version.js");
  const repo = makeRepo();
  const file = path.join(repo.main, "big.bin");
  fs.writeFileSync(file, Buffer.alloc(24 * 1024 * 1024, 7));
  let turns = 0, running = true;
  const turn = () => { turns++; if (running) setImmediate(turn); };
  setImmediate(turn);
  // Counted from here: other jobs keep the loop turning, but none can while a synchronous read runs.
  const before = turns;
  const answer = bytesId(file, g(repo.main, "rev-parse", "HEAD"));
  const id = await answer;
  running = false;
  check(`${label}: the event loop turned while it ran`, turns - before >= 10, { turns: turns - before });
  check(`${label}: the answer is git's own`, id === g(repo.main, "hash-object", "--no-filters", "big.bin"), { id });
});
if (process.platform !== "win32") {
  // core.fileMode=false: git ignores the executable bit there, so the cleanup does too.
  job("core.fileMode=false and a file committed executable", async (label) => {
    const repo = makeRepo({ base: { "run.sh": "echo 1\n" }, branch: (m) => put(m, "run.sh", "echo 2\n") });
    g(repo.main, "update-index", "--chmod=+x", "run.sh");
    g(repo.main, "commit", "-qm", "chore: executable");
    g(repo.main, "config", "core.fileMode", "false");
    hook(repo.main, "pre-commit", "exit 1");
    const r = await land("solo", {}, repo);
    check(`${label}: a failed landing is taken back and nothing stays staged`, !r.ok && state(r).staged === "" && state(r).status === "" && !r.result.residuePossible, { why: r.why, s: state(r) });
  });
} else console.log("SKIP  core.fileMode=false needs a file system with an executable bit");

await pool(jobs);
console.log(failures === 0 ? "ALL PASS" : `${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
