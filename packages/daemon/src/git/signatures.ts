/**
 * `merge.verifySignatures` for a landing. Loom moves the owner's checkout to a commit it prepared itself,
 * which nobody signed, so it makes git's own check on each branch TIP and only then switches it off for that
 * one commit (git/merge-args.ts).
 *
 * @decision cb762c4b — never switch the check off for a commit a worker wrote, and never accept a tip git's own
 * merge would refuse: missing, bad, unverifiable, untrusted or below `gpg.minTrustLevel`.
 */
import { gitExitOf, GitUnansweredError, isSilentGitExit } from "./bounded.js";
import type { RawGit } from "./forward-preflight.js";
import { readSetting } from "./merge-args.js";

/** What is asked of a tip; undefined = the repository does not ask for signatures. */
export interface SignatureRule { minTrust: string }

/** git takes an unambiguous abbreviation of a long option. */
const names = (token: string, option: string, shortest: number): boolean => token.length >= shortest && option.startsWith(token);

/** Whether a merge onto `branch` (empty = detached) verifies signatures: its `mergeoptions` win over the key. */
export async function signatureRule(raw: RawGit, branch: string): Promise<SignatureRule | undefined> {
  let asked: boolean | undefined;
  for (const token of branch === "" ? [] : (await readSetting(raw, `branch.${branch}.mergeoptions`)).split(/\s+/)) {
    if (names(token, "--verify-signatures", "--verify-s".length)) asked = true;
    else if (names(token, "--no-verify-signatures", "--no-verify-s".length)) asked = false;
  }
  if (asked === undefined) {
    const set = (await raw(["config", "--type=bool", "--default=false", "--get", "merge.verifySignatures"])).trim();
    // @decision ba4a3a35 — never `!== "true"` alone: empty output would let an unsigned tip land.
    if (set !== "true" && set !== "false") throw new GitUnansweredError("the git setting merge.verifySignatures");
    asked = set === "true";
  }
  return asked ? { minTrust: (await readSetting(raw, "gpg.mintrustlevel")).toLowerCase() } : undefined;
}

/** git's `%G?` letters other than `G` and `U`. */
const BAD_SIGNATURE: Record<string, string> = {
  N: "has no signature",
  B: "has a BAD signature",
  E: "has a signature that cannot be checked (the signer's key is not known here)",
  X: "has an expired signature",
  Y: "is signed with an expired key",
  R: "is signed with a revoked key",
};

/**
 * Why git's merge would refuse `tip`, or undefined when it would take it. `verify` must report a failing exit
 * as such (`killableCanonicalRaw`): simple-git drops the code, and takes a quiet failure for success.
 */
export async function signatureRefusal(raw: RawGit, verify: RawGit, tip: string, rule: SignatureRule): Promise<string | undefined> {
  const out = await raw(["log", "-1", "--no-show-signature", "--format=%G?", "--end-of-options", tip]);
  const letter = out.trim();
  // `%G?` always prints a letter, `N` for an unsigned commit.
  if (letter === "") throw new GitUnansweredError("whether the branch's tip is signed");
  const refused = (what: string) => `the repository asks for signed commits (merge.verifySignatures), and the branch's tip ${tip.slice(0, 8)} ${what}`;
  if (letter !== "G" && letter !== "U") return refused(BAD_SIGNATURE[letter] ?? "has no signature git accepts");
  // `U` is a good signature of unknown trust: a merge takes it only where the configured minimum is that low.
  const untrusted = refused(`has a signature that is not trusted${rule.minTrust ? ` (gpg.minTrustLevel is ${rule.minTrust})` : ""}`);
  if (letter === "U" && rule.minTrust !== "undefined" && rule.minTrust !== "never") return untrusted;
  try {
    await verify(["verify-commit", tip]);
  } catch (e) {
    if (!gitExitOf(e)) throw e;
    // @decision ba4a3a35 — a silent exit is no answer, never "not trusted".
    if (isSilentGitExit(e)) throw new GitUnansweredError("whether the signature verifies");
    return untrusted;
  }
  return undefined;
}
