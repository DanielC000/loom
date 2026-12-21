// Card 65d35189 — pin each worker worktree's identity before a daemon-side git write. 9300bb11 stops a NAIVE
// repoint of a worktree's `.git` at a sibling's entry; two variants still passed every check:
//   V1 the worktree DIRECTORY replaced by a symlink/junction to a sibling (git "in" A acts on B), and
//   V2 a CONSISTENT pair: A's `.git` AND B's entry `gitdir` rewritten together.
// The fix: checkCommondirTrust refuses a link at the worktree root, and compares the worktree against the identity
// Loom recorded when it cut it (admin entry name + root/.git file ids). Identity only ever WIDENS a refusal.
// Real git + real createWorktree/removeWorktree throughout; no daemon, no claude.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { useOwnLoomHome, registerForCleanup, finishAndExit } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

// createWorktree( is called below: a temp LOOM_HOME must be in force BEFORE the dist import (WORKTREES_DIR is a sibling of it).
useOwnLoomHome("loom-wtid-home-");
requireHermeticEnv();
const bounded = await import("../dist/git/bounded.js");
const { checkCommondirTrust, registerWorktreeIdentityStore, recordWorktreeIdentity, forgetWorktreeIdentity, canonicalGit, CanonicalGitCommondirRefusal, CanonicalGitWorktreeIdentityRefusal, describeGitFailure, canonicalFailureMessage } = bounded;
const { createWorktree, removeWorktree, renameWorktreeDirAside, worktreeIdentityKey, classifiedRefusalKindText } =await import("../dist/git/worktrees.js");
const { backfillWorktreeIdentities } = await import("../dist/git/worktree-identity-backfill.js");

