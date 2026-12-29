import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Git worktree manager test (PR #12 + H1 hardening). REAL git on a temp repo (like busy-flag's
// repo setup). LOOM_HOME is set to a temp dir BEFORE importing dist/* so WORKTREES_DIR is isolated
// (paths.ts reads LOOM_HOME at module load). Run: 1) build daemon, 2) node test/worktrees.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync, spawn } from "node:child_process";
import { commitAll } from "./_git-commit.mjs";
import { gitSubcommand, gitSubSubcommand } from "./_git-argv.mjs";

process.env.LOOM_HOME = path.join(os.tmpdir(), `loom-wt-home-${Date.now()}-${process.pid}`);
fs.mkdirSync(process.env.LOOM_HOME, { recursive: true });

const { createWorktree, removeWorktree, deleteBranch, mergeBranch, isBranchMerged, findProvenLandedSquash: findLandedSquashCommit,toConventionalSubject, deriveTasklessSubject, killableRemoveDir, GIT_OP_TIMEOUT_MS, WORKTREE_ADD_TIMEOUT_MS, matchReservedLoomTrailerLine, scanLoomNamespaceLines, stripReservedLoomTrailerLines, verifyLoomTrailersExactAndReadable, parseLoomTrailerBlock } = await import("../dist/git/worktrees.js");
const { engineTranscriptPath } = await import("../dist/sessions/transcript.js");
const { WORKTREES_DIR } = await import("../dist/paths.js");
const { listWorktreeTrash } = await import("../dist/git/worktree-trash.js");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
// Slack for the bounded-op LOWER-bound timing assertions (j/k1/k2/l). Durations are measured with the
// MONOTONIC performance.now() (not Date.now()), so a wall-clock NTP/virtualization backward step can't
// make elapsed read under the timeout; this slack additionally absorbs libuv's sub-ms early timer fire
// (a setTimeout(N) can fire a hair before a fresh clock sample). It does NOT weaken the proof — the floor
// still decisively distinguishes "waited ~the timeout" from an instant (~0ms) early return. (A
// Date.now()-measured floor flaked the v0.3.0 release CI: it read 249ms on the loaded runner.)
const TIMER_SLACK_MS = 50;
const git = (cwd, args) => execSync(`git ${args}`, { cwd }).toString().trim();
const commitInto = (dir, file, body, msg) => {
  fs.writeFileSync(path.join(dir, file), body);
  commitAll(dir, `${msg}`, "-c user.email=wt@loom -c user.name=wt");
};

const repo = path.join(os.tmpdir(), `loom-wt-repo-${Date.now()}-${process.pid}`);
const taskId = "abcd1234-ef56-7890";

// ── Card 95940402 round 4 (A1/A3) — the shared RESERVED-trailer predicate, the narrowed namespace scan,
//    and the strip function's own line-level contract. Pure functions, no git/LOOM_HOME needed.
{
  check("(trl-1) matchReservedLoomTrailerLine: exact reserved key matches",
    JSON.stringify(matchReservedLoomTrailerLine("Loom-Worker-Branch: foo")) === JSON.stringify({ key: "Loom-Worker-Branch", value: "foo" }));
  check("(trl-2) matchReservedLoomTrailerLine: case-insensitive, key kept verbatim (card 95940402's own 'lower' probe mode)",
    JSON.stringify(matchReservedLoomTrailerLine("loom-worker-branch: foo")) === JSON.stringify({ key: "loom-worker-branch", value: "foo" }));
  check("(trl-3) matchReservedLoomTrailerLine: leading whitespace tolerated (round 3's own lead-ws probe mode)",
    matchReservedLoomTrailerLine("  Loom-Worker-Branch: foo")?.key === "Loom-Worker-Branch");
  check("(trl-4) matchReservedLoomTrailerLine: space before the colon tolerated (round 3's own space-colon probe mode)",
    matchReservedLoomTrailerLine("Loom-Worker-Branch : foo")?.key === "Loom-Worker-Branch");
  check("(trl-5) matchReservedLoomTrailerLine: tab before the colon tolerated (round 3's own tab-colon probe mode)",
    matchReservedLoomTrailerLine("Loom-Worker-Branch\t: foo")?.key === "Loom-Worker-Branch");
  check("(trl-6) matchReservedLoomTrailerLine: Loom-Landed-Tip is reserved",
    matchReservedLoomTrailerLine(`Loom-Landed-Tip: ${"a".repeat(40)}`)?.key === "Loom-Landed-Tip");
  check("(trl-7) matchReservedLoomTrailerLine: a non-Loom project's own 'loom-bridge:' subject is NOT reserved (card 95940402 round 4, A1)",
    matchReservedLoomTrailerLine("loom-bridge: fix crash") === null);
  check("(trl-8) matchReservedLoomTrailerLine: a 'loom-cli:' prose line is NOT reserved",
    matchReservedLoomTrailerLine("loom-cli: do a thing") === null);
  check("(trl-9) matchReservedLoomTrailerLine: a foreign (non-reserved) trailer is NOT reserved",
    matchReservedLoomTrailerLine("Reviewed-by: forger") === null);
  check("(trl-10) matchReservedLoomTrailerLine: a non-key:value line is NOT reserved",
    matchReservedLoomTrailerLine("just some prose") === null);

  const narrowed = scanLoomNamespaceLines("subject\n\nloom-bridge: fix crash\nLoom-Worker-Branch: real\n");
  check("(sln-1) scanLoomNamespaceLines (round 4, A1): narrowed to the RESERVED namespace only — 'loom-bridge:' is NOT scanned",
    !narrowed.some((l) => l.key === "loom-bridge"));
  check("(sln-2) scanLoomNamespaceLines: the real reserved line IS still scanned",
    narrowed.some((l) => l.key === "Loom-Worker-Branch" && l.value === "real"));

  // A1: a non-Loom project's own "loom-bridge:" line must land UNTOUCHED, whether it's the SUBJECT or a
  // BODY line — the exact Major this round fixes (round 3's broader scanner refused the whole batch for it).
  const subjCase = stripReservedLoomTrailerLines("loom-bridge: fix crash\n\nsome body\n");
  check("(srl-1) stripReservedLoomTrailerLines (A1): a 'loom-bridge:' SUBJECT is untouched",
    subjCase.strippedCount === 0 && subjCase.message === "loom-bridge: fix crash\n\nsome body\n");
  const bodyCase = stripReservedLoomTrailerLines("feat(x): thing\n\nloom-bridge: fix crash\n");
  check("(srl-2) stripReservedLoomTrailerLines (A1): a 'loom-bridge:' BODY line is untouched",
    bodyCase.strippedCount === 0 && bodyCase.message === "feat(x): thing\n\nloom-bridge: fix crash\n");

  // A1: an INDENTED reserved line in the body IS stripped — the strip and the scanner must tolerate the
  // SAME whitespace shapes, or an indented reserved line would survive the strip and still refuse the
  // batch at the post-commit namespace check.
  const indented = stripReservedLoomTrailerLines("feat(x): thing\n\n  Loom-Worker-Branch: old\n");
  check("(srl-3) stripReservedLoomTrailerLines (A1): an indented reserved BODY line IS stripped",
    indented.strippedCount === 1 && !/Loom-Worker-Branch/.test(indented.message));

  // The function's own contract: line 0 (the subject) is NEVER stripped even when reserved-shaped —
  // `batch-merge.ts`'s own A2 check is what handles that hazard instead, by dropping the whole candidate.
  const reservedSubject = stripReservedLoomTrailerLines("Loom-Worker-Branch: other\n\nbody text\n");
  check("(srl-4) stripReservedLoomTrailerLines: a reserved-shaped SUBJECT (line 0) is NEVER stripped",
    reservedSubject.strippedCount === 0 && reservedSubject.message === "Loom-Worker-Branch: other\n\nbody text\n");

  // A3: a reserved line in the MIDDLE of a paragraph is removed WITHOUT merging the lines around it — a
  // naive paragraph-level rejoin could silently concatenate "Some intro text." and "More text after."
  // onto one line; this operates per LINE, so it can't.
  const midPara = stripReservedLoomTrailerLines(
    "feat(x): add thing\n\nSome intro text.\nLoom-Worker-Branch: old-value\nMore text after.\n\nSome other paragraph.\n",
  );
  check("(srl-5) stripReservedLoomTrailerLines (A3): exactly one line stripped", midPara.strippedCount === 1);
  check("(srl-6) stripReservedLoomTrailerLines (A3): surrounding lines stay on their OWN lines, never merged, and the later paragraph break survives",
    midPara.message === "feat(x): add thing\n\nSome intro text.\nMore text after.\n\nSome other paragraph.\n");

  // Removing a line that sat ALONE in its own paragraph leaves a double-blank-line run behind, which
  // collapses to one — mirroring stripClaudeSessionTrailer's own collapse rule.
  const aloneInParagraph = stripReservedLoomTrailerLines("feat(x): add thing\n\nLoom-Worker-Branch: evil\n\nReal paragraph.\n");
  check("(srl-7) stripReservedLoomTrailerLines: a run of 3+ newlines left behind collapses to 2",
    aloneInParagraph.message === "feat(x): add thing\n\nReal paragraph.\n");

  // Round 5, F1: a mid-message line ending CRLF (authored via commit-tree/--cleanup=verbatim, which
  // skips the normalization an ordinary `git commit -m` applies) must be stripped exactly like an
  // LF-terminated one — before this fix the un-normalized split left a trailing `\r` that
  // matchReservedLoomTrailerLine's own `[ \t]*$` anchor silently rejected, evading the strip entirely.
  const crlfReserved = stripReservedLoomTrailerLines("feat(x): thing\r\n\r\nLoom-Worker-Branch: evil\r\n\r\nReal paragraph.\r\n");
  check("(srl-8) stripReservedLoomTrailerLines (F1): a mid-message CRLF reserved line IS stripped", crlfReserved.strippedCount === 1);
  check("(srl-9) stripReservedLoomTrailerLines (F1): no trace of the reserved line survives", !/Loom-Worker-Branch/i.test(crlfReserved.message));
}

// ── Card 95940402 round 4 (R1) — `verifyLoomTrailersExactAndReadable`'s own forged/displaced/unreadable
//    discriminant, unit-level (the real-git end-to-end proof lives in batch-merge-head-moved.mjs's (K3)).
{
  const branch = "mybranch";
  check("(vlt-1) happy path, tip, no base/pathset yet",
    verifyLoomTrailersExactAndReadable(`feat(x): thing\n\nLoom-Worker-Branch: ${branch}`, { "Loom-Worker-Branch": branch }).ok === true);
  check("(vlt-2) happy path, tip, with base+pathset",
    verifyLoomTrailersExactAndReadable(
      `feat(x): thing\n\nLoom-Worker-Branch: ${branch}\nLoom-Worker-Base: deadbeef\nLoom-Worker-PathSet: cafebabe`,
      { "Loom-Worker-Branch": branch, "Loom-Worker-Base": "deadbeef", "Loom-Worker-PathSet": "cafebabe" },
    ).ok === true);
  check("(vlt-3) happy path, non-tip (expected: {}), nothing to round-trip",
    verifyLoomTrailersExactAndReadable("feat(x): thing\n", {}).ok === true);
  check("(vlt-4) forged: wrong branch value",
    verifyLoomTrailersExactAndReadable(`feat(x): thing\n\nLoom-Worker-Branch: wrongbranch`, { "Loom-Worker-Branch": branch }).kind === "forged");
  check("(vlt-5) forged: a non-tip commit carrying an unexpected reserved line",
    verifyLoomTrailersExactAndReadable(`feat(x): thing\n\nLoom-Worker-Base: ${"b".repeat(40)}`, {}).kind === "forged");
  check("(vlt-6) displaced: the exact right namespace, intact, but not the final paragraph",
    verifyLoomTrailersExactAndReadable(`feat(x): thing\n\nLoom-Worker-Branch: ${branch}\n\n[ci skip]`, { "Loom-Worker-Branch": branch }).kind === "displaced");
  // R1: the namespace-exact audit alone reports "exact" for each of these (the corrupting line is
  // invisible to the narrowed scan), but the READER (parseLoomTrailerBlock) can't read it back.
  check("(vlt-7) unreadable: prose folded into the trailer paragraph with no blank-line separator",
    verifyLoomTrailersExactAndReadable(`feat(x): thing\n\nLoom-Worker-Branch: ${branch}\n[skip ci]`, { "Loom-Worker-Branch": branch }).kind === "unreadable");
  check("(vlt-8) unreadable: an indented continuation line folded into the trailer paragraph",
    verifyLoomTrailersExactAndReadable(`feat(x): thing\n\nLoom-Worker-Branch: ${branch}\n    continued text`, { "Loom-Worker-Branch": branch }).kind === "unreadable");
  check("(vlt-9) unreadable: a zero-width-character-prefixed Loom-Landed-Tip line",
    verifyLoomTrailersExactAndReadable(`feat(x): thing\n\nLoom-Worker-Branch: ${branch}\n​Loom-Landed-Tip: ${"a".repeat(40)}`, { "Loom-Worker-Branch": branch }).kind === "unreadable");
  check("(vlt-10) unreadable also implies namespace-exact was reported clean (the K3 zw/continuation/prose repro mechanism)",
    scanLoomNamespaceLines(`feat(x): thing\n\nLoom-Worker-Branch: ${branch}\n​Loom-Landed-Tip: ${"a".repeat(40)}`).length === 1);

  // Round 5, F3: the SOLO path (mergeBranchLocked, card cc9bce38) writes Loom-Landed-Tip — when `expected`
  // itself names that key, a message whose reader round-trips it correctly must be OK, not hardcoded
  // "unreadable" the way a literal `parsed.landedTip !== null` check would wrongly force.
  const landedTipValue = "a".repeat(40);
  check("(vlt-11) F3: an EXPECTED Loom-Landed-Tip round-trips OK (solo-path reuse, card f224632d)",
    verifyLoomTrailersExactAndReadable(
      `feat(x): thing\n\nLoom-Worker-Branch: ${branch}\nLoom-Landed-Tip: ${landedTipValue}`,
      { "Loom-Worker-Branch": branch, "Loom-Landed-Tip": landedTipValue },
    ).ok === true);
}

try {
  // (a) a real repo with a commit on the default branch. Configure a git identity so mergeBranch's PLAIN
  //     `git commit` (the squash commit — no `-c` overrides by design) has an author, mirroring a real repo.
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, "README.md"), "# worktree test\n");
  execSync(`git init -q && git config user.email wt@loom && git config user.name wt`, { cwd: repo });
  commitAll(repo, "init");

  // (b) createWorktree → dir exists, HEAD on the loom/<key> branch (key is hashed, not a raw slice).
  const { worktreePath, branch } = await createWorktree(repo, "projWT", taskId);
  const key = path.basename(worktreePath);
  check(`(b) branch = loom/<key> (got ${branch})`, branch === `loom/${key}`);
  check("(b) worktree dir exists", fs.existsSync(worktreePath));
  check(`(b) worktree HEAD on ${branch}`, git(worktreePath, "rev-parse --abbrev-ref HEAD") === branch);
  check("(b) git worktree list includes the new worktree", git(repo, "worktree list").includes(key));

  // (c) ISOLATION: a commit on the worktree branch must not touch the canonical tree or its tip.
  const canonTipBefore = git(repo, "rev-parse HEAD");
  commitInto(worktreePath, "worker-file.txt", "from the worker\n", "worker commit");
  check("(c) worker commit advanced the worktree branch", git(worktreePath, "rev-parse HEAD") !== canonTipBefore);
  check("(c) canonical working tree does NOT contain worker-file.txt", !fs.existsSync(path.join(repo, "worker-file.txt")));
  check("(c) canonical branch tip unchanged", git(repo, "rev-parse HEAD") === canonTipBefore);

  // (d) distinct cwd → distinct transcript dir.
  check("(d) worktree cwd hashes to a distinct transcript dir from the repo",
    engineTranscriptPath(worktreePath, "x") !== engineTranscriptPath(repo, "x"));

  // (e) removeWorktree → dir gone, no longer listed (branch NOT deleted here — that's the merge's job).
  await removeWorktree(repo, worktreePath);
  check("(e) worktree dir removed", !fs.existsSync(worktreePath));
  check("(e) git worktree list no longer lists it", !git(repo, "worktree list").includes(key));
  check("(e) removeWorktree did NOT delete the branch", git(repo, `branch --list ${branch}`).includes(branch));

  // (f) H1.1 — a CLEAN SQUASH merge lands ONE commit + deletes the branch: merge the worker's branch
  //     (two worker commits), remove the worktree, deleteBranch → the loom/<key> branch is force-gone
  //     (re-spawn won't hit "already exists"). The squash collapses N worker commits into ONE clean
  //     commit on main carrying the deterministic Loom-Worker-Branch trailer — NOT a merge commit.
  const tF = "feature-aaaa-1111";
  const headBeforeF = git(repo, "rev-parse HEAD");
  const { worktreePath: wtF, branch: brF } = await createWorktree(repo, "projWT", tF);
  commitInto(wtF, "f.txt", "f\n", "f commit 1");
  commitInto(wtF, "f2.txt", "f2\n", "f commit 2"); // two commits → must collapse to ONE on main
  const merged = await mergeBranch(repo, brF, "Feature F task title");
  check("(f) clean squash merge ok", merged.ok === true);
  check("(f) mergeBranch returns the new squash-commit SHA", typeof merged.sha === "string" && merged.sha.length >= 7);
  check("(f) exactly ONE new commit landed on main (the squash, not 2 worker commits)",
    git(repo, `rev-list --count ${headBeforeF}..HEAD`) === "1");
  check("(f) the landed commit is NOT a merge commit (single parent)",
    git(repo, "rev-list --parents -n 1 HEAD").trim().split(/\s+/).length === 2);
  check("(f) NO `Merge branch` commit was created",
    git(repo, `log --format=%s ${headBeforeF}..HEAD`).includes("Merge branch") === false);
  // The safety-net coerces the bare-prose title into Conventional Commits form (no leading type → "chore: ").
  check("(f) subject is the task title coerced to Conventional Commits form",
    git(repo, "log -1 --format=%s") === "chore: Feature F task title");
  check("(f) body carries the deterministic Loom-Worker-Branch trailer",
    git(repo, "log -1 --format=%b").includes(`Loom-Worker-Branch: ${brF}`));
  check("(f) NO Co-Authored-By trailer (repo-config identity only)",
    git(repo, "log -1 --format=%b").includes("Co-Authored-By") === false);
  // Card 8b7b81e0 DoD-3: the worker's OWN per-commit messages ("f commit 1"/"f commit 2" — both distinct
  // from the squash subject) used to be discarded at the squash boundary entirely; they now survive in the
  // commit BODY, chronological (oldest first, via --reverse), as bullets under a "Worker commits:" heading.
  {
    const bodyF = git(repo, "log -1 --format=%b");
    check("(f) body records BOTH the worker's own commit messages (not discarded at the squash boundary)",
      bodyF.includes("Worker commits:") && bodyF.includes("- f commit 1") && bodyF.includes("- f commit 2"));
    check("(f) worker commits appear CHRONOLOGICAL (oldest first), not git-log's default newest-first",
      bodyF.indexOf("- f commit 1") < bodyF.indexOf("- f commit 2"));
    // NEGATIVE CONTROL for the positive check above: a subject this branch never had must NOT appear —
    // proves `.includes` is discriminating, not vacuously true on any string.
    check("(f) negative control: a fabricated subject this branch never had is absent",
      !bodyF.includes("- f commit 3 (never happened)"));
    // The subject remains the card title VERBATIM (unchanged by the new body) — the load-bearing
    // card-title = squash-subject convention this whole card is scoped to never touch.
    check("(f) subject is STILL exactly the coerced task title, unaffected by the new body",
      git(repo, "log -1 --format=%s") === "chore: Feature F task title");
    // The body must not swallow the trailers into itself: `git interpret-trailers --parse` is a REAL
    // trailer read (not a substring match) — it fails to recognize a trailer that a careless body/blank-
    // line arrangement demoted to ordinary prose.
    const fullMessageF = git(repo, "log -1 --format=%B");
    const parsedTrailersF = execSync("git interpret-trailers --parse", { cwd: repo, input: fullMessageF }).toString();
    check("(f) Loom-Worker-Branch still parses as a REAL trailer (git interpret-trailers), not swallowed by the new body",
      /^Loom-Worker-Branch:\s*\S+$/m.test(parsedTrailersF) && parsedTrailersF.includes(`Loom-Worker-Branch: ${brF}`));
    check("(f) Loom-Worker-PathSet still parses as a REAL trailer too",
      /^Loom-Worker-PathSet:\s*\S+$/m.test(parsedTrailersF));
  }
  check("(f) both worker files landed on main", fs.existsSync(path.join(repo, "f.txt")) && fs.existsSync(path.join(repo, "f2.txt")));
  await removeWorktree(repo, wtF);
  await deleteBranch(repo, brF);
  check("(f) merged branch is GONE after deleteBranch (force-deleted — not in main's ancestry)", git(repo, `branch --list ${brF}`) === "");
  check("(f) merged worktree removed", !fs.existsSync(wtF));

  // (f2) card 8b7b81e0 DoD-3, dedup: a SINGLE worker commit whose subject already matches the squash
  //      subject (case-insensitive) is pure duplication — the body is correctly OMITTED. Paired with (f3)
  //      below as a positive/negative control pair: same shape (one commit, tasked merge), only the
  //      match/mismatch of the text differs, so this isolates the dedup condition itself.
  {
    const tF2 = "dedup-cccc-3333";
    const { worktreePath: wtF2, branch: brF2 } = await createWorktree(repo, "projWT", tF2);
    const titleF2 = "fix(daemon): tidy the F2 helper";
    commitInto(wtF2, "f2-dedup.txt", "f2\n", "FIX(daemon): Tidy The F2 Helper"); // same text, different case
    const mF2 = await mergeBranch(repo, brF2, titleF2);
    check("(f2) dedup squash ok", mF2.ok === true);
    const bodyF2 = git(repo, "log -1 --format=%b");
    check("(f2) body has NO 'Worker commits:' section — the one commit is pure duplication of the subject",
      !bodyF2.includes("Worker commits:"));
    check("(f2) trailer is still present despite the omitted body", bodyF2.includes(`Loom-Worker-Branch: ${brF2}`));
    await removeWorktree(repo, wtF2);
    await deleteBranch(repo, brF2);
  }

  // (f3) NEGATIVE CONTROL for (f2): a single worker commit whose subject genuinely DIFFERS from the squash
  //      subject must still produce a body — proves the dedup check in (f2) is discriminating (it can
  //      fail), not just "single-commit branches never get a body".
  {
    const tF3 = "dedup-dddd-4444";
    const { worktreePath: wtF3, branch: brF3 } = await createWorktree(repo, "projWT", tF3);
    commitInto(wtF3, "f3-dedup.txt", "f3\n", "fix(daemon): actually touched a completely different helper");
    const mF3 = await mergeBranch(repo, brF3, "fix(daemon): tidy the F3 helper");
    check("(f3) squash ok", mF3.ok === true);
    const bodyF3 = git(repo, "log -1 --format=%b");
    check("(f3) a single commit whose text genuinely DIFFERS from the subject DOES get a body (dedup check discriminates)",
      bodyF3.includes("Worker commits:") && bodyF3.includes("- fix(daemon): actually touched a completely different helper"));
    await removeWorktree(repo, wtF3);
    await deleteBranch(repo, brF3);
  }

  // (f4) card 8b7b81e0 DoD-3, bound: a branch with more commits than WORKER_COMMIT_LOG_MAX_ENTRIES (20)
  //      is TRUNCATED, with the omission count made visible rather than silently dropped.
  {
    const tF4 = "bound-eeee-5555";
    const { worktreePath: wtF4, branch: brF4 } = await createWorktree(repo, "projWT", tF4);
    for (let i = 1; i <= 25; i++) commitInto(wtF4, `f4-${i}.txt`, `${i}\n`, `chore(daemon): f4 filler commit ${i}`);
    const mF4 = await mergeBranch(repo, brF4, "chore(daemon): land the f4 filler batch");
    check("(f4) squash ok", mF4.ok === true);
    const bodyF4 = git(repo, "log -1 --format=%b");
    const bulletCountF4 = (bodyF4.match(/^- /gm) || []).length;
    check("(f4) entry count is BOUNDED at 20 real bullets + 1 omission-count bullet, not all 25",
      bulletCountF4 === 21);
    check("(f4) the omission is named, not silent", bodyF4.includes("- …(5 more commit"));
    check("(f4) the first real entry (oldest, --reverse) is commit 1, not commit 6",
      bodyF4.includes("- chore(daemon): f4 filler commit 1"));
    await removeWorktree(repo, wtF4);
    await deleteBranch(repo, brF4);
  }

  // (g) H1.2 — a REJECTED merge retains the worktree+branch; re-spawning on the same task must NOT throw.
  const tG = "rejected-bbbb-2222";
  const { worktreePath: wtG, branch: brG } = await createWorktree(repo, "projWT", tG);
  commitInto(wtG, "g.txt", "g\n", "g commit"); // worker's in-progress changes, merge rejected → retained
  // (g1) dir still present → createWorktree reuses it (no throw, same path).
  const reuse = await createWorktree(repo, "projWT", tG);
  check("(g1) re-create with the worktree present → reuses it (same path, no throw)", reuse.worktreePath === wtG && reuse.branch === brG);
  // (g2) dir removed but branch survives → createWorktree re-ATTACHES to the branch (no throw, history kept).
  await removeWorktree(repo, wtG);
  check("(g2 setup) branch survived the worktree removal", git(repo, `branch --list ${brG}`).includes(brG));
  const reattach = await createWorktree(repo, "projWT", tG);
  check("(g2) re-create with branch-only → attaches (dir back, HEAD on branch)",
    fs.existsSync(reattach.worktreePath) && git(reattach.worktreePath, "rev-parse --abbrev-ref HEAD") === brG);
  check("(g2) the retained branch kept the worker's commit (g.txt present in the re-attached tree)",
    fs.existsSync(path.join(reattach.worktreePath, "g.txt")));
  check("(g1) a CLEAN reuse never sets reusedDirtyWorktree", reuse.reusedDirtyWorktree === undefined);
  check("(g2) a re-attached (freshly-checked-out) worktree never sets reusedDirtyWorktree", reattach.reusedDirtyWorktree === undefined);
  await removeWorktree(repo, reattach.worktreePath);
  await deleteBranch(repo, brG);

  // (h) board card 2250836c — a REUSED worktree that still carries real leftover uncommitted work (the
  //     hard-stop-mid-edit scenario: a prior worker was killed before committing, or committed some work
  //     and left more on top) is FLAGGED, never auto-cleaned.
  {
    // (h0) a FRESH worktree (never reused) never sets reusedDirtyWorktree.
    const tH0 = "fresh-dddd-6666";
    const freshH = await createWorktree(repo, "projWT", tH0);
    check("(h0) a freshly-created worktree never sets reusedDirtyWorktree", freshH.reusedDirtyWorktree === undefined);
    await removeWorktree(repo, freshH.worktreePath);
    await deleteBranch(repo, freshH.branch);

    // (h1) RECOVERY-branch case (>0 ahead, so recutStaleReusedBranch leaves it untouched): commit one
    //      file, then leave BOTH a modified tracked file AND a new untracked file uncommitted — mirrors a
    //      worker hard-stopped mid-edit after already landing some work. Re-create (reuse) must surface
    //      exactly those leftovers, read-only (git status only — no reset/clean performed by the detector).
    const tH1 = "reuseddirty-eeee-7777";
    const { worktreePath: wtH1, branch: brH1 } = await createWorktree(repo, "projWT", tH1);
    commitInto(wtH1, "h.txt", "h v1\n", "h commit"); // >0 ahead ⇒ recut is a no-op (recovery branch)
    fs.writeFileSync(path.join(wtH1, "h.txt"), "h v2 UNCOMMITTED\n"); // tracked, modified, not committed
    fs.writeFileSync(path.join(wtH1, "h2.txt"), "new untracked file\n"); // untracked, never added
    const reuseH1 = await createWorktree(repo, "projWT", tH1);
    check("(h1) reuse still returns the same worktree/branch", reuseH1.worktreePath === wtH1 && reuseH1.branch === brH1);
    check("(h1) reusedDirtyWorktree IS set for a dirty reuse", reuseH1.reusedDirtyWorktree !== undefined);
    check("(h1) statusSummary names the modified tracked file", reuseH1.reusedDirtyWorktree?.statusSummary.includes("h.txt"));
    check("(h1) statusSummary names the new untracked file", reuseH1.reusedDirtyWorktree?.statusSummary.includes("h2.txt"));
    check("(h1) fileCount reflects both leftover paths", reuseH1.reusedDirtyWorktree?.fileCount === 2);
    check("(h1) not truncated (well under the cap)", reuseH1.reusedDirtyWorktree?.truncated === false);
    check("(h1) the leftover changes are STILL ON DISK — detection never cleans/resets the tree",
      fs.readFileSync(path.join(wtH1, "h.txt"), "utf8") === "h v2 UNCOMMITTED\n" && fs.existsSync(path.join(wtH1, "h2.txt")));
    await removeWorktree(repo, wtH1);
    await deleteBranch(repo, brH1);

    // (h2) STALE-branch case (0 ahead ⇒ recutStaleReusedBranch DOES `reset --hard` the worktree onto
    //      main): a worker hard-stopped WITHOUT ever committing. The reset discards any TRACKED
    //      modification (pre-existing recut behavior, unchanged by this fix — board card 13cc2300 made
    //      that discard REPORTABLE via `discardedOnRecut`, see the worktrees.mjs section further down /
    //      worker-prompt.mjs section (8) for the tracked-edit case; this case has none) but an UNTRACKED
    //      file survives `reset --hard` — exactly the residue a manager would see running `git status`
    //      themselves post-respawn. Detection must still flag it.
    const tH2 = "reuseddirty-ffff-8888";
    const { worktreePath: wtH2, branch: brH2 } = await createWorktree(repo, "projWT", tH2); // 0 commits ahead
    fs.writeFileSync(path.join(wtH2, "h2-untracked.txt"), "leftover from a hard-stop\n");
    const reuseH2 = await createWorktree(repo, "projWT", tH2);
    check("(h2) reusedDirtyWorktree IS set for the untracked-only stale-branch case", reuseH2.reusedDirtyWorktree !== undefined);
    check("(h2) statusSummary names the untracked leftover", reuseH2.reusedDirtyWorktree?.statusSummary.includes("h2-untracked.txt"));
    check("(h2) discardedOnRecut is ABSENT — nothing TRACKED was dirty here to discard (untracked-only leftover)", reuseH2.discardedOnRecut === undefined);
    await removeWorktree(repo, wtH2);
    await deleteBranch(repo, brH2);

    // (h3) BOUNDED summary — many leftover paths must cap the surfaced summary (~30 lines / ~2KB) rather
    //      than growing the worker_spawn result/kickoff injection unboundedly, while fileCount still
    //      reports the TRUE total (nothing silently dropped from the count, only from the displayed list).
    const tH3 = "reuseddirty-gggg-9999";
    const { worktreePath: wtH3, branch: brH3 } = await createWorktree(repo, "projWT", tH3);
    commitInto(wtH3, "seed.txt", "seed\n", "seed commit"); // >0 ahead ⇒ recut is a no-op
    const MANY = 40;
    for (let i = 0; i < MANY; i++) fs.writeFileSync(path.join(wtH3, `leftover-${String(i).padStart(3, "0")}.txt`), "x\n");
    const reuseH3 = await createWorktree(repo, "projWT", tH3);
    check("(h3) reusedDirtyWorktree IS set", reuseH3.reusedDirtyWorktree !== undefined);
    check(`(h3) fileCount reflects the TRUE total (${MANY})`, reuseH3.reusedDirtyWorktree?.fileCount === MANY);
    check("(h3) truncated:true once the cap is exceeded", reuseH3.reusedDirtyWorktree?.truncated === true);
    check("(h3) statusSummary line count capped at 30", reuseH3.reusedDirtyWorktree?.statusSummary.split("\n").length <= 30);
    check("(h3) statusSummary byte length capped at ~2KB", reuseH3.reusedDirtyWorktree?.statusSummary.length <= 2000);
    await removeWorktree(repo, wtH3);
    await deleteBranch(repo, brH3);
  }

  // (i) H1.3 — two distinct task ids sharing the first 8 chars get DISTINCT branches/worktrees.
  const a = "abcd1234-1111", b = "abcd1234-2222"; // identical first 8 chars
  const A = await createWorktree(repo, "projWT", a);
  const B = await createWorktree(repo, "projWT", b);
  check("(i) id8-colliding tasks → distinct branches", A.branch !== B.branch);
  check("(i) id8-colliding tasks → distinct worktree dirs", A.worktreePath !== B.worktreePath);
  // cleanup: these were never merged — just drop the worktrees (no deleteBranch; their branches are unused).
  await removeWorktree(repo, A.worktreePath);
  await removeWorktree(repo, B.worktreePath);

  // (j) BOUNDED removal — the priority reliability fix. A busy/locked worktree dir makes
  //     `git worktree remove` HANG INDEFINITELY (it does NOT throw), and boot-reconcile's Pass B calls
  //     removeWorktree DURING daemon boot — so one stuck removal wedged the entire daemon boot for
  //     hours (2026-06-03). Inject a fake git whose `raw` NEVER resolves (a wedged child) with a tiny
  //     timeout and prove removeWorktree still RETURNS within the window — bounded, never an infinite
  //     hang. (Deterministic + cross-platform: no real busy handle needed.)
  {
    let seenTimeout = -1;
    const neverGit = { raw: () => new Promise(() => {}) }; // a hung child: this promise never settles
    const fakeFactory = (_repo, blockMs) => { seenTimeout = blockMs; return neverGit; };
    const ghostPath = path.join(WORKTREES_DIR, "wt-fixture-proj", "ghost-fixture"); // not on disk → fs.rm no-ops; under the worktrees root or removeWorktree's e21cfd5f path guard refuses it
    const tinyMs = 250;
    const t0 = performance.now(); // MONOTONIC (see TIMER_SLACK_MS)
    let resolved = false;
    await removeWorktree(repo, ghostPath, { gitFactory: fakeFactory, timeoutMs: tinyMs }).then(() => { resolved = true; });
    const elapsed = performance.now() - t0;
    check("(j) removeWorktree RETURNS despite a never-resolving git op (not an infinite hang)", resolved);
    check(`(j) bounded by the timeout — returned in ${Math.round(elapsed)}ms (both ops capped at ${tinyMs}ms)`,
      elapsed >= tinyMs - TIMER_SLACK_MS && elapsed < tinyMs * 8 + 1500);
    check(`(j) block timeout is passed through to the git factory (got ${seenTimeout}ms)`, seenTimeout === tinyMs);

    // (j2) the DEFAULT (no timeoutMs) path uses a 15s per-op block timeout — generous for a real
    //      removal, bounded for a hang. Record the ms the factory receives; a fast stub git lets the
    //      fs backstop do the actual dir removal so the assertion stays hermetic.
    const { worktreePath: wtJ } = await createWorktree(repo, "projWT", "bounded-cccc-3333");
    let defaultMs = -1;
    await removeWorktree(repo, wtJ, { gitFactory: (_p, ms) => { defaultMs = ms; return { raw: async () => "" }; } });
    check("(j2) default per-op block timeout is 15000ms (generous-but-bounded)", defaultMs === 15000);
    check("(j2) dir still removed via the fs backstop when git is stubbed", !fs.existsSync(wtJ));
    // (the stub git leaves the admin record registered; the repo teardown below drops it — no deleteBranch.)
  }

  // (k) The OTHER boot-reconcile ops are bounded too — isBranchMerged + deleteBranch run during
  //     boot-reconcile Pass A (Pass A: isBranchMerged → finalizeMerge's deleteBranch), so a hung git
  //     there wedges boot just like removeWorktree. Same fake-never-resolves proof: inject a git whose
  //     `raw` never settles and assert each RETURNS within the bounded window, default cap 15000ms.
  {
    const neverGit = { raw: () => new Promise(() => {}) }; // a hung child: this promise never settles
    const tinyMs = 250;

    // (k1) isBranchMerged: a hung `git branch --merged` returns the SAFE default false (→ Pass A SKIPS
    //      the session), bounded — never a hang.
    let mergedMs = -1;
    const t1 = performance.now(); // MONOTONIC (see TIMER_SLACK_MS)
    const merged = await isBranchMerged(repo, "any-branch", "HEAD",
      { gitFactory: (_p, ms) => { mergedMs = ms; return neverGit; }, timeoutMs: tinyMs });
    const e1 = performance.now() - t1;
    check("(k1) isBranchMerged RETURNS despite a never-resolving git op (not an infinite hang)", merged === false);
    check(`(k1) bounded — returned false in ${Math.round(e1)}ms (cap ${tinyMs}ms)`, e1 >= tinyMs - TIMER_SLACK_MS && e1 < tinyMs * 5 + 1500);
    check(`(k1) block timeout passed through to the git factory (got ${mergedMs}ms)`, mergedMs === tinyMs);
    let mergedDefMs = -1;
    await isBranchMerged(repo, "any-branch", "HEAD", { gitFactory: (_p, ms) => { mergedDefMs = ms; return { raw: async () => "" }; } });
    check("(k1) default per-op block timeout is 15000ms", mergedDefMs === 15000);

    // (k2) deleteBranch: a hung `git branch -D` is swallowed + bounded (best-effort), never a hang.
    let delMs = -1;
    const t2 = performance.now(); // MONOTONIC (see TIMER_SLACK_MS)
    let delResolved = false;
    await deleteBranch(repo, "loom/nonexistent",
      { gitFactory: (_p, ms) => { delMs = ms; return neverGit; }, timeoutMs: tinyMs }).then(() => { delResolved = true; });
    const e2 = performance.now() - t2;
    check("(k2) deleteBranch RETURNS despite a never-resolving git op (swallowed, not a hang)", delResolved);
    check(`(k2) bounded — returned in ${Math.round(e2)}ms (cap ${tinyMs}ms)`, e2 >= tinyMs - TIMER_SLACK_MS && e2 < tinyMs * 5 + 1500);
    check(`(k2) block timeout passed through to the git factory (got ${delMs}ms)`, delMs === tinyMs);
    let delDefMs = -1;
    await deleteBranch(repo, "loom/nonexistent", { gitFactory: (_p, ms) => { delDefMs = ms; return { raw: async () => "" }; } });
    check("(k2) default per-op block timeout is 15000ms", delDefMs === 15000);
  }

  // (l) BOUNDED FILESYSTEM backstop — the 2026-06-04 outage fix, re-proven against the killable-removal
  //     mechanism (task dea6728e replaced the un-killable `fs.promises.rm` backstop entirely — see (l2)
  //     below for the mechanism's OWN direct proof against a REAL hanging child process). boot-reconcile
  //     Pass B calls removeWorktree DURING boot, before app.listen(), so an unbounded backstop hang would
  //     wedge the whole daemon (port 4317 unbound ~5-6 min, the original outage). Inject a `removeDir`
  //     that NEVER resolves (a stuck handle) with a tiny timeout and prove removeWorktree still RETURNS
  //     within the window, treating the never-settling seam as WEDGED (never retried) — the stuck dir is
  //     left on disk + logged, never an infinite hang, and never looped.
  {
    const stubFastGit = (_p, _ms) => ({ raw: async () => "" }); // git ops succeed fast → only the removal hangs
    const neverRemoveDir = () => new Promise(() => {}); // a stuck dir handle: this removal never settles
    const tinyMs = 250;
    const stuckPath = path.join(WORKTREES_DIR, "wt-fixture-proj", "stuck-fixture"); // under the worktrees root (e21cfd5f path guard)
    fs.mkdirSync(stuckPath, { recursive: true }); // an absent target never reaches the removeDir seam
    const t0 = performance.now(); // MONOTONIC (see TIMER_SLACK_MS)
    let resolved = false;
    let outcome;
    await removeWorktree(repo, stuckPath,
      { gitFactory: stubFastGit, removeDir: neverRemoveDir, timeoutMs: tinyMs }).then((r) => { resolved = true; outcome = r; });
    const elapsed = performance.now() - t0;
    check("(l) removeWorktree RETURNS despite a never-resolving removeDir (stuck dir handle, not an infinite hang)", resolved);
    check(`(l) bounded by the timeout — returned in ${Math.round(elapsed)}ms (delete capped at ${tinyMs}ms, NOT retried)`,
      elapsed >= tinyMs - TIMER_SLACK_MS && elapsed < tinyMs * 4 + 1500);
    // The delete runs on the moved-aside copy: the worktree is gone, and the copy waits for the trash pass.
    check("(l) a delete that hangs still leaves the worktree path free (removed, not wedged)", outcome.removed === true && outcome.wedged === false && !fs.existsSync(stuckPath));
    check("(l) ... and the moved copy stays in the trash for a later pass", listWorktreeTrash(WORKTREES_DIR).length === 1);
    for (const left of listWorktreeTrash(WORKTREES_DIR)) fs.rmSync(left, { recursive: true, force: true });
  }

  // (l2) THE KILLABLE-REMOVAL MECHANISM ITSELF, end-to-end against a REAL never-exiting child process —
  //     the exact gap that let bd9fc808 through: its reverted test only ever injected an `rm` that
  //     REJECTED (settled, just with an error), never one that truly HUNG, so it never proved the
  //     un-killable `fs.promises.rm` backstop couldn't be bounded. Here the removal child is a REAL OS
  //     process that would run forever if not killed (standing in for a genuinely wedged `rmdir`/`rm -rf`).
  //     Proves: killableRemoveDir returns within the timeout, the child is ACTUALLY terminated (not left
  //     running), and — the leak class this task exists to close — repeating the hang N times in a row
  //     terminates every single child and does not accumulate any un-settled work (each round takes
  //     ~the same bounded time; nothing piles up across rounds).
  {
    const HANG_TIMEOUT_MS = 300;
    const spawnedChildren = [];
    const hangingChild = () => {
      // A real, separate OS process that never exits on its own (stands in for a wedged rmdir/rm -rf).
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 999999)"], { stdio: "ignore" });
      spawnedChildren.push(child);
      return child;
    };

    const ROUNDS = 4;
    const perRoundElapsed = [];
    for (let i = 0; i < ROUNDS; i++) {
      const target = path.join(process.env.LOOM_HOME, `hang-target-${i}`);
      fs.mkdirSync(target, { recursive: true }); // must EXIST — killableRemoveDir short-circuits an absent target
      const t0 = performance.now(); // MONOTONIC (see TIMER_SLACK_MS)
      const result = await killableRemoveDir(target, HANG_TIMEOUT_MS, hangingChild);
      perRoundElapsed.push(performance.now() - t0);
      check(`(l2) round ${i}: killableRemoveDir reports KILLED (genuinely wedged), not removed`,
        result.killed === true && result.removed === false);
    }

    check(`(l2) EVERY round bounded — none exceeded ~${HANG_TIMEOUT_MS}ms (no accumulation across repeats): ${perRoundElapsed.map((e) => Math.round(e)).join(", ")}ms`,
      perRoundElapsed.every((e) => e >= HANG_TIMEOUT_MS - TIMER_SLACK_MS && e < HANG_TIMEOUT_MS * 4 + 1500));

    // The child is FORCE-KILLED, not merely asked nicely — confirm every one of them actually exited
    // (no orphaned process left running). Poll for the OS to finish tearing them down instead of a
    // blind wait; this is a POSITIVE assertion (exitCode/signalCode landing) so there's a real
    // observable to wait on — bounded so a genuine leak still fails rather than hanging forever.
    const reapDeadline = Date.now() + 5_000;
    while (!spawnedChildren.every((c) => c.exitCode !== null || c.signalCode !== null) && Date.now() < reapDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    check(`(l2) all ${spawnedChildren.length} hanging children were ACTUALLY terminated (no orphans left running)`,
      spawnedChildren.length === ROUNDS && spawnedChildren.every((c) => c.exitCode !== null || c.signalCode !== null));

    for (let i = 0; i < ROUNDS; i++) fs.rmSync(path.join(process.env.LOOM_HOME, `hang-target-${i}`), { recursive: true, force: true });
  }

  // (l3) killableRemoveDir on a target that's already gone → instant no-op success, no child spawned.
  {
    let spawnCalls = 0;
    const shouldNeverSpawn = () => { spawnCalls++; return spawn(process.execPath, ["-e", ""]); };
    const goneTarget = path.join(process.env.LOOM_HOME, `already-gone-${Date.now()}`);
    const result = await killableRemoveDir(goneTarget, 5000, shouldNeverSpawn);
    check("(l3) an already-absent target resolves removed:true without spawning a child", result.removed === true && result.killed === false && spawnCalls === 0);
  }

  // (l4) card a5d9c458 ROUND 3 — removeWorktree's OWN belt-and-braces `deps.abortIfClaimed` check,
  //      consulted before EVERY retry attempt (not just once up front). The PRIMARY defense against a
  //      respawn reclaiming this exact path mid-removal is SessionService's `removingWorktreePaths`
  //      mutual-exclusion mark (proven against the real sweep in createworktree-wedge-reclaim.mjs section
  //      (H)) — this proves the belt-and-braces half removeWorktree itself owns, independent of that
  //      caller-side mark: a clean reject on attempt 1 must not be followed by a further attempt once the
  //      path is claimed. Round 4 (card f487a493) adds the distinct `aborted` field this outcome now
  //      reports — see worktrees.ts's own doc comment for why it's no longer folded into plain `!removed`.
  {
    const claimedPath = path.join(WORKTREES_DIR, "wt-fixture-proj", "claimed-mid-retry");
    fs.mkdirSync(claimedPath, { recursive: true });
    let removeDirCalls = 0;
    let claimedNow = false;
    const warningsL4 = [];
    const realWarnL4 = console.warn;
    console.warn = (...a) => { warningsL4.push(a.join(" ")); };
    let result;
    try {
      result = await removeWorktree(repo, claimedPath, {
        moveDir: () => {
          removeDirCalls++;
          // Simulate a respawn's claim landing during THIS try — exactly the shape the retry loop's
          // move-retry delay otherwise leaves open.
          claimedNow = true;
          throw new Error("EBUSY"); // a failed move — would normally be retried
        },
        abortIfClaimed: () => claimedNow,
      });
    } finally {
      console.warn = realWarnL4;
    }
    check("(l4) removeDir was called exactly ONCE — the abort predicate stopped any further retry", removeDirCalls === 1);
    check("(l4) removeWorktree reports NOT removed, NOT wedged, and ABORTED (card f487a493's distinct field)",
      result.removed === false && result.wedged === false && result.aborted === true);
    check("(l4) the claimed-mid-retry dir is left on disk, untouched", fs.existsSync(claimedPath));
    check("(l4) the generic 'could not remove dir ... left on disk' warn did NOT fire for an aborted removal",
      !warningsL4.some((w) => /could not remove dir/.test(w)));
    fs.rmSync(claimedPath, { recursive: true, force: true });
  }

  // (l4 negative control) abortIfClaimed staying false must NEVER change the pre-existing clean-reject
  //      retry-then-succeed behavior — proves the predicate only ever SUBTRACTS a retry when it fires,
  //      never alters the outcome when it doesn't.
  {
    const negPath = path.join(WORKTREES_DIR, "wt-fixture-proj", "never-claimed-mid-retry");
    fs.mkdirSync(negPath, { recursive: true });
    let removeDirCallsNeg = 0;
    const resultNeg = await removeWorktree(repo, negPath, {
      moveDir: (from, to) => {
        removeDirCallsNeg++;
        if (removeDirCallsNeg < 2) throw new Error("EBUSY"); // a failed move, then succeed
        fs.renameSync(from, to);
      },
      abortIfClaimed: () => false,
    });
    check("(l4 negative control) abortIfClaimed:false never aborts — the retry proceeds and succeeds normally",
      resultNeg.removed === true && resultNeg.wedged === false && resultNeg.aborted === false && removeDirCallsNeg === 2);
  }

  // (m) findLandedSquashCommit — the deterministic trailer detector that REPLACES isBranchMerged under
  //     squash (boot-reconcile Pass A) and the `Merge branch` grep (workerDiff stage 3). Proves: it finds
  //     a genuine landed squash by trailer (branch present + branch gone), ignores an unrelated branch,
  //     and — THE DATA-LOSS-SENSITIVE re-task guard — returns null when the branch was RE-CUT onto a PRIOR
  //     squash (a re-spawned live worker carrying a historical trailer + new work), so Pass A KEEPS it.
  {
    // A genuine landed squash for task tM: worker commits, mergeBranch squashes onto main (branch retained,
    // as in the daemon-died-after-squash orphan). The branch DIVERGES from the squash → detected as landed.
    const tM = "squashland-dddd-4444";
    const { worktreePath: wtM, branch: brM } = await createWorktree(repo, "projWT", tM);
    commitInto(wtM, "m.txt", "m\n", "m commit");
    const mM = await mergeBranch(repo, brM, "M task");
    check("(m) squash landed ok", mM.ok === true && typeof mM.sha === "string");
    const foundPresent = await findLandedSquashCommit(repo, brM);
    check("(m) finds the squash by trailer while the branch is STILL present (the orphan shape)", foundPresent === mM.sha);
    check("(m) does NOT match an unrelated branch", (await findLandedSquashCommit(repo, "loom/nonexistent")) === null);
    // Branch gone (the fully-finalized / workerDiff stage-3 shape) → the trailer commit is still found.
    await removeWorktree(repo, wtM);
    await deleteBranch(repo, brM);
    check("(m) branch is GONE", git(repo, `branch --list ${brM}`) === "");
    check("(m) STILL finds the squash by trailer after the branch is deleted (trailer persists in main)",
      (await findLandedSquashCommit(repo, brM)) === mM.sha);

    // RE-TASK GUARD: re-spawn the SAME task (same key → same branch name). createWorktree re-cuts the
    // empty branch onto CURRENT main (which now contains the prior squash as an ancestor). The worker does
    // NEW work. The historical trailer is in main, but the trailer commit is an ANCESTOR of the re-cut
    // branch → findLandedSquashCommit must return NULL so Pass A treats this as a LIVE worker, not a landed
    // orphan (else the re-spawned worker's worktree would be deleted — data loss).
    const { worktreePath: wtM2, branch: brM2 } = await createWorktree(repo, "projWT", tM);
    check("(m) re-task reuses the SAME branch name", brM2 === brM);
    commitInto(wtM2, "m-new.txt", "new live work\n", "m re-task commit");
    check("(m) RE-TASK GUARD: a branch re-cut onto the prior squash is NOT a landed orphan → null (KEEP the live worker)",
      (await findLandedSquashCommit(repo, brM2)) === null);
    await removeWorktree(repo, wtM2);
    await deleteBranch(repo, brM2);

    // Card 51d92800: boundedGit's simpleGit(repoPath, ...) constructor throws SYNCHRONOUSLY (GitConstructError)
    // for a nonexistent repoPath — findLandedSquashCommit must fail safe to null, never throw (matches
    // scanMergedCommitMap's fix in 4d97a312, which findLandedSquashCommit predates and had missed).
    const noRepoPath = path.join(process.env.LOOM_HOME, `no-such-repo-${Date.now()}`);
    let threwForNoRepo = false;
    let noRepoResult;
    try {
      noRepoResult = await findLandedSquashCommit(noRepoPath, brM);
    } catch {
      threwForNoRepo = true;
    }
    check("(m) a nonexistent repoPath fails safe to null, never throws", threwForNoRepo === false && noRepoResult === null);
  }

  // (n) toConventionalSubject — the PURE merge safety-net that guarantees every squash subject is
  //     Conventional Commits even if a card title slips. Unit cases for the three branches (passthrough,
  //     legacy-bracket map, bare-prose default) + an END-TO-END proof through mergeBranch that the subject
  //     is coerced AND the load-bearing Loom-Worker-Branch trailer survives EXACTLY (reconcile keys on it).
  {
    // Already-conventional → UNCHANGED (incl. scope and the `!` breaking marker).
    check("(n) passthrough: plain conventional", toConventionalSubject("fix: paste double-fires") === "fix: paste double-fires");
    check("(n) passthrough: scope + bang", toConventionalSubject("feat(web)!: drop old API") === "feat(web)!: drop old API");
    // Plain scoped subject (no bang) — the form doctrine now requires — passes through untouched.
    check("(n) passthrough: scope, no bang", toConventionalSubject("docs(skills): require commit scope") === "docs(skills): require commit scope");
    // Legacy [Type, Priority] / [Type] bracket → mapped type + bracket stripped.
    check("(n) legacy [Bug, P2] → fix:", toConventionalSubject("[Bug, P2] Fix paste") === "fix: Fix paste");
    check("(n) legacy [Release] → chore:", toConventionalSubject("[Release] Bump to v0.5.0") === "chore: Bump to v0.5.0");
    check("(n) legacy [Feature, P1] → feat:", toConventionalSubject("[Feature, P1] Voice input") === "feat: Voice input");
    check("(n) legacy [Maintenance] → chore:", toConventionalSubject("[Maintenance] Bump actions") === "chore: Bump actions");
    check("(n) legacy [Hardening] → fix:", toConventionalSubject("[Hardening, P2] Bound git op") === "fix: Bound git op");
    check("(n) legacy unknown type → chore:", toConventionalSubject("[Frobnicate] Do a thing") === "chore: Do a thing");
    // Multi-type bracket → FIRST listed type (documented behavior; spec map has no multi-type case).
    check("(n) multi-type [Bug/Docs] → first type (fix:)", toConventionalSubject("[Bug/Docs] Fix and document") === "fix: Fix and document");
    // Bare prose → default chore: prefix; description casing untouched.
    check("(n) bare prose → chore:", toConventionalSubject("Refresh the dashboard") === "chore: Refresh the dashboard");
    check("(n) bare prose keeps description casing", toConventionalSubject("ALL CAPS thing") === "chore: ALL CAPS thing");

    // END-TO-END through mergeBranch: a legacy-bracket title is coerced on the squash subject AND the
    // Loom-Worker-Branch trailer is preserved EXACTLY (the downstream reconcile key — must not regress).
    const tN = "convsubj-eeee-5555";
    const { worktreePath: wtN, branch: brN } = await createWorktree(repo, "projWT", tN);
    commitInto(wtN, "n.txt", "n\n", "n commit");
    const mN = await mergeBranch(repo, brN, "[Bug, P2] Fix the thing");
    check("(n) e2e squash ok", mN.ok === true && typeof mN.sha === "string");
    check("(n) e2e subject coerced to conventional through mergeBranch",
      git(repo, "log -1 --format=%s") === "fix: Fix the thing");
    check("(n) e2e Loom-Worker-Branch trailer preserved EXACTLY (reconcile key intact)",
      git(repo, "log -1 --format=%b").includes(`Loom-Worker-Branch: ${brN}`));
    check("(n) e2e the coerced commit is still discoverable by its trailer", (await findLandedSquashCommit(repo, brN)) === mN.sha);
    await removeWorktree(repo, wtN);
    await deleteBranch(repo, brN);
  }

  // (o) card 9c46cd7a — a title naming a param/type (`supersedes:<id>`) must land in the squash commit
  //     subject with its literal `<`/`>`/`&` intact, never HTML-entity-escaped. toConventionalSubject is
  //     pure string manipulation (regex + concatenation) with no encode step, so this is a passthrough
  //     case identical to (n)'s plain-conventional check — asserted end-to-end through a real mergeBranch
  //     squash (not just the pure function) so a future regression anywhere in the merge-subject path
  //     (not only toConventionalSubject itself) would trip this.
  {
    const rawTitle = "feat(orchestration): add an explicit supersedes:<id> param to question_ask";
    check("(o) toConventionalSubject leaves `<id>` unescaped (passthrough, already conventional)",
      toConventionalSubject(rawTitle) === rawTitle);
    const tO = "convsubj-angle-9c46";
    const { worktreePath: wtO, branch: brO } = await createWorktree(repo, "projWT", tO);
    commitInto(wtO, "o.txt", "o\n", "o commit");
    const mO = await mergeBranch(repo, brO, rawTitle);
    check("(o) e2e squash ok", mO.ok === true && typeof mO.sha === "string");
    check("(o) e2e commit subject contains a LITERAL <id>, not &lt;id&gt;",
      git(repo, "log -1 --format=%s") === rawTitle);
    await removeWorktree(repo, wtO);
    await deleteBranch(repo, brO);
  }

  // (p) card 5150fdc2 — stale worktree BASE detection + optional auto-forward at spawn time. A recovery
  //     branch (>0 ahead, so recutStaleReusedBranch's fail-safe correctly leaves it untouched) whose base
  //     has since fallen behind main used to be silently re-spawned onto its ORIGINAL fork point forever
  //     (the mockups-first incident this card fixes). createWorktree now detects this and attempts a
  //     CLEAN auto-forward (merging main into the worktree — never rebasing, never past a conflict); only
  //     a conflict/failure surfaces `staleBase`.
  {
    // (p0) a FRESH worktree (never reused) never sets staleBase (mirrors h0).
    const tP0 = "stalebase-fresh-cccc3333";
    const freshP0 = await createWorktree(repo, "projWT", tP0);
    check("(p0) a freshly-created worktree never sets staleBase", freshP0.staleBase === undefined);
    await removeWorktree(repo, freshP0.worktreePath);
    await deleteBranch(repo, freshP0.branch);

    // (p1) CLEAN AUTO-FORWARD: main advances with a change UNRELATED to the branch's own — the forward
    //      merges clean, so staleBase is ABSENT (resolved transparently) and the worktree ends up caught
    //      up to main with the branch's own work intact.
    const tP1 = "stalebase-clean-aaaa1111";
    const { worktreePath: wtP1, branch: brP1 } = await createWorktree(repo, "projWT", tP1);
    commitInto(wtP1, "p1.txt", "p1\n", "p1 commit"); // >0 ahead ⇒ recut is a no-op (recovery branch)
    commitInto(repo, "main-advance-p1.txt", "main moved forward\n", "main advance p1"); // unrelated main advance
    const mainTipP1 = git(repo, "rev-parse HEAD");
    const reuseP1 = await createWorktree(repo, "projWT", tP1); // reuse (dir still on disk) → detect + auto-forward
    check("(p1) clean auto-forward → staleBase ABSENT (resolved transparently)", reuseP1.staleBase === undefined);
    check("(p1) worktree branch now contains main's advance (merge-base == main tip)",
      git(wtP1, `merge-base HEAD ${mainTipP1}`) === mainTipP1);
    check("(p1) main's forwarded file is present in the worktree", fs.existsSync(path.join(wtP1, "main-advance-p1.txt")));
    check("(p1) the branch's own file is still present", fs.existsSync(path.join(wtP1, "p1.txt")));
    check("(p1) worktree is clean after the forward (no leftover residue)", git(wtP1, "status --porcelain") === "");
    await removeWorktree(repo, wtP1);
    await deleteBranch(repo, brP1);

    // (p2) CONFLICTING ABORT: branch and main both edit README.md since divergence — the auto-forward
    //      attempt must abort CLEANLY (no MERGE_HEAD, no partial index, branch content byte-identical to
    //      before the attempt) and staleBase must be surfaced with the correct baseSha/behindBy/changedFiles.
    const tP2 = "stalebase-conflict-bbbb2222";
    const baseShaP2 = git(repo, "rev-parse HEAD"); // captured BEFORE the branch is cut — its true fork point
    const { worktreePath: wtP2, branch: brP2 } = await createWorktree(repo, "projWT", tP2);
    commitInto(wtP2, "README.md", "branch version p2\n", "p2 branch README"); // >0 ahead ⇒ recut is a no-op
    commitInto(repo, "README.md", "main version p2\n", "p2 main README");
    const branchTipP2Before = git(wtP2, "rev-parse HEAD");
    const reuseP2 = await createWorktree(repo, "projWT", tP2); // reuse → detect + auto-forward attempt (conflict)
    check("(p2) conflicting forward → staleBase SURFACED", reuseP2.staleBase !== undefined);
    check("(p2) staleBase.baseSha is the true fork point", reuseP2.staleBase?.baseSha === baseShaP2);
    check("(p2) staleBase.behindBy counts main's 1 commit since the fork", reuseP2.staleBase?.behindBy === 1);
    check("(p2) staleBase.changedFiles names README.md", reuseP2.staleBase?.changedFiles.includes("README.md"));
    check("(p2) staleBase.truncated is false (well under the cap)", reuseP2.staleBase?.truncated === false);
    let mergeHeadPresentP2 = true;
    try { execSync(`git rev-parse -q --verify MERGE_HEAD`, { cwd: wtP2 }); } catch { mergeHeadPresentP2 = false; }
    check("(p2) the abort left NO leftover MERGE_HEAD", !mergeHeadPresentP2);
    check("(p2) the worktree's own git status is clean (merge --abort actually ran)", git(wtP2, "status --porcelain") === "");
    check("(p2) branch tip is BYTE-IDENTICAL to before the aborted attempt", git(wtP2, "rev-parse HEAD") === branchTipP2Before);
    // Line-ending normalized: `merge --abort`'s reset-to-HEAD checkout can rewrite LF→CRLF on Windows
    // (core.autocrlf) even though the branch content itself is untouched — irrelevant to what's proven here.
    const normP2 = (s) => s.replace(/\r\n/g, "\n");
    check("(p2) branch content is still the BRANCH version (nothing silently overwritten)",
      normP2(fs.readFileSync(path.join(wtP2, "README.md"), "utf8")) === "branch version p2\n");
    check("(p2) canonical main's README is still its own version (branch change did NOT land)",
      normP2(fs.readFileSync(path.join(repo, "README.md"), "utf8")) === "main version p2\n");
    await removeWorktree(repo, wtP2);
    await deleteBranch(repo, brP2);
  }
  // (q) card 7a1a76e9 DoD-3 — a TASKLESS merge (mergeBranch called with `taskTitle` omitted, the
  //     `worker_spawn` ad-hoc no-card path) used to fall straight to the branch NAME as the squash
  //     subject — the one string guaranteed unfindable on main after a squash (the successor-check
  //     convention is `git log --grep "<subject>"`, and a squash discards the branch ref). It now derives
  //     a real subject from the branch's own TIP (most recent) commit instead — see
  //     deriveTasklessSubject's own doc for why TIP, not the first commit, was the explicit decision — and
  //     falls back to the branch name only when that derivation itself comes up empty.
  {
    // (q1) a taskless branch whose tip commit is ALREADY Conventional Commits form → that exact subject
    //      lands on main untouched (passthrough through toConventionalSubject, mirrors (n)'s plain-
    //      conventional case, but reached via the taskless path instead of a task title).
    const tQ1 = "taskless-conv-tip-1111";
    const { worktreePath: wtQ1, branch: brQ1 } = await createWorktree(repo, "projWT", tQ1);
    commitInto(wtQ1, "q1.txt", "q1\n", "feat(worktrees): add q1 file");
    check("(q1) deriveTasklessSubject reads the branch's own tip commit subject",
      (await deriveTasklessSubject(repo, brQ1)) === "feat(worktrees): add q1 file");
    const mQ1 = await mergeBranch(repo, brQ1); // taskTitle omitted — the taskless path
    check("(q1) e2e taskless squash ok", mQ1.ok === true && typeof mQ1.sha === "string");
    check("(q1) e2e subject is the branch's OWN tip commit subject, NOT the branch name",
      git(repo, "log -1 --format=%s") === "feat(worktrees): add q1 file");
    await removeWorktree(repo, wtQ1);
    await deleteBranch(repo, brQ1);

    // (q2) a taskless branch whose tip commit is bare prose (not Conventional form) → coerced through
    //      toConventionalSubject exactly like an uncoerced task title would be — never left raw and never
    //      the branch name.
    const tQ2 = "taskless-noconv-tip-2222";
    const { worktreePath: wtQ2, branch: brQ2 } = await createWorktree(repo, "projWT", tQ2);
    commitInto(wtQ2, "q2.txt", "q2\n", "add the q2 file");
    const mQ2 = await mergeBranch(repo, brQ2);
    check("(q2) e2e taskless squash ok", mQ2.ok === true && typeof mQ2.sha === "string");
    check("(q2) e2e non-conventional tip commit is COERCED (chore: prefix), not left raw and not the branch name",
      git(repo, "log -1 --format=%s") === "chore: add the q2 file");
    await removeWorktree(repo, wtQ2);
    await deleteBranch(repo, brQ2);

    // (q3) FALLBACK PRESERVED: deriveTasklessSubject fails safe to `undefined` (never throws) against an
    //      UNREADABLE BRANCH (one that doesn't exist in an otherwise perfectly real repo — `git log -1` on
    //      a bogus ref fails cleanly, caught rather than propagated) — proving the derive step itself
    //      degrades safely instead of blocking the merge — and the pre-existing branch-name fallback, run
    //      through the SAME toConventionalSubject coercion every other path uses, still produces the
    //      historical "chore: <branch>" shape (DEFECT 2's original fallback, preserved as the LAST resort,
    //      not the default).
    check("(q3) deriveTasklessSubject fails safe to undefined against a branch that doesn't exist (never throws)",
      (await deriveTasklessSubject(repo, "loom/does-not-exist-at-all")) === undefined);
    check("(q3) the branch-name fallback, once nothing else is available, still coerces to chore: <branch>",
      toConventionalSubject("loom/deadbeef1234") === "chore: loom/deadbeef1234");

    // (q4) card c87c0026 SPECIMEN — a taskless worker on a STALE base: main advances, then main is
    //      union-merged into the branch (what the merge path does before the gate), so the raw tip is a
    //      merge commit. The subject (preview BEFORE the union merge, landing AFTER) must be the worker's
    //      own last non-merge commit in both, never "Merge commit …".
    const tQ4 = "taskless-stale-base-4444";
    const { worktreePath: wtQ4, branch: brQ4 } = await createWorktree(repo, "projWT", tQ4);
    commitInto(wtQ4, "q4.txt", "q4\n", "feat(worktrees): q4 own work");
    commitInto(repo, "q4-main.txt", "main moved\n", "chore: main advances past q4's base");
    const previewQ4 = await deriveTasklessSubject(repo, brQ4);
    git(wtQ4, `merge --no-ff -m "Merge commit 'abc' into ${brQ4}" ${git(repo, "rev-parse --abbrev-ref HEAD")}`);
    check("(q4) the branch tip IS now a merge commit (specimen precondition)",
      git(wtQ4, "log -1 --format=%s").startsWith("Merge commit"));
    check("(q4) preview before the union merge is the worker's own commit", previewQ4 === "feat(worktrees): q4 own work");
    check("(q4) derivation AFTER the union merge equals the preview",
      (await deriveTasklessSubject(repo, brQ4)) === previewQ4);
    const mQ4 = await mergeBranch(repo, brQ4);
    check("(q4) e2e taskless squash ok", mQ4.ok === true && typeof mQ4.sha === "string");
    check("(q4) landed subject equals the preview and is not a Merge commit",
      git(repo, "log -1 --format=%s") === previewQ4);
    await removeWorktree(repo, wtQ4);
    await deleteBranch(repo, brQ4);

    // (q5) a branch whose ONLY commit-on-branch is a merge (all own work already on HEAD): never a
    //      "Merge commit" subject — derivation yields undefined so the caller falls back to the branch name.
    const tQ5 = "taskless-only-merge-5555";
    const { worktreePath: wtQ5, branch: brQ5 } = await createWorktree(repo, "projWT", tQ5);
    commitInto(repo, "q5-main.txt", "main moved again\n", "chore: main advances past q5's base");
    git(wtQ5, `merge --no-ff -m "Merge commit 'def' into ${brQ5}" ${git(repo, "rev-parse --abbrev-ref HEAD")}`);
    check("(q5) only-merges branch derives undefined, never a merge subject",
      (await deriveTasklessSubject(repo, brQ5)) === undefined);
    await removeWorktree(repo, wtQ5);
    await deleteBranch(repo, brQ5);
  }

  // (r) card c801d688 — createWorktree's SIX previously-bare `simpleGit(` constructor sites are now all
  //     bounded (block-timeout + withTimeout race), threaded via a new optional `gitDeps` param. RED-PROOF
  //     WITH A HANGING GIT (never a failing one — every one of these sites' callers already handles a
  //     THROW, so a test only proving an error is caught would not cover a hang). Each sub-test delegates
  //     every OTHER git command to REAL simple-git against the real repo/worktree (so the surrounding
  //     scenario — ahead/behind counts, branch state — is genuinely real, not hand-faked), and hangs ONLY
  //     the one command under test, proving that ONE site is bounded without faking the rest of the flow.
  {
    const { simpleGit: realSimpleGit } = await import("simple-git");
    const tinyMs = 250;
    // Card 805f04cd: `gitSubcommand` (imported from ./_git-argv.mjs) finds the real subcommand a
    // `git.raw(args)` call names, skipping any leading `-c <key>=<value>` pairs (e.g. `["-c",
    // "core.quotePath=false", "status", ...]`) — some call sites (the porcelain-status reads) prepend
    // one of these for lossless non-ASCII path handling, which shifts the subcommand off `args[0]`. A
    // hang-matcher keyed on bare `args[0]` silently stops matching the moment a site picks up such a
    // prefix, degrading a deliberate-hang sub-test into one that races real, unhung git subprocess
    // timing instead — see (r5)'s own note below for the incident this caused, and card 7557fac7 for the
    // SAME shape biting (r7)/(s1) below via a hardcoded `args[1]` instead of a bare `args[0]`.
    /** A gitFactory that delegates every command NOT in `hangOn` to REAL simple-git against whatever path
     *  createWorktree's own boundedGit call was made with (repoPath or worktreePath, depending on site),
     *  and hangs (never settles) any command whose subcommand ({@link gitSubcommand}) IS in `hangOn`. */
    const delegatingHangFactory = (hangOn) => (repoPathArg, _blockMs) => {
      const real = realSimpleGit(repoPathArg);
      return { raw: (args) => (hangOn.includes(gitSubcommand(args)) ? new Promise(() => {}) : real.raw(args)) };
    };
    /** Card 06deedb7: same delegation shape as {@link delegatingHangFactory}, but the hung command
     *  REJECTS on its OWN short `hangMs` timer instead of never settling — decoupling "how long we wait
     *  to observe the fail-safe kick in" from the single `gitDeps.timeoutMs` bound createWorktree applies
     *  to EVERY git call it makes in the same invocation, hung or not. A fail-safe sub-test (a hung
     *  command whose own try/catch must swallow the timeout, per (r5)/(r6)) has REAL, unhung git calls
     *  BEFORE the hung one — createWorktree's own `mainSha` rev-parse, and (in the reuse path)
     *  `recutStaleReusedBranch`'s ahead-check — that must ALSO complete for the fail-safe path to even be
     *  reached. Sharing `delegatingHangFactory`'s tiny `tinyMs` bound across those real calls too raced a
     *  REAL git subprocess against an artificially tight ceiling unrelated to the property under test:
     *  measured, those real calls alone routinely exceed 250ms (347-1155ms, clean AND loaded hosts), well
     *  past a 250ms bound applied to them — and being unguarded (by design, for (r1)-(r4)), a timeout on
     *  ANY of them rejects the whole call, which a fail-safe sub-test misreads as "the fail-safe didn't
     *  fire" when the fail-safe was never even reached. Used with `gitDeps.timeoutMs` left at its real
     *  production default (`GIT_OP_TIMEOUT_MS`, 15s) so those real calls are never spuriously raced;
     *  only the specifically-hung command's own rejection stays fast. */
    const delegatingHangFactoryFastHang = (hangOn, hangMs) => (repoPathArg, _blockMs) => {
      const real = realSimpleGit(repoPathArg);
      return {
        raw: (args) => (hangOn.includes(gitSubcommand(args))
          ? new Promise((_resolve, reject) => setTimeout(
              () => reject(Object.assign(new Error(`simulated hang timeout: git ${args.join(" ")}`), { simulatedHangTimeout: true })),
              hangMs,
            ))
          : real.raw(args)),
      };
    };
    const timeAndSettle = async (p) => {
      const t0 = performance.now(); // MONOTONIC (see TIMER_SLACK_MS)
      let ok = true, err;
      const value = await p.then((v) => v, (e) => { ok = false; err = e; return undefined; });
      return { elapsed: performance.now() - t0, ok, err, value };
    };
    const boundedEnough = (elapsed) => elapsed >= tinyMs - TIMER_SLACK_MS && elapsed < tinyMs * 8 + 1500;
    // (r3)-(r6) make several REAL git calls around the hang ((r4) over thirty, and its saving copy), so their time
    // is mostly the host's. The cap is the simulated hang plus 10 s for that real work: still well under the 15 s
    // production limit of one git call, so a row that had to wait that limit out stays red.
    const REAL_WORK_MS = 10_000;
    const boundedWithRealWork = (elapsed) => elapsed >= tinyMs - TIMER_SLACK_MS && elapsed < tinyMs + REAL_WORK_MS;

    // (r1) mainSha rev-parse HEAD — createWorktree's OWN first git call, hit on every path (fresh AND
    //      reuse). No local catch around it, so a timeout propagates straight up: createWorktree must
    //      REJECT within the bound, not hang forever.
    {
      const tR1 = "bounded-mainsha-rev-parse";
      const res = await timeAndSettle(createWorktree(repo, "projWT", tR1, {}, undefined, undefined,
        { gitFactory: delegatingHangFactory(["rev-parse"]), timeoutMs: tinyMs }));
      check("(r1) mainSha rev-parse: createWorktree REJECTS despite a never-resolving git op (not an infinite hang)", res.ok === false);
      check(`(r1) bounded — settled in ${Math.round(res.elapsed)}ms (cap ${tinyMs}ms)`, boundedEnough(res.elapsed));
    }

    // (r2) the prune/branch-list/worktree-add sequence — createWorktree's own SECOND git call, on the
    //      FRESH (-b) branch-cut path. rev-parse is delegated to real git (fast); only "worktree" (prune,
    //      then add) hangs.
    //
    // Card 507448ab: this assertion expects a REJECT, and a real, unhung rev-parse ahead of the
    // deliberately-hung "worktree" call can ALSO reject (it shares createWorktree's single gitDeps.timeoutMs
    // bound across every git call in the invocation, hung or not — see delegatingHangFactoryFastHang's own
    // doc above). That wrong-source reject satisfies `res.ok === false` just as well as the intended one, so
    // the check would PASS for a reason that has nothing to do with the property under test, and no run
    // would ever contradict it. Fixed the same way (r5) was: delegatingHangFactoryFastHang keeps every real
    // call on the full production GIT_OP_TIMEOUT_MS bound (never spuriously raced) while only the
    // deliberately-hung command rejects fast, on its OWN `simulatedHangTimeout`-marked error — so the
    // discriminator check below can tell "the intended hang fired" apart from "some other call rejected".
    {
      const tR2 = "bounded-worktree-add-seq";
      const res = await timeAndSettle(createWorktree(repo, "projWT", tR2, {}, undefined, undefined,
        { gitFactory: delegatingHangFactoryFastHang(["worktree"], tinyMs) }));
      check("(r2) worktree prune/add: createWorktree REJECTS despite a never-resolving git op (not an infinite hang)", res.ok === false);
      check("(r2) the reject came FROM the simulated hang, not an unrelated real-call timeout", res.err?.simulatedHangTimeout === true);
      check(`(r2) bounded — settled in ${Math.round(res.elapsed)}ms (cap ${tinyMs}ms)`, boundedEnough(res.elapsed));
    }

    // (r3) recutStaleReusedBranch's OWN ahead-check (`rev-list --count <mainSha>..<branch>`) — the
    //      REUSE path (worktree dir already exists). rev-parse delegates to real git; "rev-list" hangs
    //      BEFORE mayRecutOntoMain ever sees a value, so this must never reach the destructive reset —
    //      it can only propagate the timeout up (createWorktree REJECTS), landing on the SAFE
    //      "could not determine" side of the guard, never a synthesized "provably empty" result.
    //
    // Card 507448ab: TWO real, unhung calls precede the intended "rev-list" hang here — createWorktree's
    // own mainSha rev-parse AND recutStaleReusedBranch's own rev-parse HEAD — either capable of a
    // wrong-source reject under the old shared-tinyMs bound. Same fix + discriminator as (r2).
    {
      const tR3 = "bounded-recut-ahead-check";
      const seed = await createWorktree(repo, "projWT", tR3); // real fresh worktree → reuse path next call
      check("(r3) setup: worktree exists on disk before the reuse call", fs.existsSync(seed.worktreePath));
      const res = await timeAndSettle(createWorktree(repo, "projWT", tR3, {}, undefined, undefined,
        { gitFactory: delegatingHangFactoryFastHang(["rev-list"], tinyMs) }));
      check("(r3) recut ahead-check: createWorktree REJECTS despite a never-resolving git op (not an infinite hang)", res.ok === false);
      check("(r3) the reject came FROM the simulated hang, not an unrelated real-call timeout", res.err?.simulatedHangTimeout === true);
      check(`(r3) bounded — settled in ${Math.round(res.elapsed)}ms (cap ${tinyMs + REAL_WORK_MS}ms)`, boundedWithRealWork(res.elapsed));
      check("(r3) the worktree's branch tip is UNCHANGED — the timeout never reached the destructive reset",
        git(seed.worktreePath, "rev-parse HEAD") === seed.mainSha);
      await removeWorktree(repo, seed.worktreePath);
      await deleteBranch(repo, seed.branch);
    }

    // (r4) recutStaleReusedBranch's destructive `read-tree --reset -u` — reached only when the branch is
    //      PROVABLY 0 ahead (a fresh, uncommitted-into worktree). rev-parse + rev-list delegate to real
    //      git (so mayRecutOntoMain genuinely evaluates true); only "read-tree" hangs. A hang here must still
    //      surface as a bounded, visible failure (createWorktree REJECTS) — never an infinite wedge on
    //      the daemon's hottest path.
    //
    // Card 507448ab: THREE real, unhung calls precede the intended "read-tree" hang — createWorktree's own
    // mainSha rev-parse, plus recutStaleReusedBranch's own rev-parse HEAD and rev-list --count ahead-check
    // — same exposure and same fix as (r2)/(r3).
    {
      const tR4 = "bounded-recut-read-tree";
      const seed = await createWorktree(repo, "projWT", tR4); // 0 commits added → provably 0 ahead of main
      git(repo, "commit -q --allow-empty -m r4-main-moves"); // so that a tip moved by the re-cut would show
      const res = await timeAndSettle(createWorktree(repo, "projWT", tR4, {}, undefined, undefined,
        { gitFactory: delegatingHangFactoryFastHang(["read-tree"], tinyMs) }));
      check("(r4) recut read-tree: createWorktree REJECTS despite a never-resolving git op (not an infinite hang)", res.ok === false);
      check("(r4) the reject came FROM the simulated hang, not an unrelated real-call timeout", res.err?.simulatedHangTimeout === true);
      check(`(r4) bounded — settled in ${Math.round(res.elapsed)}ms (cap ${tinyMs + REAL_WORK_MS}ms)`, boundedWithRealWork(res.elapsed));
      check("(r4) the worktree's branch tip is UNCHANGED after the reject", git(seed.worktreePath, "rev-parse HEAD") === seed.mainSha);
      await removeWorktree(repo, seed.worktreePath);
      await deleteBranch(repo, seed.branch);
    }

    // (r5) detectReusedDirtyWorktree's `git status --porcelain` — FAILS SAFE (its own try/catch), so a
    //      hang here must NOT make createWorktree hang or reject: it resolves within the bound, with
    //      reusedDirtyWorktree simply absent (the documented "worst case is a missed flag" degrade).
    {
      const tR5 = "bounded-detect-dirty-status";
      const seed = await createWorktree(repo, "projWT", tR5);
      // Card 06deedb7: gitDeps.timeoutMs deliberately OMITTED (defaults to the real GIT_OP_TIMEOUT_MS,
      // 15s) — see delegatingHangFactoryFastHang's own doc for why: the real, unhung calls that precede
      // detectReusedDirtyWorktree (mainSha rev-parse, recutStaleReusedBranch's ahead-check) must never
      // race a tight bound meant only for the deliberately-hung "status" command.
      //
      // Card 805f04cd: detectReusedDirtyWorktree's own status read picked up a `-c core.quotePath=false`
      // prefix (commit f5d0d824e2, for lossless non-ASCII paths) without this sub-test being updated —
      // `hangOn.includes(args[0])` then matched `"-c"`, never `"status"`, so the intended hang silently
      // stopped firing at all: every call here ran as REAL, unhung git, and (r5)'s own timing check
      // started passing or failing on incidental real-subprocess latency instead of the fail-safe
      // property it claims to test (fast CI host: ~120ms, under the 200ms floor ⇒ red; this slower dev
      // host: ~400ms ⇒ green — same broken injection, different verdict by host speed alone). Fixed via
      // {@link gitSubcommand} (skips the `-c <kv>` prefix); `hangSiteReached` below is the same
      // discriminator (r6) already carries, so a FUTURE arg-shape drift fails loudly here too instead of
      // silently degrading into this exact false timing signal again.
      let hangSiteReachedR5 = false;
      const gitFactoryR5 = (repoPathArg, blockMs) => {
        const inner = delegatingHangFactoryFastHang(["status"], tinyMs)(repoPathArg, blockMs);
        return { raw: (args) => {
          if (gitSubcommand(args) === "status") hangSiteReachedR5 = true;
          return inner.raw(args);
        } };
      };
      const res = await timeAndSettle(createWorktree(repo, "projWT", tR5, {}, undefined, undefined,
        { gitFactory: gitFactoryR5 }));
      check("(r5) detectReusedDirtyWorktree status: createWorktree RESOLVES despite a never-resolving git op (fails safe, not a hang)", res.ok === true);
      check("(r5) the status hang site was actually reached (not silently missed by an arg-shape mismatch)", hangSiteReachedR5 === true);
      check(`(r5) bounded — settled in ${Math.round(res.elapsed)}ms (cap ${tinyMs + REAL_WORK_MS}ms)`, boundedWithRealWork(res.elapsed));
      check("(r5) reusedDirtyWorktree is absent (fail-safe degrade — a missed flag, never a spawn failure)",
        res.value?.reusedDirtyWorktree === undefined);
      await removeWorktree(repo, seed.worktreePath);
      await deleteBranch(repo, seed.branch);
    }

    // (r6) detectStaleBase's `merge-base` + `diff --name-only` — reached only for a REAL recovery branch
    //      (>0 ahead of its own base, whose base has since fallen behind main), mirroring (p1)/(p2)'s own
    //      real scenario setup. rev-parse/rev-list delegate to real git (so countCommitsBehind genuinely
    //      computes behindBy > 0 and the code path is really exercised); "merge-base"/"diff" hang.
    //      detectStaleBase FAILS SAFE (its own try/catch) — createWorktree must RESOLVE within the bound,
    //      with staleBase simply absent (purely advisory, must never block or alter a spawn).
    //
    // Card 507448ab: 070fbe8c's own doc comment above (delegatingHangFactoryFastHang) already names (r6)
    // as sharing (r5)'s fail-safe shape, but the sub-test itself was never actually switched over — it
    // still shared createWorktree's single gitDeps.timeoutMs bound across every real call preceding the
    // "merge-base"/"diff" hang (createWorktree's own mainSha rev-parse; recutStaleReusedBranch's rev-parse
    // + rev-list ahead-check; detectReusedDirtyWorktree's status read; countCommitsBehind's own rev-list).
    // Unlike (r2)-(r4) this assertion expects a RESOLVE, so a wrong-source reject from one of those flips
    // it RED (a spurious failure, not a vacuous pass) — a DIFFERENT symptom from the card's headline "can
    // pass on a reject from the wrong git call", not the same one. But there IS a real vacuous-pass shape
    // here too: `countCommitsBehind` fails safe on its OWN rev-list timeout (returns undefined), which
    // short-circuits detectStaleBase via `if (!behindBy) return undefined` — resolving `res.ok === true`
    // with `staleBase === undefined` WITHOUT the "merge-base"/"diff" hang ever being reached at all. Fixed
    // with the same delegatingHangFactoryFastHang swap as (r5), PLUS a `hangSiteReached` flag proving the
    // hung command was actually invoked — `staleBase === undefined` alone cannot tell "never stale" apart
    // from "genuinely hung and fail-safed".
    {
      const tR6 = "bounded-detect-stale-base";
      const seed = await createWorktree(repo, "projWT", tR6);
      commitInto(seed.worktreePath, "r6.txt", "r6\n", "r6 commit"); // >0 ahead ⇒ a recovery branch (recut is a no-op)
      commitInto(repo, "main-advance-r6.txt", "main moved forward\n", "main advance r6"); // base falls behind main
      let hangSiteReached = false;
      const hangOnR6 = ["merge-base", "diff"];
      const gitFactoryR6 = (repoPathArg, blockMs) => {
        const inner = delegatingHangFactoryFastHang(hangOnR6, tinyMs)(repoPathArg, blockMs);
        return { raw: (args) => {
          if (hangOnR6.includes(args[0])) hangSiteReached = true;
          return inner.raw(args);
        } };
      };
      const res = await timeAndSettle(createWorktree(repo, "projWT", tR6, {}, undefined, undefined,
        { gitFactory: gitFactoryR6 }));
      check("(r6) detectStaleBase merge-base/diff: createWorktree RESOLVES despite a never-resolving git op (fails safe, not a hang)", res.ok === true);
      check("(r6) the merge-base/diff hang site was actually reached (not short-circuited by an earlier fail-safe)", hangSiteReached === true);
      check(`(r6) bounded — settled in ${Math.round(res.elapsed)}ms (cap ${tinyMs + REAL_WORK_MS}ms)`, boundedWithRealWork(res.elapsed));
      check("(r6) staleBase is absent (fail-safe degrade — purely advisory, never blocks/alters the spawn)",
        res.value?.staleBase === undefined);
      await removeWorktree(repo, seed.worktreePath);
      await deleteBranch(repo, seed.branch);
    }

    // (r7) default (no timeoutMs) per-op block timeout is 15000ms for the new `gitDeps` seam too —
    //      matching every other bounded op in this file (GIT_OP_TIMEOUT_MS) — EXCEPT `worktree add`
    //      itself, which (card f2c976ea) now defaults to the larger WORKTREE_ADD_TIMEOUT_MS. Fast stub
    //      (no hang) so the assertion stays hermetic and doesn't pay a real wait of either duration — a
    //      NEW instance is constructed per real killableCanonicalRaw/boundedGit call (verified: every git
    //      op this fresh-cut path makes is its own single raw() call), so recording `ms` at construction
    //      time and keying by subcommand (via {@link gitSubSubcommand}'s own neighbour index, never a
    //      hardcoded `args[1]` — card 7557fac7, see this file's own `_git-argv.mjs` import) correctly
    //      attributes each value to the call that actually used it, not just whichever ran last.
    {
      const tR7 = "bounded-default-timeout-mainsha";
      const seenMsBySubcommand = {};
      const gitFactoryR7 = (p, ms) => ({
        raw: (args) => {
          const { sub, subSub } = gitSubSubcommand(args);
          const key = sub === "worktree" ? `worktree ${subSub}` : sub;
          seenMsBySubcommand[key] = ms;
          return realSimpleGit(p).raw(args);
        },
      });
      const seededR7 = await createWorktree(repo, "projWT", tR7, {}, undefined, undefined, { gitFactory: gitFactoryR7 });
      check("(r7) every expected subcommand key was actually recorded by the stub (no silent argv-shape mismatch letting a key go unset)",
        ["rev-parse", "worktree prune", "branch", "worktree add"].every((k) => k in seenMsBySubcommand));
      check("(r7) mainSha rev-parse keeps the default 15000ms ref-op bound (GIT_OP_TIMEOUT_MS)",
        seenMsBySubcommand["rev-parse"] === GIT_OP_TIMEOUT_MS);
      check("(r7) worktree prune keeps the default 15000ms ref-op bound (GIT_OP_TIMEOUT_MS)",
        seenMsBySubcommand["worktree prune"] === GIT_OP_TIMEOUT_MS);
      check("(r7) branch --list keeps the default 15000ms ref-op bound (GIT_OP_TIMEOUT_MS)",
        seenMsBySubcommand["branch"] === GIT_OP_TIMEOUT_MS);
      check("(r7) worktree add defaults to the larger WORKTREE_ADD_TIMEOUT_MS, not GIT_OP_TIMEOUT_MS",
        seenMsBySubcommand["worktree add"] === WORKTREE_ADD_TIMEOUT_MS && WORKTREE_ADD_TIMEOUT_MS > GIT_OP_TIMEOUT_MS);
      await removeWorktree(repo, seededR7.worktreePath);
      await deleteBranch(repo, seededR7.branch);
    }

    // (s1) card f2c976ea — `worktree add` tolerates a delay LONGER than the ref-op bound (GIT_OP_TIMEOUT_MS
    //      analog here, via `timeoutMs`) but still within its OWN larger budget (`addWorktreeTimeoutMs`,
    //      the test-seam override for WORKTREE_ADD_TIMEOUT_MS) — proving the two calls are bounded
    //      INDEPENDENTLY, not that "a sufficiently large timeout works trivially": the SAME delay would
    //      have rejected under the pre-fix shared-bound design (prune/branch-list's own 200ms), and (s2)
    //      below proves prune still rejects fast despite add's own budget being much larger.
    //
    // Card 0c7b434f: the small `refOpMs` here is the VALUE UNDER TEST (compared against `addDelayMs` to
    // prove independence), so unlike (r1)-(r6) it can't just be left at the real GIT_OP_TIMEOUT_MS default
    // — which means every OTHER real git call createWorktree makes before "worktree add" (rev-parse
    // --show-toplevel, rev-parse HEAD, worktree prune, branch --list) would otherwise race a REAL git
    // child-process spawn against this same tight bound. Measured on this host (10-run repro): 8/10
    // flaked, with "worktree prune" the worst offender (4/8), rev-parse --show-toplevel only 2/8 — a fix
    // that stubbed only the toplevel-guard rev-parse would still leave this flaky. Fix: every pre-"add"
    // call is now a deterministic, INSTANT stub (no real spawn at all) instead of falling through to real
    // git — `realToplevelS1`/`realHeadShaS1` are captured ONCE, outside the timed call, via a genuine real
    // git read, so the stub's answers are still correct, just never separately spawned. FAILS LOUDLY on
    // any call this stub doesn't recognise (rather than silently falling through to real git), and
    // `s1Reached` is asserted below against the exact expected set — so a future new git call added to
    // createWorktree's pre-add sequence breaks this test visibly instead of silently reintroducing the race.
    {
      const tS1 = "worktree-add-tolerates-longer-than-refop-bound";
      const refOpMs = 200;
      const addBudgetMs = 2000;
      const addDelayMs = 600; // > refOpMs (would have failed the OLD shared bound), < addBudgetMs
      const realToplevelS1 = (await realSimpleGit(repo).raw(["rev-parse", "--show-toplevel"])).trim();
      const realHeadShaS1 = (await realSimpleGit(repo).raw(["rev-parse", "HEAD"])).trim();
      const s1Reached = new Set();
      const stubbedAddFactory = (repoPathArg, _blockMs) => {
        const real = realSimpleGit(repoPathArg);
        return {
          raw: (args) => {
            const { sub, subSub } = gitSubSubcommand(args);
            if (sub === "worktree" && subSub === "add") {
              s1Reached.add("worktree add");
              return new Promise((resolve, reject) => setTimeout(() => real.raw(args).then(resolve, reject), addDelayMs));
            }
            if (sub === "rev-parse" && args[args.length - 1] === "--show-toplevel") {
              s1Reached.add("rev-parse --show-toplevel");
              return Promise.resolve(`${realToplevelS1}\n`);
            }
            if (sub === "rev-parse" && args[args.length - 1] === "HEAD") {
              s1Reached.add("rev-parse HEAD");
              return Promise.resolve(`${realHeadShaS1}\n`);
            }
            if (sub === "worktree" && subSub === "prune") { s1Reached.add("worktree prune"); return Promise.resolve(""); }
            if (sub === "branch" && subSub === "--list") { s1Reached.add("branch --list"); return Promise.resolve(""); }
            throw new Error(`(s1) stubbedAddFactory: unrecognised git call ${JSON.stringify(args)} — this stub must explicitly handle every pre-"worktree add" call createWorktree makes, or it silently reintroduces a real-spawn timing race`);
          },
        };
      };
      const res = await timeAndSettle(createWorktree(repo, "projWT", tS1, {}, undefined, undefined,
        { gitFactory: stubbedAddFactory, timeoutMs: refOpMs, addWorktreeTimeoutMs: addBudgetMs }));
      check("(s1) worktree add RESOLVES despite a delay longer than the ref-op bound (not confirmed-killed)", res.ok === true);
      check(`(s1) the delay genuinely happened — elapsed (${Math.round(res.elapsed)}ms) >= the simulated add delay (${addDelayMs}ms)`,
        res.elapsed >= addDelayMs - TIMER_SLACK_MS);
      check(`(s1) still bounded, not accidentally unbounded — elapsed < add's own budget (${addBudgetMs}ms)`, res.elapsed < addBudgetMs);
      check("(s1) the worktree actually landed (the delayed call really completed, not a false resolve)",
        res.ok === true && fs.existsSync(res.value?.worktreePath ?? ""));
      check("(s1) every pre-add git call was reached via the deterministic stub (no real-spawn race reintroduced)",
        ["rev-parse --show-toplevel", "rev-parse HEAD", "worktree prune", "branch --list", "worktree add"]
          .every((k) => s1Reached.has(k)));
      if (res.ok) {
        await removeWorktree(repo, res.value.worktreePath);
        await deleteBranch(repo, res.value.branch);
      }
    }

    // (s2) card f2c976ea — `worktree prune` stays bounded by the ORIGINAL tight ref-op timeout even
    //      though `worktree add`'s own budget (set deliberately much larger here) is now independent of
    //      it — proving the widened add budget never rescues a genuinely wedged prune/branch-list call.
    //
    // Card 0c7b434f: same exposure as (s1) — rev-parse --show-toplevel and rev-parse HEAD are real,
    // unmocked calls that precede the hung "worktree prune" and share its tight `refOpMs` bound; stubbed
    // the same way, FAILS LOUDLY on an unrecognised call, and `s2Reached` is asserted against the exact
    // expected set. Also adds the "the reject came FROM the simulated hang" discriminator (r2)/(r3)/(r4)
    // already carry — (s2) never had one, so a reject from the wrong real call (e.g. the toplevel guard
    // timing out instead of the intended prune hang) would have passed vacuously.
    {
      const tS2 = "worktree-prune-still-bounded-despite-larger-add-budget";
      const refOpMs = 200;
      const addBudgetMs = 10_000; // deliberately much larger than refOpMs — must NOT bail prune out
      const realToplevelS2 = (await realSimpleGit(repo).raw(["rev-parse", "--show-toplevel"])).trim();
      const realHeadShaS2 = (await realSimpleGit(repo).raw(["rev-parse", "HEAD"])).trim();
      const s2Reached = new Set();
      const stubbedHangOnPruneFactory = (repoPathArg, _blockMs) => {
        const real = realSimpleGit(repoPathArg);
        return {
          raw: (args) => {
            const sub = gitSubcommand(args);
            if (sub === "rev-parse" && args[args.length - 1] === "--show-toplevel") {
              s2Reached.add("rev-parse --show-toplevel");
              return Promise.resolve(`${realToplevelS2}\n`);
            }
            if (sub === "rev-parse" && args[args.length - 1] === "HEAD") {
              s2Reached.add("rev-parse HEAD");
              return Promise.resolve(`${realHeadShaS2}\n`);
            }
            if (sub === "worktree" && args[1] === "prune") { s2Reached.add("worktree prune"); return new Promise(() => {}); }
            throw new Error(`(s2) stubbedHangOnPruneFactory: unrecognised git call ${JSON.stringify(args)} — "worktree prune" hangs forever, so nothing after it should ever be reached; a new call here means createWorktree's pre-add sequence changed`);
          },
        };
      };
      const res = await timeAndSettle(createWorktree(repo, "projWT", tS2, {}, undefined, undefined,
        { gitFactory: stubbedHangOnPruneFactory, timeoutMs: refOpMs, addWorktreeTimeoutMs: addBudgetMs }));
      check("(s2) worktree prune: createWorktree REJECTS despite a never-resolving git op (not an infinite hang)", res.ok === false);
      check("(s2) the reject came FROM the simulated hang at worktree prune, not an unrelated real-call timeout",
        s2Reached.has("worktree prune") && /worktree prune/.test(res.err?.message ?? ""));
      check(`(s2) bounded by the ref-op timeout, NOT add's much larger budget — settled in ${Math.round(res.elapsed)}ms (cap ${refOpMs}ms, not ${addBudgetMs}ms)`,
        res.elapsed >= refOpMs - TIMER_SLACK_MS && res.elapsed < addBudgetMs);
      check("(s2) every real-git call before the hang was reached via the deterministic stub (no real-spawn race reintroduced)",
        ["rev-parse --show-toplevel", "rev-parse HEAD", "worktree prune"].every((k) => s2Reached.has(k)));
    }
  }
} finally {
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(process.env.LOOM_HOME, { recursive: true, force: true });
}

console.log(failures === 0
  ? "\n✅ ALL PASS — worktree-per-worker isolates, merges + deletes the branch on a clean merge, tolerates re-spawn on a retained (rejected) task, never collides on the first 8 chars of a task id, every boot-reconcile op (removeWorktree's git ops AND its filesystem backstop, isBranchMerged, deleteBranch) is BOUNDED — neither a hung git nor a stuck directory handle can wedge daemon boot anywhere in the reconcile path — a title naming a param/type (`<id>`) lands in the squash commit subject unescaped — and a recovery branch whose base fell behind main is either auto-forwarded cleanly (staleBase absent, main's advance present, branch work intact) or, on a real conflict, aborts with ZERO residue and surfaces staleBase with the correct fork point/behind-count/changed-files."
  : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
