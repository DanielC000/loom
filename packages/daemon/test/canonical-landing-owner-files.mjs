import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// @decision cb762c4b — a landing never overwrites or deletes content in the canonical checkout that no commit
// holds, never writes through a link there, and takes no union rule from a file no commit holds.
//
// Real git through mergeBranch (solo) and runBatchedMerge (batch), no claude/daemon.
// Run: build the daemon, then node test/canonical-landing-owner-files.mjs
import fs from "node:fs";
import path from "node:path";
import { mkdtempManaged, useOwnLoomHome } from "./_tmp-fixture.mjs";

useOwnLoomHome("clo-home-"); // temp SHORT LOOM_HOME, set BEFORE the dist imports below
const { g, put, read, lines, ignore, junction, makeRepo, land, state, pool, trustedFor } = await import("./_canonical-landing-fixture.mjs");

let failures = 0;
const check = (label, cond, detail) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) { failures++; if (detail !== undefined) console.log(`      ${JSON.stringify(detail).slice(0, 600)}`); } };
const jobs = [];
/** `kept` = [dir key, relative path, the owner's text] that must survive; `named` = what the refusal must name. */
const refused = (name, c, kept, named) => {
  for (const mode of ["solo", "batch"]) jobs.push(async () => {
    try {
      const r = await land(mode, c);
      const s = state(r);
      const now = read(r[kept[0]], kept[1]);
      // A batch says why on the candidate it dropped, a solo landing on the landing.
      const why = r.result.dropped?.[0]?.reason ?? r.why;
      check(`${name} [${mode}]: refused, the owner's content is kept and named`,
        !r.ok && s.commits === 0 && s.staged === "" && now === kept[2] && why.includes(named), { why, now, s });
    } catch (e) { check(`${name} [${mode}] (ran)`, false, e.stack); }
  });
};

// ---- files in the way
const envOwner = (m) => { ignore(m, "local.env"); put(m, "local.env", "OWNER\n"); };
refused("control: an untracked file at an added path", { owner: (m) => put(m, "local.env", "OWNER\n") }, ["main", "local.env", "OWNER\n"], "local.env");
refused("an ignored file at an added path", { owner: envOwner }, ["main", "local.env", "OWNER\n"], "local.env");
const otherCase = { owner: (m) => { ignore(m, "LOCAL.ENV"); put(m, "LOCAL.ENV", "OWNER\n"); } };
// Whether another letter case is another file is the file system's to say, so ask it where the repositories are.
const probe = mkdtempManaged("clo-case-");
fs.writeFileSync(path.join(probe, "a"), "");
if (fs.existsSync(path.join(probe, "A"))) refused("an ignored file differing only in letter case", otherCase, ["main", "LOCAL.ENV", "OWNER\n"], "local.env");
else for (const mode of ["solo", "batch"]) jobs.push(async () => {
  try {
    const r = await land(mode, otherCase);
    const now = { theirs: read(r.main, "LOCAL.ENV"), landed: read(r.main, "local.env") };
    check(`an ignored file differing only in letter case [${mode}]: another file here, so it lands and the owner's keeps its bytes`,
      r.ok && now.theirs === "OWNER\n" && now.landed === "WORKER\n", { why: r.why, now });
  } catch (e) { check(`an ignored file differing only in letter case [${mode}] (ran)`, false, e.stack); }
});
refused("an ignored file, and a title that is refused", { title: "feat: a &amp; b", owner: envOwner }, ["main", "local.env", "OWNER\n"], "");
refused("an ignored folder where the branch adds a file",
  { branch: (m) => put(m, "thing", "WORKER\n"), owner: (m) => { ignore(m, "thing/"); put(m, "thing/own", "OWNER\n"); } },
  ["main", "thing/own", "OWNER\n"], "thing");
refused("an ignored file where the branch adds a folder",
  { branch: (m) => put(m, "thing/x.txt", "WORKER\n"), owner: (m) => { ignore(m, "thing"); put(m, "thing", "OWNER\n"); } },
  ["main", "thing", "OWNER\n"], "thing");
refused("an ignored file inside a folder the branch turns into a file",
  { base: { "thing/t.txt": "t\n" }, branch: (m) => { g(m, "rm", "-rq", "thing"); put(m, "thing", "WORKER\n"); }, owner: (m) => { ignore(m, "thing/own"); put(m, "thing/own", "OWNER\n"); } },
  ["main", "thing/own", "OWNER\n"], "thing");
