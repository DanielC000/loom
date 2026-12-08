import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Board card c56b4f39 — a by-path clear whose kept latch file is a PASS-2 ORPHAN tells the truth about the next boot.
// State: two registered repos plus a corrupt `<24hex>.json` latch that matches NEITHER (PASS 2 fans it out to every
// registered repo as a fail-closed placeholder entry naming it in `orphanLatchFiles`). Clearing ONE repo by path lifts
// that identity and keeps the file (the other repo still names it). A restart re-runs PASS 2 over the same file, so the
// cleared repo RE-DIVERTS — the reason must say it MAY RE-DIVERT, never "will NOT itself re-divert".
// Disclosure only: nothing lifted, deleted or re-armed differs from what the clear did before. Modelled on
// merge-quarantine-7d767b90-pending-clear-kept-latch-disclosure.mjs.
//
// Run: 1) build daemon (pnpm build), 2) node test/merge-quarantine-c56b4f39-pass2-orphan-clear-disclosure.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { commitAll } from "./_git-commit.mjs";
import { requireHermeticEnv } from "./_guard.mjs";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
useOwnLoomHome("loom-mqc56-");
requireHermeticEnv();

const distGitDir = path.join(__dirname, "..", "dist", "git");
const href = pathToFileURL(path.join(distGitDir, "merge-quarantine.js")).href;
const { MERGE_QUARANTINE_DIR } = await import(href);
const { canonicalRepoLockKey } = await import(pathToFileURL(path.join(distGitDir, "repo-lock.js")).href);

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const GIT_ID = "-c user.email=mqc56@loom -c user.name=mqc56";
const tmpDirs = [];
const sfx = () => `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
let moduleCounter = 0;
const freshModule = () => import(`${href}?m=${++moduleCounter}`);

function makeRepo(tag) {
  const y = path.join(os.tmpdir(), `loom-mqc56-${tag}-${sfx()}`);
  fs.mkdirSync(y, { recursive: true });
  tmpDirs.push(y);
  fs.writeFileSync(path.join(y, "README.md"), `# ${tag}\n`);
  execSync("git init -q", { cwd: y });
  commitAll(y, "init", GIT_ID);
  return y;
}

function wipeQuarantineDir() {
  fs.mkdirSync(MERGE_QUARANTINE_DIR, { recursive: true });
  for (const f of fs.readdirSync(MERGE_QUARANTINE_DIR)) fs.rmSync(path.join(MERGE_QUARANTINE_DIR, f), { recursive: true, force: true });
}

const ORPHAN = "0123456789abcdef01234567.json"; // 24-hex stem that is no registered repo's hash
const base = (p) => path.basename(p);
const dirNames = () => JSON.stringify(fs.readdirSync(MERGE_QUARANTINE_DIR).sort());

// What a fresh boot arms for `paths` (the listing a restart shows), as a sorted list of basenames.
async function bootArmed(paths) {
  const fresh = await freshModule();
  fresh.reenterMergeQuarantinesAtBoot(paths);
  return paths.filter((p) => !!fresh.activeMergeQuarantineFor(p)).map(base).sort();
}

// The WHOLE expected reason for clearing `cleared` while `other` still names the orphan.
const expectedReason = (other) =>
  `this identity's own quarantine record is lifted, but a corrupt/unreadable latch file matching no registered repo is still on disk and is still referenced by 1 other claimant(s) (${other}) — the file stays on disk, and on the next restart boot fails EVERY registered repo closed on it, so this identity MAY RE-DIVERT too, along with those claimants. Clear each named claimant by its own repoPath or route id (see stillBlockedCoOccupants); once none of them references it any more, that clear deletes the orphan file and a restart arms nothing from it.`;
const hashOf = (y) => createHash("sha256").update(canonicalRepoLockKey(y)).digest("hex").slice(0, 24);

