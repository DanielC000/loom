import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card c9b83180 — mcp/repo-read.ts `repo_grep` prunes its directory walk by the glob's static literal prefix (and, for a
// glob with no `**`, by its segment count), reports `walkCapped` when MAX_WALK_FILES ended the walk, and returns
// `filesScanned` (files the walk visited) + `filesMatchedGlob` (of those, the ones passing the glob).
// Pre-fix: the whole tree was walked, the glob applied per file AFTER the walk, and hitting the 20_000-file cap
// stopped silently. Asserted on what comes back: the walked COUNT for a single-file / one-directory glob, the match
// set of every glob shape the old code supported, the escape shapes (`..`, absolute, drive letter, UNC, backslash)
// clamped to "match nothing, read nothing outside the root", and walkCapped on a tree one file over the cap.
// Run after build: node test/repo-grep-walk-prune.mjs
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { mkdtempManaged, finishAndExit } from "./_tmp-fixture.mjs";

const HERE = fileURLToPath(import.meta.url);
const MOD = pathToFileURL(path.resolve(path.dirname(HERE), "../dist/mcp/repo-read.js")).href;

const { requireHermeticEnv } = await import("./_guard.mjs");
const TMP = mkdtempManaged("loom-rgwp-");
process.env.LOOM_HOME = path.join(TMP, "home");
fs.mkdirSync(process.env.LOOM_HOME, { recursive: true });
requireHermeticEnv();

