import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Board card 3dcb1892 — clear-by-id (`clearMergeQuarantineLatchFile`, POST /internal/merge-quarantine/clear-by-path {id})
// on a PASS-2 ORPHAN stem must REFUSE (ok:false, an orphan-specific code) instead of the old silent ok:true no-op.
// State: two registered repos plus a corrupt `<24hex>.json` latch that matches NEITHER (boot's PASS 2 fans it out to
// every registered repo as a fail-closed entry naming it in `orphanLatchFiles`). A by-id clear used to return ok:true,
// lifted nothing and kept the file, so a human read "success" while a restart re-armed both repos.
// Cases: 24-hex orphan by id -> ok:false + whole reason, file stays, restart still arms both; a non-hex orphan name
// refuses as invalid but points at the per-repo clear; the per-repo clear still works (remedy); a non-orphan latch id
// (an ordinary armed entry's own id) clears exactly as before (control). Modelled on
// merge-quarantine-c56b4f39-pass2-orphan-clear-disclosure.mjs.
//
// Run: 1) build daemon (pnpm build), 2) node test/merge-quarantine-3dcb1892-orphan-clear-by-id-refuses.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { commitAll } from "./_git-commit.mjs";
import { requireHermeticEnv } from "./_guard.mjs";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
useOwnLoomHome("loom-mq3dcb-");
requireHermeticEnv();

