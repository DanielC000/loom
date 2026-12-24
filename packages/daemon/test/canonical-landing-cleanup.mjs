import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// @decision cb762c4b — the one cleanup after a failed landing never deletes and never writes over a file: what
// it takes back is moved aside, a path that was not clean before is left, and everything left is named.
//
// Real git through mergeBranch (solo) and runBatchedMerge (batch), no claude/daemon. Held files, and so the
// half-written cases, only exist on Windows.
// Run: build the daemon, then node test/canonical-landing-cleanup.mjs
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";

useOwnLoomHome("clu-home-"); // temp SHORT LOOM_HOME, set BEFORE the dist imports below
const { g, put, read, lines, hook, junction, makeRepo, land, state, pool, trustedFor } = await import("./_canonical-landing-fixture.mjs");
const { canonicalGit } = await import("../dist/git/bounded.js");
const { activeMergeQuarantineFor } = await import("../dist/git/merge-quarantine.js");

let failures = 0;
const check = (label, cond, detail) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) { failures++; if (detail !== undefined) console.log(`      ${JSON.stringify(detail).slice(0, 900)}`); } };
const jobs = [];
const job = (name, fn) => jobs.push(async () => { try { await fn(name); } catch (e) { check(`${name} (ran)`, false, e.stack); } });
const windows = process.platform === "win32";

/** Every file the cleanups moved aside: `[{ folder, path, content }]`. */
function movedAside(main) {
  const holder = path.join(main, ".git", "loom-undone");
  let folders;
  try { folders = fs.readdirSync(holder); } catch { return []; }
  return folders.flatMap((folder) => {
    let list;
    try { list = fs.readFileSync(path.join(holder, folder, "list.txt"), "utf8").trim().split("\n"); } catch { return []; }
    return list.map((line) => { const [name, p] = line.split("\t"); return { folder, path: p, content: read(path.join(holder, folder), name) }; });
  });
}
const noMessage = (r) => !fs.existsSync(path.join(r.main, ".git", "SQUASH_MSG"));
const clean = (r) => state(r).staged === "" && state(r).status === "" && state(r).commits === 0;
/** A second attempt of the same batch is assembled in a fresh worktree. */
const freshBatch = (r) => { g(r.main, "worktree", "remove", "--force", path.join(r.dir, "wt")); g(r.main, "branch", "-qD", "loom/batch"); };