refused("an ignored nested repository",
  { branch: (m) => put(m, "vendor/x.txt", "WORKER\n"), owner: (m) => { ignore(m, "vendor"); fs.mkdirSync(path.join(m, "vendor")); g(path.join(m, "vendor"), "init", "-q"); put(m, "vendor/x.txt", "OWNER\n"); } },
  ["main", "vendor/x.txt", "OWNER\n"], "vendor");
// ---- links: what is behind them is outside the repository
refused("an ignored junction at a parent of an added path",
  { branch: (m) => put(m, "vendor/x.txt", "WORKER\n"), owner: (m, o) => { ignore(m, "vendor"); put(o, "x.txt", "OWNER\n"); junction(path.join(m, "vendor"), o); } },
  ["outside", "x.txt", "OWNER\n"], "vendor");
refused("an ignored junction two folders up",
  { branch: (m) => put(m, "p/q/x.txt", "WORKER\n"), owner: (m, o) => { ignore(m, "p"); put(o, "q/x.txt", "OWNER\n"); junction(path.join(m, "p"), o); } },
  ["outside", "q/x.txt", "OWNER\n"], "p");
refused("an ignored junction where the branch adds a file",
  { branch: (m) => put(m, "thing", "WORKER\n"), owner: (m, o) => { ignore(m, "thing"); put(o, "own", "OWNER\n"); junction(path.join(m, "thing"), o); } },
  ["outside", "own", "OWNER\n"], "thing");

// ---- merge=union from a source no commit holds, on a path both sides changed
const both = { mainMoves: (m) => put(m, "a.txt", lines({ 2: "main2" })) };
const UNION = "a.txt merge=union\n";
refused("merge=union in info/attributes",
  { ...both, owner: (m) => fs.writeFileSync(path.join(m, ".git", "info", "attributes"), UNION) }, ["main", "a.txt", lines({ 2: "main2" })], "a.txt");
refused("merge=union in the global attributes file",
  { ...both, owner: (m) => { const f = path.join(m, ".git", "my-attrs"); fs.writeFileSync(f, UNION); g(m, "config", "core.attributesFile", f); } },
  ["main", "a.txt", lines({ 2: "main2" })], "a.txt");
// The rule names the path main RENAMED the file to: the two previews follow the rename, a list of sources would not.
refused("merge=union on a file main has renamed",
  { mainMoves: (m) => { fs.mkdirSync(path.join(m, "moved")); g(m, "mv", "a.txt", "moved/a.txt"); put(m, "moved/a.txt", lines({ 2: "main2" })); }, owner: (m) => fs.writeFileSync(path.join(m, ".git", "info", "attributes"), "moved/a.txt merge=union\n") },
  ["main", "moved/a.txt", lines({ 2: "main2" })], "moved/a.txt");
