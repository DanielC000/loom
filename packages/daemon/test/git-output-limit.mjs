import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// A git call may print only so much (card 7080d68c): past the limit it FAILS with GitOutputTooLargeError on
// all three collectors of git/bounded.ts (simple-git, direct spawn, win32 job launcher), never with a cut
// answer. Real git in temp repos, with SMALL limits set through the test seam. The job-launcher collector is
// driven by a fake spawn and runs on win32 only. No output near the real limit is produced here.
//
// Run: 1) build (shared + daemon), 2) node packages/daemon/test/git-output-limit.mjs
import assert from "node:assert/strict";
import { constants as bufferConstants } from "node:buffer";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { useOwnLoomHome, mkdtempManaged, finishAndExit } from "./_tmp-fixture.mjs";

useOwnLoomHome("git-output-limit-home-");
const B = await import("../dist/git/bounded.js");
const { GitOutputTooLargeError: TooLarge } = B;

let failed = 0;
async function scenario(name, fn) {
  B.setGitOutputBoundsForTest();
  try { await fn(); console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}\n     ${String(e?.stack ?? e).split("\n").slice(0, 6).join("\n     ")}`); }
}
const limit = (limitBytes, logBytes = 1e9) => B.setGitOutputBoundsForTest({ limitBytes, logBytes });
const isTooLarge = (e) => { assert.ok(e instanceof TooLarge, `expected GitOutputTooLargeError, got ${e?.constructor?.name}: ${e?.message}`); return true; };

const root = mkdtempManaged("git-output-limit-");
let n = 0;
function repo() {
  const dir = path.join(root, `r${n++}`);
  fs.mkdirSync(dir);
  const git = (...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q", "-b", "main");
  for (const [k, v] of [["user.name", "t"], ["user.email", "t@example.invalid"], ["core.autocrlf", "false"], ["commit.gpgsign", "false"], ["core.hooksPath", ".git/hooks"]]) git("config", k, v);
  fs.writeFileSync(path.join(dir, "a.txt"), "1\n");
  git("add", "a.txt");
  git("commit", "-qm", "a");
  return { dir, git, head: () => git("rev-parse", "HEAD").trim() };
}
const simple = (dir, blockMs = 60_000) => B.boundedSimpleGit(dir, blockMs);
const canonical = (dir) => B.canonicalGit(dir, 60_000);
const killable = (dir, args) => B.killableCanonicalRaw(dir, args, 60_000, "git-output-limit test");
/** A repo with a committed 20000-line file, then every line changed: large `diff`, `show`, `cat-file`. */
function bigRepo() {
  const r = repo();
  const body = (word) => Array.from({ length: 20_000 }, (_, i) => `${word} line ${i}`).join("\n") + "\n";
  fs.writeFileSync(path.join(r.dir, "big.txt"), body("old"));
  for (let i = 0; i < 60; i++) fs.writeFileSync(path.join(r.dir, `many-${"x".repeat(40)}-${i}.txt`), "1\n");
  r.git("add", "-A");
  r.git("commit", "-qm", "big");
  r.big = body("old");
  fs.writeFileSync(path.join(r.dir, "big.txt"), body("new"));
  for (let i = 0; i < 60; i++) fs.writeFileSync(path.join(r.dir, `many-${"x".repeat(40)}-${i}.txt`), "2\n");
  return r;
}
function hook(dir, name, body) { fs.writeFileSync(path.join(dir, ".git", "hooks", name), `#!/bin/sh\n${body}`, { mode: 0o755 }); }
const NOISE = "i=0\nwhile [ $i -lt 4000 ]; do echo 0123456789012345678901234567890123456789012345678901234567890123456789; i=$((i+1)); done\n";
function stageChange(r) { fs.writeFileSync(path.join(r.dir, "a.txt"), "2\n"); r.git("add", "a.txt"); }

const big = bigRepo();

await scenario("the real bounds: 500 MiB, under the engine's string limit, logged from 64 MiB", () => {
  assert.equal(B.GIT_OUTPUT_LIMIT_BYTES, 500 * 1024 * 1024);
  assert.equal(B.GIT_OUTPUT_LOG_BYTES, 64 * 1024 * 1024);
  assert.ok(B.GIT_OUTPUT_LIMIT_BYTES + 4 * 1024 * 1024 < bufferConstants.MAX_STRING_LENGTH);
});

const CALLS = {
  "simple raw": (d) => simple(d).raw(["cat-file", "-p", "HEAD:big.txt"]),
  "simple diff()": (d) => simple(d).diff(),
  "simple diffSummary()": (d) => simple(d).diffSummary(),
  "simple status()": (d) => simple(d).status(),
  "simple show()": (d) => simple(d).show(["HEAD:big.txt"]),
  "canonical raw": (d) => canonical(d).raw(["diff"]),
  "canonical diff()": (d) => canonical(d).diff(["HEAD"]),
  "canonical diffSummary()": (d) => canonical(d).diffSummary(["HEAD"]),
  "killable raw": (d) => killable(d, ["cat-file", "-p", "HEAD:big.txt"]),
};
for (const [name, call] of Object.entries(CALLS)) {
  await scenario(`${name}: over the limit fails with the class, the command and the limit`, async () => {
    await call(big.dir); // the same call resolves under the real limit
    limit(1000);
    await assert.rejects(() => call(big.dir), (e) => {
      isTooLarge(e);
      assert.equal(e.limitBytes, 1000);
      assert.ok(e.bytes > 1000);
      // The command opens with its subcommand: a `-c` prefix, long enough, pushes it past the cut.
      assert.match(e.command, /^(cat-file|diff|status|show)( |$)/);
      assert.match(e.message, /larger than 1000 bytes \(at least \d+\): git (cat-file|diff|status|show)\b/);
      return true;
    });
  });
}

await scenario("under the limit the answer is whole, and exactly the limit passes", async () => {
  limit(Buffer.byteLength(big.big));
  for (const call of [() => simple(big.dir).raw(["cat-file", "-p", "HEAD:big.txt"]), () => killable(big.dir, ["cat-file", "-p", "HEAD:big.txt"])]) {
    assert.equal(await call(), big.big);
  }
  limit(Buffer.byteLength(big.big) - 1);
  await assert.rejects(() => simple(big.dir).raw(["cat-file", "-p", "HEAD:big.txt"]), isTooLarge);
  await assert.rejects(() => killable(big.dir, ["cat-file", "-p", "HEAD:big.txt"]), isTooLarge);
});

await scenario("under the limit an ordinary failing call still fails", async () => {
  const r = repo();
  stageChange(r);
  hook(r.dir, "pre-commit", "echo no >&2\nexit 1\n");
  for (const call of [
    () => simple(r.dir).raw(["cat-file", "-p", "no-such-object"]),
    () => simple(r.dir).diff(["no-such-ref"]),
    () => simple(r.dir).raw(["commit", "-m", "b"]),
    () => canonical(r.dir).raw(["cat-file", "-p", "no-such-object"]),
    () => killable(r.dir, ["cat-file", "-p", "no-such-object"]),
  ]) await assert.rejects(call, (e) => !(e instanceof TooLarge) && e.message.length > 0);
});

await scenario("the error names the command without its secrets or its global options", async () => {
  const r = repo();
  stageChange(r);
  hook(r.dir, "pre-commit", NOISE);
  const args = ["-c", "user.name=someone", "commit", "-m", "do-not-repeat-me"];
  limit(50_000); // above what canonicalGit's own `config` question prints, below the hook's noise
  for (const call of [() => simple(r.dir).raw(args), () => killable(r.dir, args)]) {
    stageChange(r);
    fs.appendFileSync(path.join(r.dir, "a.txt"), "more\n");
    r.git("add", "a.txt");
    await assert.rejects(call, (e) => {
      isTooLarge(e);
      assert.equal(e.command, "commit <2 args redacted>");
      assert.ok(!e.message.includes("do-not-repeat-me") && !e.message.includes("someone"));
      return true;
    });
  }
});

await scenario("the direct collector drops what it holds past the limit and takes nothing more", () => {
  const child = fakeChild();
  let kills = 0;
  limit(100);
  const out = B.collectGitOutput(child, big.dir, ["diff"], () => kills++);
  child.stdout.emit("data", Buffer.alloc(60, 97));
  child.stderr.emit("data", Buffer.alloc(30, 98));
  assert.deepEqual([out.stdout.length, out.stderr.length, out.tooLarge], [60, 30, undefined]);
  child.stdout.emit("data", Buffer.alloc(11, 97));
  child.stdout.emit("data", Buffer.alloc(5, 97));
  isTooLarge(out.tooLarge);
  assert.deepEqual([out.stdout, out.stderr, kills], ["", "", 1]);
});

await scenario("a child that already finished with exit 0 still fails, never a cut answer", async () => {
  limit(10);
  await assert.rejects(() => simple(big.dir).raw(["rev-parse", "HEAD"]), isTooLarge);
  await assert.rejects(() => killable(big.dir, ["rev-parse", "HEAD"]), isTooLarge);
});

await scenario("tasks with their own onError stay a failure", async () => {
  const outside = mkdtempManaged("git-output-limit-norepo-");
  limit(4); // "true\n" is five bytes
  await assert.rejects(() => simple(outside).checkIsRepo(), isTooLarge);
  await assert.rejects(() => simple(big.dir).checkIsRepo(), isTooLarge);
  await assert.rejects(() => simple(big.dir).deleteLocalBranch("no-such-branch"), isTooLarge);
});

await scenario("two calls at once on one instance are counted apart", async () => {
  const git = simple(big.dir);
  limit(1000);
  const [a, b, c] = await Promise.allSettled([
    git.raw(["cat-file", "-p", "HEAD:big.txt"]), git.raw(["rev-parse", "HEAD"]), git.raw(["diff"]),
  ]);
  isTooLarge(a.reason); assert.match(a.reason.command, /cat-file/);
  assert.equal(b.status, "fulfilled"); assert.equal(b.value.trim(), big.head());
  isTooLarge(c.reason); assert.match(c.reason.command, /diff/);
  assert.equal((await git.raw(["rev-parse", "HEAD"])).trim(), big.head(), "the instance stays usable");
});

await scenario("past the limit nothing more is collected", async () => {
  // A failing commit makes simple-git join what it collected, which shows how much that was.
  const r = repo();
  stageChange(r);
  hook(r.dir, "pre-commit", `${NOISE}exit 1\n`);
  limit(1000);
  const concat = Buffer.concat;
  let largest = 0;
  Buffer.concat = (list, ...rest) => { const out = concat(list, ...rest); largest = Math.max(largest, out.length); return out; };
  try { await assert.rejects(() => simple(r.dir).raw(["commit", "-m", "b"]), isTooLarge); }
  finally { Buffer.concat = concat; }
  assert.ok(largest > 0 && largest < 100_000, `joined ${largest} bytes of about 284000`);
});

await scenario("simple-git mutating: the hook runs to its end and can still refuse the commit", async () => {
  const r = repo();
  stageChange(r);
  const before = r.head();
  hook(r.dir, "pre-commit", `${NOISE}echo ran > hook-finished\nexit 1\n`);
  limit(1000);
  await assert.rejects(() => simple(r.dir).raw(["commit", "-m", "b"]), isTooLarge);
  assert.ok(fs.existsSync(path.join(r.dir, "hook-finished")), "the hook was not cut off");
  assert.equal(r.head(), before);
  assert.ok(!fs.existsSync(path.join(r.dir, ".git", "index.lock")));
});

await scenario("simple-git mutating: a passing commit and merge finish whole, and the call still fails", async () => {
  const r = repo();
  stageChange(r);
  const before = r.head();
  hook(r.dir, "pre-commit", NOISE);
  limit(1000);
  await assert.rejects(() => simple(r.dir).raw(["commit", "-m", "b"]), isTooLarge);
  assert.notEqual(r.head(), before, "it did all of its work, so a caller must not read the failure as 'nothing'");
  fs.rmSync(path.join(r.dir, ".git", "hooks", "pre-commit"));
  r.git("checkout", "-qb", "x");
  for (let i = 0; i < 100; i++) fs.writeFileSync(path.join(r.dir, `f${i}-${"y".repeat(40)}`), "x\n");
  r.git("add", "-A"); r.git("commit", "-qm", "x"); r.git("checkout", "-q", "main");
  await assert.rejects(() => simple(r.dir).raw(["merge", "--no-ff", "--stat", "-m", "m", "x"]), isTooLarge);
  assert.equal(r.git("log", "-1", "--format=%p").trim().split(" ").length, 2);
  for (const left of ["index.lock", "MERGE_HEAD"]) assert.ok(!fs.existsSync(path.join(r.dir, ".git", left)), left);
});

await scenario("simple-git: an oversized call that does not end is ended by the block timer", async () => {
  const r = repo();
  stageChange(r);
  hook(r.dir, "pre-commit", `${NOISE}i=0\nwhile [ $i -lt 40 ]; do echo more; sleep 0.25; i=$((i+1)); done\n`);
  limit(1000);
  const startedAt = Date.now();
  await assert.rejects(() => simple(r.dir, 1500).raw(["commit", "-m", "b"]), isTooLarge);
  const ms = Date.now() - startedAt;
  assert.ok(ms < 8000, `the hook prints for over 10s and the timer must not be reset by it; took ${ms}ms`);
});

await scenario("killable mutating: the tree is killed and confirmed, like a timeout", async () => {
  const r = repo();
  stageChange(r);
  const before = r.head();
  hook(r.dir, "pre-commit", `${NOISE}sleep 4\necho ran > hook-finished\n`);
  limit(1000);
  B.setWinJobLauncherOverrideForTest(null);
  try {
    await assert.rejects(() => killable(r.dir, ["commit", "-m", "b"]), (e) => {
      isTooLarge(e);
      assert.equal(B.treeDeathConfirmed(e), true);
      assert.equal(B.treeDeathUnconfirmed(e), false);
      return true;
    });
  } finally { B.setWinJobLauncherOverrideForTest(undefined); }
  await new Promise((res) => setTimeout(res, 5000));
  assert.equal(r.head(), before);
  assert.ok(!fs.existsSync(path.join(r.dir, "hook-finished")));
});

/** A child that only does what the scenario tells it to. */
function fakeChild() {
  return Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), pid: null, kill() {} });
}