let failures = 0;
const check = (label, cond, detail) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}${!cond && detail !== undefined ? `  (${JSON.stringify(detail)})` : ""}`); if (!cond) failures++; };

async function mkTools(root) {
  const { registerScopedRepoReadTools } = await import(MOD);
  const handlers = new Map();
  registerScopedRepoReadTools({ registerTool: (name, _cfg, fn) => handlers.set(name, fn) }, () => ({ root }));
  return async (name, args) => JSON.parse((await handlers.get(name)({ projectId: "p", ...args })).content[0].text);
}
const put = (root, rel, text = "needle\n") => {
  const p = path.join(root, ...rel.split("/"));
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
};

// ---- fixture: 4 top dirs x 25 files, plus a nested layout the glob cases probe ----
const repo = path.join(TMP, "repo");
for (const d of ["alpha", "beta", "gamma", "delta"]) for (let i = 0; i < 25; i++) put(repo, `${d}/f${i}.txt`);
put(repo, "alpha/target.txt");
put(repo, "alpha/deep/x.txt");
put(repo, "alpha/deep/er/y.txt");
put(repo, "beta/deep/x.txt");
put(repo, "top.txt");
put(repo, "node_modules/pkg/x.txt");
put(repo, "alpha/node_modules/x.txt");
put(path.join(TMP, "secret-outside"), "secret.txt", "needle\n");
const TOTAL = 4 * 25 + 1 + 2 + 1 + 1; // walked files: 100 + target + 2 alpha deep + 1 beta deep + top (SKIP_DIRS excluded)
const tool = await mkTools(fs.realpathSync(repo));
const grep = (glob, extra = {}) => tool("repo_grep", { pattern: "needle", ...(glob === undefined ? {} : { glob }), ...extra });
const files = (g) => (g.matches ?? []).map((m) => m.file).sort();

// ---- the walked COUNT: a single-file glob does not walk the tree ----
{
  const all = await grep(undefined);
  check("control: no glob walks every non-skipped file (filesScanned == tree size; walk NOT pruned)", all.filesScanned === TOTAL && all.filesMatchedGlob === all.filesScanned, { scanned: all.filesScanned, matched: all.filesMatchedGlob });
  const unpruned = await grep("**/target.txt");
  check("control: a `**/` glob still walks the whole tree to find the one file (no prefix to prune by)", unpruned.filesScanned === all.filesScanned && unpruned.filesMatchedGlob === 1, unpruned);
  const one = await grep("alpha/target.txt");
  check("single-file glob: match found", files(one).join() === "alpha/target.txt", one.matches);
  check("single-file glob: walked exactly ONE file (pre-fix: the whole tree)", one.filesScanned === 1 && one.filesMatchedGlob === 1, { scanned: one.filesScanned, matched: one.filesMatchedGlob });
  const dir = await grep("alpha/*.txt");
  check("one-directory glob walks only that directory's direct files (no recursion into alpha/deep)", dir.filesScanned === 26 && dir.filesMatchedGlob === 26, { scanned: dir.filesScanned, matched: dir.filesMatchedGlob });
  const deep = await grep("alpha/**/*.txt");
  check("prefix + `**`: walks only alpha/ (not beta/gamma/delta)", deep.filesScanned === 25 + 1 + 2 && !files(deep).some((f) => !f.startsWith("alpha/")), { scanned: deep.filesScanned });
  const none = await grep("nope/dir/*.txt");
  check("a literal prefix that does not exist walks nothing and returns no matches", none.filesScanned === 0 && none.matches.length === 0 && none.walkCapped === false, none);
  check("response keeps its existing fields and adds the new ones", ["matches", "capped", "timedOut", "skipped", "skippedCount", "walkCapped", "filesScanned", "filesMatchedGlob"].every((k) => k in one), Object.keys(one));
}

// ---- glob semantics unchanged for every shape the old code matched (pre-fix expected sets, hand-derived) ----
{
  const cases = [
    ["*.txt", ["top.txt"]],
    ["top.txt", ["top.txt"]],
    ["alpha/target.txt", ["alpha/target.txt"]],
    ["alpha/*/x.txt", ["alpha/deep/x.txt"]],
    ["*/deep/x.txt", ["alpha/deep/x.txt", "beta/deep/x.txt"]],
    ["alpha/deep/**", ["alpha/deep/er/y.txt", "alpha/deep/x.txt"]],
    ["alpha/deep/**/y.txt", ["alpha/deep/er/y.txt"]],
    ["**/deep/x.txt", ["alpha/deep/x.txt", "beta/deep/x.txt"]],
    ["**/y.txt", ["alpha/deep/er/y.txt"]],
    ["alpha/f1?.txt", Array.from({ length: 10 }, (_v, i) => `alpha/f1${i}.txt`).sort()],
    ["a?pha/target.txt", ["alpha/target.txt"]],
    ["alpha/ta*.txt", ["alpha/target.txt"]],
    ["node_modules/pkg/x.txt", []], // SKIP_DIRS never matched, even named explicitly
    ["alpha/node_modules/x.txt", []],
    ["Alpha/target.txt", []], // case-sensitive, like the regex always was
  ];
  for (const [glob, want] of cases) {
    const g = await grep(glob);
    check(`glob ${JSON.stringify(glob)} matches the same files as before`, files(g).join("|") === want.join("|"), { got: files(g), want });
  }
  const every = await grep("**");
  check("glob `**` matches every walked file", every.filesMatchedGlob === every.filesScanned && every.matches.length === TOTAL, { m: every.matches.length, scanned: every.filesScanned });
}

// ---- escape shapes: clamp, never resolve off the root ----
{
  const outside = path.join(TMP, "secret-outside", "secret.txt").split(path.sep).join("/");
  const shapes = [
    "../secret-outside/secret.txt", "../*", "alpha/../../secret-outside/*.txt", "./alpha/target.txt", "alpha/./target.txt",
    "/" + outside.replace(/^[A-Za-z]:/, ""), outside, "C:/Windows/*", "c:*.txt", "\\\\host\\share\\*", "\\\\?\\C:\\*", "alpha\\target.txt", "alpha//target.txt", "/*",
  ];
  for (const glob of shapes) {
    const g = await grep(glob);
    check(`escape shape ${JSON.stringify(glob)}: no error, nothing outside the root read, no match`, g.error === undefined && g.matches.length === 0 && !JSON.stringify(g).includes("secret"), { err: g.error, m: g.matches });
  }
}

// ---- a symlinked directory in the prefix is not followed (as the full walk never followed it) ----
{
  let linked = true;
  try { fs.symlinkSync(path.join(TMP, "secret-outside"), path.join(repo, "outlinkdir"), "junction"); } catch { linked = false; }
  if (linked) {
    const g = await grep("outlinkdir/*.txt");
    check("a symlinked prefix directory is not followed: nothing walked, no match", g.filesScanned === 0 && g.matches.length === 0, g);
  } else console.log("SKIP  symlinked-prefix case: cannot create a directory link here");
}

// ---- walkCapped: a tree one file over MAX_WALK_FILES ----
{
  const big = path.join(TMP, "bigrepo");
  fs.mkdirSync(path.join(big, "big"), { recursive: true });
  for (let i = 0; i < 20_001; i++) fs.writeFileSync(path.join(big, "big", `n${i}.txt`), "x");
  put(big, "zz/only.txt");
  const bt = await mkTools(fs.realpathSync(big));
  const capped = await bt("repo_grep", { pattern: "needle", glob: "big/q*.txt" }); // matches no file: the walk runs to the cap
  check("hitting MAX_WALK_FILES sets walkCapped:true and filesScanned == the cap", capped.walkCapped === true && capped.filesScanned === 20_000, { w: capped.walkCapped, n: capped.filesScanned });
  const narrow = await bt("repo_grep", { pattern: "needle", glob: "zz/only.txt" });
  check("negative control: the same tree under a single-file glob never reaches the cap (walkCapped:false, found)", narrow.walkCapped === false && narrow.filesScanned === 1 && files(narrow).join() === "zz/only.txt", narrow);
  const small = await tool("repo_grep", { pattern: "needle" });
  check("negative control: an ordinary tree reports walkCapped:false", small.walkCapped === false, small.walkCapped);
}

finishAndExit(failures);
