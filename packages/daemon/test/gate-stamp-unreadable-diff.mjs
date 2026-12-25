import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1) — real git in temp repos, no daemon/Db
// A worktree gate stamp whose `diff HEAD` could not be read is UNREADABLE (card 7080d68c): `head: null`, which
// `gateStampsDiffer` always calls stale, never the hash of an empty diff (two different contents would then
// stamp alike and a green gate would be read as still valid). The tree is still said to be dirty, with names.
//
// Run: 1) build (shared + daemon), 2) node packages/daemon/test/gate-stamp-unreadable-diff.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { useOwnLoomHome, mkdtempManaged, finishAndExit } from "./_tmp-fixture.mjs";

useOwnLoomHome("gate-stamp-diff-home-");
const { computeWorktreeGateStamp: stamp, gateStampsDiffer } = await import("../dist/git/worktrees.js");
const B = await import("../dist/git/bounded.js");

let failed = 0;
async function scenario(name, fn) {
  try { await fn(); console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}\n     ${String(e?.stack ?? e).split("\n").slice(0, 6).join("\n     ")}`); }
  finally { B.setGitOutputBoundsForTest(); }
}

const dir = mkdtempManaged("gate-stamp-diff-");
const git = (...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
git("init", "-q", "-b", "main");
for (const [k, v] of [["user.name", "t"], ["user.email", "t@example.invalid"], ["core.autocrlf", "false"], ["commit.gpgsign", "false"]]) git("config", k, v);
fs.writeFileSync(path.join(dir, "a.txt"), "1\n");
git("add", "a.txt");
git("commit", "-qm", "a");
const head = git("rev-parse", "HEAD").trim();
const write = (word) => fs.writeFileSync(path.join(dir, "a.txt"), Array.from({ length: 4000 }, (_, i) => `${word} line ${i}`).join("\n") + "\n");
/** A git whose `diff` fails and everything else is real. */
const noDiff = {
  gitFactory: (p, ms) => {
    const real = B.boundedSimpleGit(p, ms);
    return { raw: (args) => (args.includes("diff") ? Promise.reject(new Error("diff failed")) : real.raw(args)) };
  },
};
function isUnreadableDirty(s) {
  assert.equal(s.head, null, JSON.stringify(s));
  assert.equal(s.dirtyHash, null);
  assert.equal(s.dirty, true);
  assert.deepEqual(s.dirtyEntries.entries.map((e) => e.path), ["a.txt"]);
  assert.equal(gateStampsDiffer(s, s), true, "not even the same stamp is 'unchanged'");
}

await scenario("a clean tree and a readable diff stamp as before", async () => {
  const clean = await stamp(dir);
  assert.deepEqual([clean.head, clean.dirty, clean.dirtyHash], [head, false, null]);
  write("one");
  const one = await stamp(dir);
  assert.deepEqual([one.head, one.dirty, typeof one.dirtyHash], [head, true, "string"]);
  assert.equal(gateStampsDiffer(one, await stamp(dir)), false);
  write("two");
  assert.equal(gateStampsDiffer(one, await stamp(dir)), true);
});

await scenario("a failed diff makes the stamp unreadable, not the stamp of an empty diff", async () => {
  write("one");
  const before = await stamp(dir, noDiff);
  write("two"); // same status, other content: an empty-diff hash would call these two alike
  const after = await stamp(dir, noDiff);
  assert.equal(gateStampsDiffer(before, after), true);
  isUnreadableDirty(before);
  isUnreadableDirty(after);
});

await scenario("so does a diff over the output limit", async () => {
  write("one");
  B.setGitOutputBoundsForTest({ limitBytes: 20_000, logBytes: 1e9 });
  isUnreadableDirty(await stamp(dir));
});

console.log(failed === 0 ? "\nALL PASS" : `\n${failed} FAILED`);
await finishAndExit(failed === 0 ? 0 : 1);