try {
  // Every content shape boot's PASS 1 treats as corrupt (unparsable, a parsed `{}`, a parsed `null`) must disclose.
  // Boot collects `.json`, `.json.tmp-<pid>` and `.json.tmp-safety-<pid>-<hex>` corrupt residues into the same orphan sweep.
  const STEM = ORPHAN.slice(0, -".json".length);
  for (const [shape, content, file] of [
    ["unparsable", "{", ORPHAN], ["empty-object", "{}", ORPHAN], ["null", "null", ORPHAN],
    ["tmp", "{", `${STEM}.json.tmp-123`], ["safety-tmp", "{", `${STEM}.json.tmp-safety-12-ab`],
  ]) {
    for (const route of ["clearMergeQuarantineByRecordedPath", "clearMergeQuarantineReporting"]) {
      const label = `[${shape} ${route}]`;
      const w1 = makeRepo(`${shape}-${route}-a`);
      const w2 = makeRepo(`${shape}-${route}-b`);
      wipeQuarantineDir();
      fs.writeFileSync(path.join(MERGE_QUARANTINE_DIR, file), content);
      const paths = [w1, w2];
      const mq = await freshModule();
      mq.reenterMergeQuarantinesAtBoot(paths); // PASS 2: the orphan fans out to BOTH registered repos
      check(`${label} (precondition) PASS 2 armed both registered repos`, !!mq.activeMergeQuarantineFor(w1) && !!mq.activeMergeQuarantineFor(w2));
      const res = mq[route](w1);
      const reason = res.reason ?? "";
      console.log(`STATE ${label} lifted=${(res.liftedRepoPaths ?? []).map(base).sort()} dir=${dirNames()}`);
      console.log(`REASON ${label} ${reason}`);
      check(`${label} (unchanged) w1 lifted, orphan file survives (w2 still names it)`, (res.liftedRepoPaths ?? []).includes(w1) && fs.existsSync(path.join(MERGE_QUARANTINE_DIR, file)));
      check(`${label} (unchanged) w2 still blocked in this process`, !!mq.activeMergeQuarantineFor(w2));
      check(`${label} latchKept:true naming w2`, res.latchKept === true && (res.referencingRepoPaths ?? []).includes(w2));
      const armedAfter = await bootArmed(paths);
      check(`${label} (what the text must be true against) a fresh boot RE-DIVERTS w1 AND w2`, JSON.stringify(armedAfter) === JSON.stringify(paths.map(base).sort()));
      check(`${label} *** c56b4f39 *** never says "will NOT itself re-divert"`, reason.length > 0 && !/will NOT itself re-divert/.test(reason));
      check(`${label} *** c56b4f39 *** never offers the 24-hex id clear (it lifts nothing for an orphan)`, !/24-hex/.test(reason) && !/pending claimant/.test(reason));
      check(`${label} *** c56b4f39 *** WHOLE reason text`, reason === expectedReason(w2));
    }
  }

  // The remedy the text names actually works (no restart in between: a restart re-diverts w1 durably, as disclosed):
  // clearing each named claimant by its own repoPath deletes the orphan, and a later restart arms nothing.
  {
    const label = "[remedy]";
    const w1 = makeRepo("remedy-a");
    const w2 = makeRepo("remedy-b");
    wipeQuarantineDir();
    fs.writeFileSync(path.join(MERGE_QUARANTINE_DIR, ORPHAN), "{");
    const mq = await freshModule();
    mq.reenterMergeQuarantinesAtBoot([w1, w2]);
    mq.clearMergeQuarantineReporting(w1);
    const second = mq.clearMergeQuarantineReporting(w2);
    console.log(`STATE ${label} dir=${dirNames()}`);
    check(`${label} clearing w2 by its own repoPath deletes the orphan file`, !fs.existsSync(path.join(MERGE_QUARANTINE_DIR, ORPHAN)) && (second.liftedRepoPaths ?? []).includes(w2));
    check(`${label} a restart then arms nothing`, (await bootArmed([w1, w2])).length === 0);
  }

  // Exclusion side: the "corrupt" file is named for REGISTERED repo w3's own hash. At boot (w3 unregistered) it fans out
  // as an orphan; once w3 is registered a restart hands it to w3 alone, so clearing w1 really does NOT re-divert w1.
  for (const route of ["clearMergeQuarantineByRecordedPath", "clearMergeQuarantineReporting"]) {
    const label = `[registered-hash ${route}]`;
    const w1 = makeRepo(`reg-${route}-a`);
    const w2 = makeRepo(`reg-${route}-b`);
    const w3 = makeRepo(`reg-${route}-c`);
    wipeQuarantineDir();
    const w3File = `${hashOf(w3)}.json`;
    fs.writeFileSync(path.join(MERGE_QUARANTINE_DIR, w3File), "{");
    const mq = await freshModule();
    mq.reenterMergeQuarantinesAtBoot([w1, w2]);
    mq.setRegisteredRepoPathsProvider(() => [w1, w2, w3]);
    const res = mq[route](w1);
    const reason = res.reason ?? "";
    console.log(`REASON ${label} ${reason}`);
    check(`${label} (precondition) w1 lifted and the w3-named file survives for w2`, (res.liftedRepoPaths ?? []).includes(w1) && fs.existsSync(path.join(MERGE_QUARANTINE_DIR, w3File)) && res.latchKept === true);
    check(`${label} *** c56b4f39 *** a file matching a REGISTERED repo is not an orphan: the unchanged "will NOT itself re-divert" text`, reason === mq.keptReasonForRefsTestOnly([w2], []) && /will NOT itself re-divert/.test(reason) && !/MAY RE-DIVERT too/.test(reason));
    const armedAfter = await bootArmed([w1, w2, w3]);
    check(`${label} (what the text must be true against) a restart with w3 registered does NOT arm w1`, !armedAfter.includes(base(w1)));
  }

  // Owner-tier exclusions, each via a corrupt file that boot [w1,w2] fans out as an orphan but that the provider's
  // registered set then OWNS through a different tier (so clearing w1 must keep the unchanged "will NOT itself re-divert").
  //  - ancestor: the file is named for the hash of an OUTER git repo that CONTAINS registered repo `inner`;
  //  - unresolved: P is a registered path that does not exist (fresh key = its nearest existing ancestor's).
  for (const tier of ["ancestor", "unresolved"]) {
    for (const route of ["clearMergeQuarantineByRecordedPath", "clearMergeQuarantineReporting"]) {
      const label = `[owner-tier ${tier} ${route}]`;
      const w1 = makeRepo(`${tier}-${route}-a`);
      const w2 = makeRepo(`${tier}-${route}-b`);
      let owned;
      let fileHash;
      if (tier === "ancestor") {
        const outer = makeRepo(`${tier}-${route}-outer`);
        const inner = path.join(outer, "inner");
        fs.mkdirSync(inner, { recursive: true });
        execSync("git init -q", { cwd: inner });
        owned = inner;
        fileHash = hashOf(outer);
      } else {
        // A registered path that does not exist, inside an existing git repo `outer`: its FRESH key is `outer`'s hash
        // while its legacy hash differs (so only the unresolved tier claims `outer`'s hash), and `outer` is not an
        // ancestor of w1/w2, so boot [w1,w2] orphans the file.
        const outer = makeRepo(`${tier}-${route}-outer`);
        const gone = path.join(outer, "gone");
        owned = gone;
        fileHash = hashOf(gone);
      }
      wipeQuarantineDir();
      const f = `${fileHash}.json`;
      fs.writeFileSync(path.join(MERGE_QUARANTINE_DIR, f), "{");
      const mq = await freshModule();
      mq.reenterMergeQuarantinesAtBoot([w1, w2]);
      mq.setRegisteredRepoPathsProvider(() => [w1, w2, owned]);
      const res = mq[route](w1);
      const reason = res.reason ?? "";
      console.log(`REASON ${label} ${reason}`);
      check(`${label} (precondition) w1 lifted and the file survives for w2`, (res.liftedRepoPaths ?? []).includes(w1) && fs.existsSync(path.join(MERGE_QUARANTINE_DIR, f)) && res.latchKept === true);
      check(`${label} *** c56b4f39 *** a file a registered repo owns via the ${tier} tier is not an orphan`, reason === mq.keptReasonForRefsTestOnly([w2], []) && /will NOT itself re-divert/.test(reason));
    }
  }

  // Unreadable (non-ENOENT read error) file named for a REGISTERED repo's hash: boot routes it to that owner, so it is not
  // "matching no registered repo". A DIRECTORY named `<hash>.json` gives a portable non-ENOENT read error (EISDIR).
  for (const route of ["clearMergeQuarantineByRecordedPath", "clearMergeQuarantineReporting"]) {
    const label = `[unreadable-owned ${route}]`;
    const w1 = makeRepo(`unr-${route}-a`);
    const w2 = makeRepo(`unr-${route}-b`);
    const w3 = makeRepo(`unr-${route}-c`);
    wipeQuarantineDir();
    const f = `${hashOf(w3)}.json`;
    fs.mkdirSync(path.join(MERGE_QUARANTINE_DIR, f));
    const mq = await freshModule();
    mq.reenterMergeQuarantinesAtBoot([w1, w2]);
    mq.setRegisteredRepoPathsProvider(() => [w1, w2, w3]);
    const res = mq[route](w1);
    const reason = res.reason ?? "";
    console.log(`REASON ${label} ${reason}`);
    check(`${label} (precondition) w1 lifted and the entry names w2`, (res.liftedRepoPaths ?? []).includes(w1) && res.latchKept === true && (res.referencingRepoPaths ?? []).includes(w2));
    check(`${label} *** c56b4f39 *** an unreadable file owned by a registered repo is not called an orphan`, !/matching no registered repo/.test(reason));
  }

  // Composition (pure): orphan + graduated is ONE grammatical paragraph; a ref in BOTH sets gets the orphan text alone.
  {
    const mq = await freshModule();
    check("[control] no orphan ref keeps 'will NOT itself re-divert'", /will NOT itself re-divert/.test(mq.keptReasonForRefsTestOnly(["/r/o"], [], [])));
    const mixed = mq.keptReasonForRefsTestOnly(["/r/o", "/r/x"], [], ["/r/o"]);
    check("[control] orphan + other ref: orphan disclosure first, then the Separately clause, never 'will NOT itself re-divert'", mixed.startsWith(expectedReason("/r/o")) && /Separately, a latch file it referenced is also still needed by 1 other claimant\(s\)[^]*\(\/r\/x\)/.test(mixed) && !/will NOT itself re-divert/.test(mixed));
    const both = mq.keptReasonForRefsTestOnly(["/r/b"], ["/r/b"], ["/r/b"]);
    check("[compose] a ref in BOTH the graduated and orphan sets gets the orphan text alone (its 24-hex remedy would do nothing)", both === expectedReason("/r/b"));
    const grad = mq.keptReasonForRefsTestOnly(["/r/o", "/r/g"], ["/r/g"], ["/r/o"]);
    check("[compose] orphan + graduated: WHOLE text is the orphan reason plus one 'Separately, it also shares…' clause", grad === `${expectedReason("/r/o")} Separately, it also shares a corrupt/unreadable latch file that is still needed by 1 other pending claimant(s) (/r/g) — that file stays on disk too, so this identity MAY RE-DIVERT from it as well; clearing that shared latch by its own 24-hex id (POST /internal/merge-quarantine/clear-by-path with {id}) lifts this identity and those claimants together.`);
  }
} finally {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
