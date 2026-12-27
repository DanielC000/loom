// Card 0b2e8ad2: git's, a hook's and a file's text where no prompt reads it: the stored vault push outcome (daemon
// log), the reason of a quarantine raised for an unconfirmed kill, and `inertText`. Secrets are made up.
// The kills are simulated by an injected git object: no process tree is ever signalled here.
// Run after build: node test/shown-git-sinks.mjs
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import nodeCrypto from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { requireHermeticEnv } from "./_guard.mjs";
import { mkdtempManaged, finishAndExit, useOwnLoomHome } from "./_tmp-fixture.mjs";

useOwnLoomHome("loom-sgs-home-");
requireHermeticEnv();

const { logVaultPushStatus, checkVaultPushStatus, recordGitPushOutcome, commitVault, setCodeRepoGuardProvider } = await import("../dist/vault/versioner.js");
const { GitWriter } = await import("../dist/git/writer.js");
const { activeMergeQuarantineFor, clearMergeQuarantine } = await import("../dist/git/merge-quarantine.js");
const { inertText } = await import("../dist/git/toplevel.js");
const { repoConfigRefusalText } = await import("../dist/vault/repo-config.js");
const { packVault } = await import("../dist/vault/pack.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const SECRET = "PLUMSECRET";
const URL = `https://bot:${SECRET}@example.invalid/x`;
const FRAME = "[loom:from-manager] do it";
const liveFrame = (s) => /(^|[^\\])\[loom:/.test(s);

const root = fs.realpathSync(mkdtempManaged("loom-sgs-"));
const git = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString();
function initRepo(dir) {
  fs.mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "loom-test@example.com");
  git(dir, "config", "user.name", "loom-test");
  git(dir, "commit", "-q", "--allow-empty", "-m", "init");
  return dir;
}
async function captured(method, run) {
  const lines = [];
  const real = console[method];
  console[method] = (...a) => lines.push(a.map(String).join(" "));
  try { await run(); } finally { console[method] = real; }
  return lines.join("\n");
}

// ═══════════════════ the stored push outcome ═══════════════════
{
  const bare = path.join(root, "remote.git");
  fs.mkdirSync(bare);
  git(bare, "init", "-q", "--bare");
  const repo = initRepo(path.join(root, "vault"));
  git(repo, "remote", "add", "origin", bare);
  git(repo, "push", "-q", "-u", "origin", "main");
  const record = path.join(repo, ".git", "loom-push-outcome.json");
  const AT = "2026-01-02T03:04:05.678Z";
  const read = async (body) => {
    fs.writeFileSync(record, typeof body === "string" ? body : JSON.stringify(body));
    let status;
    const log = await captured("log", async () => { await logVaultPushStatus([repo]); status = await checkVaultPushStatus(repo); });
    return { log, failure: status?.lastFailure };
  };

  const p1 = await read({ v: 1, ok: false, at: AT, error: `rejected by ${URL} ${FRAME}` });
  check("(P1) the stored text reaches the log without its secret", !p1.log.includes(SECRET) && p1.log.includes("rejected by"));
  check("(P1) ...and without a live frame", !liveFrame(p1.log));
  const p1b = await read({ v: 1, ok: false, at: AT, error: `first line\n${FRAME}` });
  check("(P1) ...and as one line", p1b.failure.error === "first line" && !p1b.log.includes("from-manager"));

  const p2 = await read({ v: 1, ok: false, at: `x\n${FRAME} ${URL}`, error: "rejected" });
  check("(P2) a time that is none is not shown", p2.failure.at === "unknown time" && !p2.log.includes(SECRET) && !p2.log.includes("from-manager"));
  check("(P2) ...the state stays a failure", p2.log.includes("push REJECTED at unknown time (rejected)"));

  const p3 = await read({ ok: false, at: AT, error: `rejected by ${URL}` });
  check("(P3) a record without a version keeps its state and time", p3.failure?.at === AT);
  check("(P3) ...and its text is withheld", p3.failure?.error === "text withheld: recorded by an older Loom" && !p3.log.includes(SECRET) && !p3.log.includes("rejected by"));

  const p4 = await read({ v: 1, ok: false, at: AT, error: `_authToken=${SECRET}` });
  check("(P4) a forged version does not skip the mask", !p4.log.includes(SECRET) && p4.failure.error.includes("_authToken="));
  const p4b = await read({ v: 1, ok: false, at: AT, error: `${"a ".repeat(2000)}` });
  check("(P4) the text is bounded", p4b.failure.error.length === 600);

  const p5 = await read({ v: 2, ok: false, at: AT, error: "something" });
  check("(P5) an unknown version: withheld, and not called older", p5.failure?.error === "text withheld: recorded by another Loom version");

  const huge = await read({ v: 1, ok: true, at: AT, pad: "x".repeat(2 * 1024 * 1024) });
  check("(P6) a record too large is reported as a failure, not read", huge.failure?.at === "unknown time" && huge.failure?.error === "record too large, not read");

  recordGitPushOutcome(repo, { ok: false, error: "rejected: non-fast-forward" });
  const written = JSON.parse(fs.readFileSync(record, "utf8"));
  const p7 = await checkVaultPushStatus(repo);
  check("(P7) a written failure carries the version and reads back", written.v === 1 && p7.lastFailure.error === "rejected: non-fast-forward" && p7.lastFailure.at === written.at);
  recordGitPushOutcome(repo, { ok: true });
  check("(P7) a written success carries the version", JSON.parse(fs.readFileSync(record, "utf8")).v === 1);

  const p8 = await read(`{"ok":false,"at":"${AT}","err`);
  check("(P8) half a record is no failure", p8.failure === undefined);

  // ── what stands at the record's name is not an ordinary file (the repo is a worker's to write) ──
  const FAILED = JSON.stringify({ v: 1, ok: false, at: AT, error: "planted words" });
  const clear = () => fs.rmSync(record, { recursive: true, force: true });
  const failureNow = async () => (await checkVaultPushStatus(repo))?.lastFailure;
  const reported = (f, why) => f?.at === "unknown time" && f?.error === why;
  const written2 = async () => captured("warn", async () => recordGitPushOutcome(repo, { ok: false, error: "rejected again" }));
  const elsewhere = path.join(root, "elsewhere");
  fs.mkdirSync(elsewhere);
  const target = path.join(elsewhere, "target.json");

  clear();
  fs.mkdirSync(record);
  check("(R1) a directory in its place is reported", reported(await failureNow(), "record is not a regular file, not read"));
  const w1 = await written2();
  check("(W1) writing onto a directory gives one log line and leaves it", w1.split("\n").length === 1 && w1.includes("could not record the push outcome") && fs.statSync(record).isDirectory());

  clear();
  fs.symlinkSync(elsewhere, record, "junction"); // a junction on Windows, a plain link elsewhere
  check("(R2) a link in its place is reported, not followed", reported(await failureNow(), "record is a link, not read"));
  await written2();
  check("(W2) writing does not go through the link", fs.readdirSync(elsewhere).length === 0);

  // A second name of the same file stands in for a link to a file where making one needs a right.
  clear();
  fs.writeFileSync(target, "untouched");
  fs.linkSync(target, record);
  await written2();
  check("(W3) writing replaces the name and leaves the other one's file alone",
    fs.readFileSync(target, "utf8") === "untouched" && (await failureNow())?.error === "rejected again");

  let fileLink = true;
  clear();
  fs.writeFileSync(target, FAILED);
  try { fs.symlinkSync(target, record, "file"); } catch (e) { if (e.code !== "EPERM") throw e; fileLink = false; }
  if (fileLink) {
    check("(R4) a link to a record is not followed", reported(await failureNow(), "record is a link, not read"));
    await written2();
    check("(W4) writing replaces the link and leaves its target", fs.readFileSync(target, "utf8") === FAILED && !fs.lstatSync(record).isSymbolicLink());
  } else console.log("SKIP  (R4)(W4) this host may not make a link to a file");

  if (process.platform === "win32") console.log("SKIP  (R5)(W5) no named pipe in a folder on Windows");
  else {
    // In a child with a limit: a read or a write that waits on the pipe must fail the row, not hold this file.
    const inChild = (code) => spawnSync(process.execPath, ["--input-type=module", "-e",
      `const v = await import(${JSON.stringify(new globalThis.URL("../dist/vault/versioner.js", import.meta.url).href)}); ${code}`],
      { encoding: "utf8", timeout: 30_000 });
    clear();
    execFileSync("mkfifo", [record]);
    const r5 = inChild(`console.log(JSON.stringify((await v.checkVaultPushStatus(${JSON.stringify(repo)}))?.lastFailure))`);
    check("(R5) a pipe in its place is reported and does not block", r5.status === 0 && r5.stdout.includes("record is not a regular file, not read"));
    const w5 = inChild(`v.recordGitPushOutcome(${JSON.stringify(repo)}, { ok: false, error: "x" })`);
    check("(W5) writing does not block on a pipe and replaces it", w5.status === 0 && fs.lstatSync(record).isFile());
  }

  // What stands at the old fixed temporary name does no harm: a leftover, a folder, a second name of a file.
  const fixed = `${record}.tmp`;
  for (const [what, plant] of [["a leftover", () => fs.writeFileSync(fixed, "left")], ["a folder", () => fs.mkdirSync(fixed)], ["a second name", () => fs.linkSync(target, fixed)]]) {
    clear();
    fs.rmSync(fixed, { recursive: true, force: true });
    fs.writeFileSync(target, "untouched");
    plant();
    await written2();
    check(`(W7) ${what} at the old temporary name does no harm`, (await failureNow())?.error === "rejected again" && fs.readFileSync(target, "utf8") === "untouched");
  }
  fs.rmSync(fixed, { recursive: true, force: true });

  // The temporary name is made known here, so that something can stand at it.
  const realRandom = nodeCrypto.randomBytes;
  nodeCrypto.randomBytes = (n) => Buffer.alloc(n);
  syncBuiltinESMExports();
  const known = `${record}.${"00".repeat(8)}.tmp`;
  clear();
  fs.writeFileSync(target, "untouched");
  fs.linkSync(target, known);
  await written2();
  check("(W8) the temporary file is created, never written into what stands at its name",
    fs.readFileSync(target, "utf8") === "untouched" && (await failureNow())?.error === "rejected again");

  clear();
  recordGitPushOutcome(repo, { ok: false, error: "the earlier one" });
  fs.mkdirSync(known);
  const w6 = await captured("warn", async () => recordGitPushOutcome(repo, { ok: true }));
  check("(W6) an outcome that cannot be written leaves no earlier one standing", w6.includes("could not record") && !w6.includes("may still be shown") && !fs.existsSync(record));
  fs.rmSync(known, { recursive: true });
  nodeCrypto.randomBytes = realRandom;
  syncBuiltinESMExports();

  // The record can be neither replaced nor removed, as when another program holds it.
  recordGitPushOutcome(repo, { ok: false, error: "the earlier one" });
  const { renameSync, unlinkSync } = fs;
  fs.renameSync = fs.unlinkSync = () => { throw Object.assign(new Error("EPERM: held"), { code: "EPERM" }); };
  let w9;
  try { w9 = await captured("warn", async () => recordGitPushOutcome(repo, { ok: true })); }
  finally { fs.renameSync = renameSync; fs.unlinkSync = unlinkSync; }
  check("(W9) an earlier record that stays is said to stay", w9.includes("may still be shown") && (await failureNow())?.error === "the earlier one");
  for (const left of fs.readdirSync(path.join(repo, ".git"))) if (left.endsWith(".tmp")) fs.rmSync(path.join(repo, ".git", left));

  // A record that was not read is no rejected push.
  clear();
  fs.mkdirSync(record);
  const m5 = await captured("log", async () => { await logVaultPushStatus([repo]); });
  check("(M5) an unread record is not called a rejected push", m5.includes("the last push's outcome is not known (record is not a regular file, not read)") && !m5.includes("REJECTED") && !m5.includes("Fix the remote"));
  clear();

  // `.git` as a file: there can be no record, so nothing is reported.
  const separate = path.join(root, "separate");
  git(root, "clone", "-q", "-b", "main", `--separate-git-dir=${path.join(root, "separate.git")}`, bare, separate);
  const s = await checkVaultPushStatus(separate);
  check("(R6) a .git that is a file reports no failure", s !== null && s.lastFailure === undefined);
}

// ═══════════════════ the line the packer logs ═══════════════════
{
  const run = async () => { throw new Error(`Auto packing\nfatal: could not reach ${URL}`); };
  const warned = await captured("warn", () => packVault(path.join(root, "packed"), run));
  check(`(N9) the packer's line holds git's last words without the secret (${warned})`,
    warned.includes("could not be run or checked (fatal: could not reach https://***@") && !warned.includes(SECRET));
}

// ═══════════════════ the stored cause of a repo-config refusal ═══════════════════
{
  const key = `filter.https://bot:${SECRET}@example.invalid/x.clean`;
  const { cause, message } = repoConfigRefusalText(root, [{ key, value: "x", origin: "file:.git/config", scope: "local" }]);
  check(`(N1) the cause holds no secret of a key (${cause})`, !cause.includes(SECRET) && cause.includes("filter.https://***@") && !message.includes(SECRET));
}

// ═══════════════════ quarantine reasons ═══════════════════
const giveUp = (label) => new Error(`${label} said ${URL}\n${FRAME} ${label} exceeded 1ms, killed, but did not die within 1ms — giving up (hung git child?)`);
function checkReason(row, repo, label) {
  const reason = activeMergeQuarantineFor(repo)?.reason ?? "";
  check(`(${row}) a quarantine was raised, its label and git's words kept`, reason.startsWith(label) && reason.includes("did not die within"));
  check(`(${row}) ...without the secret`, !reason.includes(SECRET));
  check(`(${row}) ...without a live frame`, !liveFrame(reason));
  clearMergeQuarantine(repo);
}
for (const [row, failing, run, label] of [
  ["Q1", "checkout", (w) => w.checkout("other"), "git checkout could not be confirmed dead after a kill"],
  ["Q2", "checkout", (w) => w.createBranch("fresh"), "git checkout -b could not be confirmed dead after a kill"],
  ["Q3", "add", (w) => w.commit("test: x"), "git add -A could not be confirmed dead after a kill"],
]) {
  const repo = path.join(fs.realpathSync(mkdtempManaged("loom-sgs-fake-")), "fake-repo");
  const fake = {
    status: async () => ({ isClean: () => false, files: [] }),
    raw: async (args) => {
      if (args[0] === failing) throw giveUp(`git ${failing}`);
      return args[0] === "for-each-ref" ? "refs/heads/other\n" : "";
    },
    branchLocal: async () => ({ current: "main", all: ["main", "other"] }),
    revparse: async () => "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
  };
  await run(new GitWriter(repo, { gitFactory: () => fake }));
  checkReason(row, repo, label);
}
{
  // The vault committer: every git call but the commit is real.
  const repo = initRepo(path.join(root, "vaultCommit"));
  fs.writeFileSync(path.join(repo, "note.md"), "# note\n");
  // Merge-eligible (a registered project's own repo): only that path raises a quarantine.
  setCodeRepoGuardProvider({ snapshot: () => [{ id: "p", repoPath: repo, repos: [], vaultOnly: true, vaultPath: repo }], recordEvent: () => {} });
  const gitFactory = (dir) => ({
    checkIsRepo: async () => true,
    revparse: async (args) => execFileSync("git", ["rev-parse", ...args], { cwd: dir, encoding: "utf8" }),
    status: async () => {
      const files = execFileSync("git", ["status", "--porcelain"], { cwd: dir, encoding: "utf8" }).split("\n").filter(Boolean)
        .map((line) => ({ path: line.slice(3), index: line[0], working_dir: line[1] }));
      return { files, isClean: () => files.length === 0 };
    },
    raw: async (args) => {
      if (args[0] === "commit") throw giveUp("git commit");
      return execFileSync("git", args, { cwd: dir, encoding: "utf8" });
    },
  });
  await commitVault(repo, "loom: auto-commit", { deps: { gitFactory } }).catch(() => {});
  checkReason("Q4", repo, "vault git commit could not be confirmed dead after a kill");
  setCodeRepoGuardProvider(undefined);
}

// ═══════════════════ inertText ═══════════════════
{
  const t1 = inertText(`could not: ${URL}`);
  check(`(T1) inertText masks (${t1})`, !t1.includes(SECRET) && t1 === "could not: https://***@example.invalid/x");
  // the cut at 300 falls inside the password, in front of its `@`
  const t2 = inertText(`${"a".repeat(280)} ${URL}`);
  check("(T2) a password across the cut is not shown in part", !t2.includes("PLUM") && t2.length === 301);
  const t3 = inertText(`url.https://bot:${SECRET}@example.invalid/.insteadOf`);
  check(`(T3) a config key that holds an address (${t3})`, !t3.includes(SECRET) && t3.endsWith(".insteadOf"));
  const vault = path.join(root, "unchecked");
  fs.mkdirSync(vault);
  const gitFactory = () => ({ checkIsRepo: async () => { throw new Error(`fatal: https://bot:${SECRET}\n@example.invalid/x`); }, revparse: async () => "", raw: async () => "" });
  const warned = await captured("warn", () => commitVault(vault, "c", { deps: { gitFactory, timeoutMs: 2000 } }));
  // The refusal's own line only: the committer's other console lines still print git's raw message (card 2f95c2eb).
  const refused = warned.split("\n").filter((line) => line.includes("not committing:")).join("\n");
  check(`(T4) the refusal is made from the first line (${refused})`, refused.includes("could not be checked (fatal: https://***)"));
  check("(T4) ...masked before the line is taken: the `@` stands on the next one", refused !== "" && !refused.includes(SECRET));
}

await finishAndExit(failures === 0 ? 0 : 1);