await scenario("direct spawn counts stdout and stderr together", async () => {
  B.setWinJobLauncherOverrideForTest(null);
  const run = async (outLen, errLen) => {
    const spawnImpl = () => {
      const child = fakeChild();
      setImmediate(() => { child.stdout.emit("data", Buffer.alloc(outLen, 97)); child.stderr.emit("data", Buffer.alloc(errLen, 98)); setImmediate(() => child.emit("close", 0)); });
      return child;
    };
    return B.spawnCanonicalGitTree(big.dir, undefined, new AbortController().signal, 1000, undefined, spawnImpl).raw(["rev-parse", "HEAD"]);
  };
  try {
    limit(100);
    assert.equal(await run(60, 40), "a".repeat(60));
    await assert.rejects(() => run(60, 41), isTooLarge);
  } finally { B.setWinJobLauncherOverrideForTest(undefined); }
});

if (process.platform === "win32") {
  for (const [name, closeCode, confirmed] of [["its job was ended", () => B.LAUNCHER_EXIT_CONFIRMED_KILLED, true], ["git had already finished", () => 0, false]]) {
    await scenario(`job launcher: over the limit fails and signals the launcher (${name})`, async () => {
      B.setWinJobLauncherOverrideForTest(process.execPath); // any existing file: the fake spawn never runs it
      const calls = [];
      let runChild;
      const spawnImpl = (_bin, args) => {
        calls.push(args[0]);
        const child = fakeChild();
        if (args[0] === "--signal") setImmediate(() => { child.emit("close", 0); setImmediate(() => runChild.emit("close", closeCode())); });
        else { runChild = child; setImmediate(() => child.stdout.emit("data", Buffer.alloc(101, 97))); }
        return child;
      };
      try {
        limit(100);
        await assert.rejects(() => B.spawnCanonicalGitTree(big.dir, undefined, new AbortController().signal, 1000, undefined, spawnImpl).raw(["rev-parse", "HEAD"]), (e) => {
          isTooLarge(e);
          assert.equal(B.treeDeathConfirmed(e), confirmed);
          assert.equal(B.treeDeathUnconfirmed(e), !confirmed);
          return true;
        });
        assert.deepEqual(calls, ["run", "--signal"]);
      } finally { B.setWinJobLauncherOverrideForTest(undefined); }
    });
  }
} else {
  console.log("SKIP job launcher collector (win32 only)");
}

await scenario("a call past the log mark writes one line: subcommand, folder, bytes, time and no content", async () => {
  const lines = [];
  const log = console.log;
  const run = async (call) => {
    console.log = (...a) => lines.push(a.join(" "));
    try { await call(); } finally { console.log = log; }
    return lines.splice(0).filter((l) => l.startsWith("[git] large output:"));
  };
  limit(1e9, 1000);
  for (const call of [() => simple(big.dir).raw(["cat-file", "-p", "HEAD:big.txt"]), () => killable(big.dir, ["cat-file", "-p", "HEAD:big.txt"])]) {
    const got = await run(call);
    assert.equal(got.length, 1, got.join("\n"));
    assert.ok(got[0].startsWith(`[git] large output: git cat-file in ${big.dir} passed `), got[0]);
    assert.match(got[0], /passed \d+ bytes after \d+ms$/);
    assert.ok(!got[0].includes("big.txt") && !got[0].includes("old line"));
  }
  assert.deepEqual(await run(() => simple(big.dir).raw(["rev-parse", "HEAD"])), []);
});

console.log(failed === 0 ? "\nALL PASS" : `\n${failed} FAILED`);
await finishAndExit(failed === 0 ? 0 : 1);