/** Another program holds `file` with the given sharing until the returned function is called. */
async function hold(file, share) {
  const lock = spawn("pwsh", ["-NoProfile", "-Command", `$h=[IO.File]::Open('${file.replace(/'/g, "''")}','Open','Read','${share}'); 'locked'; Start-Sleep 90`], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((resolve, reject) => { lock.stdout.once("data", resolve); lock.once("error", reject); lock.once("exit", () => reject(new Error("the lock holder exited"))); });
  return async () => { if (lock.exitCode !== null) return; const gone = new Promise((resolve) => lock.once("exit", resolve)); lock.kill(); await gone; };
}
/** A git stand-in that runs `before(args, cwd)` ahead of every call. */
const around = (before) => ({ gitFactory: (p, ms) => { const real = canonicalGit(p, ms); return { raw: async (args) => { await before(args, p); return real.raw(args); } }; } });

// ---- a commit that fails after the squash (solo; a batch has no commit of its own)
// The message on stderr matters for the cases run through a simple-git stand-in, which takes a quiet exit 1 for success.
const failing = (script) => (m) => hook(m, "pre-commit", `${script}\necho refused by the hook >&2\nexit 1`);
const WORK = { base: { "c.txt": "c\n" }, branch: (m) => { put(m, "local.env", "WORKER\n"); put(m, "a.txt", lines({ 2: "branch2" })); put(m, "c.txt", "c-branch\n"); } };
const asBefore = (r) => read(r.main, "a.txt") === lines() && read(r.main, "c.txt") === "c\n" && read(r.main, "local.env") === "<none>" && clean(r) && noMessage(r);

for (const [name, script, content] of [
  ["a hook that edits a landing path, does not add it, and fails", "echo formatted >> local.env", "WORKER\nformatted\n"],
  ["a hook that formats, adds and fails", "echo formatted >> local.env; git add local.env", "WORKER\nformatted\n"],
]) {
  job(name, async (label) => {
    const r = await land("solo", { ...WORK, owner: failing(script) });
    const moved = movedAside(r.main);
    check(`${label}: the checkout is as before`, !r.ok && asBefore(r), { why: r.why, s: state(r) });
    check(`${label}: the hook's version was moved aside, not lost, and the text says so`,
      moved.some((m) => m.path === "local.env" && m.content === content) && r.why.includes("loom-undone") && r.why.includes("a hook is the likely cause") && !r.why.includes("`git "), { moved, why: r.why });
    // A moved file that is not the landing's version may be the owner's, a hook's or both: flagged.
    check(`${label}: nothing is reported as left behind, and the moved file is flagged`,
      !r.why.includes("left by this landing") && r.result.residuePossible === true && /moved aside: `local\.env`/.test(r.result.movedAside ?? ""), { why: r.why, result: r.result });
    fs.rmSync(path.join(r.main, ".git", "hooks", "pre-commit"));
    const again = await land("solo", {}, r);
    check(`${label}: once the hook is gone it lands`, again.ok && state(again).status === "" && read(again.main, "local.env") === "WORKER\n", { why: again.why, s: state(again) });
  });
}
job("git add -N on another file, with a failing commit", async (label) => {
  const r = await land("solo", { ...WORK, owner: (m) => { put(m, "z.txt", "z\n"); g(m, "add", "-N", "z.txt"); failing("true")(m); } });
  check(`${label}: taken back, the entry kept`, !r.ok && g(r.main, "status", "--porcelain") === "A z.txt" && read(r.main, "z.txt") === "z\n" && read(r.main, "a.txt") === lines() && read(r.main, "local.env") === "<none>", { why: r.why, s: state(r) });
});
job("two failed landings in a row", async (label) => {
  const r = await land("solo", { ...WORK, owner: failing("echo one >> local.env") });
  hook(r.main, "pre-commit", "echo two >> local.env\nexit 1");
  const again = await land("solo", {}, r);
  const env = movedAside(again.main).filter((m) => m.path === "local.env");
  check(`${label}: each has its own folder, and both versions are kept`,
    new Set(env.map((m) => m.folder)).size === 2 && env.map((m) => m.content).sort().join("|") === "WORKER\none\n|WORKER\ntwo\n", { env });
});
job("the owner saves a file between the move and the restore", async (label) => {
  const deps = around((args, cwd) => { if (args[0] === "checkout-index") put(cwd, "a.txt", "SAVED SINCE\n"); });
  const r = await land("solo", { ...WORK, deps, owner: failing("true") });
  check(`${label}: the save stays and is named, the other paths are put back`,
    !r.ok && read(r.main, "a.txt") === "SAVED SINCE\n" && read(r.main, "c.txt") === "c\n" && /left by this landing or changed since[^;]*a\.txt/.test(r.why), { why: r.why, s: state(r) });
});
job("the owner saves a planned file while a slow hook runs, and the commit fails [solo]", async (label) => {
  const r = await land("solo", { ...WORK, owner: (m) => hook(m, "pre-commit", "echo OWNER SAVED > a.txt\nsleep 1\nexit 1") });
  check(`${label}: the save is kept aside, and the result raises the flag with its own sentence`,
    !r.ok && movedAside(r.main).some((m) => m.path === "a.txt" && m.content === "OWNER SAVED\n") && r.result.residuePossible === true
    && /may be the owner's was moved aside: `a\.txt`[^.]*loom-undone\/u-/.test(r.result.movedAside ?? ""), { why: r.why, result: r.result });
});
job("the owner saves a planned file while a slow hook runs, and the ref update fails [batch]", async (label) => {
  const r = await land("batch", { ...WORK, owner: (m) => hook(m, "reference-transaction", "[ \"$1\" = prepared ] && grep -q ' refs/heads/main$' && { echo OWNER SAVED > a.txt; sleep 1; exit 1; }\nexit 0") });
  check(`${label}: the save stays and is named, the flag is raised, nothing says untouched or asks for a rebase`,
    !r.ok && read(r.main, "a.txt") === "OWNER SAVED\n" && r.result.residuePossible === true && /left by this landing or changed since[^;]*a\.txt/.test(r.why) && !/untouched|rebase/i.test(r.why), { why: r.why, result: r.result });
});
job("a junction where the folder for moved files goes", async (label) => {
  const r = await land("solo", { ...WORK, owner: (m, outside) => { junction(path.join(m, ".git", "loom-undone"), outside); failing("true")(m); } });
  check(`${label}: nothing is moved, nothing is written through it, and the text says so`,
    !r.ok && fs.readdirSync(r.outside).length === 0 && read(r.main, "local.env") === "WORKER\n" && r.why.includes("nothing was taken back"), { why: r.why, s: state(r) });
});
job("more than 100 paths", async (label) => {
  const many = Array.from({ length: 130 }, (_, i) => String(i).padStart(3, "0"));
  const r = await land("solo", {
    base: Object.fromEntries(many.map((i) => [`m/${i}.txt`, `${i}\n`])),
    branch: (m) => { for (const i of many) { put(m, `m/${i}.txt`, `${i} branch\n`); put(m, `n/${i}.txt`, `${i} new\n`); } },
    owner: failing("true"),
  });
  check(`${label}: all of them go back`, !r.ok && clean(r) && read(r.main, "m/129.txt") === "129\n" && !fs.existsSync(path.join(r.main, "n")) && movedAside(r.main).length === 260, { why: r.why, s: state(r), moved: movedAside(r.main).length });
});
// The cleanup holds the repository's landing lock, so git must not be started once per file. Counted, not timed.
job("300 files: the number of git calls does not grow with the files", async (label) => {
  const callsFor = async (count) => {
    const names = Array.from({ length: count }, (_, i) => String(i).padStart(3, "0"));
    let calls = 0;
    const r = await land("solo", {
      base: Object.fromEntries(names.map((i) => [`m/${i}.txt`, `${i}\n`])),
      branch: (m) => { for (const i of names) put(m, `m/${i}.txt`, `${i} branch\n`); },
      owner: failing("true"),
      deps: around(() => { calls++; }),
    });
    return { calls, ok: !r.ok && clean(r) && movedAside(r.main).length === count, why: r.why };
  };
  const few = await callsFor(5), many = await callsFor(300);
  check(`${label}: (control) both were taken back`, few.ok && many.ok, { few, many });
  check(`${label}: 300 files cost at most 30 calls more than 5`, many.calls - few.calls <= 30, { few: few.calls, many: many.calls });
});
job("the owner saves a file after the grouped look and before its move", async (label) => {
  let committed = false, saved = false;
  const deps = { gitFactory: (p, ms) => { const real = canonicalGit(p, ms); return { raw: async (args) => {
    if (args[0] === "commit") committed = true;
    const out = await real.raw(args);
    if (committed && !saved && args.includes("hash-object")) { saved = true; put(p, "a.txt", "SAVED BETWEEN\n"); }
    return out;
  } }; } };
  const r = await land("solo", { ...WORK, deps, owner: failing("true") });
  check(`${label}: the save is kept aside and flagged`,
    saved && !r.ok && movedAside(r.main).some((m) => m.path === "a.txt" && m.content === "SAVED BETWEEN\n") && /moved aside: `a\.txt`/.test(r.result.movedAside ?? ""), { saved, why: r.why, result: r.result });
});
if (windows) {
  job("a file held without delete sharing while the cleanup runs", async (label) => {
    let release;
    const deps = around(async (args, cwd) => { if (args[0] === "commit") release = await hold(path.join(cwd, "a.txt"), "ReadWrite"); });
    let r;
    try { r = await land("solo", { ...WORK, deps, owner: failing("true") }); }
    finally { await release?.(); }
    check(`${label}: it is named, the other paths go back`,
      !r.ok && /could not be moved[^;]*a\.txt/.test(r.why) && read(r.main, "a.txt") === lines({ 2: "branch2" }) && read(r.main, "c.txt") === "c\n" && read(r.main, "local.env") === "<none>", { why: r.why, s: state(r) });
  });
}

// ---- what the owner had staged before (a batch lands beside it; a solo landing refuses at entry)
const entry = (m, p) => g(m, "ls-files", "-s", "--", p);
const stage = (p, text, seen) => (m) => { put(m, p, text); g(m, "add", p); seen.entry = entry(m, p); };
for (const mode of ["solo", "batch"]) {
  for (const [what, text] of [["the branch's own content", lines({ 2: "branch2" })], ["other content", "OWN\n"]]) {
    job(`a planned path staged by the owner with ${what} [${mode}]`, async (label) => {
      const seen = {};
      const r = await land(mode, { ...WORK, owner: stage("a.txt", text, seen) });
      check(`${label}: refused before anything is written, the path named, its index entry and file as they were`,
        !r.ok && r.why.includes("a.txt") && entry(r.main, "a.txt") === seen.entry && read(r.main, "a.txt") === text && read(r.main, "local.env") === "<none>" && state(r).commits === 0 && movedAside(r.main).length === 0, { why: r.why, s: state(r) });
    });
  }
}
if (windows) {
  job("an unrelated file staged by the owner, beside a half-written fast-forward [batch]", async (label) => {
    const seen = {};
    const c = { base: { "m.txt": "m\n", "z.txt": "z\n" }, branch: (m) => { put(m, "m.txt", "mm\n"); put(m, "z.txt", "zz\n"); }, owner: stage("b.txt", "STAGED\n", seen) };
    const repo = makeRepo(c);
    const release = await hold(path.join(repo.main, "z.txt"), "ReadWrite");
    let r;
    try { r = await land("batch", c, repo); }
    finally { await release(); }
    check(`${label}: the landing is taken back, the staged file and its index entry are untouched`,
      !r.ok && read(r.main, "m.txt") === "m\n" && entry(r.main, "b.txt") === seen.entry && read(r.main, "b.txt") === "STAGED\n" && state(r).staged === "b.txt" && !r.why.includes("b.txt"), { why: r.why, s: state(r) });
  });
}

// ---- a squash or fast-forward that stops half-way (git writes in path order, z.txt last)
const SHAPES = {
  "a file becomes a folder": { base: { thing: "t\n" }, branch: (m) => { g(m, "rm", "-q", "thing"); put(m, "thing/x.txt", "W\n"); }, before: (r) => read(r.main, "thing") === "t\n" },
  "a folder becomes a file": { base: { "thing/t.txt": "t\n" }, branch: (m) => { g(m, "rm", "-rq", "thing"); put(m, "thing", "W\n"); }, before: (r) => read(r.main, "thing/t.txt") === "t\n" },
  "a letter-case rename with an edit": { base: { "Readme.md": lines() }, branch: (m) => { g(m, "mv", "Readme.md", "README.md"); put(m, "README.md", lines({ 2: "B" })); }, before: (r) => read(r.main, "Readme.md") === lines() && fs.readdirSync(r.main).includes("Readme.md") },
  "an empty folder where a file is added": { base: {}, branch: (m) => put(m, "thing", "W\n"), owner: (m) => fs.mkdirSync(path.join(m, "thing")), before: (r) => read(r.main, "thing") === "<dir>" && fs.readdirSync(path.join(r.main, "thing")).length === 0 },
  "a post-checkout hook that fails": { base: { "c.txt": "c\n" }, branch: (m) => put(m, "c.txt", "W\n"), owner: (m) => hook(m, "post-checkout", "[ -f .git ] && exit 0\necho ran >> .git/post-checkout-ran; exit 1"), before: (r) => read(r.main, "c.txt") === "c\n" && read(r.main, ".git/post-checkout-ran") === "<none>" },
};
if (windows) {
  for (const [name, shape] of Object.entries(SHAPES)) for (const mode of ["solo", "batch"]) {
    job(`half-written, ${name} [${mode}]`, async (label) => {
      const c = { base: { "z.txt": "z\n", ...shape.base }, branch: (m) => { put(m, "z.txt", "zz\n"); shape.branch(m); }, owner: shape.owner };
      const repo = makeRepo(c);
      const release = await hold(path.join(repo.main, "z.txt"), "ReadWrite");
      let r;
      try { r = await land(mode, c, repo); }
      finally { await release(); }
      check(`${label}: refused, and everything is as before`, !r.ok && shape.before(r) && clean(r), { why: r.why, s: state(r), dir: fs.readdirSync(r.main) });
      if (mode === "batch") freshBatch(r);
      const again = await land(mode, {}, r);
      check(`${label}: once the file is free it lands`, again.ok && state(again).status === "", { why: again.why, s: state(again) });
    });
  }
  // A name that is not UTF-8 cannot be looked at, so it is left and the result must say residue is possible.
  // Solo only: Windows refuses such a batch before its gate, as its worktree already reads dirty.
  for (const mode of ["solo"]) {
    job(`half-written beside a name that is not UTF-8 [${mode}]`, async (label) => {
      const c = { base: { "z.txt": "z\n" }, branch: (m) => put(m, "z.txt", "Z\n") };
      const repo = makeRepo(c);
      const m = repo.main;
      g(m, "checkout", "-q", "loom/x");
      const blob = g(m, "hash-object", "-w", "a.txt");
      execFileSync("git", ["update-index", "-z", "--index-info"], { cwd: m, input: Buffer.concat([Buffer.from(`100644 ${blob}\tn`), Buffer.from([0xe9]), Buffer.from(".txt\0")]) });
      g(m, "commit", "-qm", "feat: odd");
      g(m, "checkout", "-qf", "main");
      g(m, "clean", "-fdq");
      const release = await hold(path.join(m, "z.txt"), "ReadWrite");
      let r;
      try { r = await land(mode, {}, repo); }
      finally { await release(); }
      check(`${label}: refused, said, and residue is flagged`, !r.ok && r.why.includes("not UTF-8") && r.result.residuePossible === true, { why: r.why, result: r.result });
    });
  }
} else console.log("SKIP  a half-written squash needs a held file, which this platform cannot produce");

// ---- the squash or fast-forward is killed by its time limit, and its processes are not confirmed dead
const UNCONFIRMED = "git merge (git child killed): Abort signal received (process tree not fully confirmed dead)";
for (const mode of ["solo", "batch"]) {
  job(`${mode}: killed by the time limit, unconfirmed`, async (label) => {
    const repo = makeRepo();
    const deps = { gitFactory: (p, ms) => { const real = canonicalGit(p, ms, undefined, undefined, undefined, trustedFor(p, repo.main)); return { raw: async (args) => {
      if (args[0] === "merge" && args.some((a) => a === "--ff-only")) throw new Error(UNCONFIRMED);
      return real.raw(args);
    } }; } };
    const r = await land(mode, { deps }, repo);
    const held = activeMergeQuarantineFor(repo.main);
    const names = (text) => ["local.env", "a.txt"].every((p) => (text ?? "").includes(`\`${p}\``));
    check(`${label}: (control) the repository is quarantined`, !r.ok && !!held, { why: r.why });
    check(`${label}: the quarantine keeps the paths the landing writes`, names(held?.reason), { reason: held?.reason });
    check(`${label}: and the refusal shows them`, names(r.why), { why: r.why });
  });
}

await pool(jobs, 3);

// ---- the temp folder. These set process.env, so they run alone, after everything else.
const tempKeys = ["TEMP", "TMP", "TMPDIR"];
async function withTemp(run) {
  const was = tempKeys.map((k) => process.env[k]), cwd = process.cwd();
  try { await run((value) => tempKeys.forEach((k) => { process.env[k] = value; })); }
  finally { tempKeys.forEach((k, i) => { if (was[i] === undefined) delete process.env[k]; else process.env[k] = was[i]; }); process.chdir(cwd); }
}
try {
  const repo = makeRepo();
  await withTemp(async (set) => {
    process.chdir(repo.dir);
    fs.mkdirSync("rel-temp");
    set("rel-temp");
    const r = await land("solo", {}, repo);
    check("a relative temp folder: the landing lands and nothing is made in the checkout", r.ok && !fs.existsSync(path.join(r.main, "rel-temp")) && state(r).status === "", { why: r.why, s: state(r) });
  });
} catch (e) { check("relative temp folder (ran)", false, e.stack); }
try {
  const repo = makeRepo(WORK);
  await withTemp(async (set) => {
    // Gone only once the commit is under way: the landing needs it before that.
    const deps = around((args) => { if (args[0] === "commit") set(path.join(repo.dir, "no-such-folder")); });
    const r = await land("solo", { ...WORK, deps, owner: failing("true") }, repo);
    check("no temp folder at cleanup time: nothing is moved, and the text says nothing was taken back",
      !r.ok && movedAside(r.main).length === 0 && read(r.main, "local.env") === "WORKER\n" && /nothing was taken back/.test(r.why) && r.result.residuePossible === true, { why: r.why, s: state(r), moved: movedAside(r.main) });
  });
} catch (e) { check("missing temp folder (ran)", false, e.stack); }
console.log(failures === 0 ? "ALL PASS" : `${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
