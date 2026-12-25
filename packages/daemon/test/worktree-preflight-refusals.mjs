// Card 6e50f704 — what the worktree preflight refuses, and what it must not: names that are not UTF-8, entries of
// no known kind, unclear reads, a failed listing, letter case, and the kickoff of a blocked reuse.
import "./_guard.mjs";
import fs from "node:fs";
import path from "node:path";
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";

useOwnLoomHome("lm-pfr-");
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();
const f = await import("./_forward-fixture.mjs");
const { check, git, put, read, commit, head, setup, reuse, advanceMain } = f;
const s0 = await import("./_submodule-fixture.mjs");
const { withSubmodules, sourceRepo, slash, ALLOW, bumpOnMain, stopped } = s0;
const { findInTheWay, describeForwardBlock } = await import("../dist/git/forward-preflight.js");
const { dirtyWorktreeAdvice } = await import("../dist/git/worktrees.js");
const { canonicalGit } = await import("../dist/git/bounded.js");
const { composeWorkerStartupPrompt } = await import("../dist/sessions/worker-prompt.js");

const ODD = "caf\uFFFD.txt";
const wt = mkdtempManaged("lm-pfrw-");
put(wt, "d/plain.txt", "x\n");
const scan = (p, { oldMode = "000000", newMode = "100644", status = [], skip = [] } = {}) => findInTheWay({
  worktreePath: wt, changes: [{ path: p, oldMode, newMode }], status, ignored: [],
  hidden: { assumeUnchanged: [], skipWorktree: new Set(skip) }, refuseModified: true, loomOwned: () => false,
});
const kinds = (found) => found.map((x) => x.kind).join();
async function stubbed(object, name, fake, run) {
  const real = object[name];
  object[name] = (...a) => fake(real, ...a);
  try { return await run(); }
  finally { object[name] = real; }
}
const entry = (name) => ({ name, isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false });

// ── a name that is not UTF-8 ────────────────────────────────────────────────────────────────────────
{
  const tracked = { oldMode: "100644" };
  check("(tracked, unreported) passes: changed", (await scan(`d/${ODD}`, tracked)).length === 0);
  check("(tracked, unreported) passes: removed", (await scan(`d/${ODD}`, { ...tracked, newMode: "000000" })).length === 0);
  check("(tracked, reported) blocks", kinds(await scan(`d/${ODD}`, { ...tracked, status: [{ status: " M", path: `d/${ODD}`, untracked: false }] })) === "odd-name");
  check("(tracked, hidden) blocks", kinds(await scan(`d/${ODD}`, { ...tracked, skip: [`d/${ODD}`] })) === "odd-name");
  check("(added, no odd name in the folder) passes", (await scan(`d/${ODD}`)).length === 0);
  check("(added, at the root) passes", (await scan(ODD)).length === 0);
  check("(added, no such folder) passes", (await scan(`nowhere/${ODD}`)).length === 0);
  check("(added below an odd folder that is not there) passes", (await scan("d/o\uFFFD/x.txt")).length === 0);
  const withOdd = await stubbed(fs.promises, "readdir", async () => [entry("plain.txt"), entry("o\uFFFDd")], () => scan(`d/${ODD}`));
  check(`(added, an odd name in the folder) blocks: ${kinds(withOdd)}`, kinds(withOdd) === "odd-name");
  const denied = await stubbed(fs.promises, "readdir", async () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); }, () => scan(`d/${ODD}`));
  check(`(added, unreadable folder) blocks: ${kinds(denied)}`, kinds(denied) === "unreadable");
  const { why, remedy } = describeForwardBlock({ cause: "in-the-way", paths: [`d/${ODD}`], kinds: ["odd-name"] });
  check(`(odd name) a text of its own: ${remedy}`, /odd-name/.test(why) && /cannot be shown exactly/.test(remedy) && /report|worker_report/.test(remedy) && !/MOVE each one/.test(remedy));
}

// ── neither a file, a folder nor a link ─────────────────────────────────────────────────────────────
{
  const special = { isFile: () => false, isDirectory: () => false, isSymbolicLink: () => false };
  const found = await stubbed(fs, "lstatSync", (real, p, ...rest) => (String(p).endsWith("pipe") ? special : real(p, ...rest)), () => scan("d/pipe"));
  check(`(special file) unreadable: ${kinds(found)}`, kinds(found) === "unreadable");
}

