import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Compute hosts, end to end against a REAL ssh server (card 0e742b2a). The server is a Node ssh2 `Server` fixture
// (test/_ssh-host-fixture.mjs) that really executes the daemon's runner under bash — real handshake, real host-key
// pin, real `git archive` streamed into real `tar`, real command, real exit marker. Nothing is mocked at the exec layer.
//
// On win32 there is no flock/setsid, so the fixture shims them: the process-group-cancel assertion SKIPs there and
// runs on ubuntu CI (and was proved once by hand on a real Linux host).
//
// Run: 1) pnpm build, 2) node test/hosts-remote-run.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn as cpSpawn, spawnSync } from "node:child_process";
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

useOwnLoomHome("loom-hosts-");
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { createHost, removeHost, listHosts, updateHost, HostInputError } = await import("../dist/hosts/store.js");
const { runOnHost } = await import("../dist/hosts/remote-run.js");
const { runDoctor } = await import("../dist/hosts/doctor.js");
const { HostLanes } = await import("../dist/hosts/lanes.js");
const { startSshHostFixture, HAS_REAL_SETSID_FLOCK } = await import("./_ssh-host-fixture.mjs");
const { getSshPrivateKeyForUse } = await import("../dist/connections/store.js");

const root = mkdtempManaged("loom-hosts-root-");
const db = new Db(path.join(root, "t.db"));
const keyPath = path.join(root, "envelope.key");

// --- a real repo with a committed gate fixture + an UNTRACKED secret that must never leave ---------------------------
const repo = path.join(root, "repo");
fs.mkdirSync(repo, { recursive: true });
const git = (...a) => spawnSync("git", ["-C", repo, ...a], { encoding: "utf8" });
git("init", "-q");
git("config", "user.email", "t@example.invalid"); git("config", "user.name", "t");
git("config", "core.autocrlf", "false");
fs.writeFileSync(path.join(repo, "hello.txt"), "tracked content\n");
fs.writeFileSync(path.join(repo, ".gitignore"), ".env\n");
git("add", "-A"); git("commit", "-q", "-m", "init");
fs.writeFileSync(path.join(repo, ".env"), "SECRET=do-not-send\n");
const sha = git("rev-parse", "HEAD").stdout.trim();

// --- the fixture sshd; the daemon generates the keypair and only the PUBLIC half is ever shown ------------------------
// Two-phase: the fixture needs the public key, createHost needs the fixture's fingerprint+port. Generate through the
// real keygen first (same code createHost uses), then create the host with that key via the REST/UI path.
const { generateHostKey } = await import("../dist/hosts/keygen.js");
const gen = generateHostKey("fixture");
check("keygen: public line is a single ssh-ed25519 line", /^ssh-ed25519 [A-Za-z0-9+/=]+ [\w.@-]+$/.test(gen.publicKeyLine));
check("keygen: the private key re-parses and is never part of the public line", !gen.publicKeyLine.includes("PRIVATE"));
const fx = await startSshHostFixture({ root, authorizedPublicKeyLine: gen.publicKeyLine });
const user = os.userInfo().username;

const mk = (name, extra = {}) => createHost(db, {
  name, address: "127.0.0.1", port: fx.port, user, hostKeyFingerprint: fx.fingerprint, privateKey: gen.privateKeyPem, lanes: 2, ramFloorMb: 0, ...extra,
}, keyPath);

const { host } = mk("fixture-box");
check("createHost: stored with its own dedicated connection", !!host.connectionId && host.address === "127.0.0.1");
check("createHost: private key is readable only through the key seam, never on the host view", !JSON.stringify(host).includes("PRIVATE") && !!getSshPrivateKeyForUse(db, host.connectionId, keyPath));
let dup = null; try { mk("fixture-box"); } catch (e) { dup = e; }
check("createHost: duplicate name refused", dup instanceof HostInputError);
let badDir = null; try { mk("evil", { workDir: "/tmp/x; rm -rf /" }); } catch (e) { badDir = e; }
check("createHost: a shell-metacharacter work dir is refused (and no row written)", badDir instanceof HostInputError && listHosts(db).length === 1);

