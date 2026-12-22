import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 2da42e7f (site 1) — `readBaseSha` (-> readRefSha / readHeadSha) reads `<private>/HEAD`,
// `<common>/refs/heads/<branch>` and `<common>/packed-refs`, all worker-writable, with the bounded,
// non-following, regular-only ASYNC reader. Pre-fix they were `fs.promises.readFile`: a POSIX FIFO pins a
// libuv threadpool thread forever (4 pinned = every async fs call in the daemon stalls) and a `/dev/zero` link
// reads up to 2 GiB.
// Failure policy asserted on what SURVIVES (not just "returned"): a refused loose ref falls through to
// packed-refs; a refused packed-refs is null; a refused HEAD is "-" for base "HEAD" (readBaseSha's own degrade)
// and a symlinked HEAD/ref is refused, not followed (declared behaviour change).
// FIFO scenarios are POSIX-only (declared SKIP on win32: no mkfifo); everything else runs everywhere.
// The FIFO scenarios run in a CHILD under a hard parent timeout: pre-fix the unrelated `fs.promises.stat` probe
// never completes (threadpool saturated), the child is killed and the parent fails.
// Run after build: node test/git-ref-bounded-reads.mjs
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = fileURLToPath(import.meta.url);
const DIST = path.resolve(path.dirname(HERE), "../dist");
const WT = pathToFileURL(path.join(DIST, "git/worktrees.js")).href;
const POSIX = process.platform !== "win32";
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);
const sparse = (p, size) => { const fd = fs.openSync(p, "w"); fs.ftruncateSync(fd, size); fs.closeSync(fd); };

/** A plain-fs repo whose `.git` is a directory: HEAD -> refs/heads/main. */
function mkRepo(root, name) {
  const repo = path.join(root, name);
  const git = path.join(repo, ".git");
  fs.mkdirSync(path.join(git, "refs", "heads"), { recursive: true });
  fs.writeFileSync(path.join(git, "HEAD"), "ref: refs/heads/main\n");
  return { repo, git };
}

if (process.argv[2] === "child") {
  const [, , , scenario, root] = process.argv;
  const { readBaseSha } = await import(WT);
  if (scenario === "starve") {
    // 6 FIFO refs/HEADs/packed-refs: more than the default 4 threadpool threads. Pre-fix every one pins a thread.
    const { repo, git } = mkRepo(root, "starve");
    const refs = [];
    for (let i = 0; i < 5; i++) {
      const p = path.join(git, "refs", "heads", `f${i}`);
      execFileSync("mkfifo", [p]);
      refs.push(`refs/heads/f${i}`);
    }
    execFileSync("mkfifo", [path.join(git, "packed-refs")]);
    fs.rmSync(path.join(git, "HEAD"));
    execFileSync("mkfifo", [path.join(git, "HEAD")]);
    const calls = refs.map((r) => readBaseSha(repo, r));
    calls.push(readBaseSha(repo, "HEAD"));
    const probe = path.join(root, "probe.txt");
    fs.writeFileSync(probe, "x");
    const t0 = performance.now();
    await fsp.stat(probe); // unrelated async fs call: must not queue behind pinned threads
    const probeMs = Math.round(performance.now() - t0);
    const results = await Promise.all(calls);
    console.log(`RESULT ${JSON.stringify({ probeMs, results })}`);
    process.exit(0);
  }
  if (scenario === "swap") {
    // regular at lstat time, FIFO at open time: the async open must not block (O_NONBLOCK) and fstat refuses it
    const { repo, git } = mkRepo(root, "swap");
    const refPath = path.join(git, "refs", "heads", "swapped");
    execFileSync("mkfifo", [refPath]);
    fs.writeFileSync(path.join(root, "decoy.txt"), SHA_A);
    const realLstat = fsp.lstat;
    fsp.lstat = (p, ...rest) => (p === refPath ? realLstat(path.join(root, "decoy.txt"), ...rest) : realLstat(p, ...rest));
    const probe = path.join(root, "probe2.txt");
    fs.writeFileSync(probe, "x");
    const r = readBaseSha(repo, "refs/heads/swapped");
    await fsp.stat(probe);
    console.log(`RESULT ${JSON.stringify({ result: await r })}`);
    process.exit(0);
  }
  process.exit(2);
}

const { requireHermeticEnv } = await import("./_guard.mjs");
const { mkdtempManaged, finishAndExit } = await import("./_tmp-fixture.mjs");
const TMP = mkdtempManaged("loom-grb-");
process.env.LOOM_HOME = path.join(TMP, "home");
fs.mkdirSync(process.env.LOOM_HOME, { recursive: true });
requireHermeticEnv();
const { readBaseSha } = await import(WT);

