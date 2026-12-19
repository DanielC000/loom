import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 6f5a5505 — registry-level pins for the quarantine-raiser verdict replay, without git/merge weight.
// The op's run() latches a REAL quarantine stamped with its own opId (what the raise sites do), and is
// classified "quarantined". Scenarios:
//   S1 same key + same identity while the latch stands -> served (cacheHit.quarantineRaiser), run not re-invoked
//   S2 undefined identity never matches -> fresh mint
//   S3 FOLDED latch: a second raiser folds into the entry, the first raiser's own token then clears; the
//      entry keeps the first raiser's `opId` but the standing latch is the other op's -> NOT served
//   S4 clear, then a DIFFERENT op re-latches -> NOT served (fresh mint)
//   S5 an op that merely ENCOUNTERED someone else's latch records nothing -> fresh mint
//   S6 after a plain clear nothing is served
// Run: 1) build daemon (pnpm build), 2) node test/pending-ops-quarantine-raiser.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { registerForCleanup, useOwnLoomHome } from "./_tmp-fixture.mjs";
useOwnLoomHome("loom-poqr-home-");

const { PendingOpRegistry } = await import("../dist/orchestration/pending-ops.js");
const { enterMergeQuarantine, clearMergeQuarantine, clearMergeQuarantineByToken, activeMergeQuarantineFor } = await import("../dist/git/merge-quarantine.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const sfx = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
let n = 0;
function makeRepo() {
  const repo = path.join(os.tmpdir(), `loom-poqr-repo-${sfx}-${++n}`);
  fs.mkdirSync(repo, { recursive: true }); registerForCleanup(repo);
  execFileSync("git", ["init", "-q"], { cwd: repo });
  return repo;
}

// One scenario fixture: a registry + an attach() helper whose run() either raises (stamped with its own opId)
// or just reports a quarantined refusal without raising.
function fixture(repo) {
  const reg = new PendingOpRegistry();
  const st = { runs: 0, lastToken: undefined, raise: true };
  const attach = (identity) => reg.attach(
    `merge-batch:mgr:${path.basename(repo)}`, "merge", "mgr", 5000,
    async (opId) => {
      st.runs++;
      if (st.raise) st.lastToken = enterMergeQuarantine(repo, "(test raise)", "manufactured unconfirmed kill", opId);
      return { quarantined: true, ok: false, opId };
    },
    undefined,
    { verdictIdentity: identity, classifyOutcome: (o) => (o.ok && o.value.quarantined ? "quarantined" : "landed"), quarantineRaiser: { repoPath: repo } },
    undefined,
  );
  return { st, attach };
}

{ // S1 + S2 + S6
  const repo = makeRepo(); const { st, attach } = fixture(repo);
  const r1 = await attach("idA");
  check("(S1) first call ran once and latched the repo for its own op", r1.settled && st.runs === 1 && activeMergeQuarantineFor(repo)?.opId === r1.value.opId);
  const r2 = await attach("idA");
  check("(S1) same key + same identity is served the raiser's verdict, run not re-invoked", r2.settled && st.runs === 1 && r2.value.opId === r1.value.opId && r2.cacheHit?.quarantineRaiser === true);
  const r3 = await attach(undefined);
  check("(S2) an undefined identity never matches: fresh mint", r3.settled && st.runs === 2 && r3.value.opId !== r1.value.opId && !r3.cacheHit);
  clearMergeQuarantine(repo);
  st.raise = false;
  const r4 = await attach("idA");
  check("(S6) after a clear nothing is served: fresh mint", st.runs === 3 && r4.value.opId !== r1.value.opId && !r4.cacheHit);
  clearMergeQuarantine(repo);
}

{ // S3 folded latch
  const repo = makeRepo(); const { st, attach } = fixture(repo);
  const r1 = await attach("idA");
  const tokenA = st.lastToken;
  enterMergeQuarantine(repo, "(second raiser)", "another unconfirmed kill", "other-op-fold"); // folds into the same entry
  const entry = activeMergeQuarantineFor(repo);
  check("(S3) setup: the entry still carries the FIRST raiser's opId yet holds a second token", entry?.opId === r1.value.opId && entry.tokens.length === 2);
  clearMergeQuarantineByToken(repo, tokenA);
  const after = activeMergeQuarantineFor(repo);
  check("(S3) setup: the first raiser's own token cleared; the entry survives with the other op's token and the OLD opId", !!after && after.opId === r1.value.opId && after.tokens.length === 1);
  st.raise = false;
  const r2 = await attach("idA");
  check("(S3) the first raiser's record is NOT served while the standing latch belongs to another op", st.runs === 2 && r2.value.opId !== r1.value.opId && !r2.cacheHit);
  clearMergeQuarantine(repo);
}

{ // S4 clear, then a different op re-latches
  const repo = makeRepo(); const { st, attach } = fixture(repo);
  const r1 = await attach("idA");
  clearMergeQuarantine(repo);
  enterMergeQuarantine(repo, "(other)", "a different op's latch", "other-op-relatch");
  st.raise = false;
  const r2 = await attach("idA");
  check("(S4) a re-latch by a DIFFERENT op after a clear gets a fresh refusal, not the old record", st.runs === 2 && r2.value.opId !== r1.value.opId && !r2.cacheHit);
  clearMergeQuarantine(repo);
}

{ // S5 an op that only ENCOUNTERED a latch records nothing
  const repo = makeRepo(); const { st, attach } = fixture(repo);
  enterMergeQuarantine(repo, "(pre-existing)", "someone else's latch", "pre-existing-op");
  st.raise = false;
  const r1 = await attach("idA");
  const r2 = await attach("idA");
  check("(S5) an op that merely hit someone else's latch is never replayed", st.runs === 2 && r2.value.opId !== r1.value.opId && !r2.cacheHit);
  clearMergeQuarantine(repo);
}

console.log(failures === 0
  ? "\n✅ ALL PASS — the quarantine-raiser verdict is served only to the same key + identity while the raiser's own latch token stands."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