// ── letter case: a folder where the index holds a file, under another spelling ──────────────────────
if (process.platform === "win32" || process.platform === "darwin") {
  put(wt, "Dir/x.txt", "x\n");
  const found = await findInTheWay({
    worktreePath: wt, changes: [{ path: "Dir", oldMode: "100644", newMode: "000000" }, { path: "dir/x.txt", oldMode: "000000", newMode: "100644" }],
    status: [], ignored: [], hidden: { assumeUnchanged: [], skipWorktree: new Set() }, refuseModified: false, loomOwned: () => false,
  });
  const inner = found.find((x) => x.path === "dir/x.txt");
  check(`(letter case) below it is "untracked", not "ignored": ${inner?.kind}`, inner?.kind === "untracked");
} else console.log("SKIP  (letter case) this file system tells names apart");

// ── the forward with a failed "ignored" listing ─────────────────────────────────────────────────────
{
  const s = await setup();
  advanceMain(s);
  const before = head(s.wt);
  let failed = 0;
  const gitFactory = (p, ms) => {
    const real = canonicalGit(p, ms, undefined, undefined, undefined, s.repo);
    return { raw: (a) => (a.join(" ").startsWith("ls-files --others --ignored ") && ++failed ? Promise.reject(new Error("simulated listing timeout")) : real.raw(a)) };
  };
  const r = await f.mergeMainIntoWorktree(s.repo, s.wt, { gitFactory }, undefined, s.branch);
  check(`(forward, listing fails) refused, nothing written: ${r.reason}`, failed === 1 && r.ok === false && head(s.wt) === before && /simulated listing timeout/.test(r.reason));
}

// ── the skip-worktree paths are asked about without blocking the daemon ─────────────────────────────
const many = await setup({ ahead: false, seed: (repo) => {
  for (let i = 0; i < 600; i++) put(repo, `out/f${i}.txt`, "x\n");
  git(repo, "add out"); git(repo, "commit -qm out");
} });
git(many.wt, "sparse-checkout set --no-cone /* !/out/");
advanceMain(many);
{
  let calls = 0; let ran = false; let ranBy = -1;
  await stubbed(fs.promises, "lstat", (real, p, ...rest) => {
    if (!/[\\/]out[\\/]f\d+\.txt$/.test(String(p))) return real(p, ...rest);
    if (++calls === 1) setImmediate(() => { ran = true; });
    if (ran && ranBy < 0) ranBy = calls;
    return Promise.reject(Object.assign(new Error("absent"), { code: "ENOENT" }));
  }, () => reuse(many));
  // Twice each: a re-cut asks everything again right before its write.
  check(`(600 skip-worktree paths) asked asynchronously (${calls}), other work runs before the end (at ${ranBy})`, calls === 1200 && ranBy > 0 && ranBy < 600);
}
// An unclear answer counts as "there".
{
  const s = await setup({ ahead: false, seed: (repo) => commit(repo, "out/x.txt", "x\n") });
  git(s.wt, "sparse-checkout set --no-cone /* !/out/");
  advanceMain(s);
  const before = head(s.wt);
  const r = await stubbed(fs.promises, "lstat", (real, p, ...rest) => (/out[\\/]x\.txt$/.test(String(p))
    ? Promise.reject(Object.assign(new Error("denied"), { code: "EPERM" })) : real(p, ...rest)), () => reuse(s));
  check("(unclear lstat) not re-cut", head(s.wt) === before && r.cutBaseAdvanced === false && /skip-worktree/.test(r.staleBase?.notForwarded?.why ?? ""));
}

// ── left behind, and the RECORDED commit holds submodules (the checkout does not yet) ───────────────
{
  const inner = sourceRepo();
  const s = await withSubmodules();
  git(s.sources.sm, `${ALLOW} submodule add -q "${slash(inner)}" in`); git(s.sources.sm, "commit -qm in");
  bumpOnMain(s);
  git(s.wt, "merge -q --no-edit main"); git(s.sm, "fetch -q");
  const advice = await dirtyWorktreeAdvice(s.wt, s.repo);
  check(`(recorded commit holds submodules) stop, no command: ${(advice ?? "").slice(0, 200)}`, stopped(advice) && /records submodules of its own/.test(advice));
}

// ── the kickoff of a blocked reuse ──────────────────────────────────────────────────────────────────
{
  const prompt = composeWorkerStartupPrompt(undefined, "task", "w", undefined, { statusSummary: "a.txt", fileCount: 1, truncated: false },
    undefined, undefined, undefined, undefined, undefined, undefined, { why: "WHY", remedy: "REMEDY" });
  check("(kickoff, blocked) the other changes stay as they are", /Leave every other change listed here as it is until that is settled/.test(prompt));
}
process.exitCode = f.failureCount() ? 1 : 0;
f.finish();
