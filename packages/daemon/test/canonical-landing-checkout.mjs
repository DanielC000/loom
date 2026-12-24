import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// @decision cb762c4b — the merge a landing makes is made beside the owner's checkout: a refused landing leaves
// every file there as it was, the ones `status` cannot see included.
//
// Real git through mergeBranch (solo), no claude/daemon.
// Run: build the daemon, then node test/canonical-landing-checkout.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";

useOwnLoomHome("clc-home-"); // temp SHORT LOOM_HOME, set BEFORE the dist imports below
const { g, put, read, lines, config, hook, makeRepo, land, state, pool, trustedFor } = await import("./_canonical-landing-fixture.mjs");
const { canonicalGit, killableCanonicalRaw } = await import("../dist/git/bounded.js");
const { mergeInThrowawayTree } = await import("../dist/git/landing-tree.js");

let failures = 0;
const check = (label, cond, detail) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) { failures++; if (detail !== undefined) console.log(`      ${JSON.stringify(detail).slice(0, 600)}`); } };
const jobs = [];
const job = (name, fn) => jobs.push(async () => { try { await fn(name); } catch (e) { check(`${name} (ran)`, false, e.stack); } });

const apart = { base: { "m.txt": "m\n" }, mainMoves: (m) => put(m, "a.txt", lines({ 9: "main9" })) };
/** An edit `git status` cannot show, in a file the landing never touches. */
const hidden = (m) => { g(m, "update-index", "--assume-unchanged", "b.txt"); put(m, "b.txt", "HIDDEN\n"); };
const hiddenKept = (r) => read(r.main, "b.txt") === "HIDDEN\n";
const noLeftovers = (r) => ["SQUASH_MSG", "MERGE_MSG", "MERGE_HEAD", "index.lock"].every((f) => !fs.existsSync(path.join(r.main, ".git", f)));

