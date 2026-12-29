import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 208caeb3 — git output that must not be collected, and must not be decoded chunk by chunk.
//   (1) a tree whose name listing is very long, read in a process of its own with a small memory limit: the
//       same shape that ended the daemon at 512 MB, small enough to take seconds.
//   (2) the reader stops at the first hit, and a listing it could not finish is not "no such file".
//   (3) collectGitOutput keeps a multi-byte character that a chunk edge cuts.
//
// Run: 1) build daemon (pnpm build), 2) node test/git-large-listing.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { PassThrough } from "node:stream";
import { pathToFileURL, fileURLToPath } from "node:url";
import { registerForCleanup, useOwnLoomHome } from "./_tmp-fixture.mjs";

useOwnLoomHome("loom-gll-home-");
const distDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist");
const wt = await import("../dist/git/worktrees.js");
const { collectGitOutput } = await import("../dist/git/bounded.js");

let failures = 0;
const check = (label, cond, got) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${cond || got === undefined ? "" : `  got: ${JSON.stringify(got).slice(0, 600)}`}`);
  if (!cond) failures++;
};

const repo = path.join(os.tmpdir(), `loom-gll-repo-${Date.now()}-${process.pid}`);
fs.mkdirSync(repo, { recursive: true });
registerForCleanup(repo);
const git = (args, input) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, input, encoding: "utf8" }).trim();
git(["init", "-q"]);
const blob = git(["hash-object", "-w", "--stdin"], "x");
const tree = (entries) => git(["mktree"], entries.map(([kind, id, name]) => `${kind === "tree" ? "040000 tree" : "100644 blob"} ${id}\t${name}`).join("\n") + "\n");
const commit = (id) => git(["commit-tree", id, "-m", "t"]);
/** `levels` trees of `width` entries each: width^levels files from a few small objects. */
const fan = (levels, width) => {
  let id = blob, kind = "blob";
  for (let level = 0; level < levels; level++) {
    id = tree(Array.from({ length: width }, (_, i) => [kind, id, `${String(i).padStart(3, "0")}${"n".repeat(197)}.txt`]));
    kind = "tree";
  }
  return id;
};

{
  console.log("\n— (1) a very long name listing, under a small memory limit —");
  const sha = commit(fan(3, 60)); // 216,000 names of 600 bytes: 130 MB of listing
  const code = `const { repoTreeReferencesInertPrefix } = await import(${JSON.stringify(pathToFileURL(path.join(distDir, "git", "worktrees.js")).href)});
console.log("answer=" + await repoTreeReferencesInertPrefix(${JSON.stringify(repo)}, ${JSON.stringify(sha)}, "docs", 120000));
process.exit(0);`;
  const child = spawnSync(process.execPath, ["--max-old-space-size=64", "--input-type=module", "-e", code], { env: process.env, encoding: "utf8", timeout: 240_000 });
  check("(1) the process survives the listing", child.status === 0, { status: child.status, signal: child.signal, stderr: String(child.stderr).slice(0, 500) });
  // No JS or TS name anywhere, so the scan cannot prove an absence and says "referenced": the full gate.
  check("(1) and answers \"referenced\" (the full gate), as for any tree with no JS/TS file", /answer=true/.test(child.stdout), child.stdout);
}

{
  console.log("\n— (2) what the reader says —");
  const has = wt.repoTreeHasJsTsSourceFile;
  check("(2) setup: the reader can be called", typeof has === "function");
  if (has) {
    const yes = await has(repo, commit(tree([["blob", blob, "a.ts"], ["blob", blob, "b.txt"]])), 30_000);
    check("(2) a .ts file is found", yes.applicable === true, yes);
    const no = await has(repo, commit(tree([["blob", blob, "a.txt"]])), 30_000);
    check("(2) none: a plain \"not applicable\", with nothing degraded", no.applicable === false && no.degradedReason === undefined, no);
    const odd = await has(repo, commit(tree([["blob", blob, "é.ts"]])), 30_000);
    check("(2) a .ts file with a non-ASCII name is found", odd.applicable === true, odd);
    // "0.ts" sorts first, then 66 million names (54 GB of listing, over a minute to walk): only a reader that
    // stops answers within its time. Keep the tree finite: on Windows a stopped ls-tree can walk on by itself.
    const long = fan(4, 90);
    const firstCommit = commit(tree([["blob", blob, "0.ts"], ["tree", long, "z"]]));
    const cutCommit = commit(long);
    console.log(`listed commits: ${firstCommit} ${cutCommit}`); // what a left-over ls-tree names on its command line
    const first = await has(repo, firstCommit, 8_000);
    check("(2) it stops at the first hit", first.applicable === true && first.degradedReason === undefined, first);
    const cut = await has(repo, cutCommit, 1_000);
    check("(2) a listing cut off by the time limit is not \"no such file\": it says why", cut.applicable === false && /exceeded/.test(cut.degradedReason ?? ""), cut);
    const bad = await has(repo, "0123456789012345678901234567890123456789", 30_000);
    check("(2) a failed ls-tree is not a hit, and says why", bad.applicable === false && /exited/.test(bad.degradedReason ?? ""), bad);
  }
}

{
  console.log("\n— (3) a character cut by a chunk edge —");
  const child = { stdout: new PassThrough(), stderr: new PassThrough() };
  const out = collectGitOutput(child, repo, ["diff"], () => {});
  const name = Buffer.from("caf\u00e9-\u{1F600}.txt\n", "utf8");
  // Interleaved, byte by byte: each stream has half a character pending while the other one is written.
  for (const byte of name) {
    child.stdout.write(Buffer.from([byte]));
    child.stderr.write(Buffer.from([byte]));
  }
  child.stdout.end();
  child.stderr.end();
  await Promise.all([child.stdout, child.stderr].map((s) => new Promise((resolve) => s.once("end", resolve))));
  check("(3) stdout keeps a name split at every byte", out.stdout === name.toString("utf8"), out.stdout);
  check("(3) stderr too", out.stderr === name.toString("utf8"), out.stderr);
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
