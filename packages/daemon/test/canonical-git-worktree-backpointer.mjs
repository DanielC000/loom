// Card 9300bb11 — checkCommondirTrust must verify the worktree-registry entry its `.git` FILE leads to
// points BACK at that same worktree (the entry's own `gitdir` file). Without it, worktree A's `.git`
// repointed at sibling B's entry passes every other check and a daemon-side git write "in" A acts on
// B's branch and index. Real git worktrees throughout (git `worktree add`), never hand-built entries.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { useOwnLoomHome, registerForCleanup, finishAndExit } from "./_tmp-fixture.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

useOwnLoomHome("loom-wtbp-home-");
const { checkCommondirTrust, canonicalGit, CanonicalGitCommondirRefusal } = await import("../dist/git/bounded.js");

const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), "loom-wtbp-"));
registerForCleanup(SCRATCH);
const git = (cwd, args) => execSync(`git ${args}`, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const ID = "-c user.email=wtbp@loom -c user.name=wtbp";

const MAIN = path.join(SCRATCH, "main");
fs.mkdirSync(MAIN, { recursive: true });
git(MAIN, "init -q");
fs.writeFileSync(path.join(MAIN, "f.txt"), "x\n");
git(MAIN, "add f.txt");
git(MAIN, `${ID} commit -q -m init`);

function addWt(name) {
  const dir = path.join(SCRATCH, name);
  git(MAIN, `-c worktree.useRelativePaths=false worktree add -q "${dir}" -b br-${name}`);
  const gitFile = path.join(dir, ".git");
  const entry = fs.readFileSync(gitFile, "utf8").trim().replace(/^gitdir:\s*/, "");
  return { dir, gitFile, original: fs.readFileSync(gitFile, "utf8"), entry, backFile: path.join(entry, "gitdir"), backOriginal: fs.readFileSync(path.join(entry, "gitdir"), "utf8") };
}
const WA = addWt("wa");
const WB = addWt("wb");
const WC = addWt("wc");
const verdict = (w) => checkCommondirTrust(w.dir, MAIN);
// win32 marks a worktree's `.git` file hidden, and a truncating open of a hidden file fails EPERM — rewrite in place.
const put = (p, data) => { if (!fs.existsSync(p)) { fs.writeFileSync(p, data); return; } const fd = fs.openSync(p, "r+"); try { fs.ftruncateSync(fd, 0); fs.writeSync(fd, data, 0); } finally { fs.closeSync(fd); } };
// Seam guard: a UNC-looking path that reaches a `_fs` seam below and is not explicitly mapped THROWS. This covers ONLY
// calls routed through `_fs`; code that uses the real fs directly (e.g. normalizeExisting on the trusted root) is not
// covered, so no fixture here may pass a UNC-form root there — local `\\?\C:\` device forms only.
const noUnc = (p) => { if (/^[\\/]{2}/.test(p)) throw new Error(`unmapped UNC path ${p} (hermetic seam refuses)`); return p; };
const restore = (w) => { put(w.gitFile, w.original); put(w.backFile, w.backOriginal); };

// (1) correct pairs pass — controls for everything below.
check("(1) a correct pair (WA) passes", verdict(WA).ok === true);
check("(1) a correct pair (WB) passes", verdict(WB).ok === true);

// (2) THE ATTACK: WA's .git repointed at WB's entry. Show the attack is real (unguarded git reports WB's branch).
put(WA.gitFile, `gitdir: ${WB.entry}\n`);
check("(2) attack control: raw git run in WA now reports WB's branch", git(WA.dir, "rev-parse --abbrev-ref HEAD") === "br-wb");
const attack = verdict(WA);
check("(2) WA's .git → WB's entry is REFUSED (kind redirect, names the back-pointer)", attack.ok === false && attack.kind === "redirect" && /back-pointer|gitdir/.test(attack.reason) && /DIFFERENT worktree/.test(attack.reason));
let threw = null;
try { await canonicalGit(WA.dir, 15000, undefined, undefined, undefined, MAIN).raw(["rev-parse", "--abbrev-ref", "HEAD"]); } catch (e) { threw = e; }
check("(2) canonicalGit in WA throws CanonicalGitCommondirRefusal (never returns WB's branch)", threw instanceof CanonicalGitCommondirRefusal);
check("(2) the sibling WB itself still passes", verdict(WB).ok === true);
restore(WA);
check("(2) restored: WA passes again", verdict(WA).ok === true);

// (3) reverse direction.
put(WB.gitFile, `gitdir: ${WA.entry}\n`);
check("(3) WB's .git → WA's entry is REFUSED", verdict(WB).ok === false);
restore(WB);

// (4) missing back-pointer file.
fs.rmSync(WA.backFile);
const missing = verdict(WA);
check("(4) an entry with NO gitdir file is REFUSED", missing.ok === false && /no readable "gitdir"/.test(missing.reason));
restore(WA);

// (5) back-pointer naming other / nonexistent / malformed targets.
fs.writeFileSync(WA.backFile, WB.gitFile + "\n");
check("(5a) back-pointer naming WB's .git is REFUSED", verdict(WA).ok === false);
fs.writeFileSync(WA.backFile, path.join(SCRATCH, "does-not-exist", ".git") + "\n");
check("(5b) back-pointer naming a nonexistent path is REFUSED", verdict(WA).ok === false);
fs.writeFileSync(WA.backFile, WA.dir + "\n"); // the worktree dir, not its .git FILE
check("(5c) back-pointer naming the worktree DIR (no trailing /.git) is REFUSED", verdict(WA).ok === false);
// (5d/5e/5g) each fixture would RESOLVE to WA's own .git if its one rule were removed, so only that rule can refuse it.
// (5d) trailing whitespace: POSIX needs a symlink literally named ".git " → .git. On win32 Node's realpath.native
// of a trailing-space/dot path is ENOENT (measured), so the fixture cannot resolve there: SKIP, not a claim.
let spaceOk = false;
if (process.platform === "win32") console.log(`SKIP  (5d) win32: realpath.native on a trailing-space path is ENOENT, so no fixture can reach the whitespace rule — exercised on POSIX only`);
else { try { fs.symlinkSync(WA.gitFile, `${WA.gitFile} `); spaceOk = true; } catch (e) { console.log(`SKIP  (5d) cannot create a ".git " symlink (${e.message})`); } }
if (spaceOk) {
  fs.writeFileSync(WA.backFile, `${WA.gitFile} \n`);
  check("(5d) trailing whitespace in the back-pointer is REFUSED (the path itself resolves to WA's .git)", verdict(WA).ok === false);
}
// (5e) an embedded newline: POSIX can name a symlink with one (win32 cannot, so there it only exercises the realpath failure).
let nlOk = false;
if (process.platform !== "win32") { try { fs.symlinkSync(WA.gitFile, `${WA.gitFile}\nz`); nlOk = true; } catch (e) { console.log(`SKIP  (5e) cannot create a newline-named symlink (${e.message})`); } }
fs.writeFileSync(WA.backFile, nlOk ? `${WA.gitFile}\nz\n` : `${WA.gitFile}\n${WB.gitFile}\n`);
check("(5e) a second line / embedded newline in the back-pointer is REFUSED", verdict(WA).ok === false);
fs.writeFileSync(WA.backFile, "");
check("(5f) an EMPTY back-pointer is REFUSED", verdict(WA).ok === false);
// (5g) x is a REAL directory, so ".../x/../.git" physically resolves to WA's own .git.
fs.mkdirSync(path.join(WA.dir, "x"), { recursive: true });
fs.writeFileSync(WA.backFile, `${WA.dir}/x/../.git\n`);
check("(5g) a back-pointer with an embedded .. segment is REFUSED (it physically resolves to WA's .git)", verdict(WA).ok === false);
fs.writeFileSync(WA.backFile, `${WA.gitFile}\r\n`);
check("(5h) a CRLF-terminated correct back-pointer is allowed (same trailing-CRLF strip as the .git pointer)", verdict(WA).ok === true);
restore(WA);

// (6) relative back-pointer (git >= 2.48 shape), resolved against the ENTRY's own directory.
fs.writeFileSync(WA.backFile, path.relative(WA.entry, WA.gitFile).split(path.sep).join("/") + "\n");
check("(6a) a relative back-pointer resolving to WA's own .git is allowed", verdict(WA).ok === true);
fs.writeFileSync(WA.backFile, path.relative(WA.entry, WB.gitFile).split(path.sep).join("/") + "\n");
check("(6b) a relative back-pointer resolving to WB's .git is REFUSED", verdict(WA).ok === false);
restore(WA);

// (7) path forms of a CORRECT pair (git itself writes forward slashes on win32).
const fwd = WA.gitFile.split(path.sep).join("/");
fs.writeFileSync(WA.backFile, fwd + "\n");
check("(7a) forward-slash back-pointer allowed", verdict(WA).ok === true);
if (process.platform === "win32") {
  fs.writeFileSync(WA.backFile, WA.gitFile.toUpperCase() + "\n");
  check("(7b) win32: wholly upper-cased back-pointer allowed (case-insensitive FS)", verdict(WA).ok === true);
  fs.writeFileSync(WA.backFile, WA.gitFile[0].toLowerCase() + WA.gitFile.slice(1).split("\\").join("\\") + "\n");
  check("(7c) win32: lower-case drive letter, backslashes allowed", verdict(WA).ok === true);
  fs.writeFileSync(WA.backFile, WB.gitFile.toUpperCase() + "\n");
  check("(7d) win32: upper-cased path of the SIBLING is still REFUSED", verdict(WA).ok === false);
  fs.writeFileSync(WA.backFile, "/" + WA.gitFile.slice(2).split("\\").join("/") + "\n");
  check("(7e) win32: drive-less rooted back-pointer is REFUSED (ambiguous drive)", verdict(WA).ok === false);
}
restore(WA);

// (8) NO file-identity fallback: a hardlink must never turn a different path into a pass. HONESTY: (8a) and
// (8d) pin the nlink > 1 refusal and the realpath-STRING comparison JOINTLY — either alone refuses them — so
// "no identity fallback" cannot be tested hermetically on its own; its RED is the pre-fix tip (negative-control
// --ref at the identity-fallback commit), not a mutant of the current tree.
const hardlink = path.join(SCRATCH, "hardlink-of-wa-dotgit");
let linked = true;
try { fs.linkSync(WA.gitFile, hardlink); } catch (e) { linked = false; console.log(`SKIP  (8a/8c) hardlinks unavailable here (${e.message})`); }
if (linked) {
  fs.writeFileSync(WA.backFile, hardlink + "\n");
  check("(8a) a back-pointer naming a HARDLINK of WA's own .git (different path, same file) is REFUSED", verdict(WA).ok === false);
  fs.writeFileSync(WA.backFile, WA.backOriginal);
  check("(8c) a worktree whose own .git FILE has a second hardlink is REFUSED (nlink > 1)", verdict(WA).ok === false);
  fs.rmSync(hardlink);
  check("(8c) control: with the extra link removed the pair passes again", verdict(WA).ok === true);
}
// (8d) THE REVIEWED ATTACK: WA's .git replaced by a HARDLINK of sibling WB's .git (content `gitdir: <WB entry>`,
// and WB's entry names WB/.git). The resolved strings differ, the files are identical — must be REFUSED.
let sibLinked = true;
try { fs.rmSync(WA.gitFile); fs.linkSync(WB.gitFile, WA.gitFile); } catch (e) { sibLinked = false; console.log(`SKIP  (8d) cannot hardlink the sibling's .git (${e.message})`); }
if (sibLinked) {
  check("(8d) attack control: raw git run in WA now reports WB's branch", git(WA.dir, "rev-parse --abbrev-ref HEAD") === "br-wb");
  check("(8d) WA's .git as a HARDLINK of WB's .git is REFUSED", verdict(WA).ok === false);
  fs.rmSync(WA.gitFile);
  fs.writeFileSync(WA.gitFile, WA.original);
}
const copy = path.join(SCRATCH, "copy-of-wa-dotgit");
fs.writeFileSync(copy, WA.original);
fs.writeFileSync(WA.backFile, copy + "\n");
check("(8b) a back-pointer naming a COPY with identical bytes (different file) is REFUSED", verdict(WA).ok === false);
restore(WA);

// (8e) a UNC back-pointer / .git pointer is refused UP FRONT (the main is not UNC) and without a network wait.
{
  const unc = process.platform === "win32" ? "\\\\203.0.113.1\\share\\wa\\.git" : "//203.0.113.1/share/wa/.git";
  fs.writeFileSync(WA.backFile, unc + "\n");
  let t0 = Date.now();
  const r1 = verdict(WA);
  check("(8e) a UNC back-pointer is REFUSED, naming UNC, in under 2s", r1.ok === false && /UNC/.test(r1.reason) && Date.now() - t0 < 2000);
  restore(WA);
  put(WA.gitFile, `gitdir: ${unc.replace(/\.git$/, "")}\n`);
  t0 = Date.now();
  const r2 = verdict(WA);
  check("(8e) a UNC .git pointer is REFUSED, naming UNC, in under 2s", r2.ok === false && /UNC/.test(r2.reason) && Date.now() - t0 < 2000);
  restore(WA);
}

// (9) the worktree reached through a symlinked/junctioned ancestor still verifies.
const alias = path.join(SCRATCH, "alias");
let aliased = true;
try { fs.symlinkSync(SCRATCH, alias, process.platform === "win32" ? "junction" : "dir"); } catch (e) { aliased = false; console.log(`SKIP  (9) could not create a symlink/junction (${e.message})`); }
if (aliased) check("(9) WA reached via a symlinked ancestor path passes", checkCommondirTrust(path.join(alias, "wa"), MAIN).ok === true);

// (10) third worktree untouched by all of the above.
check("(10) WC (never touched) passes", verdict(WC).ok === true);

// (11) MAPPED-DRIVE shape, hermetic via the realpath/read seam (no real share is ever touched): git-for-windows
// and libuv turn a repo on `Z:\repo` into `//server/share/...`, so a CORRECT pair's pointers start with `//`
// while the root the caller passes is a plain drive path. The UNC gate must key on the REALPATH form of the
// compared root, not the raw string.
{
  const realScratch = fs.realpathSync(SCRATCH);
  const virt = "//srv/share/s";
  const vre = /^[\\/]{1,2}srv[\\/]share[\\/]s/i;
  const toReal = (p) => (vre.test(p) ? realScratch + p.replace(vre, "") : p);
  const toVirt = (p) => (p.toLowerCase().startsWith(realScratch.toLowerCase()) ? virt + p.slice(realScratch.length).split(path.sep).join("/") : p);
  const seam = { realpath: (p) => toVirt(fs.realpathSync.native(noUnc(toReal(p)))), readFile: (p) => fs.readFileSync(noUnc(toReal(p)), "utf8") };
  const WM = addWt("wm");
  put(WM.gitFile, `gitdir: ${virt}/main/.git/worktrees/wm\n`);
  put(WM.backFile, `${virt}/wm/.git\n`);
  const mapped = checkCommondirTrust(WM.dir, MAIN, { _fs: seam });
  check("(11a) a mapped-drive root (plain path that resolves to UNC) with `//` pointers on both sides PASSES", mapped.ok === true);
  // Negative control inside the test: the same UNC-valued pointers WITHOUT the seam (root really is non-UNC) refuse.
  const unseamed = checkCommondirTrust(WM.dir, MAIN);
  check("(11b) the same UNC-valued pointers with a genuinely non-UNC root are REFUSED, naming UNC", unseamed.ok === false && /UNC/.test(unseamed.reason));
  // Only the back-pointer is UNC-valued while the worktrees dir is non-UNC: refused.
  put(WM.gitFile, WM.original);
  put(WM.backFile, `${virt}/wm/.git\n`);
  const backOnly = checkCommondirTrust(WM.dir, MAIN);
  check("(11c) a UNC back-pointer under a non-UNC worktrees dir is REFUSED, naming UNC", backOnly.ok === false && /UNC/.test(backOnly.reason));
  if (process.platform === "win32") {
    for (const alias of ["\\\\localhost\\C$\\x\\.git", "\\\\?\\UNC\\localhost\\C$\\x\\.git", "\\\\?\\GLOBALROOT\\x\\.git"]) {
      put(WM.backFile, alias + "\n");
      const t0 = Date.now();
      const r = checkCommondirTrust(WM.dir, MAIN);
      check(`(11d) alias form ${JSON.stringify(alias)} under a non-UNC root is REFUSED fast, by the UNC rule's own wording`, r.ok === false && /is a UNC path while/.test(r.reason) && Date.now() - t0 < 2000);
    }
  }
  // (11e) ONLY the worktree side maps to UNC (main + its worktrees dir stay plain): the back-pointer allowance
  // follows realpath(<worktree>/.git), so a UNC back-pointer on that same share PASSES. Kills "allowance from the main root".
  const realWm = fs.realpathSync(WM.dir);
  // Maps ONLY `<vwx>` (e.g. `//srv/share/w`) to the real worktree dir; ANY other UNC path THROWS, so a regression
  // can never reach a live SMB lookup through this seam.
  const mkSeamW = (vwx) => {
    const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const reW = new RegExp("^[\\\\/]+" + vwx.slice(2).split("/").map(esc).join("[\\\\/]+"), "i");
    const toRealW = (p) => (reW.test(p) ? realWm + p.replace(reW, "") : p);
    const toVirtW = (p) => (p.toLowerCase().startsWith(realWm.toLowerCase()) ? vwx + p.slice(realWm.length).split(path.sep).join("/") : p);
    return { realpath: (p) => toVirtW(fs.realpathSync.native(noUnc(toRealW(p)))), readFile: (p) => fs.readFileSync(noUnc(toRealW(p)), "utf8") };
  };
  const vw = "//srv/share/w";
  const seamW = mkSeamW(vw);
  restore(WM);
  put(WM.backFile, `${vw}/.git\n`);
  check("(11e) worktree-only UNC (plain main): a UNC back-pointer on the worktree's own share PASSES", checkCommondirTrust(WM.dir, MAIN, { _fs: seamW }).ok === true);
  put(WM.backFile, `//SRV/Share/w/.git\n`);
  check("(11e) control: the share compare is case-insensitive", checkCommondirTrust(WM.dir, MAIN, { _fs: seamW }).ok === true);
  // (11g) under a UNC compared root, a UNC value on ANY other share/host is refused without resolving it.
  const otherShares = ["//srv/sharex/w/.git", "//srv/share.evil/w/.git", "//other/share/w/.git", "\\\\?\\UNC\\srv\\share\\w\\.git", "\\\\.\\UNC\\srv\\share\\w\\.git"];
  // The `\\.\UNC\...` device form is refused by the dot-segment rule (its `.` server segment) before the share
  // rule is reached; `\\?\UNC\...` reaches the share rule, where uncShareKey yields null for the `?` device form.
  for (const v of otherShares) {
    put(WM.backFile, v + "\n");
    const t0 = Date.now();
    const r = checkCommondirTrust(WM.dir, MAIN, { _fs: seamW });
    check(`(11g) UNC value ${JSON.stringify(v)} outside the root's own share is REFUSED fast by the share rule`, r.ok === false && (v.startsWith("\\\\.\\") ? /"\." or "\.\."/ : /outside the compared root's own share/).test(r.reason) && Date.now() - t0 < 2000);
  }
  // (11h) the share compare is ASCII-case-insensitive ONLY. Each look-alike is a distinct host that a full-Unicode fold
  // would equate with the ASCII root: U+212A KELVIN SIGN lower-folds to `k`; U+017F (long s) and U+0131 (dotless i)
  // UPPER-fold to `S` / `I`. All three are refused because they are non-ASCII.
  const seamK = mkSeamW("//kelvin/share/w");
  put(WM.backFile, `//KELVIN/Share/w/.git\n`);
  check("(11h) control: an ASCII-case-different spelling of the root's share PASSES", checkCommondirTrust(WM.dir, MAIN, { _fs: seamK }).ok === true);
  const lookAlikes = [
    [seamK, "//\u212Aelvin/share/w/.git"],
    [seamK, "//kelvin/\u017Fhare/w/.git"],
    [mkSeamW("//island/share/w"), "//\u0131sland/share/w/.git"],
  ];
  for (const [seam, v] of lookAlikes) {
    put(WM.backFile, v + "\n");
    const r = checkCommondirTrust(WM.dir, MAIN, { _fs: seam });
    check(`(11h) non-ASCII look-alike ${JSON.stringify(v)} is REFUSED by the share rule`, r.ok === false && /outside the compared root's own share/.test(r.reason));
  }
  // (11i) ROOT-side `?` guard on a LOCAL device form (never a UNC form: normalizeExisting(trustedMainRoot) uses the
  // real fs). With realpath(main) throwing the raw `\\?\C:\...` root is used; without the guard root and value both
  // key as `?/c:` and the value is admitted (then refused only by "does not resolve").
  {
    const base = process.platform === "win32" ? `\\\\?\\${SCRATCH}` : "\\\\?\\C:\\loom-wtbp";
    const rawRoot = `${base}\\main`;
    put(WC.gitFile, `gitdir: ${base}\\other\\main\\.git\\worktrees\\wc\n`);
    const seamQ = { realpath: (p) => { if (p === rawRoot) throw new Error("ENOENT (injected)"); return fs.realpathSync.native(noUnc(p)); }, readFile: (p) => fs.readFileSync(noUnc(p), "utf8") };
    const r = checkCommondirTrust(WC.dir, rawRoot, { _fs: seamQ });
    check("(11i) a raw `\\\\?\\C:\\...` root with realpath throwing refuses a `\\\\?\\C:\\<other dir>` pointer by the share rule", r.ok === false && /outside the compared root's own share/.test(r.reason));
    restore(WC);
  }
  // (11j) the `\\.\C:\` form on the root side: its `.` server guard is redundant with the value-side dot-segment rule
  // (every `\\.\...` value is refused by that rule first), so this row pins the REFUSAL, not the guard itself.
  {
    const base = process.platform === "win32" ? `\\\\.\\${SCRATCH}` : "\\\\.\\C:\\loom-wtbp";
    const rawRoot = `${base}\\main`;
    put(WC.gitFile, `gitdir: ${base}\\other\\main\\.git\\worktrees\\wc\n`);
    const seamD = { realpath: (p) => { if (p === rawRoot) throw new Error("ENOENT (injected)"); return fs.realpathSync.native(noUnc(p)); }, readFile: (p) => fs.readFileSync(noUnc(p), "utf8") };
    const r = checkCommondirTrust(WC.dir, rawRoot, { _fs: seamD });
    check("(11j) a raw `\\\\.\\C:\\...` root with realpath throwing refuses a `\\\\.\\C:\\<other dir>` pointer", r.ok === false && /"\." or "\.\."/.test(r.reason));
    restore(WC);
  }
  restore(WM);
}

// (12) a worker-written CR/LF pointer is refused with a ONE-LINE reason that names the rule (describeGitFailure keeps line 1).
{
  put(WC.gitFile, `gitdir: ${WC.entry}\nworker-written-second-line\n`);
  const r = checkCommondirTrust(WC.dir, MAIN);
  check("(12) an embedded-newline pointer is REFUSED, the reason is ONE line and names the CR/LF rule, and the worker's text is not on a 2nd line",
    r.ok === false && !/[\r\n]/.test(r.reason) && /embedded CR\/LF/.test(r.reason));
  restore(WC);
}

// (13) an lstat-confirmed .git FILE that cannot be READ is refused (was fail-open {ok:true}); injected via the seam.
{
  const r = checkCommondirTrust(WC.dir, MAIN, { _fs: { readFile: (p) => { if (p === WC.gitFile) throw new Error("EACCES (injected)"); return fs.readFileSync(p, "utf8"); } } });
  check("(13) an unreadable .git FILE is REFUSED (kind redirect), not passed", r.ok === false && r.kind === "redirect" && /cannot be read/.test(r.reason));
  check("(13) control: the same worktree passes with the real read", checkCommondirTrust(WC.dir, MAIN).ok === true);
}

// (14) a back-pointer with an embedded newline is refused with a ONE-LINE reason (the echo is JSON-quoted).
{
  put(WA.backFile, `${WA.gitFile}\nworker-written-second-line\n`);
  const r = checkCommondirTrust(WA.dir, MAIN);
  check("(14) an embedded-newline back-pointer is REFUSED, the reason is ONE line and names the CR/LF rule", r.ok === false && !/[\r\n]/.test(r.reason) && /embedded CR\/LF/.test(r.reason));
  restore(WA);
}

// (15) a .git FILE that is not a `gitdir: ` pointer is refused (was a pass-through).
{
  for (const junk of ["garbage\n", "", "gitdir:no-space\n"]) {
    put(WC.gitFile, junk);
    const r = checkCommondirTrust(WC.dir, MAIN);
    check(`(15) a .git FILE with content ${JSON.stringify(junk)} is REFUSED (kind redirect)`, r.ok === false && r.kind === "redirect" && /does not start with "gitdir: "/.test(r.reason));
  }
  restore(WC);
  check("(15) control: the real pointer passes again", checkCommondirTrust(WC.dir, MAIN).ok === true);
}

// (16) realpath(trustedMainRoot) THROWS: the fallback is the raw (non-UNC) root, so a UNC .git pointer still refuses by the UNC rule.
{
  put(WC.gitFile, `gitdir: //srv/share/main/.git/worktrees/wc\n`);
  const seam = { realpath: (p) => { if (p === MAIN) throw new Error("ENOENT (injected)"); return fs.realpathSync.native(noUnc(p)); } };
  const r = checkCommondirTrust(WC.dir, MAIN, { _fs: seam });
  check("(16) realpath(main) throwing + a UNC .git pointer is REFUSED by the UNC rule (fail-closed fallback)", r.ok === false && /is a UNC path while/.test(r.reason));
  restore(WC);
  check("(16) control: realpath(main) throwing with a plain pointer still passes", checkCommondirTrust(WC.dir, MAIN, { _fs: seam }).ok === true);
}

// (17) the `_fs` test seam lives on a production type: it must appear in src ONLY in git/bounded.ts.
{
  const srcRoot = path.resolve(import.meta.dirname, "..", "src");
  const hits = fs.readdirSync(srcRoot, { recursive: true })
    .map((f) => String(f).split(path.sep).join("/"))
    .filter((f) => f.endsWith(".ts") && /\b_fs\b/.test(fs.readFileSync(path.join(srcRoot, f), "utf8")));
  check("(17) positive control: the scan sees `_fs` in git/bounded.ts", hits.includes("git/bounded.ts"));
  check(`(17) \`_fs\` appears in src only in git/bounded.ts (found: ${hits.join(", ")})`, hits.length === 1 && hits[0] === "git/bounded.ts");
}

finishAndExit(failures);