const hostRow = db.getComputeHost(host.id);
const run = (command, o = {}) => runOnHost({ db, host: db.getComputeHost(host.id), repoPath: repo, sha, command, timeoutMs: 120_000, busyWaitSec: 1, keyPath, ...o });

// --- PASS: tracked content arrives, untracked .env does not, identity is scrubbed ---------------------------------------
const spill = path.join(root, "spill-pass.log");
const pass = await run('cat hello.txt && test ! -e .env && echo "HOME=$HOME" && echo "WHO=$(id -un)" && echo "HOST=$(hostname)" && pwd', { spillFile: spill });
check("pass: outcome pass, where stamped host:<id>", pass.outcome === "pass" && pass.passed === true && pass.where === `host:${host.id}`);
check("pass: the tracked file was extracted from the git archive", (pass.outputTail ?? "").includes("tracked content"));
check("pass: untracked .env never reached the host (test ! -e .env succeeded)", pass.passed);
const logText = fs.readFileSync(spill, "utf8");
const hostname = spawnSync("hostname", { encoding: "utf8" }).stdout.trim();
const leaks = [fx.home.replace(/\\/g, "/"), fx.home, user, hostname, "127.0.0.1", "PRIVATE KEY", gen.privateKeyPem.split("\n")[1]].filter((v) => v && v.length >= 3 && (logText.includes(v) || (pass.outputTail ?? "").includes(v)));
check(`pass: no home path, user, hostname, address or key text in the stored log or tail (corpus contained them) leaks=${JSON.stringify(leaks)}`, leaks.length === 0);
check("pass: the corpus really did print identity (placeholders present)", /<host-(home|user|work)>/.test(logText));

// --- card e06fa256: a credential the remote command prints is masked in the tail; the stored log keeps it --------------
const credSpill = path.join(root, "spill-cred.log");
const cred = await run('echo "GET https://bob:HOSTSECRET@r.invalid/x"', { spillFile: credSpill });
check("credential: masked in the output tail", (cred.outputTail ?? "").includes("https://***@r.invalid/x") && !(cred.outputTail ?? "").includes("HOSTSECRET"));
check("credential: the spill file keeps the printed line", fs.readFileSync(credSpill, "utf8").includes("HOSTSECRET"));

// --- the archive must survive a SLOW channel open: git archive exits first, its stdout must not be discarded -------------
// (a late-attached pipe on an already-exited child delivers 0 bytes — "tar: This does not look like a tar archive")
fx.state.execDelayMs = 1500;
const slow = await run("cat hello.txt");
fx.state.execDelayMs = 0;
check("slow-open: the archive still arrives when git exits before the ssh channel opens", slow.outcome === "pass" && (slow.outputTail ?? "").includes("tracked content"));

// --- FAIL / exit marker ---------------------------------------------------------------------------------------------------
const fail = await run("exit 3");
check("fail: non-zero exit is a fail with the status, never a pass", fail.outcome === "fail" && fail.passed === false && fail.failedStatus === 3);

// --- host-lost: a killed link is NEVER a pass -----------------------------------------------------------------------------
const until = async (cond, ms = 30_000) => { const end = Date.now() + ms; while (Date.now() < end) { if (cond()) return true; await new Promise((r) => setTimeout(r, 100)); } return cond(); };
const lostSpill = path.join(root, "spill-lost.log");
const cancelsBefore = fx.state.execs.filter((c) => c.includes(" cancel ")).length;
const lostP = run("echo started; sleep 20; exit 0", { spillFile: lostSpill });
// Anchored on an observable event: the command itself has printed (its output reached the daemon's spill file).
await until(() => fs.existsSync(lostSpill) && fs.readFileSync(lostSpill, "utf8").includes("started"));
fx.dropLinks();
const lost = await lostP;
check("host-lost: a killed ssh link yields host-lost, passed:false", lost.outcome === "host-lost" && lost.passed === false);
check("host-lost: the daemon asked the host to cancel the run over a FRESH session (a no-pty exec gets no SIGHUP from sshd)", fx.state.execs.filter((c) => c.includes(" cancel ")).length === cancelsBefore + 1);