const distGitDir = path.join(__dirname, "..", "dist", "git");
const href = pathToFileURL(path.join(distGitDir, "merge-quarantine.js")).href;
const { MERGE_QUARANTINE_DIR } = await import(href);

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const GIT_ID = "-c user.email=mq3dcb@loom -c user.name=mq3dcb";
const tmpDirs = [];
const sfx = () => `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
let moduleCounter = 0;
const freshModule = () => import(`${href}?m=${++moduleCounter}`);

function makeRepo(tag) {
  const y = path.join(os.tmpdir(), `loom-mq3dcb-${tag}-${sfx()}`);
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

const ORPHAN_ID = "0123456789abcdef01234567";
const ORPHAN = `${ORPHAN_ID}.json`;
const base = (p) => path.basename(p);
const dirNames = () => JSON.stringify(fs.readdirSync(MERGE_QUARANTINE_DIR).sort());

async function bootArmed(paths) {
  const fresh = await freshModule();
  fresh.reenterMergeQuarantinesAtBoot(paths);
  return paths.filter((p) => !!fresh.activeMergeQuarantineFor(p)).map(base).sort();
}

// The WHOLE expected refusal text for clearing the orphan by id while `refs` (sorted) still reference it.
const expectedReason = (id, refs) =>
  `latch id '${id}' is a corrupt/unreadable latch file that matches no registered repo — it has no entry of its own to clear, and boot fans it out to EVERY registered repo, so a clear by this id is refused (it can neither lift one repo's quarantine nor, by design, lift every repo's in one call). It is still referenced by ${refs.length} claimant(s) (${refs.join(", ")}). Nothing was cleared. Clear each named claimant by its own repoPath (POST /internal/merge-quarantine/clear-by-path with {"repoPath": <claimant>}) or route id; once none of them references it any more, that clear deletes the orphan file and a restart arms nothing from it.`;

try {
  // (1) 24-hex orphan by id: refused with the orphan-specific code and the whole reason; nothing changes; restart arms both.
  {
    const label = "[orphan 24-hex by id]";
    const w1 = makeRepo("o-a");
    const w2 = makeRepo("o-b");
    wipeQuarantineDir();
    fs.writeFileSync(path.join(MERGE_QUARANTINE_DIR, ORPHAN), "{");
    const mq = await freshModule();
    mq.reenterMergeQuarantinesAtBoot([w1, w2]);
    check(`${label} (precondition) PASS 2 armed both registered repos`, !!mq.activeMergeQuarantineFor(w1) && !!mq.activeMergeQuarantineFor(w2));
    const before = dirNames();
    const res = mq.clearMergeQuarantineLatchFile(ORPHAN_ID);
    console.log(`REASON ${label} ${res.reason}`);
    check(`${label} *** 3dcb1892 *** ok:false (never a silent ok:true no-op)`, res.ok === false);
    check(`${label} *** 3dcb1892 *** orphan-specific code`, res.code === "pass2_orphan_clear_by_id_refused");
    check(`${label} *** 3dcb1892 *** WHOLE reason text`, res.reason === expectedReason(ORPHAN_ID, [w1, w2].sort()));
    check(`${label} file stays, directory unchanged`, fs.existsSync(path.join(MERGE_QUARANTINE_DIR, ORPHAN)) && dirNames() === before);
    check(`${label} neither repo lifted in this process`, !!mq.activeMergeQuarantineFor(w1) && !!mq.activeMergeQuarantineFor(w2));
    check(`${label} a restart still arms both`, JSON.stringify(await bootArmed([w1, w2])) === JSON.stringify([w1, w2].map(base).sort()));

    // The remedy the text names works: clear each claimant by repoPath, the second deletes the orphan, restart arms nothing.
    mq.clearMergeQuarantineReporting(w1);
    mq.clearMergeQuarantineReporting(w2);
    check(`${label} (remedy) per-repo clears delete the orphan file`, !fs.existsSync(path.join(MERGE_QUARANTINE_DIR, ORPHAN)));
    check(`${label} (remedy) a restart then arms nothing`, (await bootArmed([w1, w2])).length === 0);
  }

  // (2) Non-24-hex orphan name: still refused as invalid, and the refusal ALSO points at the per-repo clear.
  {
    const label = "[orphan non-hex name by id]";
    const w1 = makeRepo("n-a");
    const w2 = makeRepo("n-b");
    wipeQuarantineDir();
    fs.writeFileSync(path.join(MERGE_QUARANTINE_DIR, "foo.json"), "{");
    const mq = await freshModule();
    mq.reenterMergeQuarantinesAtBoot([w1, w2]);
    const res = mq.clearMergeQuarantineLatchFile("foo");
    const res2 = mq.clearMergeQuarantineLatchFile("foo.json");
    console.log(`REASON ${label} ${res.reason}`);
    check(`${label} refuses as an invalid latch id`, res.ok === false && /^invalid latch id 'foo'/.test(res.reason ?? "") && res2.ok === false && /^invalid latch id 'foo\.json'/.test(res2.reason ?? ""));
    check(`${label} *** 3dcb1892 *** points at the per-repo clear (clear-by-path with {"repoPath": ...})`, /clear-by-path with \{"repoPath"/.test(res.reason ?? "") && /repoPath/.test(res2.reason ?? ""));
    check(`${label} nothing deleted`, fs.existsSync(path.join(MERGE_QUARANTINE_DIR, "foo.json")));
  }

  // (3) Control: an ordinary armed entry's own latch id clears exactly as before (ok:true, lifted).
  {
    const label = "[control non-orphan id]";
    const w1 = makeRepo("c-a");
    wipeQuarantineDir();
    const mq = await freshModule();
    mq.enterMergeQuarantine(w1, "tok-3dcb1892", "control raise");
    const entry = mq.listActiveMergeQuarantines().find((e) => e.repoPath === w1);
    const id = (entry && mq.quarantineLatchFileIdsFor?.(entry)?.[0]) ?? path.basename(fs.readdirSync(MERGE_QUARANTINE_DIR).find((f) => /^[0-9a-f]{24}\.json$/.test(f)) ?? "", ".json");
    check(`${label} (precondition) armed entry with a 24-hex latch file`, !!entry && /^[0-9a-f]{24}$/.test(id) && fs.existsSync(path.join(MERGE_QUARANTINE_DIR, `${id}.json`)));
    const res = mq.clearMergeQuarantineLatchFile(id);
    console.log(`STATE ${label} ok=${res.ok} lifted=${(res.liftedRepoPaths ?? []).map(base)} code=${res.code}`);
    check(`${label} ok:true, lifted, no orphan code, file gone`, res.ok === true && (res.liftedRepoPaths ?? []).includes(w1) && res.code === undefined && !fs.existsSync(path.join(MERGE_QUARANTINE_DIR, `${id}.json`)) && !mq.activeMergeQuarantineFor(w1));
  }

  // (4) Control: an unreferenced corrupt latch with no registered repos fanned out (nothing names it) still takes the raw fallback.
  {
    const label = "[control unreferenced corrupt latch]";
    wipeQuarantineDir();
    fs.writeFileSync(path.join(MERGE_QUARANTINE_DIR, ORPHAN), "{");
    const mq = await freshModule();
    mq.reenterMergeQuarantinesAtBoot([]);
    const res = mq.clearMergeQuarantineLatchFile(ORPHAN_ID);
    check(`${label} no claimant references it: unchanged raw-fallback ok:true and the file is deleted`, res.ok === true && res.wasQuarantined === false && !fs.existsSync(path.join(MERGE_QUARANTINE_DIR, ORPHAN)));
  }
} finally {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
