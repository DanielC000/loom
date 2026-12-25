import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// BATCH WORKTREE REMOVAL — LIVE RE-CHECK, NOT A STALE SNAPSHOT (card bde5d1fe item 3, follow-up to
// 24c0bdba). `mergeBatchTracked`'s own worktree-removal `finally` (sessions/service.ts) used to gate
// `removeWorktree` on `batchQuarantined` alone — a boolean SNAPSHOT captured from `runBatchedMerge`'s own
// return, BEFORE the per-branch finalize loop that follows it. That loop can run for a while (each landed
// branch's own `finishAlreadyMerged`), during which an ENTIRELY SEPARATE op (a concurrent solo merge) can
// quarantine the canonical repo — the stale snapshot would still read `false`, and the batch worktree
// (a linked worktree of the SAME repo, sharing the SAME hooks dir and object database) would be
// force-removed anyway, exactly the race the quarantine mechanism exists to prevent everywhere else on
// this path. `removeWorktree` has exactly ONE other caller, `gcWorktreeDir` (sessions/service.ts), which
// ALREADY re-checks fresh at its own call (`assertRepoNotQuarantined`, round 4) — this was the one
// remaining removeWorktree call site with no live check at all.
//
// The fix extracts the guard into a standalone, exported, directly-testable predicate,
// `safeToRemoveBatchWorktree(repoPath, batchQuarantinedSnapshot)` — the snapshot OR'd with a FRESH
// `assertRepoNotQuarantined` read — and the call site now gates on it instead of the bare snapshot.
//
// RED PROOF (mechanical, once, not re-run): with the fix reverted to `!batchQuarantinedSnapshot` alone
// (the old shape), this file's own SCENARIO 2 ("snapshot says safe, but the repo is now quarantined")
// flips from PASS to FAIL — see the worker's own report for the exact revert/run/restore commands.
//
// SCENARIO CALL-SITE-PIN (Code Review of b4315b52, item 5; nitpick fixed in round 2) — the scenarios above
// only prove the pure helper is correct; they say nothing about whether `mergeBatchTracked`'s own call
// site (sessions/service.ts) actually GATES its `removeWorktree` call on it. A real AST-shape check
// (mirroring merge-quarantine-boot-hardening.mjs's own ITEM-8 technique — position/shape in the AST, never
// a fixed character-offset slice, so a comment-only edit can't flip it) — finds the `removeWorktree(` call
// site that is itself GUARDED by an `if (...)` condition (the ONE such site: `gcWorktreeDir`'s own call
// runs unconditionally, every earlier check in that function already `return`ed before reaching it) and
// WALKS that condition's own AST for a real CallExpression whose callee is the identifier
// `safeToRemoveBatchWorktree` — round 1 used `getText().includes(...)`/a regex instead, which a comment
// merely CONTAINING that string inside the if-condition's own source span could spoof; a real
// CallExpression node cannot be forged by a comment.
//
// Run: 1) build daemon (pnpm build), 2) node test/batch-worktree-removal-live-recheck.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { requireHermeticEnv } from "./_guard.mjs";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";

// HERMETICITY (card 500fe2df): SCENARIO 2 below calls the real enterMergeQuarantine() directly — a real
// durable latch write under LOOM_HOME. Isolate BEFORE the dist imports below, same as every other
// hermetic test in this suite.
useOwnLoomHome("loom-bwrlr-home-");
requireHermeticEnv();

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const { safeToRemoveBatchWorktree } = await import("../dist/sessions/service.js");
const { enterMergeQuarantine, clearMergeQuarantine } = await import("../dist/git/merge-quarantine.js");

const sfx = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const repo = path.join(os.tmpdir(), `loom-bwrlr-${sfx}`);
fs.mkdirSync(repo, { recursive: true });
execFileSync("git", ["init", "-q"], { cwd: repo });

