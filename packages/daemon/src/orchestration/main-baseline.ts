/**
 * Card d25d5b9a — an ADVISORY tag on a failing periodic/owed merge gate: was the same file already failing
 * on main, or did this branch bring it? Pure classification over RECORDED verdicts only (the merge-gate ring
 * `MergeGateState.recent` joined to each op's settled row and its run-summary `failedNames`); it never runs
 * anything and never changes pass/fail, `gateOwed` or the interval counter.
 *
 * No gate ever runs on main alone: every recorded red ran on some branch unioned with main. So
 * `pre-existing-on-main` really means "a DIFFERENT branch's gate, at a main base that is an ancestor of (or
 * equal to) this one, failed the same file(s)". `unknown` is the default for everything else.
 *
 * @decision d25d5b9a — never claim `introduced-by-branch` unless the covering full pass is at main's exact current sha, and never claim `pre-existing-on-main` from the same branch's own red.
 */
export type MainBaselineVerdict = "pre-existing-on-main" | "introduced-by-branch" | "unknown";

export interface MainBaseline {
  verdict: MainBaselineVerdict;
  /** One line saying exactly what the verdict rests on (or why it is `unknown`). */
  evidence: string;
  evidenceOpId?: string;
  evidenceBranch?: string;
  evidenceSha?: string;
}

/** One recorded gate verdict (a merge-gate ring entry joined to its settled op row), OLDEST first in the input. */
export interface BaselineCandidate {
  result: "pass" | "fail";
  opId: string | null;
  /** The branch whose gate produced a `fail`; absent for a batch red or any entry that does not record it. */
  branch?: string | null;
  /** The main sha the verdict is about: main HEAD when a red was recorded, the landed sha for a pass. */
  toSha: string | null;
  /** A fail's `run-summary.failedNames` (undefined = not recorded). */
  failedNames?: string[] | undefined;
  /** A pass only: whether the run covered the whole suite. A reduced/targeted/skipped/landing-check/remote row covers nothing. */
  fullCoverage?: boolean;
  /** A pass only: files that only passed on the single/multi-file retry (flaky-under-load). They are NOT covered. */
  retriedFiles?: string[];
}

const short = (s: string | null | undefined): string => (s ? s.slice(0, 8) : "?");
const unknown = (evidence: string): MainBaseline => ({ verdict: "unknown", evidence });

export async function classifyAgainstMain(p: {
  /** This failing gate's own failing test files (`undefined`/empty = not identified). */
  failing: string[] | undefined;
  thisOpId: string | null;
  thisBranch: string | null | undefined;
  /** Canonical main HEAD the failing gate ran against. */
  mainBase: string | null;
  candidates: readonly BaselineCandidate[];
  /** `ancestor` is an ancestor of, or equal to, `descendant`. */
  isAncestor: (ancestor: string, descendant: string) => Promise<boolean>;
}): Promise<MainBaseline> {
  const failing = [...new Set((p.failing ?? []).filter(Boolean))];
  if (failing.length === 0) return unknown("the failing test file(s) were not identified, so there is nothing to compare against main");
  if (!p.mainBase) return unknown("this gate's main base could not be read");
  const files = failing.join(", ");
  // Newest first: the first recorded verdict that bears on ALL the failing files decides.
  for (let i = p.candidates.length - 1; i >= 0; i--) {
    const c = p.candidates[i]!;
    if (c.opId !== null && c.opId === p.thisOpId) continue;
    if (!c.toSha) continue;
    let related: boolean;
    try { related = await p.isAncestor(c.toSha, p.mainBase); } catch { continue; }
    if (!related) continue;
    if (c.result === "pass") {
      if (!c.fullCoverage) continue;
      const retried = new Set(c.retriedFiles ?? []);
      if (failing.some((f) => retried.has(f))) continue;
      if (c.toSha === p.mainBase) {
        return { verdict: "introduced-by-branch", evidence: `introduced-by-branch (a full gate pass, op ${c.opId ?? "?"}, covered ${files} at this exact main ${short(c.toSha)}; nothing has landed on main since)`, ...(c.opId ? { evidenceOpId: c.opId } : {}), evidenceSha: c.toSha };
      }
      // Landings after that pass (ungated ones have no verdict) could equally have broken the file — attribution to the branch would be a guess.
      return { verdict: "unknown", evidence: `the last full pass covering ${files} (op ${c.opId ?? "?"}) was at main ${short(c.toSha)}, but main has moved to ${short(p.mainBase)} since; a landing in between could have introduced it`, ...(c.opId ? { evidenceOpId: c.opId } : {}), evidenceSha: c.toSha };
    }
    if (!c.branch || c.branch === p.thisBranch) continue;
    const names = new Set(c.failedNames ?? []);
    if (!failing.every((f) => names.has(f))) continue;
    return { verdict: "pre-existing-on-main", evidence: `pre-existing-on-main (same file(s) failed on ${c.branch}'s gate op ${c.opId ?? "?"} at main ${short(c.toSha)}; no gate runs on main alone, so this is a different branch's red, not a proven main-only one)`, ...(c.opId ? { evidenceOpId: c.opId } : {}), evidenceBranch: c.branch, evidenceSha: c.toSha };
  }
  return unknown(`no recorded gate verdict at an ancestor of main ${short(p.mainBase)} covers ${files} (only full passes and other branches' reds that name the file count)`);
}

/** The note line appended to the `[loom:merge-rejected]` text. */
export function mainBaselineLine(b: MainBaseline): string {
  return `\n[loom:main-baseline] ${b.verdict === "unknown" ? `unknown — ${b.evidence}` : b.evidence}. Advisory only: it changes no verdict, owed state or counter.`;
}
