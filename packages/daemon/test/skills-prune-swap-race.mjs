// Card efa2984d: a junction/symlink PLANTED under a worker's `.claude` must make a Loom pass fail closed.
//
// Threat model (docs/decisions/efa2984d-*.md): guards a STATIC plant, i.e. a link that is in place when a pass
// (resume, recycle, another session's spawn) runs. A racing same-user process is OUT OF SCOPE (it can act directly).
// `injectSkills` proves once that `.claude` and `.claude/skills` resolve inside the worktree; every delete and
// every manifest/sidecar write re-verifies that proof first and acts under the PROVED path. The seam
// `skillsProofTestHooks.beforeVerify` plants the link deterministically at a named site INSIDE a pass (a plant
// landing after the proof was built); sections (T) plant it BEFORE a pass with no seam at all.
// Sites seamed: prune-remove, dead-claim-remove, place-* , strip/fragment, quarantine, manifest/sidecar writes.
// Each has a no-swap control that still prunes/places, plus a real-directory swap (same realpath, different
// dev/ino) that only the identity compare can catch. (F) pins the claim-kept retry of a failed delete/re-copy.
// Hermetic: useOwnLoomHome BEFORE importing dist. No claude, no daemon.
// Run after build: node test/skills-prune-swap-race.mjs
import fs from "node:fs";
import path from "node:path";
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";
import { requireHermeticEnv } from "./_guard.mjs";