try {
  // SCENARIO 1 — ordinary case: no quarantine anywhere, snapshot correctly says safe.
  check("(1) not quarantined, snapshot=false: safe to remove", safeToRemoveBatchWorktree(repo, false) === true);

  // SCENARIO 1b — the snapshot ALONE already said unsafe (runBatchedMerge itself quarantined this batch):
  // the live re-check must never override a TRUE snapshot back to safe.
  check("(1b) snapshot=true (batch's own quarantine): NEVER safe, regardless of live state", safeToRemoveBatchWorktree(repo, true) === false);

  // SCENARIO 2 — THE GAP THIS CARD CLOSES: the snapshot says safe (false), but the LIVE state has since
  // been quarantined by an entirely separate, concurrent op. The old code (`!batchQuarantined` alone)
  // would remove anyway; the fix must refuse.
  enterMergeQuarantine(repo, "unrelated-concurrent-op", "manufactured for SCENARIO 2 — the stale-snapshot gap");
  check("(2) stale snapshot=false, but LIVE state is now quarantined: refuses (the live re-check catches it)", safeToRemoveBatchWorktree(repo, false) === false);

  // NEGATIVE CONTROL: once cleared, the identical call (same stale snapshot=false) is safe again — proves
  // SCENARIO 2's refusal was the live quarantine specifically, not some unrelated defect.
  clearMergeQuarantine(repo);
  check("(2) control: once cleared, the SAME stale-false-snapshot call is safe again", safeToRemoveBatchWorktree(repo, false) === true);

  // --- SCENARIO CALL-SITE-PIN — the real service.ts call site must actually gate on the helper ---
  const servicePath = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "sessions", "service.ts");
  const source = fs.readFileSync(servicePath, "utf8");
  const sourceFile = ts.createSourceFile(servicePath, source, ts.ScriptTarget.Latest, true);

  const removeWorktreeCalls = [];
  const visit = (node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "removeWorktree") {
      removeWorktreeCalls.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  check("(pin) precondition: found at least one removeWorktree( call site in service.ts", removeWorktreeCalls.length > 0);

  // The batch call site is the one that removes `batchWorktreePath`; other calls (some inside an `if` of their
  // own) are not what this pins. Its nearest enclosing IfStatement is the guard.
  const nearestEnclosingIf = (node) => {
    let cur = node.parent;
    while (cur) {
      if (ts.isIfStatement(cur)) return cur;
      cur = cur.parent;
    }
    return undefined;
  };
  const batchCalls = removeWorktreeCalls
    .filter((call) => call.arguments.some((a) => ts.isIdentifier(a) && a.text === "batchWorktreePath"));
  check("(pin) exactly ONE removeWorktree( call site removes batchWorktreePath", batchCalls.length === 1);
  const guardedCalls = batchCalls
    .map((call) => ({ call, ifStmt: nearestEnclosingIf(call) }))
    .filter((x) => x.ifStmt !== undefined);
  check("(pin) ... and it is guarded by an if-condition", guardedCalls.length === 1);

  // Walk the guarding condition's OWN AST subtree for a real CallExpression whose callee is the
  // `safeToRemoveBatchWorktree` identifier — never a text/regex scan (round 1's own nitpick: a comment
  // merely containing that string inside the if-condition's source span could spoof a `getText()` regex;
  // a real CallExpression node cannot be forged by a comment).
  const conditionCallsHelper = (node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "safeToRemoveBatchWorktree") {
      return true;
    }
    let found = false;
    ts.forEachChild(node, (child) => { if (!found && conditionCallsHelper(child)) found = true; });
    return found;
  };
  check(
    "(pin) THE REGRESSION THIS CATCHES: that guarding condition contains a REAL CallExpression to safeToRemoveBatchWorktree( — reverting it to a bare `!batchQuarantined` (no helper call) fails this check",
    !!guardedCalls[0] && conditionCallsHelper(guardedCalls[0].ifStmt.expression),
  );

  // SPOOF-RESISTANCE PROOF (the exact nitpick this round fixes): a condition whose source span merely
  // CONTAINS the helper's name inside a comment — never calling it — must NOT satisfy the AST walk, even
  // though a `getText()` regex (round 1's own shape) would have matched it.
  const findIfExpr = (sourceText) => {
    const sf = ts.createSourceFile("spoof-check.ts", sourceText, ts.ScriptTarget.Latest, true);
    let expr;
    const find = (node) => { if (ts.isIfStatement(node) && !expr) expr = node.expression; ts.forEachChild(node, find); };
    find(sf);
    return expr;
  };
  const spoofedExpr = findIfExpr("if (batchWorktreePath && !batchQuarantined /* safeToRemoveBatchWorktree( */) { removeWorktree(); }");
  check("(pin) spoof-resistance: a comment merely CONTAINING the helper's name does NOT satisfy the AST walk (round 1's getText()-regex would have wrongly passed this)", !conditionCallsHelper(spoofedExpr));

  // Positive control on the walk itself: a genuine CallExpression to the helper DOES satisfy it.
  const realExpr = findIfExpr("if (batchWorktreePath && safeToRemoveBatchWorktree(finalRepoPath, batchQuarantined)) { removeWorktree(); }");
  check("(pin) positive control: a genuine CallExpression to the helper DOES satisfy the AST walk", conditionCallsHelper(realExpr));
} finally {
  try { fs.rmSync(repo, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) FAILED.`);
process.exit(failures === 0 ? 0 : 1);