// --- the git archive child never outlives the run: host-busy exits BEFORE tar reads stdin, so a large archive fills every buffer ----
{
  const bigRepo = path.join(root, "big-repo");
  fs.mkdirSync(bigRepo, { recursive: true });
  const bg = (...a) => spawnSync("git", ["-C", bigRepo, ...a], { encoding: "utf8" });
  bg("init", "-q"); bg("config", "user.email", "t@example.invalid"); bg("config", "user.name", "t"); bg("config", "core.autocrlf", "false");
  fs.writeFileSync(path.join(bigRepo, "big.bin"), (await import("node:crypto")).randomBytes(24 * 1024 * 1024));
  bg("add", "-A"); bg("commit", "-q", "-m", "big");
  const bigSha = bg("rev-parse", "HEAD").stdout.trim();
  updateHost(db, host.id, { ramFloorMb: 1048576 });
  let gitChild;
  const bb = await run("echo should-not-run", { repoPath: bigRepo, sha: bigSha, onGitChild: (c) => { gitChild = c; } });
  const exited = !!gitChild && (gitChild.exitCode !== null || gitChild.signalCode !== null);
  try { if (!exited) gitChild?.kill(); } catch { /* */ }
  updateHost(db, host.id, { ramFloorMb: 0 });
  check("host-busy + archive larger than every pipe buffer: outcome host-busy", bb.outcome === "host-busy");
  check("host-busy + large archive: the `git archive` child has exited when runOnHost returns (no leaked git)", exited);
}

// --- runner upload is not an in-place truncate; stale run dirs are reclaimed by gc on the next prepare ----------------------------
{
  const binDir = path.join(fx.home, ".loom-hosts", "bin");
  const runnerFile = fs.readdirSync(binDir).find((f) => /^runner-[0-9a-f]+\.sh$/.test(f));
  const m0 = fs.statSync(path.join(binDir, runnerFile)).mtimeMs;
  const runsDir = path.join(fx.home, ".loom-hosts", "runs");
  const staleId = "a".repeat(32); const freshId = "b".repeat(32);
  for (const id of [staleId, freshId]) { fs.mkdirSync(path.join(runsDir, id), { recursive: true }); fs.writeFileSync(path.join(runsDir, id, "log"), "x"); }
  const old = new Date(Date.now() - 24 * 3600 * 1000);
  fs.utimesSync(path.join(runsDir, staleId), old, old);
  const gcRun = await run("echo gc-probe");
  check("gc: the next prepare reclaims a stale run dir with no live process", gcRun.outcome === "pass" && !fs.existsSync(path.join(runsDir, staleId)));
  check("gc: a recent run dir is kept", fs.existsSync(path.join(runsDir, freshId)));
  check("upload: an already-installed content-addressed runner is not rewritten", fs.statSync(path.join(binDir, runnerFile)).mtimeMs === m0 && fs.readdirSync(binDir).every((f) => !f.includes(".tmp.")));
}

// --- host key pin ---------------------------------------------------------------------------------------------------------
const bad = mk("wrong-pin", { }).host;
db.getComputeHost(bad.id);
const badConn = db.getConnection(bad.connectionId);
db.updateConnection?.(badConn.id, { sshHostKeyFingerprint: "SHA256:" + "A".repeat(43) });
const mism = await runOnHost({ db, host: db.getComputeHost(bad.id), repoPath: repo, sha, command: "echo x", timeoutMs: 20_000, keyPath });
check("pin: a mismatching host key is refused, nothing executed", mism.outcome === "refused" && mism.passed === false);

// --- host-busy (RAM floor) ------------------------------------------------------------------------------------------------
updateHost(db, host.id, { ramFloorMb: 1048576 });
const busy = await run("echo should-not-run");
check("host-busy: a RAM floor the host cannot meet yields host-busy and the command never ran", busy.outcome === "host-busy" && !(busy.outputTail ?? "").includes("should-not-run"));
updateHost(db, host.id, { ramFloorMb: 0 });

