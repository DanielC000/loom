import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// @decision cb762c4b — a squash or fast-forward that fails half-way is undone only where the file was HEAD's
// before and is the landed content now: an owner's file is never taken for something Loom wrote.
//
// Real git through mergeBranch (solo) and runBatchedMerge (batch), no claude/daemon. The held files and the
// too long path only exist on Windows.
// Run: build the daemon, then node test/canonical-landing-half-written.mjs
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";

useOwnLoomHome("clh-home-"); // temp SHORT LOOM_HOME, set BEFORE the dist imports below
const { g, put, read, lines, makeRepo, land, state, pool } = await import("./_canonical-landing-fixture.mjs");

if (process.platform !== "win32") { console.log("SKIP  a held file and a too long path cannot be produced on this platform"); process.exit(0); }
let failures = 0;
const check = (label, cond, detail) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) { failures++; if (detail !== undefined) console.log(`      ${JSON.stringify(detail).slice(0, 700)}`); } };
const jobs = [];
const job = (name, fn) => jobs.push(async () => { try { await fn(name); } catch (e) { check(`${name} (ran)`, false, e.stack); } });

/** Another program holds `file` so that it can be read but not replaced, while `fn` runs. */
async function held(file, fn) {
  const lock = spawn("pwsh", ["-NoProfile", "-Command", `$h=[IO.File]::Open('${file.replace(/'/g, "''")}','Open','Read','ReadWrite'); 'locked'; Start-Sleep 90`], { stdio: ["ignore", "pipe", "inherit"] });
  try {
    await new Promise((resolve, reject) => { lock.stdout.once("data", resolve); lock.once("error", reject); lock.once("exit", () => reject(new Error("the lock holder exited"))); });
    return await fn();
  } finally {
    const gone = new Promise((resolve) => lock.once("exit", resolve));
    if (lock.exitCode === null) { lock.kill(); await gone; }
  }
}
// Git writes in path order: a.txt, k/new.txt, m.txt, z.txt. `gone.txt` is removed by the branch.
const PLAN = {
  base: { "m.txt": "m\n", "z.txt": "z\n", "gone.txt": "g\n" },
  branch: (m) => { put(m, "a.txt", "a-branch\n"); put(m, "k/new.txt", "new-branch\n"); put(m, "m.txt", "m-branch\n"); put(m, "z.txt", "z-branch\n"); g(m, "rm", "-q", "gone.txt"); },
  mainMoves: (m) => put(m, "b.txt", "main\n"),
};
const untouched = (r) => read(r.main, "a.txt") === lines() && read(r.main, "m.txt") === "m\n" && read(r.main, "z.txt") === "z\n"
  && read(r.main, "gone.txt") === "g\n" && !fs.existsSync(path.join(r.main, "k")) && state(r).staged === "" && state(r).status === "";

for (const mode of ["solo", "batch"]) {
  for (const [where, file] of [["first", "a.txt"], ["middle", "m.txt"], ["last", "z.txt"]]) {
    job(`the ${where} file is held [${mode}]`, async (label) => {
      const repo = makeRepo(PLAN);
      const r = await held(path.join(repo.main, file), () => land(mode, {}, repo));
      check(`${label}: refused, and the checkout is exactly as before`, !r.ok && untouched(r) && state(r).commits === 0, { why: r.why, s: state(r) });
      // A batch is always assembled in a fresh worktree.
      if (mode === "batch") { g(r.main, "worktree", "remove", "--force", path.join(r.dir, "wt")); g(r.main, "branch", "-qD", "loom/batch"); }
      const again = await land(mode, {}, r);
      check(`${label}: once the file is free it lands cleanly`, again.ok && state(again).status === "" && read(again.main, "z.txt") === "z-branch\n" && read(again.main, "k/new.txt") === "new-branch\n", { why: again.why, s: state(again) });
    });
  }
  job(`an owner's edit equal to the branch's, another file held [${mode}]`, async (label) => {
    const repo = makeRepo(PLAN);
    const r = await held(path.join(repo.main, "z.txt"), () => land(mode, { owner: (m) => put(m, "a.txt", "a-branch\n") }, repo));
    check(`${label}: the owner's edit stays`, !r.ok && read(r.main, "a.txt") === "a-branch\n" && read(r.main, "m.txt") === "m\n", { why: r.why, s: state(r) });
  });
  job(`an owner's untracked file equal to an added one, another file held [${mode}]`, async (label) => {
    const repo = makeRepo(PLAN);
    const r = await held(path.join(repo.main, "z.txt"), () => land(mode, { owner: (m) => put(m, "k/new.txt", "new-branch\n") }, repo));
    check(`${label}: the owner's file stays`, !r.ok && read(r.main, "k/new.txt") === "new-branch\n" && read(r.main, "a.txt") === lines(), { why: r.why, s: state(r) });
  });
  job(`a path too long [${mode}]`, async (label) => {
    const long = `${"d".repeat(120)}/${"e".repeat(120)}/f.txt`;
    const repo = makeRepo();
    g(repo.main, "checkout", "-q", "loom/x");
    const oid = g(repo.main, "hash-object", "-w", "a.txt");
    g(repo.main, "update-index", "--add", "--cacheinfo", `100644,${oid},${long}`);
    g(repo.main, "commit", "-qm", "feat: long");
    g(repo.main, "checkout", "-qf", "main");
    g(repo.main, "config", "core.longpaths", "false");
    const r = await land(mode, {}, repo);
    check(`${label}: refused, and the checkout is as before`,
      !r.ok && read(r.main, "a.txt") === lines() && read(r.main, "local.env") === "<none>" && state(r).status === "" && state(r).commits === 0, { why: r.why, s: state(r) });
  });
}
job("a file saved by the owner between the squash and the undo", async (label) => {
  const repo = makeRepo(PLAN);
  const deps = { gitFactory: (p, ms) => { const real = canonicalGit(p, ms); return { raw: async (args) => {
    try { return await real.raw(args); }
    catch (e) { if (args[0] === "merge") put(p, "a.txt", "SAVED SINCE\n"); throw e; }
  } }; } };
  const r = await held(path.join(repo.main, "z.txt"), () => land("solo", { deps }, repo));
  check(`${label}: the save stays and is named, the rest is put back`, !r.ok && read(r.main, "a.txt") === "SAVED SINCE\n" && read(r.main, "m.txt") === "m\n" && r.why.includes("a.txt"), { why: r.why, s: state(r) });
});
const { canonicalGit } = await import("../dist/git/bounded.js");

await pool(jobs, 3);
console.log(failures === 0 ? "ALL PASS" : `${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