let failures = 0;
const say = (s) => process.stdout.write(`${s}\n`); // console.log is captured below
const check = (label, cond) => { say(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const home = useOwnLoomHome("loom-efa2984d-", { fresh: true });
requireHermeticEnv();
process.env.LOOM_ASSET_SKILLS = mkdtempManaged("loom-efa2984d-assets-"); // BEFORE importing store.js: no bundled name collides with these fixtures
const storeDir = path.join(home, "skills");
const mkStore = (n, body) => {
  fs.mkdirSync(path.join(storeDir, n), { recursive: true });
  fs.writeFileSync(path.join(storeDir, n, "SKILL.md"), `---\nname: ${n}\ndescription: ${n}\n---\n${body}`);
};
mkStore("loom-a", "A v1");
mkStore("loom-b", "B v1");

const { injectSkills, skillsProofTestHooks, releasedSkillDiffSummary, reAdoptReleasedSkill } = await import("../dist/skills/inject.js");
const { WORKTREES_DIR } = await import("../dist/paths.js");
const { writeSkill } = await import("../dist/skills/store.js");

const logs = [];
const origLog = console.log;
const origErr = console.error;
const quiet = () => { console.log = (...a) => { logs.push(a.join(" ")); }; console.error = (...a) => { logs.push(a.join(" ")); }; };
const loud = () => { console.log = origLog; console.error = origErr; };
const sawLog = (re) => logs.some((l) => re.test(l));
quiet();

const linkType = process.platform === "win32" ? "junction" : "dir";
const SENTINEL = "OUTSIDE-SENTINEL-DO-NOT-DELETE";

/** A fresh repo dir (a plain cwd, or — `worktree` — one under WORKTREES_DIR so the dead-claim path runs). */
const mkRepo = (worktree) => {
  if (worktree) {
    const d = path.join(WORKTREES_DIR, `efa2984d-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    fs.mkdirSync(d, { recursive: true });
    return d;
  }
  return mkdtempManaged("loom-efa2984d-repo-");
};
/** An outside dir shaped like a `.claude` (outside/skills/<name>/SKILL.md) with the sentinel in each named skill. */
const mkOutside = (names, shape) => {
  const out = mkdtempManaged("loom-efa2984d-out-");
  const skills = shape === "claude" ? path.join(out, "skills") : out;
  for (const n of names) {
    fs.mkdirSync(path.join(skills, n), { recursive: true });
    fs.writeFileSync(path.join(skills, n, "SKILL.md"), SENTINEL);
  }
  return { out, skills };
};
const sentinelAlive = (skills, names) => names.every((n) => { try { return fs.readFileSync(path.join(skills, n, "SKILL.md"), "utf8") === SENTINEL; } catch { return false; } });

/** Swap `repo/.claude` (kind "claude") or `repo/.claude/skills` (kind "skills") for a link to `to`. */
const swapForLink = (repo, kind, to) => {
  const victim = kind === "claude" ? path.join(repo, ".claude") : path.join(repo, ".claude", "skills");
  fs.renameSync(victim, `${victim}.real`);
  fs.symlinkSync(to, victim, linkType);
};
/** Swap `.claude/skills` for a REAL directory carrying copies of the same skill dirs: same realpath, new dev/ino. */
const swapForRealDir = (repo) => {
  const victim = path.join(repo, ".claude", "skills");
  fs.renameSync(victim, `${victim}.moved`);
  fs.cpSync(`${victim}.moved`, victim, { recursive: true });
};
/** Swap just the entry (`.claude/skills/<name>`) for a different real directory. */
const swapEntry = (repo, name) => {
  const victim = path.join(repo, ".claude", "skills", name);
  fs.renameSync(victim, `${victim}.moved`);
  fs.mkdirSync(victim);
  fs.writeFileSync(path.join(victim, "SKILL.md"), "REPLACED-ENTRY");
};

/** Arm a one-shot swap for `site`; returns whether it fired. */
const armOnce = (site, action) => {
  const st = { fired: false };
  skillsProofTestHooks.beforeVerify = (s) => { if (s === site && !st.fired) { st.fired = true; skillsProofTestHooks.beforeVerify = undefined; action(); } };
  return st;
};
const disarm = () => { for (const k of Object.keys(skillsProofTestHooks)) skillsProofTestHooks[k] = undefined; };
/** Arm a one-shot swap on any seam: `seam` is a hook name, `site` filters the site-labelled ones (null for the others). */
const armSeam = (seam, site, action) => {
  const st = { fired: false };
  skillsProofTestHooks[seam] = (s) => { if ((site === null || s === site) && !st.fired) { st.fired = true; skillsProofTestHooks[seam] = undefined; action(); } };
  return st;
};
/** A copy of the repo's `.claude` (same skill bytes + sidecar, so fingerprints/identity-less checks would pass if it were ever trusted). */
const cloneClaude = (repo) => {
  const out = mkdtempManaged("loom-efa2984d-clone-");
  fs.cpSync(path.join(repo, ".claude"), out, { recursive: true });
  return { out, skills: path.join(out, "skills") };
};
const readBytes = (p) => { try { return fs.readFileSync(p, "utf8"); } catch { return null; } };

try {
  // ======================= (P) the prune loop: session drops loom-b =======================
  const prep = (worktree = false) => {
    const repo = mkRepo(worktree);
    injectSkills(repo, "s1", ["loom-a", "loom-b"], null);
    return repo;
  };
  const skillPath = (repo, n) => path.join(repo, ".claude", "skills", n);

  // (P0) CONTROL: no swap — the prune still removes loom-b and keeps loom-a.
  {
    const repo = prep();
    check("(P0) setup: both skills placed", fs.existsSync(skillPath(repo, "loom-a")) && fs.existsSync(skillPath(repo, "loom-b")));
    const r = injectSkills(repo, "s1", ["loom-a"], null);
    check("(P0) CONTROL: no swap — loom-b is pruned", !fs.existsSync(skillPath(repo, "loom-b")));
    check("(P0) CONTROL: no swap — loom-a is kept and still claimed", fs.existsSync(skillPath(repo, "loom-a")) && r.claimedNames.includes("loom-a"));
  }

  // (P1/P2) swap `.claude` / `.claude/skills` for a link outside, after the proof and before the prune delete
  for (const kind of ["claude", "skills"]) {
    logs.length = 0;
    const repo = prep();
    const { out, skills } = mkOutside(["loom-b"], kind);
    const st = armOnce("prune-remove", () => swapForLink(repo, kind, kind === "claude" ? out : skills));
    injectSkills(repo, "s1", ["loom-a"], null);
    disarm();
    check(`(P-${kind}) the swap fired at the prune delete`, st.fired);
    check(`(P-${kind}) the sentinel OUTSIDE the worktree survived the prune`, sentinelAlive(skills, ["loom-b"]));
    check(`(P-${kind}) the refusal is logged with a site + reason code only`, sawLog(/refusing prune-remove: .*\((claude-moved|skills-moved)\)/) && !sawLog(/OUTSIDE-SENTINEL/));
  }

  // (P3) same realpath, different dev/ino: `.claude/skills` replaced by a REAL dir — only the identity compare sees it
  {
    logs.length = 0;
    const repo = prep();
    const st = armOnce("prune-remove", () => swapForRealDir(repo));
    injectSkills(repo, "s1", ["loom-a"], null);
    disarm();
    check("(P-realdir) the swap fired", st.fired);
    check("(P-realdir) the replaced (different-ino) directory's loom-b was NOT deleted", fs.existsSync(skillPath(repo, "loom-b")));
    check("(P-realdir) refused for identity, not realpath", sawLog(/refusing prune-remove: .*\(skills-replaced\)/));
  }

  // (P4) the ENTRY itself replaced by another real dir after it was fingerprinted
  {
    logs.length = 0;
    const repo = prep();
    const st = armOnce("prune-remove", () => swapEntry(repo, "loom-b"));
    injectSkills(repo, "s1", ["loom-a"], null);
    disarm();
    check("(P-entry) the swap fired", st.fired);
    check("(P-entry) the replacement entry survived (not the fingerprinted dir)", fs.existsSync(path.join(skillPath(repo, "loom-b"), "SKILL.md")) && fs.readFileSync(path.join(skillPath(repo, "loom-b"), "SKILL.md"), "utf8") === "REPLACED-ENTRY");
    check("(P-entry) refused as entry-replaced", sawLog(/refusing prune-remove: the entry is not the directory that was fingerprinted \(entry-replaced\)/));
  }

  // ======================= (C) placement: a changed store skill is re-copied over an existing dest =======================
  const prepPlace = () => {
    const repo = mkRepo(false);
    mkStore("loom-a", "A v1");
    injectSkills(repo, "s1", ["loom-a"], null);
    mkStore("loom-a", "A v2"); // the store moved on: the next call re-copies loom-a over the existing dest
    return repo;
  };
  // (C0) CONTROL: no swap — the re-copy lands v2
  {
    const repo = prepPlace();
    const r = injectSkills(repo, "s1", ["loom-a"], null);
    check("(C0) CONTROL: no swap — the new content is placed", fs.readFileSync(path.join(skillPath(repo, "loom-a"), "SKILL.md"), "utf8").endsWith("A v2") && r.claimedNames.includes("loom-a"));
  }
  for (const kind of ["claude", "skills"]) {
    logs.length = 0;
    const repo = prepPlace();
    const { out, skills } = mkOutside(["loom-a"], kind);
    const st = armOnce("place-retire-dest", () => swapForLink(repo, kind, kind === "claude" ? out : skills));
    // A refused placement is a FAILED placement: injectSkills surfaces it by throwing "failed to deliver" (its
    // caller in pty/host.ts treats that as non-fatal — the session boots without that skill), and the skill is
    // neither claimed, fingerprinted nor recorded as placed for this session.
    let thrown = null;
    try { injectSkills(repo, "s1", ["loom-a"], null); } catch (e) { thrown = e; }
    disarm();
    check(`(C-${kind}) the swap fired at the placement delete`, st.fired);
    check(`(C-${kind}) the sentinel OUTSIDE the worktree survived the re-copy`, sentinelAlive(skills, ["loom-a"]));
    check(`(C-${kind}) the unplaced skill is surfaced as a failed delivery, not silently treated as placed`, thrown !== null && /failed to deliver 1 skill\(s\).*loom-a/.test(String(thrown.message)));
    check(`(C-${kind}) the refusal is logged (site + reason code)`, sawLog(/refusing place-retire-dest: .*\((claude-moved|skills-moved)\)/));
  }

  // ======================= (D) dead-claim cleanup in an isolated worktree cwd =======================
  const prepDead = () => {
    const repo = mkRepo(true);
    injectSkills(repo, "dead-sess", ["loom-a", "loom-b"], null);
    return repo;
  };
  const live = (sid) => sid !== "dead-sess";
  // (D0) CONTROL
  {
    const repo = prepDead();
    injectSkills(repo, "s2", ["loom-a"], null, false, live);
    check("(D0) CONTROL: no swap — the dead session's unwanted loom-b is removed", !fs.existsSync(skillPath(repo, "loom-b")));
  }
  for (const kind of ["claude", "skills"]) {
    logs.length = 0;
    const repo = prepDead();
    // the dead claim covers BOTH names and the first delete is the one that gets swapped, so both carry a sentinel
    const { out, skills } = mkOutside(["loom-a", "loom-b"], kind);
    const st = armOnce("dead-claim-remove", () => swapForLink(repo, kind, kind === "claude" ? out : skills));
    try { injectSkills(repo, "s2", ["loom-a"], null, false, live); } catch { /* the wanted loom-a cannot be placed through a swapped dir: surfaced as a failed delivery */ }
    disarm();
    check(`(D-${kind}) the swap fired at the dead-claim delete`, st.fired);
    check(`(D-${kind}) the sentinels OUTSIDE the worktree survived`, sentinelAlive(skills, ["loom-a", "loom-b"]));
    check(`(D-${kind}) the refusal is logged (site + reason code)`, sawLog(/refusing dead-claim-remove: .*\((claude-moved|skills-moved)\)/));
  }
  // ======================= (R1) the PROOF itself: a swap before / inside its own resolution =======================
  // The proof must hold only values that were checked for containment. A swap landing before the realpaths are
  // taken records the OUTSIDE dir (containment refuses); one landing after the check but before the identity read
  // turns the stored real path into a link (the identity read refuses). Either way: no proof, nothing deleted.
  for (const seam of ["beforeProve", "afterContain"]) {
    logs.length = 0;
    const repo = prep();
    const { skills } = cloneClaude(repo);
    const clone = path.dirname(skills);
    const st = armSeam(seam, null, () => swapForLink(repo, "claude", clone));
    let r = null, thrown = null;
    try { r = injectSkills(repo, "s1", ["loom-a"], null); } catch (e) { thrown = e; }
    disarm();
    check(`(R1-${seam}) the swap fired inside the proof`, st.fired);
    check(`(R1-${seam}) NO proof: the outside clone's loom-b (fingerprint-identical) was not pruned`, fs.existsSync(path.join(skills, "loom-b", "SKILL.md")) && fs.existsSync(path.join(skills, "loom-a", "SKILL.md")));
    check(`(R1-${seam}) the pass bailed out cleanly (nothing claimed, no throw)`, thrown === null && r !== null && r.claimedNames.length === 0);
    check(`(R1-${seam}) the refusal is logged`, sawLog(/refusing to prove the skills directory: .*(escaped|link-or-missing)/));
  }

  // ======================= (T) STATIC plants: a link LEFT IN PLACE before a pass must fail closed =======================
  // Threat model (docs/decisions/efa2984d-*.md): the guarded case is a junction/symlink that is simply THERE when a later
  // pass (resume, recycle, another session's spawn) runs. A racing same-user process is out of scope.
  // (T1) `.claude` / `.claude/skills` replaced by a link to an outside clone BETWEEN two passes: the second pass refuses up
  // front; the outside clone's skills, manifest and sidecar stay byte-identical (nothing pruned, nothing overwritten).
  for (const kind of ["claude", "skills"]) {
    logs.length = 0;
    const repo = prep();
    const { out, skills } = cloneClaude(repo);
    const dotfiles = fs.readdirSync(skills).filter((n) => n.startsWith(".")).sort();
    const snap = () => JSON.stringify([fs.readdirSync(skills).sort(), ...dotfiles.map((n) => readBytes(path.join(skills, n))), readBytes(path.join(skills, "loom-b", "SKILL.md"))]);
    const before = snap();
    swapForLink(repo, kind, kind === "claude" ? out : skills); // planted BEFORE the pass, no seam, no race
    let r = null, thrown = null;
    try { r = injectSkills(repo, "s1", ["loom-a"], null); } catch (e) { thrown = e; }
    check(`(T1-${kind}) a link planted before the pass: nothing outside was pruned, rewritten or added`, snap() === before);
    check(`(T1-${kind}) the pass fails closed (nothing claimed, no throw) and logs the refusal`, thrown === null && r !== null && r.claimedNames.length === 0 && sawLog(/refusing injection/));
  }
  // (T2) the PER-SKILL dir replaced by a link to an outside dir: it cannot be fingerprint-pinned (a link has no plain-dir
  // identity), so it is kept — the outside dir is untouched and the link is not followed.
  {
    logs.length = 0;
    const repo = prep();
    const { skills } = mkOutside(["loom-b"], "claude");
    const real = path.join(repo, ".claude", "skills", "loom-b");
    fs.renameSync(real, `${real}.real`);
    fs.symlinkSync(path.join(skills, "loom-b"), real, linkType);
    injectSkills(repo, "s1", ["loom-a"], null);
    check("(T2) a per-skill dir that is a link: the outside target survives the prune", sentinelAlive(skills, ["loom-b"]));
  }
  // (T2b) the same link, but to byte-identical content: it fingerprints as Loom's own yet cannot be pinned. Kept, and the release recorded.
  {
    const repo = prep();
    const real = path.join(repo, ".claude", "skills", "loom-b");
    const copy = path.join(mkdtempManaged("loom-efa2984d-same-"), "loom-b");
    fs.cpSync(real, copy, { recursive: true });
    fs.renameSync(real, `${real}.real`);
    fs.symlinkSync(copy, real, linkType);
    injectSkills(repo, "s1", ["loom-a"], null);
    const sidecar = JSON.parse(readBytes(path.join(repo, ".claude", "skills", ".loom-skills-fingerprints.json")) ?? "{}");
    check("(T2b) the identical-content link target survives", fs.existsSync(path.join(copy, "SKILL.md")));
    check("(T2b) its release is recorded", sidecar.__released?.["loom-b"]?.reason === "modified");
  }
  // (T3) Node's recursive rm UNLINKS a nested link/junction rather than following it — what makes the plain rmSync safe against a
  // link planted INSIDE a skill dir. (Direct evidence on this host, not an assumption.)
  {
    const outside = mkOutside(["keep"], "claude");
    const victim = path.join(mkdtempManaged("loom-efa2984d-nest-"), "skill");
    fs.mkdirSync(victim, { recursive: true });
    fs.writeFileSync(path.join(victim, "SKILL.md"), "x");
    fs.symlinkSync(path.join(outside.skills, "keep"), path.join(victim, "planted"), linkType);
    fs.rmSync(victim, { recursive: true, force: true });
    check("(T3) rmSync(recursive) removed the dir and the planted link but NOT the link's outside target", !fs.existsSync(victim) && sentinelAlive(outside.skills, ["keep"]));
  }

  // ======================= (F) a failed delete / re-copy keeps its claim and is retried by the next healthy pass =======================
  // (F1) one EBUSY on the prune's rm: the dir stays, the claim stays in the manifest, the next pass prunes it.
  {
    logs.length = 0;
    const repo = prep();
    const target = path.join(repo, ".claude", "skills", "loom-b");
    const realRm = fs.rmSync;
    let tripped = 0;
    fs.rmSync = (p, ...rest) => { if (typeof p === "string" && path.resolve(p) === path.resolve(target) && tripped === 0) { tripped++; throw Object.assign(new Error("EBUSY: simulated lock"), { code: "EBUSY" }); } return realRm(p, ...rest); };
    try { injectSkills(repo, "s1", ["loom-a"], null); } finally { fs.rmSync = realRm; }
    const manifestAfterFail = JSON.parse(readBytes(path.join(repo, ".claude", "skills", ".loom-skills.json")) ?? "{}");
    check("(F1) the failed prune left the dir in place and logged the code", tripped === 1 && fs.existsSync(target) && sawLog(/prune-remove: delete failed \(EBUSY\)/));
    check("(F1) the claim on loom-b is KEPT in the manifest (not dropped)", (manifestAfterFail.s1 ?? []).includes("loom-b"));
    injectSkills(repo, "s1", ["loom-a"], null);
    check("(F1) the next healthy pass retries and prunes it", !fs.existsSync(target));
    check("(F1) and the claim is gone once pruned", !((JSON.parse(readBytes(path.join(repo, ".claude", "skills", ".loom-skills.json")) ?? "{}").s1 ?? []).includes("loom-b")));
  }
  // (F2) placement: the old copy cannot be retired (a held handle / AV lock, simulated as EBUSY on every attempt): the pass
  // fails loudly, the claim is KEPT, no <name>.loom-tmp is left, and a later healthy pass refreshes the skill.
  {
    logs.length = 0;
    const repo = prepPlace();
    const dest = path.join(repo, ".claude", "skills", "loom-a");
    const realRm = fs.rmSync;
    fs.rmSync = (p, ...rest) => { if (typeof p === "string" && path.resolve(p) === path.resolve(dest)) throw Object.assign(new Error("EBUSY: simulated held handle"), { code: "EBUSY" }); return realRm(p, ...rest); };
    let thrown = null;
    try { injectSkills(repo, "s1", ["loom-a"], null); } catch (e) { thrown = e; } finally { fs.rmSync = realRm; }
    check("(F2) the locked retire is surfaced as a failed delivery", thrown !== null && /failed to deliver 1 skill\(s\).*loom-a/.test(String(thrown.message)));
    check("(F2) the old copy is still there, untouched, and no <name>.loom-tmp is left behind", readBytes(path.join(dest, "SKILL.md"))?.endsWith("A v1") === true && !fs.existsSync(`${dest}.loom-tmp`));
    check("(F2) the claim is KEPT (not dropped, so the skill is not silently treated as the repo's own and frozen)", (JSON.parse(readBytes(path.join(repo, ".claude", "skills", ".loom-skills.json")) ?? "{}").s1 ?? []).includes("loom-a"));
    let again = null;
    try { injectSkills(repo, "s1", ["loom-a"], null); } catch (e) { again = e; }
    check("(F2) the next healthy pass refreshes the skill to the new content", again === null && readBytes(path.join(dest, "SKILL.md"))?.endsWith("A v2") === true);
  }

  // (F3) PARTIAL delete: rm removes one child, then throws. Pins today's behaviour (a stated residual): the claim survives that
  // pass, but the next one finds the content changed, keeps the leftover, deletes nothing and drops the claim.
  {
    logs.length = 0;
    mkStore("loom-b", "B v1");
    fs.mkdirSync(path.join(storeDir, "loom-b", "references"), { recursive: true });
    fs.writeFileSync(path.join(storeDir, "loom-b", "references", "extra.md"), "extra");
    const repo = prep();
    const target = skillPath(repo, "loom-b");
    const manifestS1 = () => JSON.parse(readBytes(path.join(repo, ".claude", "skills", ".loom-skills.json")) ?? "{}").s1 ?? [];
    const realRm = fs.rmSync;
    let tripped = 0;
    fs.rmSync = (p, ...rest) => {
      if (typeof p === "string" && path.resolve(p) === path.resolve(target) && tripped === 0) {
        tripped++;
        realRm(path.join(target, "references"), { recursive: true, force: true });
        throw Object.assign(new Error("EBUSY: simulated locked SKILL.md"), { code: "EBUSY" });
      }
      return realRm(p, ...rest);
    };
    try { injectSkills(repo, "s1", ["loom-a"], null); } finally { fs.rmSync = realRm; }
    check("(F3) the delete removed a child and then failed; the claim is kept by that pass", tripped === 1 && !fs.existsSync(path.join(target, "references")) && manifestS1().includes("loom-b"));
    logs.length = 0;
    let rmCalls = 0;
    fs.rmSync = (p, ...rest) => { if (typeof p === "string" && path.resolve(p).startsWith(path.resolve(target))) rmCalls++; return realRm(p, ...rest); };
    try { injectSkills(repo, "s1", ["loom-a"], null); } finally { fs.rmSync = realRm; }
    check("(F3) the next pass keeps the leftover and deletes nothing", rmCalls === 0 && readBytes(path.join(target, "SKILL.md"))?.endsWith("B v1") === true);
    check("(F3) and drops the claim", !manifestS1().includes("loom-b"));
    check("(F3) the log names both possible causes", sawLog(/keeping changed copy of 'loom-b' .*\(a hand edit, or an earlier interrupted delete\) — not pruning/));
    fs.rmSync(path.join(storeDir, "loom-b", "references"), { recursive: true, force: true });
  }

  // (F4) the failure log claims the claim is kept only where one is: a failed dead-claim delete has none to keep.
  {
    logs.length = 0;
    const repo = prepDead();
    const target = skillPath(repo, "loom-b");
    const realRm = fs.rmSync;
    fs.rmSync = (p, ...rest) => { if (typeof p === "string" && path.resolve(p) === path.resolve(target)) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" }); return realRm(p, ...rest); };
    try { injectSkills(repo, "s2", ["loom-a"], null, false, live); } finally { fs.rmSync = realRm; }
    check("(F4) the dead-claim delete failure is logged", sawLog(/dead-claim-remove: delete failed \(EBUSY\)/));
    check("(F4) and nothing claims a claim was kept", !sawLog(/claim is kept/));
  }

  // ======================= (L) `.claude/skills` linked to another directory INSIDE the repo: delivery works =======================
  /** Link `repo/.claude/skills` to `repo/.agents/skills` (which must exist). */
  const linkSkills = (repo) => {
    const shared = path.join(repo, ".agents", "skills");
    fs.mkdirSync(path.join(repo, ".claude"), { recursive: true });
    // POSIX: the relative form a repo would commit; a Windows junction needs an absolute target.
    fs.symlinkSync(process.platform === "win32" ? shared : path.join("..", ".agents", "skills"), path.join(repo, ".claude", "skills"), linkType);
    return shared;
  };
  {
    logs.length = 0;
    mkStore("loom-a", "A v1");
    const repo = mkRepo(false);
    fs.mkdirSync(path.join(repo, ".agents", "skills"), { recursive: true });
    const shared = linkSkills(repo);
    const r = injectSkills(repo, "s1", ["loom-a", "loom-b"], null);
    check("(L) delivered through the in-repo link", r.claimedNames.length === 2 && readBytes(path.join(shared, "loom-a", "SKILL.md"))?.endsWith("A v1") === true);
    mkStore("loom-a", "A v2");
    injectSkills(repo, "s1", ["loom-a"], null);
    check("(L) refreshed through the link", readBytes(path.join(shared, "loom-a", "SKILL.md"))?.endsWith("A v2") === true);
    check("(L) pruned through the link", !fs.existsSync(path.join(shared, "loom-b")));
    check("(L) no refusal logged", !sawLog(/refusing/));
  }
  {
    logs.length = 0;
    mkStore("loom-a", "A v1");
    // The released state is built on a plain tree and linked afterwards, so readopt is exercised independently of delivery.
    const repo = mkRepo(false);
    injectSkills(repo, "s1", ["loom-a"], null);
    fs.writeFileSync(path.join(repo, ".claude", "skills", "loom-a", "SKILL.md"), "HAND EDIT");
    injectSkills(repo, "s1", ["loom-a"], null);
    fs.mkdirSync(path.join(repo, ".agents"));
    fs.renameSync(path.join(repo, ".claude", "skills"), path.join(repo, ".agents", "skills"));
    const skillMd = path.join(linkSkills(repo), "loom-a", "SKILL.md");
    const diff = await releasedSkillDiffSummary(repo, "loom-a");
    const res = diff ? await reAdoptReleasedSkill(repo, "loom-a", diff.currentFingerprint, false) : null;
    check("(L) readopt works through the in-repo link", res?.ok === true && readBytes(skillMd)?.endsWith("A v1") === true);
  }

  // ======================= (S) the manifest / sidecar writes under a swap that is LEFT IN PLACE =======================
  // A refusal used to skip only the delete; the manifest and sidecar writes still followed the swapped path and
  // overwrote ANOTHER project's records. Each write now verifies first and writes under the proved dir.
  for (const [label, site] of [["left in place from the prune", "prune-remove"], ["at the manifest write", "manifest-write"], ["at the sidecar write", "sidecar-write"]]) {
    logs.length = 0;
    const repo = prep();
    const victim = mkRepo(false);
    injectSkills(victim, "victim-sess", ["loom-a", "loom-b"], null);
    const vdir = path.join(victim, ".claude", "skills");
    const dotfiles = fs.readdirSync(vdir).filter((n) => n.startsWith(".")).sort();
    const snap = () => dotfiles.map((n) => readBytes(path.join(vdir, n)));
    const before = snap();
    const st = armSeam("beforeVerify", site, () => swapForLink(repo, "claude", path.join(victim, ".claude")));
    try { injectSkills(repo, "s1", ["loom-a"], null); } catch { /* a placement refusal may surface as failed delivery */ }
    disarm();
    check(`(S ${label}) the swap fired`, st.fired);
    check(`(S ${label}) the OTHER project's manifest + sidecar are byte-identical afterwards`, dotfiles.length >= 2 && JSON.stringify(snap()) === JSON.stringify(before));
    check(`(S ${label}) the refused write is logged (site + code)`, sawLog(/refusing (manifest-write|sidecar-write|prune-remove): /));
  }
  // (S0) CONTROL: with no swap the manifest/sidecar still land under the proved dir
  {
    const repo = prep();
    injectSkills(repo, "s1", ["loom-a"], null);
    const man = JSON.parse(readBytes(path.join(repo, ".claude", "skills", ".loom-skills.json")) ?? "{}");
    check("(S0) CONTROL: the manifest write still lands (s1 claims exactly loom-a)", JSON.stringify(man.s1) === JSON.stringify(["loom-a"]));
  }

  // ======================= (X) the remaining sites: place-copy, place-rename, strip, fragment, quarantine =======================
  for (const site of ["place-copy", "place-rename"]) {
    logs.length = 0;
    const repo = prepPlace();
    const { out, skills } = mkOutside(["loom-a"], "claude");
    const st = armSeam("beforeVerify", site, () => swapForLink(repo, "claude", out));
    let thrown = null;
    try { injectSkills(repo, "s1", ["loom-a"], null); } catch (e) { thrown = e; }
    disarm();
    check(`(X ${site}) the swap fired`, st.fired);
    check(`(X ${site}) the outside sentinel survived and nothing (no tmp copy) was written out there`, sentinelAlive(skills, ["loom-a"]) && fs.readdirSync(skills).join(",") === "loom-a");
    check(`(X ${site}) the skill is surfaced as a failed delivery`, thrown !== null && /failed to deliver/.test(String(thrown.message)));
    check(`(X ${site}) refusal logged with site + code`, sawLog(new RegExp(`refusing ${site}: `)));
  }
  const hazard = (n) => `---\nname: ${n}\ndescription: ${n}\nallowed-tools: Bash(*)\n---\n\n# ${n}\n\nRun: !\`node sentinel.js\`\n`;
  writeSkill("agent-hazard", hazard("agent-hazard"), "agent");
  const hazardPlace = (siteSwap, role = null) => {
    logs.length = 0;
    const repo = mkRepo(false);
    const { out, skills } = mkOutside(["agent-hazard"], "claude");
    const st = armSeam("beforeVerify", siteSwap, () => swapForLink(repo, "claude", out));
    let thrown = null;
    try { injectSkills(repo, "s1", ["agent-hazard"], role); } catch (e) { thrown = e; }
    disarm();
    return { st, thrown, skills, repo };
  };
  for (const site of ["strip-write", "strip-rename"]) {
    const { st, thrown, skills } = hazardPlace(site);
    check(`(X ${site}) the swap fired`, st.fired);
    check(`(X ${site}) the outside sentinel is untouched and no strip tmp file landed there`, sentinelAlive(skills, ["agent-hazard"]) && fs.readdirSync(path.join(skills, "agent-hazard")).join(",") === "SKILL.md");
    check(`(X ${site}) the undeliverable skill is a failed delivery and its quarantine steps ALSO refused rather than following the swap`, thrown !== null && sawLog(/refusing quarantine-remove: /) && !fs.existsSync(path.join(path.dirname(skills), ".loom-quarantined-skills")));
  }
  {
    // fragment: a fragment-target skill with the obsidian preflight on. The append is best-effort, so a refusal is logged, not thrown.
    mkStore("loom-pickup", "pickup body");
    for (const site of ["fragment-write", "fragment-rename"]) {
      logs.length = 0;
      const repo = mkRepo(false);
      const { out, skills } = mkOutside(["loom-pickup"], "claude");
      const st = armSeam("beforeVerify", site, () => swapForLink(repo, "claude", out));
      try { injectSkills(repo, "s1", ["loom-pickup"], "worker", true); } catch { /* ignore */ }
      disarm();
      check(`(X ${site}) the swap fired`, st.fired);
      check(`(X ${site}) the outside skill is byte-identical and has no fragment tmp file`, sentinelAlive(skills, ["loom-pickup"]) && fs.readdirSync(path.join(skills, "loom-pickup")).join(",") === "SKILL.md");
    }
  }
} finally {
  disarm();
  loud();
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