let failures = 0;
const check = (label, cond, detail) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}${!cond && detail !== undefined ? `  (${JSON.stringify(detail)})` : ""}`); if (!cond) failures++; };
let linkMade = true;
try { fs.symlinkSync(path.join(TMP, "x"), path.join(TMP, "probe-link"), "file"); } catch { linkMade = false; }

// ---- controls: a normal repo resolves (a check that cannot fail proves nothing) ----
{
  const { repo, git } = mkRepo(TMP, "ctl");
  fs.writeFileSync(path.join(git, "refs", "heads", "main"), `${SHA_A}\n`);
  fs.writeFileSync(path.join(git, "refs", "heads", "topic"), `${SHA_B}\n`);
  check("control: HEAD resolves through the symbolic ref", (await readBaseSha(repo, "HEAD")) === SHA_A);
  check("control: a loose ref resolves", (await readBaseSha(repo, "refs/heads/topic")) === SHA_B);
  fs.writeFileSync(path.join(git, "packed-refs"), `# pack-refs\n${SHA_C} refs/heads/packed\n^${SHA_A}\n`);
  check("control: a packed ref resolves", (await readBaseSha(repo, "refs/heads/packed")) === SHA_C);
  fs.writeFileSync(path.join(git, "HEAD"), `${SHA_B}\n`);
  check("control: a detached HEAD sha resolves", (await readBaseSha(repo, "HEAD")) === SHA_B);
  check("control: an unknown ref is null", (await readBaseSha(repo, "refs/heads/none")) === null);
}

// ---- size boundary (sparse files, never allocated) ----
{
  const { repo, git } = mkRepo(TMP, "size");
  const ref = path.join(git, "refs", "heads", "main");
  fs.writeFileSync(ref, `${SHA_A}${" ".repeat(4096 - 40)}`); // exactly the 4096 cap
  check("exact cap: a 4096-byte loose ref still resolves", (await readBaseSha(repo, "HEAD")) === SHA_A);
  sparse(ref, 4097);
  check("cap+1: an oversize loose ref is refused -> falls through to packed-refs (absent) -> '-' for HEAD", (await readBaseSha(repo, "HEAD")) === "-");
  fs.writeFileSync(path.join(git, "packed-refs"), `${SHA_C} refs/heads/main\n`);
  check("cap+1 loose ref: the packed-refs entry SURVIVES the fall-through", (await readBaseSha(repo, "HEAD")) === SHA_C);
  sparse(path.join(git, "packed-refs"), 32 * 1024 * 1024 + 1);
  check("an oversize packed-refs is refused -> null for a ref", (await readBaseSha(repo, "refs/heads/main")) === null);
  fs.rmSync(path.join(git, "packed-refs"));
  fs.writeFileSync(ref, `${SHA_A}\n`);
  sparse(path.join(git, "HEAD"), 4097);
  check("an oversize HEAD is refused -> readBaseSha(HEAD) degrades to '-'", (await readBaseSha(repo, "HEAD")) === "-");
}

// ---- links are refused, not followed (declared behaviour change) ----
if (linkMade) {
  const { repo, git } = mkRepo(TMP, "link");
  const target = path.join(TMP, "link-target.txt");
  fs.writeFileSync(target, `${SHA_B}\n`);
  fs.writeFileSync(path.join(git, "refs", "heads", "main"), `${SHA_A}\n`);
  fs.rmSync(path.join(git, "refs", "heads", "main"));
  fs.symlinkSync(target, path.join(git, "refs", "heads", "main"), "file");
  check("a symlinked loose ref is refused, NOT followed -> unresolved ('-')", (await readBaseSha(repo, "HEAD")) === "-");
  fs.rmSync(path.join(git, "refs", "heads", "main")); // remove the link itself, then restore a real file
  fs.writeFileSync(path.join(git, "refs", "heads", "main"), `${SHA_A}\n`);
  fs.rmSync(path.join(git, "HEAD"));
  fs.symlinkSync(target, path.join(git, "HEAD"), "file");
  check("a symlinked HEAD is refused, NOT followed -> '-'", (await readBaseSha(repo, "HEAD")) === "-");
} else console.log("SKIP  symlink cases: cannot create a file symlink here (an OS-privilege property)");

// ---- FIFO (POSIX only), in a child under a hard timeout ----
if (POSIX) {
  for (const scenario of ["starve", "swap"]) {
    const root = path.join(TMP, `child-${scenario}`);
    fs.mkdirSync(root, { recursive: true });
    const t0 = Date.now();
    const r = spawnSync(process.execPath, [HERE, "child", scenario, root], { encoding: "utf8", timeout: 30000, env: { ...process.env } });
    const res = /RESULT (.*)/.exec(r.stdout ?? "");
    const o = res ? JSON.parse(res[1]) : {};
    check(`FIFO (${scenario}): the child RETURNS (pre-fix the threadpool is pinned and the child is killed at the timeout)`, r.error === undefined && r.signal === null && r.status === 0, { signal: r.signal, status: r.status, ms: Date.now() - t0 });
    if (scenario === "starve") {
      check("FIFO (starve): an unrelated fs.promises.stat completed promptly while 6 FIFO reads were in flight", typeof o.probeMs === "number" && o.probeMs < 2000, o);
      check("FIFO (starve): every FIFO-backed lookup degrades — refs null, HEAD '-'", Array.isArray(o.results) && o.results.slice(0, 5).every((x) => x === null) && o.results[5] === "-", o);
    } else check("FIFO (swap): a FIFO swapped in after the lstat is refused -> null", o.result === null, o);
  }
} else console.log("SKIP  FIFO cases: need mkfifo (POSIX only)");

finishAndExit(failures);