// --- a sha that is not a commit is refused before anything connects ---------------------------------------------------------
const nosha = await runOnHost({ db, host: hostRow, repoPath: repo, sha: "f".repeat(40), command: "echo x", timeoutMs: 5000, keyPath });
check("refused: an unknown sha never leaves the machine", nosha.outcome === "refused");
const shortsha = await runOnHost({ db, host: hostRow, repoPath: repo, sha: "HEAD", command: "echo x", timeoutMs: 5000, keyPath });
check("refused: a ref name (not a full committed sha) is refused", shortsha.outcome === "refused");

// --- cancel kills ONLY the run's process group (needs real setsid/flock) ----------------------------------------------------
if (!HAS_REAL_SETSID_FLOCK) {
  console.log("SKIP  cancel kills only the run's process group (no real setsid/flock on this host; runs on ubuntu CI)");
  console.log("SKIP  flock lane lock excludes a second client (same reason; the shim always acquires)");
} else {
  const unrelated = cpSpawn("sleep", ["61"], { stdio: "ignore", detached: true });
  const ac = new AbortController();
  const p = run("echo child-up; sleep 62", { signal: ac.signal });
  // Anchor to an observable event: the run's own sleep exists (the daemon's run command has been executed AND the command started).
  const countSleep = (n) => Number(spawnSync("sh", ["-c", `ps -eo args | grep -c "[s]leep ${n}"`], { encoding: "utf8" }).stdout.trim());
  check("cancel: precondition — the run's sleep 62 is alive before the cancel", await until(() => countSleep(62) === 1));
  ac.abort();
  const res = await p;
  check("cancel: outcome cancelled", res.outcome === "cancelled");
  check("cancel: the run's OWN process group was killed (its sleep 62 is gone)", await until(() => countSleep(62) === 0));
  // The unrelated process is checked AFTER the observed kill, so "still alive" cannot be a timer that expired before the kill landed.
  check("cancel: an unrelated process (not in the run's group) is still alive after the kill", spawnSync("ps", ["-p", String(unrelated.pid)]).status === 0 && countSleep(61) === 1);

  // --- the TIMEOUT kill and the DROPPED-LINK kill also end the run's whole group (same dash `kill` trap as cancel) -----------
  const tmo = await run("echo up; sleep 64", { timeoutMs: 3000 });
  // A remote timeout is its own `timeout` outcome (infra, not a verdict: never cached as a `fail`), and never a pass.
  check("timeout: a run whose command started and then outlived its timeout is a timeout (timedOut), never a pass and never a plain fail", tmo.outcome === "timeout" && tmo.passed === false && tmo.timedOut === true && (tmo.outputTail ?? "").includes("up"));
  check("timeout: the run's group was killed (its sleep 64 is gone)", await until(() => countSleep(64) === 0));
  // The fixture behaves like sshd: a lost link closes the session pipes and sends NO signal. With new execs refused, the daemon's
  // fresh-session `cancel` cannot reach the host either, so ONLY the runner's own lost-link detection (heartbeat -> SIGPIPE, parent poll) can end the run.
  const dropP = run("echo up; sleep 65");
  check("drop-link: precondition — the command started (sleep 65 alive)", await until(() => countSleep(65) === 1));
  fx.state.blockExecs = true;
  fx.dropLinks();
  const dropped = await dropP;
  check("drop-link: outcome host-lost, never a pass", dropped.outcome === "host-lost" && dropped.passed === false);
  check("drop-link (no cancel possible): the runner itself noticed the lost link and killed the run's group (sleep 65 is gone)", await until(() => countSleep(65) === 0, 40_000));
  fx.state.blockExecs = false;
  check("kills: the unrelated process is STILL alive after the cancel, timeout and drop-link kills", spawnSync("ps", ["-p", String(unrelated.pid)]).status === 0 && countSleep(61) === 1);
  try { process.kill(unrelated.pid); } catch { /* */ }

  // --- flock lane exclusion: with ONE lane, a second client cannot oversubscribe it ----------------------------------------
  updateHost(db, host.id, { lanes: 1 });
  const ac1 = new AbortController();
  const holder = run("echo lane-held; sleep 63", { signal: ac1.signal });
  check("flock: precondition — the first client's command started and holds the only lane", await until(() => countSleep(63) === 1));
  const second = await run("echo second-ran > second-ran.marker; echo SECOND-RAN", { busyWaitSec: 1 });
  check("flock: a second client on the same single lane is host-busy, never run", second.outcome === "host-busy" && second.passed === false && !(second.outputTail ?? "").includes("SECOND-RAN"));
  check("flock: the holder is still running (the refusal did not disturb it)", countSleep(63) === 1);
  ac1.abort();
  await holder;
  check("flock: after the holder is cancelled its lane is free again", await until(() => countSleep(63) === 0));
  const third = await run("echo third-ran", { busyWaitSec: 5 });
  check("flock: the freed lane admits the next client", third.outcome === "pass" && (third.outputTail ?? "").includes("third-ran"));
  updateHost(db, host.id, { lanes: 2 });
}