job("landing refused over a dirty file the landing writes, main having moved", async (label) => {
  const r = await land("solo", { ...apart, owner: (m) => { hidden(m); put(m, "a.txt", "DIRTY\n"); } });
  check(`${label}: nothing changes, the hidden edit is kept`,
    !r.ok && state(r).commits === 0 && state(r).staged === "" && read(r.main, "a.txt") === "DIRTY\n" && hiddenKept(r) && noLeftovers(r), { why: r.why, s: state(r), b: read(r.main, "b.txt") });
});
job("a folder the owner put in place of a tracked file, landing refused over a dirty file", async (label) => {
  const r = await land("solo", { ...apart, owner: (m) => { fs.rmSync(path.join(m, "m.txt")); put(m, "m.txt/own", "OWN\n"); put(m, "a.txt", "DIRTY\n"); } });
  check(`${label}: the folder and its content are kept`, !r.ok && read(r.main, "m.txt/own") === "OWN\n", { why: r.why, own: read(r.main, "m.txt/own") });
});
if (process.platform === "win32") {
  job("landing refused because another program holds a file it writes", async (label) => {
    const repo = makeRepo({ base: { "m.txt": "m\n" }, branch: (m) => put(m, "m.txt", "branch\n"), mainMoves: apart.mainMoves });
    const held = path.join(repo.main, "m.txt").replace(/'/g, "''");
    const lock = spawn("pwsh", ["-NoProfile", "-Command", `$h=[IO.File]::Open('${held}','Open','Read','None'); 'locked'; Start-Sleep 60`], { stdio: ["ignore", "pipe", "inherit"] });
    let r;
    try {
      await new Promise((resolve, reject) => { lock.stdout.once("data", resolve); lock.once("error", reject); lock.once("exit", () => reject(new Error("the lock holder exited"))); });
      r = await land("solo", { owner: hidden }, repo);
    } finally {
      const gone = new Promise((resolve) => lock.once("exit", resolve));
      lock.kill();
      await gone;
    }
    check(`${label}: nothing changes, the hidden edit is kept`,
      !r.ok && state(r).commits === 0 && state(r).staged === "" && state(r).status === "" && hiddenKept(r), { why: r.why, s: state(r) });
  });
} else console.log("SKIP  a held file cannot be produced on this platform");
job("git add -N somewhere else", async (label) => {
  const r = await land("solo", { ...apart, owner: (m) => { put(m, "z.txt", "z\n"); g(m, "add", "-N", "z.txt"); } });
  check(`${label}: lands, and the entry is kept`, r.ok && state(r).commits === 1 && g(r.main, "status", "--porcelain") === "A z.txt" && read(r.main, "z.txt") === "z\n", { why: r.why, s: state(r) });
});
job("git add -N beside a refused landing", async (label) => {
  const r = await land("solo", { ...apart, owner: (m) => { put(m, "z.txt", "z\n"); g(m, "add", "-N", "z.txt"); put(m, "a.txt", "DIRTY\n"); } });
  check(`${label}: refused cleanly, no word of a failed cleanup`, !r.ok && state(r).staged === "" && !/reset --merge/.test(r.why), { why: r.why });
});
job("the final commit", async (label) => {
  const r = await land("solo", apart);
  const parent = g(r.main, "rev-parse", "HEAD^");
  check(`${label}: one parent, the HEAD the preview was made on, verified as Loom's own, no leftover message`,
    r.ok && parent === r.base && r.result.landedVerify === "verified" && noLeftovers(r) && read(r.main, "a.txt") === lines({ 2: "branch2", 9: "main9" }), { why: r.why, result: r.result });
});
job("HEAD moves after the preview", async (label) => {
  const deps = { gitFactory: (p, ms) => { const real = canonicalGit(p, ms); return { raw: async (args) => {
    const out = await real.raw(args);
    if (args[0] === "commit-tree") { put(p, "late.txt", "late\n"); g(p, "add", "late.txt"); g(p, "commit", "-qm", "chore: late"); }
    return out;
  } }; } };
  const r = await land("solo", { ...apart, deps });
  check(`${label}: refused as a moved base, nothing written`, !r.ok && r.result.gateBaseInvalidated === true && state(r).staged === "" && state(r).status === "" && read(r.main, "local.env") === "<none>", { why: r.why, s: state(r) });
});
job("merge.verifySignatures", async (label) => {
  const r = await land("solo", { ...apart, owner: config("merge.verifySignatures", "true") });
  check(`${label}: stays a refusal, and says which setting`, !r.ok && r.why.includes("merge.verifySignatures") && state(r).commits === 0 && state(r).status === "", { why: r.why });
});

// ---- a git without a merge preview (older than 2.38): the merge is made in a throwaway worktree
const oldGit = (version, seen, main) => ({ gitFactory: (p, ms, config) => { const real = canonicalGit(p, ms, undefined, undefined, undefined, trustedFor(p, main)); return { raw: async (args) => {
  if (args[0] === "version") return `git version ${version}`;
  if (args[0] === "merge") seen.push(args.join(" "));
  // A call that carries extra config (hooks off) is run with it, as the daemon's own run would be.
  return config ? killableCanonicalRaw(p, args, ms, "test", undefined, undefined, undefined, main, config) : real.raw(args);
} }; } });
job("git 2.30, a failing post-checkout hook of the owner's", async (label) => {
  const repo = makeRepo(apart);
  const log = path.join(repo.outside, "pc.log").replace(/\\/g, "/");
  const r = await land("solo", { deps: oldGit("2.30.2", [], repo.main), owner: (m) => hook(m, "post-checkout", `echo ran >> '${log}'; exit 1`) }, repo);
  check(`${label}: does not run in the throwaway worktree, and the landing works`, r.ok && !fs.existsSync(log), { why: r.why });
});
for (const [version, strategy] of [["2.34.1", "ort"], ["2.30.2", "recursive"]]) {
  job(`git ${version}`, async (label) => {
    const seen = [];
    const repo = makeRepo(apart);
    const ok = await land("solo", { deps: oldGit(version, seen, repo.main), owner: hidden }, repo);
    check(`${label}: lands the reviewed content, the throwaway worktree is gone`,
      ok.ok && state(ok).commits === 1 && state(ok).status === "" && hiddenKept(ok) && g(ok.main, "worktree", "list").split("\n").length === 1
        && read(ok.main, "a.txt") === lines({ 2: "branch2", 9: "main9" }), { why: ok.why, s: state(ok), seen });
    check(`${label}: the only merge needing both sides ran there, with ${strategy}; the checkout only fast-forwarded`,
      seen.length === 2 && seen.every((a) => a.includes(`-s ${strategy}`)) && seen[0].includes("--squash") && !seen[0].includes("--ff-only") && seen[1].includes("--ff-only"), seen);
    const clashing = makeRepo({ base: apart.base, mainMoves: (m) => put(m, "a.txt", lines({ 2: "main2" })) });
    const clash = await land("solo", { deps: oldGit(version, [], clashing.main), owner: hidden }, clashing);
    check(`${label}: a conflict is found there and the checkout is untouched`,
      !clash.ok && clash.conflict && state(clash).commits === 0 && state(clash).status === "" && hiddenKept(clash) && g(clash.main, "worktree", "list").split("\n").length === 1, { why: clash.why });
  });
}
job("a commit hook refuses after the checkout moved", async (label) => {
  const r = await land("solo", { ...apart, owner: (m) => { hidden(m); hook(m, "pre-commit", "exit 1"); } });
  check(`${label}: taken back out, hidden edit and no leftover message`, !r.ok && state(r).staged === "" && state(r).status === "" && hiddenKept(r) && noLeftovers(r), { why: r.why });
});

// The throwaway worktree of an older git: the owner's hooks stay off in it, and one a killed daemon left is cleared.
const throwaway = async (repo, deps = {}) => mergeInThrowawayTree({ repoPath: repo.main, timeoutMs: 60_000, ...deps }, repo.base, g(repo.main, "rev-parse", "loom/x"), "ort");
const worktrees = (repo) => g(repo.main, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice(9));
/** A child that runs the real throwaway merge and dies right after `worktree add`: its `finally` never runs. */
function leaveThrowaway(repo) {
  const script = `
    const [dist, repo, head, tip] = process.argv.slice(1);
    const { mergeInThrowawayTree } = await import(dist + "landing-tree.js");
    const { canonicalGit } = await import(dist + "bounded.js");
    const gitFactory = (p, ms) => { const real = canonicalGit(p, ms, undefined, undefined, undefined, repo); return { raw: async (args) => {
      const out = await real.raw(args);
      if (args[0] === "worktree" && args[1] === "add") process.exit(0);
      return out;
    } }; };
    await mergeInThrowawayTree({ repoPath: repo, timeoutMs: 60000, gitFactory }, head, tip, "ort");
    process.exit(1);`;
  const before = worktrees(repo);
  const dist = new URL("../dist/git/", import.meta.url).href;
  execFileSync(process.execPath, ["--input-type=module", "-e", script, dist, repo.main, repo.base, g(repo.main, "rev-parse", "loom/x")], { stdio: "pipe" });
  const [left, ...more] = worktrees(repo).filter((w) => !before.includes(w));
  if (!left || more.length) throw new Error(`the child left ${1 + more.length} worktree(s), ${left}`);
  return path.resolve(left);
}
job("the owner's hooks in the throwaway worktree", async (label) => {
  const repo = makeRepo(apart);
  const log = path.join(repo.outside, "hooks.log");
  for (const name of ["post-checkout", "post-merge"]) hook(repo.main, name, `echo "${name} $(pwd)" >> '${log.replace(/\\/g, "/")}'`);
  g(repo.main, "checkout", "-q", "main");
  const controlRan = fs.existsSync(log);
  fs.rmSync(log, { force: true });
  const merged = await throwaway(repo);
  check(`${label}: (control) the hook does run for the owner`, controlRan);
  check(`${label}: none runs there`, !merged.conflict && !!merged.tree && !fs.existsSync(log), { ran: fs.existsSync(log) && fs.readFileSync(log, "utf8") });
});
job("a throwaway worktree a killed daemon left", async (label) => {
  const repo = makeRepo(apart);
  const left = leaveThrowaway(repo);
  check(`${label}: (control) it is there`, fs.existsSync(left) && worktrees(repo).length === 2, worktrees(repo));
  await throwaway(repo);
  check(`${label}: the next one clears it, folder and registration`, !fs.existsSync(path.dirname(left)) && worktrees(repo).length === 1, worktrees(repo));
});
job("throwaway worktrees that are not provably a dead daemon's", async (label) => {
  const repo = makeRepo(apart);
  const marker = (wt) => path.join(path.dirname(wt), "loom-landing.json");
  const rewrite = (wt, edit) => fs.writeFileSync(marker(wt), JSON.stringify({ ...JSON.parse(fs.readFileSync(marker(wt), "utf8")), ...edit }));
  const alive = leaveThrowaway(repo);
  rewrite(alive, { pid: process.pid });
  const elsewhere = leaveThrowaway(repo);
  rewrite(elsewhere, { common: repo.outside });
  const unmarked = leaveThrowaway(repo);
  fs.rmSync(marker(unmarked));
  const added = leaveThrowaway(repo);
  put(path.dirname(added), "note.txt", "mine\n");
  const owners = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "loom-landing-")), "wt");
  g(repo.main, "worktree", "add", "-q", "--detach", owners, repo.base);
  await throwaway(repo);
  for (const [what, wt] of [["a running process", alive], ["another repository", elsewhere], ["no marker", unmarked], ["a file added beside it", added], ["the owner's own", owners]]) {
    check(`${label}: kept (${what})`, fs.existsSync(path.join(wt, "a.txt")) && worktrees(repo).some((w) => path.resolve(w) === path.resolve(wt)), worktrees(repo));
  }
  for (const wt of [alive, elsewhere, unmarked, added, owners]) fs.rmSync(path.dirname(wt), { recursive: true, force: true });
});

await pool(jobs);
console.log(failures === 0 ? "ALL PASS" : `${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