// ---- submodules: git moves one forward from either side by itself; that is no merge rule
const { uncommittedMergeRule } = await import("../dist/git/landing-merge-rules.js");
/** A repository with an initialised submodule `sub` whose commits are `first` -> `second` -> `third`. */
function withSubmodule(branchAt, mainAt, dir = "sub") {
  const sub = makeRepo().main;
  const commits = ["first", "second", "third"].map((name) => { put(sub, `${name}.txt`, name); g(sub, "add", "-A"); g(sub, "commit", "-qm", `chore: ${name}`); return g(sub, "rev-parse", "HEAD"); });
  const at = (m, i) => { g(path.join(m, dir), "checkout", "-q", commits[i]); g(m, "add", dir); };
  const repo = makeRepo();
  const m = repo.main;
  g(m, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, dir);
  at(m, 0); g(m, "commit", "-qam", "chore: add sub");
  g(m, "checkout", "-qB", "loom/x"); at(m, branchAt); put(m, "local.env", "WORKER\n"); g(m, "add", "local.env"); g(m, "commit", "-qm", "feat: x");
  g(m, "checkout", "-q", "main"); g(m, "submodule", "update", "-q"); at(m, mainAt); g(m, "commit", "-qm", "chore: main moves sub");
  repo.base = g(m, "rev-parse", "HEAD");
  return { repo, commits };
}
for (const mode of ["solo", "batch"]) {
  for (const [name, branchAt, mainAt] of [["the branch is further", 2, 1], ["main is further", 1, 2]]) {
    jobs.push(async () => {
      try {
        const { repo, commits } = withSubmodule(branchAt, mainAt);
        const r = await land(mode, {}, repo);
        const why = r.result.dropped?.[0]?.reason ?? r.why;
        // A batch worktree has no submodule to fast-forward in, so git itself calls it a conflict there.
        if (mode === "batch") {
          check(`both sides move a submodule forward, ${name} [batch]: git's own conflict, nothing lands`,
            !r.ok && r.conflict === true && state(r).commits === 0 && state(r).status === "" && !/merge rule/.test(why), { why, conflict: r.conflict, s: state(r) });
        } else {
          check(`both sides move a submodule forward, ${name} [solo]: lands the later commit, and no merge rule is blamed`,
            r.ok && g(r.main, "rev-parse", "HEAD:sub") === commits[2] && !/merge rule/.test(why), { why, s: state(r) });
        }
      } catch (e) { check(`submodule ${name} [${mode}] (ran)`, false, e.stack); }
    });
  }
}
// A git call refused in the second preview is a refusal of the landing, not "this git cannot make one".
for (const mode of ["solo", "batch"]) {
  jobs.push(async () => {
    try {
      const { canonicalGit, CanonicalGitCommondirRefusal } = await import("../dist/git/bounded.js");
      const repo = makeRepo();
      let asked = 0;
      const deps = { gitFactory: (p, ms) => ({ raw: async (args) => {
        if (args.some((a) => a.startsWith("--attr-source="))) { asked++; throw new CanonicalGitCommondirRefusal("canonicalGit: refusing this test's second preview"); }
        return canonicalGit(p, ms, undefined, undefined, undefined, trustedFor(p, repo.main)).raw(args);
      } }) };
      const r = await land(mode, { deps }, repo);
      check(`a refused second preview [${mode}]: nothing lands, and the refusal is told`,
        asked === 1 && !r.ok && state(r).commits === 0 && /refusing this test's second preview/.test(mode === "batch" ? r.result.dropped?.[0]?.reason ?? "" : r.why) && (mode === "batch" || r.result.canonicalTrustRefusal === true), { asked, why: r.why, result: r.result });
    } catch (e) { check(`refused second preview [${mode}] (ran)`, false, e.stack); }
  });
}
// The throwaway repository itself refused, by canonicalGit's own check: a stand-in that pins the landed
// repository there does that. The text must not send anybody to the owner's `.git`.
for (const mode of ["solo", "batch"]) {
  jobs.push(async () => {
    try {
      const { canonicalGit } = await import("../dist/git/bounded.js");
      const repo = makeRepo();
      const m = repo.main;
      const files = () => JSON.stringify([g(m, "rev-parse", "HEAD"), g(m, "ls-files", "-s"), g(m, "status", "--porcelain", "--untracked-files=all"),
        fs.readdirSync(m).filter((n) => n !== ".git").sort().map((n) => [n, read(m, n)])]);
      const before = files();
      const r = await land(mode, { deps: { gitFactory: (p, ms) => canonicalGit(p, ms, undefined, undefined, undefined, m) } }, repo);
      const why = mode === "batch" ? r.result.dropped?.[0]?.reason ?? "" : r.why;
      check(`the throwaway repository refused [${mode}]: nothing lands; HEAD, index and files as before`, !r.ok && files() === before, { why, result: r.result });
      check(`the throwaway repository refused [${mode}]: the text says where, and that nothing was landed`,
        /Loom's own throwaway repository/.test(why) && /nothing was landed/.test(why) && !/commondir/.test(why), { why });
    } catch (e) { check(`throwaway refused [${mode}] (ran)`, false, e.stack); }
  });
}
// git quotes such a name unless its output is NUL-separated.
jobs.push(async () => {
  try {
    const { repo, commits } = withSubmodule(2, 1, "sü");
    const r = await land("solo", {}, repo);
    check("both sides move a submodule named with an umlaut forward [solo]: lands the later commit",
      r.ok && g(r.main, "rev-parse", "HEAD:sü") === commits[2], { why: r.why, s: state(r) });
  } catch (e) { check("submodule with an umlaut (ran)", false, e.stack); }
});
jobs.push(async () => {
  try {
    // A result neither side has, which no real merge here produces: the second preview is stood in for.
    const { repo, commits } = withSubmodule(2, 1);
    const m = repo.main;
    const tree = (commit) => { g(m, "update-index", "--cacheinfo", `160000,${commit},sub`); const t = g(m, "write-tree"); g(m, "reset", "-q"); return t; };
    const asked = { repoPath: m, timeoutMs: 60_000, raw: async (args) => g(m, ...args), head: repo.base, theirs: g(m, "rev-parse", "loom/x"), autoMerged: async () => [] };
    const why = await uncommittedMergeRule({ ...asked, tree: tree(commits[0]), preview: async () => ({ tree: tree(commits[2]), conflict: false, conflicts: [] }) });
    check("a submodule entry that neither side has: refused, and said to be a submodule", !!why && /submodule/.test(why) && !/merge rule/.test(why), { why });
    const file = await uncommittedMergeRule({ ...asked, tree: tree(commits[1]), preview: async () => ({ tree: tree(commits[1]), conflict: true, conflicts: [{ mode: "100644", path: "a.txt" }] }) });
    check("a conflicted file beside a submodule stays a merge rule", !!file && /merge rule/.test(file), { file });
  } catch (e) { check("submodule neither (ran)", false, e.stack); }
});

// A git or repository that cannot make the second preview: stood in for by a git that knows no `--attr-source`.
const { canonicalGit } = await import("../dist/git/bounded.js");
const noSecond = (seen, main) => ({ gitFactory: (p, ms) => { const real = canonicalGit(p, ms, undefined, undefined, undefined, trustedFor(p, main)); return { raw: async (args) => {
  if (args.some((a) => a.startsWith("--attr-source"))) { seen.push(p); throw new Error("unknown option: --attr-source"); }
  return real.raw(args);
} }; } });
for (const mode of ["solo", "batch"]) {
  jobs.push(async () => {
    const seen = [];
    try {
      const repo = makeRepo(both);
      const r = await land(mode, { ...both, deps: noSecond(seen, repo.main), owner: (m) => fs.writeFileSync(path.join(m, ".git", "info", "attributes"), UNION) }, repo);
      const why = r.result.dropped?.[0]?.reason ?? r.why;
      check(`without a second preview [${mode}]: a path that was auto-merged by union is refused and named`,
        !r.ok && seen.length > 0 && state(r).commits === 0 && read(r.main, "a.txt") === lines({ 2: "main2" }) && why.includes("a.txt") && why.includes("merge=union"), { why, asked: seen.length });
      const apart = makeRepo({ mainMoves: (m) => put(m, "a.txt", lines({ 9: "main9" })) });
      const clean = await land(mode, { deps: noSecond([], apart.main) }, apart);
      check(`without a second preview [${mode}]: an auto-merged path with no union rule still lands`, clean.ok, { why: clean.why });
    } catch (e) { check(`without a second preview [${mode}] (ran)`, false, e.stack); }
  });
}
jobs.push(async () => {
  const seen = [];
  const sha256 = { ...both, format: "sha256" };
  const refusedOne = await land("solo", { ...sha256, owner: (m) => fs.writeFileSync(path.join(m, ".git", "info", "attributes"), UNION) });
  check("a sha256 repository: the second preview is made and refuses the uncommitted rule",
    !refusedOne.ok && refusedOne.why.includes("not committed") && state(refusedOne).commits === 0, { why: refusedOne.why, seen });
  const ok = await land("solo", { format: "sha256", mainMoves: (m) => put(m, "a.txt", lines({ 9: "main9" })) });
  check("a sha256 repository: an ordinary landing still lands", ok.ok, { why: ok.why });
});
// Controls that must keep landing.
jobs.push(async () => {
  const r = await land("solo", { ...both, base: { ".gitattributes": UNION } });
  check("control: a COMMITTED union rule still unions", r.ok && read(r.main, "a.txt").includes("main2\nbranch2"), { why: r.why });
});
jobs.push(async () => {
  const r = await land("solo", { owner: (m) => fs.writeFileSync(path.join(m, ".git", "info", "attributes"), "b.txt merge=union\n") });
  check("control: a union rule for a path the landing does not merge changes nothing", r.ok, { why: r.why });
});
jobs.push(async () => {
  const r = await land("solo", { ...both, owner: (m) => fs.writeFileSync(path.join(m, ".git", "info", "attributes"), `# ${UNION}`) });
  check("control: a commented union rule is not one (ordinary conflict)", !r.ok && r.conflict, { why: r.why });
});

await pool(jobs);
console.log(failures === 0 ? "ALL PASS" : `${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