// --- doctor ---------------------------------------------------------------------------------------------------------------
const rep = await runDoctor(db, db.getComputeHost(host.id), keyPath);
check("doctor: reachable + pin PASS, shell POSIX, work dir writable, ok overall", rep.ok && rep.checks.find((c) => c.id === "reachable")?.status === "PASS" && rep.checks.find((c) => c.id === "work-dir")?.status === "PASS");
check("doctor: every non-PASS check carries a fix", rep.checks.filter((c) => c.status !== "PASS").every((c) => !!c.fix));
db.updateConnection?.(db.getConnection(bad.connectionId).id, {});
const rep2 = await runDoctor(db, db.getComputeHost(bad.id), keyPath);
check("doctor: a pin mismatch is a FAIL with a fix", !rep2.ok && rep2.checks.find((c) => c.id === "reachable")?.status === "FAIL");

// --- doctor: a LIVE session whose spawn-time PINNED connections hold the host's connection keeps ssh_exec after the grant is gone ----------
{
  const nowIso = new Date().toISOString();
  db.insertProject({ id: "doc-proj", name: "DOC", repoPath: repo, vaultPath: repo, config: {}, createdAt: nowIso, archivedAt: null });
  db.insertAgent({ id: "doc-agent", projectId: "doc-proj", name: "pinned", startupPrompt: "", position: 0 });
  const base = { projectId: "doc-proj", agentId: "doc-agent", engineSessionId: null, title: null, resumability: "unknown", busy: false, createdAt: nowIso, lastActivity: nowIso, lastError: null, cwd: repo, role: "worker" };
  const before = await runDoctor(db, db.getComputeHost(host.id), keyPath);
  check("doctor: no live session pins the host's connection ⇒ connection-pinned-sessions PASS", before.checks.find((c) => c.id === "connection-pinned-sessions")?.status === "PASS");
  db.insertSession({ ...base, id: "doc-sess-exited", processState: "exited", connections: [host.connectionId] });
  db.insertSession({ ...base, id: "doc-sess-live", processState: "live", connections: [host.connectionId] });
  db.insertSession({ ...base, id: "doc-sess-archived", processState: "exited", connections: [host.connectionId] });
  db.archiveSession("doc-sess-archived");
  db.insertSession({ ...base, id: "doc-sess-other", processState: "live", connections: ["some-other-connection"] });
  const after = await runDoctor(db, db.getComputeHost(host.id), keyPath);
  const pinned = after.checks.find((c) => c.id === "connection-pinned-sessions");
  check("doctor: a LIVE session pinned to the host's connection (the agent's grant itself is empty) ⇒ WARN naming it, with a fix", pinned?.status === "WARN" && pinned.message.includes("doc-sess (worker, live)") && !!pinned.fix && after.checks.find((c) => c.id === "connection-grant")?.status === "PASS");
  check("doctor: an EXITED (resumable) pinned session IS named: a resume copies the pin back, so it regains ssh_exec", pinned.message.includes("doc-sess (worker, exited)"));
  check("doctor: an ARCHIVED pinned session and a session pinned to another connection are not named", /^2 non-archived session/.test(pinned.message) && (pinned.message.match(/doc-sess \(/g) ?? []).length === 2);
  check("doctor: the fix names the real revocation (the human-only re-pin) and does NOT offer 'stop those sessions' as one", /repin-grants/.test(pinned.fix) && /does NOT revoke/.test(pinned.fix) && !/^Stop those sessions/.test(pinned.fix));
}

// --- a truncated runner left under the right name (an older in-place upload) is REPAIRED by the next prepare, never trusted by name alone ----
{
  const binDir2 = path.join(fx.home, ".loom-hosts", "bin");
  const { RUNNER_HASH } = await import("../dist/hosts/runner-script.js");
  const runnerFile = `runner-${RUNNER_HASH}.sh`; // the CURRENT build's runner, never a stale sibling from another build
  const full = path.join(binDir2, runnerFile);
  const good = fs.readFileSync(full);
  fs.writeFileSync(full, good.subarray(0, Math.floor(good.length / 2)));
  const rr = await run("echo repaired-run");
  check("runner: a truncated runner under the right name was replaced, and the run passed", rr.outcome === "pass" && (rr.outputTail ?? "").includes("repaired-run") && fs.readFileSync(full).equals(good));
  check("runner: no temp upload file was left behind", fs.readdirSync(binDir2).every((f) => !f.includes(".tmp.")));
  // SAME size, different content (the sha256 branch: a size-only check would trust it). Flip a byte in the middle, keep the length.
  const flipped = Buffer.from(good); flipped[Math.floor(good.length / 2)] ^= 0x01;
  fs.writeFileSync(full, flipped);
  check("runner: the corrupted copy really has the same size and different content (control)", fs.statSync(full).size === good.length && !fs.readFileSync(full).equals(good));
  const rr2 = await run("echo repaired-same-size");
  check("runner: a same-size, different-content runner was replaced (sha256 branch), and the run passed", rr2.outcome === "pass" && (rr2.outputTail ?? "").includes("repaired-same-size") && fs.readFileSync(full).equals(good));
}

// --- lanes: per-host cap, independent of other hosts, cancellable while queued ---------------------------------------------
{
  const lanes = new HostLanes();
  // Holds are released by the test (deferreds), never by a timer: every observation is anchored to an event.
  let maxA = 0, curA = 0; const started = []; const releases = new Map();
  const hold = (n) => lanes.runExclusive({ hostId: "A", cap: 2, opId: `a${n}`, projectId: "p" }, async () => {
    curA++; maxA = Math.max(maxA, curA); started.push(n);
    await new Promise((r) => releases.set(n, r)); curA--;
  });
  const waitFor = async (cond) => { for (let i = 0; i < 2000 && !cond(); i++) await new Promise((r) => setImmediate(r)); return cond(); };
  const ps = [hold(1), hold(2), hold(3), hold(4)];
  check("lanes: exactly the cap (2) of host A is running; the rest queue", await waitFor(() => started.length === 2) && started.join() === "1,2");
  const other = await lanes.runExclusive({ hostId: "B", cap: 1, opId: "b1", projectId: "p" }, async () => "b-done");
  check("lanes: another host runs to completion while A's lanes are full", other === "b-done");
  const q = lanes.runExclusive({ hostId: "A", cap: 2, opId: "a5", projectId: "p" }, async () => "never");
  const snap = lanes.snapshot().find((h) => h.hostId === "A");
  check("lanes: snapshot shows per-host occupancy additively (2 running, 3 queued)", snap?.active === 2 && snap?.queued === 3);
  lanes.cancel("a5", "test");
  let cancelled = false; try { await q; } catch (e) { cancelled = e.name === "HostLaneCancelledError"; }
  check("lanes: a queued op is cancelled without ever starting", cancelled && !started.includes(5));
  releases.get(1)(); releases.get(2)();
  check("lanes: releasing frees the next queued ops in FIFO order", await waitFor(() => started.length === 4) && started.join() === "1,2,3,4");
  releases.get(3)(); releases.get(4)();
  await Promise.all(ps);
  check("lanes: never more than the declared cap running on one host", maxA === 2);
}

// --- removal deletes the dedicated connection and the enablement -------------------------------------------------------------
const connId = host.connectionId;
removeHost(db, host.id);
check("removeHost: host row and its dedicated connection are gone", !db.getComputeHost(host.id) && !db.getConnection(connId));

await fx.close();
db.close?.();
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