const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), "loom-wtid-"));
registerForCleanup(SCRATCH);
const git = (cwd, args) => execSync(`git ${args}`, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const ID = "-c user.email=wtid@loom -c user.name=wtid";
const MAIN = path.join(SCRATCH, "main");
fs.mkdirSync(MAIN, { recursive: true });
git(MAIN, "init -q");
fs.writeFileSync(path.join(MAIN, "f.txt"), "x\n");
git(MAIN, "add f.txt");
git(MAIN, `${ID} commit -q -m init`);

// An in-memory store keyed exactly as production keys the table (worktreeIdentityKey).
const rows = new Map();
const store = {
  get: (p) => rows.get(worktreeIdentityKey(p)) ?? null,
  put: (p, rec) => { rows.set(worktreeIdentityKey(p), rec); },
  forget: (p) => { rows.delete(worktreeIdentityKey(p)); },
};
registerWorktreeIdentityStore(store);

// win32 marks a worktree's `.git` file hidden, and a truncating open of a hidden file fails EPERM — rewrite in place.
const put = (p, data) => { if (!fs.existsSync(p)) { fs.writeFileSync(p, data); return; } const fd = fs.openSync(p, "r+"); try { fs.ftruncateSync(fd, 0); fs.writeSync(fd, data, 0); } finally { fs.closeSync(fd); } };
const PROJ = "wtid-proj";
async function cut(taskId) {
  const info = await createWorktree(MAIN, PROJ, taskId, {});
  const dir = info.worktreePath;
  const gitFile = path.join(dir, ".git");
  const entry = fs.readFileSync(gitFile, "utf8").trim().replace(/^gitdir:\s*/, "");
  return { dir, branch: info.branch, gitFile, entry, backFile: path.join(entry, "gitdir"), gitOriginal: fs.readFileSync(gitFile, "utf8"), backOriginal: fs.readFileSync(path.join(entry, "gitdir"), "utf8") };
}
const verdict = (w, opts) => checkCommondirTrust(w.dir, MAIN, opts);
// "Everything the PRE-fix walk checked": no stored-identity comparison and a root lstat that always says "real directory".
// Used as the in-test control that a variant passes every older check, so ONLY the new refusal can stop it.
const OLD_CHECKS_ONLY = { ignoreIdentityRecord: true, _fs: { lstat: (p) => { const s = fs.lstatSync(p, { bigint: true }); return { isSymbolicLink: () => false, dev: s.dev, ino: s.ino }; } } };

const WA = await cut("aaaaaaaaaaaa");
const WB = await cut("bbbbbbbbbbbb");

// (1) the cut recorded each worktree, and a correct worktree passes.
check("(1) createWorktree recorded WA's identity", store.get(WA.dir)?.source === "cut");
check("(1) createWorktree recorded WB's identity", store.get(WB.dir)?.source === "cut");
check("(1) the record names WA's own registry entry", store.get(WA.dir)?.adminEntryName === path.basename(WA.entry));
check("(1) control: a correct worktree passes with its record", verdict(WA).ok === true && verdict(WB).ok === true);
check("(1) record ids are decimal strings (bigint-safe), not JS numbers", /^\d+$/.test(store.get(WA.dir).rootIno) && /^\d+$/.test(store.get(WA.dir).gitFileIno));

// (2) V2 THE CONSISTENT PAIR: WA's .git → WB's entry AND WB's entry gitdir → WA's .git.
put(WA.gitFile, `gitdir: ${WB.entry}\n`);
put(WB.backFile, `${WA.gitFile}\n`);
check("(2) attack control: raw git run in WA reports WB's branch", git(WA.dir, "rev-parse --abbrev-ref HEAD") === WB.branch && WA.branch !== WB.branch);
const v2Old = verdict(WA, OLD_CHECKS_ONLY);
check("(2) the consistent pair PASSES every pre-existing check (the gap this card closes)", v2Old.ok === true);
const v2 = verdict(WA);
check("(2) with the identity record, WA is REFUSED (kind identityMismatch, names the registry entry)", v2.ok === false && v2.kind === "identityMismatch" && /registry entry/.test(v2.reason));
let threw = null;
try { await canonicalGit(WA.dir, 15000, undefined, undefined, undefined, MAIN).raw(["rev-parse", "--abbrev-ref", "HEAD"]); } catch (e) { threw = e; }
check("(2) canonicalGit in WA throws CanonicalGitCommondirRefusal (never returns WB's branch)", threw instanceof CanonicalGitCommondirRefusal);
check("(2) the refusal echoes worker-controlled names only JSON-quoted", /recorded "[^"]+", now "[^"]+"/.test(v2.reason));
put(WA.gitFile, WA.gitOriginal); put(WB.backFile, WB.backOriginal);
check("(2) restored: WA passes again", verdict(WA).ok === true);

// (3) V2b: a record-less worktree behaves exactly as before (no new pass, no new refusal).
rows.delete(worktreeIdentityKey(WA.dir));
put(WA.gitFile, `gitdir: ${WB.entry}\n`); put(WB.backFile, `${WA.gitFile}\n`);
check("(3) with NO record the consistent pair still passes (today's behaviour, documented TOFU gap)", verdict(WA).ok === true);
put(WA.gitFile, WA.gitOriginal); put(WB.backFile, WB.backOriginal);
check("(3) recordWorktreeIdentity('reuse') re-records a record-less worktree", recordWorktreeIdentity(WA.dir, MAIN, "reuse", store).recorded === true && store.get(WA.dir).source === "reuse");

// (4) V1: the worktree DIRECTORY replaced by a link to a sibling.
const linkKind = process.platform === "win32" ? "junction" : "dir";
const stage = (w) => { const aside = `${w.dir}.old`; fs.renameSync(w.dir, aside); return aside; };
const unstage = (w, aside) => { try { fs.rmSync(w.dir, { recursive: false, force: true }); } catch { fs.rmdirSync(w.dir); } fs.renameSync(aside, w.dir); };
let linked = true; let aside = null;
try { aside = stage(WA); fs.symlinkSync(WB.dir, WA.dir, linkKind); } catch (e) { linked = false; console.log(`SKIP  (4) cannot rename + link here (${e.message})`); if (aside && !fs.existsSync(WA.dir)) fs.renameSync(aside, WA.dir); }
if (linked) {
  // Drop WA's record for the swap so the root-link refusal is the ONLY layer under test (a record-less worktree,
  // e.g. one never backfilled); with a record the id compare would refuse the swap too.
  const savedRecord = store.get(WA.dir);
  store.forget(WA.dir);
  check(`(4) node's lstat reports the ${linkKind} as isSymbolicLink() on ${process.platform} (measured, not assumed)`, fs.lstatSync(WA.dir).isSymbolicLink() === true);
  check("(4) attack control: raw git run 'in' WA now reports WB's branch", git(WA.dir, "rev-parse --abbrev-ref HEAD") === WB.branch);
  const oldChecks = verdict(WA, OLD_CHECKS_ONLY);
  check("(4) the swapped directory PASSES every pre-existing check (the reviewed repro)", oldChecks.ok === true);
  const v1 = verdict(WA);
  check("(4) the real root lstat REFUSES it (kind redirect, names the symlink/junction)", v1.ok === false && v1.kind === "redirect" && /symlink\/junction/.test(v1.reason) && /worktree root/.test(v1.reason));
  let t1 = null;
  try { await canonicalGit(WA.dir, 15000, undefined, undefined, undefined, MAIN).raw(["rev-parse", "--abbrev-ref", "HEAD"]); } catch (e) { t1 = e; }
  check("(4) canonicalGit 'in' the swapped WA throws CanonicalGitCommondirRefusal", t1 instanceof CanonicalGitCommondirRefusal);
  check("(4) an ANCESTOR link stays allowed: WB itself is unaffected", verdict(WB).ok === true);
  store.put(WA.dir, savedRecord);
  const v1Recorded = verdict(WA);
  check("(4) with the record present the swap is refused too (second layer: the root id differs)", v1Recorded.ok === false);
  unstage(WA, aside);
  check("(4) restored: WA passes again", verdict(WA).ok === true);
}

// (5) V1b: the directory replaced by a REAL directory carrying a copy of the same `.git` pointer. Every older check
// passes (same entry, back-pointer string unchanged); only the recorded root/.git ids differ.
{
  const old = `${WA.dir}.moved`;
  fs.renameSync(WA.dir, old);
  fs.mkdirSync(WA.dir);
  put(path.join(WA.dir, ".git"), WA.gitOriginal);
  check("(5) a recreated dir with a copied .git pointer PASSES every pre-existing check", verdict(WA, OLD_CHECKS_ONLY).ok === true);
  const v = verdict(WA);
  check("(5) the identity record REFUSES it (root directory / .git file id changed)", v.ok === false && v.kind === "identityMismatch" && /no longer matches the identity/.test(v.reason));
  fs.rmSync(WA.dir, { recursive: true, force: true });
  fs.renameSync(old, WA.dir);
  check("(5) restored: WA passes again", verdict(WA).ok === true);
}

// (6) recordWorktreeIdentity never blesses a worktree that fails today's walk.
{
  rows.delete(worktreeIdentityKey(WA.dir));
  put(WA.gitFile, `gitdir: ${path.join(SCRATCH, "nowhere")}\n`);
  const r = recordWorktreeIdentity(WA.dir, MAIN, "boot-backfill", store);
  check("(6) a worktree that fails the full walk gets NO record", r.recorded === false && store.get(WA.dir) === null);
  put(WA.gitFile, WA.gitOriginal);
  check("(6) control: the same worktree records once the walk passes", recordWorktreeIdentity(WA.dir, MAIN, "boot-backfill", store).recorded === true);
  check("(6) a second backfill keeps the existing record (never overwritten by 'reuse'/'boot-backfill')", recordWorktreeIdentity(WA.dir, MAIN, "boot-backfill", store).recorded === false);
}

// (7) LIFECYCLE. reuse, recreate at the same path, removal, rename-aside.
{
  rows.delete(worktreeIdentityKey(WB.dir));
  await createWorktree(MAIN, PROJ, "bbbbbbbbbbbb", {}); // dir exists -> the REUSE path
  check("(7a) reuse of a retained worktree with no record records it (source reuse)", store.get(WB.dir)?.source === "reuse");
  const before = JSON.stringify(store.get(WB.dir));
  await createWorktree(MAIN, PROJ, "bbbbbbbbbbbb", {});
  check("(7b) reuse with an existing, matching record leaves it untouched", JSON.stringify(store.get(WB.dir)) === before);

  const rem = await removeWorktree(MAIN, WB.dir, {});
  check("(7c) removeWorktree removed the dir", rem.removed === true && !fs.existsSync(WB.dir));
  check("(7c) removeWorktree DELETED the identity record", store.get(WB.dir) === null);
  const WB2 = await cut("bbbbbbbbbbbb"); // recreate at the SAME path (branch survived -> reattach)
  check("(7d) recreate at the same path writes a fresh record", store.get(WB2.dir)?.source === "cut" && verdict(WB2).ok === true);

  // a STALE record (dir removed behind Loom's back) must never block a legitimately new worktree at that path.
  store.put(WB2.dir, { ...store.get(WB2.dir), adminEntryName: "stale-entry", rootIno: "1", gitFileIno: "1" });
  await removeWorktree(MAIN, WB2.dir, {});
  store.put(WB2.dir, { adminEntryName: "stale-entry", rootDev: "1", rootIno: "1", gitFileIno: "1", entryIno: "1", recordedAt: new Date().toISOString(), source: "cut" }); // a record that outlived its dir
  const WB3 = await cut("bbbbbbbbbbbb");
  check("(7e) a stale record is OVERWRITTEN by a fresh cut and never blocks the new worktree", verdict(WB3).ok === true && store.get(WB3.dir).adminEntryName === path.basename(WB3.entry));

  const ren = renameWorktreeDirAside(WB3.dir);
  check("(7f) renameWorktreeDirAside moved the dir and DELETED the record", ren.ok === true && store.get(WB3.dir) === null);
  fs.rmSync(ren.staleAside, { recursive: true, force: true });
  git(MAIN, "worktree prune");

  // a reuse whose record DISAGREES with the disk must not launder it: the record stays, git refuses.
  store.put(WA.dir, { ...store.get(WA.dir), adminEntryName: "someone-elses-entry" });
  let reuseThrew = false;
  try { await createWorktree(MAIN, PROJ, "aaaaaaaaaaaa", {}); } catch { reuseThrew = true; }
  check("(7g) a reuse never overwrites a record that disagrees with the disk (record kept)", store.get(WA.dir).adminEntryName === "someone-elses-entry");
  check("(7g) ... and the daemon-side git work on that worktree fails closed (createWorktree threw)", reuseThrew === true);
  forgetWorktreeIdentity(WA.dir, store);
  check("(7h) forgetWorktreeIdentity drops the record and is idempotent", store.get(WA.dir) === null && (forgetWorktreeIdentity(WA.dir, store), true));
}

// (8) the boot backfill (TOFU): records only worktrees whose full walk passes; keeps existing records; skips what it cannot place.
{
  const WC = await cut("cccccccccccc");
  const WD = await cut("dddddddddddd");
  rows.clear();
  put(WD.gitFile, `gitdir: ${path.join(SCRATCH, "nowhere")}\n`);
  const lines = [];
  store.put(WA.dir, { adminEntryName: path.basename(WA.entry), rootDev: "0", rootIno: "0", gitFileIno: "0", entryIno: "0", recordedAt: "x", source: "cut" });
  const out = backfillWorktreeIdentities({
    rows: [
      { worktreePath: WC.dir, projectId: PROJ, repoKey: null },
      { worktreePath: WC.dir, projectId: PROJ, repoKey: null }, // duplicate session row, same path
      { worktreePath: WD.dir, projectId: PROJ, repoKey: null }, // fails the walk
      { worktreePath: WA.dir, projectId: PROJ, repoKey: null }, // already recorded
      { worktreePath: path.join(SCRATCH, "gone"), projectId: PROJ, repoKey: null }, // missing dir
      { worktreePath: WC.dir + "-x", projectId: "unknown-proj", repoKey: null }, // unknown project
    ],
    repoPathFor: (projectId) => (projectId === PROJ ? MAIN : undefined),
    store, log: (l) => lines.push(l),
  });
  check("(8) backfill recorded exactly the passing worktree, once", out.recorded === 1 && store.get(WC.dir)?.source === "boot-backfill");
  check("(8) backfill refused the failing worktree (no record) and logged it", out.refused === 1 && store.get(WD.dir) === null && lines.length === 1 && /no record/.test(lines[0]));
  check("(8) backfill kept the existing record and skipped the unplaceable rows", out.kept === 1 && out.skipped === 2 && store.get(WA.dir).source === "cut");
  put(WD.gitFile, WD.gitOriginal);
}

// (10) V2a — the two registry ENTRY DIRECTORIES swapped by rename, each entry's gitdir back-pointer fixed. The entry NAME, the
// root ino and the .git ino are all unchanged, so only the entry directory's own id can notice. (A rename keeps inodes.)
const GA = await cut("gggggggggggg"); // fresh pair: the earlier WA/WB paths were churned by the lifecycle section
const GB = await cut("hhhhhhhhhhhh");
{
  const WA = GA, WB = GB;
  const recA = store.get(WA.dir), recB = store.get(WB.dir);
  check("(10) setup: both worktrees recorded", !!recA && !!recB && /^\d+$/.test(recA.entryIno));
  const aE = WA.entry, bE = WB.entry, tmpE = `${aE}.swap`;
  const wFile = (p, d) => fs.writeFileSync(p, d);
  fs.renameSync(aE, tmpE); fs.renameSync(bE, aE); fs.renameSync(tmpE, bE); // aE now holds B's entry content, bE holds A's
  wFile(path.join(aE, "gitdir"), `${WA.gitFile}\n`); wFile(path.join(bE, "gitdir"), `${WB.gitFile}\n`);
  check("(10) attack control: raw git run in WA now reports WB's branch (no tampering with .git files)", git(WA.dir, "rev-parse --abbrev-ref HEAD") === WB.branch);
  check("(10) the swap PASSES every pre-existing check (the gap this closes)", verdict(WA, OLD_CHECKS_ONLY).ok === true && verdict(WB, OLD_CHECKS_ONLY).ok === true);
  const v = verdict(WA);
  check("(10) with the record, WA is REFUSED naming the entry directory id", v.ok === false && v.kind === "identityMismatch" && /registry entry directory id/.test(v.reason));
  let t = null;
  try { await canonicalGit(WA.dir, 15000, undefined, undefined, undefined, MAIN).raw(["rev-parse", "--abbrev-ref", "HEAD"]); } catch (e) { t = e; }
  check("(10) canonicalGit in WA throws CanonicalGitWorktreeIdentityRefusal (a CommondirRefusal subclass)", t instanceof CanonicalGitWorktreeIdentityRefusal && t instanceof CanonicalGitCommondirRefusal);
  // RECOVERY WORDING: the real remedy, never the commondir text.
  const d = describeGitFailure(t);
  const msg = canonicalFailureMessage(d, "fallback");
  check("(10) describeGitFailure flags identityMismatch", d.identityMismatch === true && d.commondirRedirect === true);
  check("(10) the raw reason states the remedy (inspect, rename aside incl. the swapped partner, fresh-cut, work survives in the aside dir)", /rename the directory aside \(and any worktree it was swapped with\)/.test(v.reason) && /reattaches the branch/.test(v.reason) && /uncommitted work survives/.test(v.reason));
  check("(10) canonicalFailureMessage says the same (incl. the partner), and never the planted-commondir text", /rename the worktree directory aside \(and any worktree it was swapped with/.test(msg) && /uncommitted work survives/.test(msg) && !/planted commondir/.test(msg));
  check("(10) classifiedRefusalKindText labels it \"a worktree identity mismatch\" (not \"a redirected commondir\")", classifiedRefusalKindText(t) === "a worktree identity mismatch");
  check("(10) control: a plain commondir redirect is still labelled \"a redirected commondir\"", classifiedRefusalKindText(new CanonicalGitCommondirRefusal("x")) === "a redirected commondir");
  // undo
  fs.renameSync(aE, tmpE); fs.renameSync(bE, aE); fs.renameSync(tmpE, bE);
  wFile(path.join(aE, "gitdir"), WA.backOriginal); wFile(path.join(bE, "gitdir"), WB.backOriginal);
  check("(10) restored: both worktrees pass again", verdict(WA).ok === true && verdict(WB).ok === true);
}

// (11) rootDev: the ino matches, only the volume differs. Enforced on win32 (a stable volume serial), deliberately NOT on POSIX
// (a Linux st_dev can change across a reboot, which would refuse every worktree).
{
  const WA = GA;
  const live = store.get(WA.dir);
  store.put(WA.dir, { ...live, rootDev: "424242424242" });
  const v = verdict(WA);
  if (process.platform === "win32") check("(11) win32: a different root volume with the SAME ino is REFUSED", v.ok === false && /root volume/.test(v.reason));
  else check("(11) POSIX: a different st_dev with the SAME ino is NOT refused (device numbers are not stable across reboots)", v.ok === true);
  store.put(WA.dir, live);
  check("(11) control: the untouched record passes", verdict(WA).ok === true);
}

// (12) a stored "0" means "this filesystem reports no stable id": skipped, never refused. Asserted directly.
{
  const WA = GA;
  const live = store.get(WA.dir);
  store.put(WA.dir, { ...live, rootDev: "0", rootIno: "0", gitFileIno: "0", entryIno: "0" });
  check('(12) a record whose rootDev/rootIno/gitFileIno/entryIno are all "0" never refuses on ids (entry NAME still compared)', verdict(WA).ok === true);
  store.put(WA.dir, { ...live, rootDev: "0", rootIno: "0", gitFileIno: "0", entryIno: "0", adminEntryName: "someone-elses-entry" });
  const wrongName = verdict(WA);
  check('(12) ... but a "0" record with the WRONG entry name is still refused as an identity mismatch naming the registry entry', wrongName.ok === false && wrongName.kind === "identityMismatch" && /registry entry/.test(wrongName.reason));
  // Per-field skip: ONE "0" id must skip only ITSELF. entryIno "0" with a WRONG rootIno must still refuse (a "skip every id if any is 0" bug passes it).
  store.put(WA.dir, { ...live, entryIno: "0", rootIno: "999999999999" });
  const perField = verdict(WA);
  check('(12) a record with entryIno "0" and a WRONG rootIno is REFUSED on the root directory id (the skip is per field)', perField.ok === false && perField.kind === "identityMismatch" && /root directory id/.test(perField.reason));
  store.put(WA.dir, { ...live, rootIno: "0", gitFileIno: "999999999999" });
  const perField2 = verdict(WA);
  check('(12) a record with rootIno "0" and a WRONG .git file id is REFUSED on the .git file id', perField2.ok === false && /\.git file id/.test(perField2.reason));
  store.put(WA.dir, live);
}

// (13) forget-before-add: a fresh cut whose recording walk FAILS (here: the store write throws) must not leave a stale record
// that blocks the recut's own git call. Without the forget, the stale record survives and the reattach's recut is refused.
{
  const WF = await cut("ffffffffffff");
  await removeWorktree(MAIN, WF.dir, {}); // branch survives -> the next cut REATTACHES and runs a recut inside the new worktree
  store.put(WF.dir, { adminEntryName: "stale-entry", rootDev: "1", rootIno: "1", gitFileIno: "1", entryIno: "1", recordedAt: new Date().toISOString(), source: "cut" });
  const realPut = store.put;
  store.put = () => { throw new Error("simulated store write failure"); };
  let info = null, err = null;
  try { info = await createWorktree(MAIN, PROJ, "ffffffffffff", {}); } catch (e) { err = e; }
  store.put = realPut;
  check("(13) a fresh cut with a stale record AND a failing record write still succeeds (the recut was not refused)", err === null && info !== null);
  check("(13) ... and leaves NO stale record behind (record-less, never the old one)", store.get(WF.dir) === null);
}

// (9) hermeticity: nothing in this file's walk touches a network share. Every `_fs` seam call below is trapped.
{
  let unc = 0;
  const trap = (p) => { if (/^[\\/]{2}(?![?.])/.test(String(p))) { unc++; throw new Error(`unmapped UNC path ${p}`); } return p; };
  const seam = {
    realpath: (p) => fs.realpathSync.native(trap(p)),
    readFile: (p) => fs.readFileSync(trap(p), "utf8"),
    lstat: (p) => fs.lstatSync(trap(p), { bigint: true }),
  };
  const r = checkCommondirTrust(WA.dir, MAIN, { _fs: seam });
  check("(9) a full walk through the _fs seam (realpath, read, root lstat) passes", r.ok === true);
  check("(9) ... and made 0 UNC lookups", unc === 0);
}

finishAndExit(failures);
