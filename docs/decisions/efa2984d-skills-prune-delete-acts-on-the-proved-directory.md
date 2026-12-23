# efa2984d — deletes and writes under a worker's `.claude` re-verify a contained proof and act on the proved path

`skills/inject.ts` proved once that a worktree's `.claude` and `.claude/skills` resolve inside the worktree, then handed the LEXICAL `<cwd>/.claude/skills` to every later step. A junction/symlink planted there (a committed git symlink, a junction made by hand) could steer a recursive `rmSync`, a skill copy or a manifest/sidecar write outside the worktree, and the content-fingerprint gate does not help: it reads through the same link and the sidecar that records the fingerprint is worker-writable.

## Threat model (what this does and does not guard)

- **Guarded: a STATIC plant.** A link that is simply in place when a Loom pass runs: a resume, a recycle, another session's spawn, a human-triggered readopt. Such a pass must fail closed: nothing outside the worktree is deleted, overwritten or created, and the refusal is logged (site + reason code only, never content).
- **Out of scope: a race by a concurrent same-user process.** Every remaining exploit (a swap landing in the syscall gap between the last verify and the `rmSync`/`renameSync`; a swap during the path-based `rmSync` walk or the exclusive-create copy walk; the win in `writeJsonAtomic`'s tmp+rename, which OVERWRITES the destination when the race is won, not only creates) needs a process owned by the worker and racing Loom's syscalls. A worker that can run such a process can already delete or overwrite the victim directly as the same OS user (decision `37310431`: Bash deny is a text heuristic, not an OS boundary), so race-hardening adds no protection against it. A rename-aside delete into a Loom trash dir was tried and REVERTED for exactly that reason: it bought nothing against that worker and regressed placement (EXDEV, or one open read handle on Windows, froze a skill at old content, dropped its claim and left a `.loom-tmp`), while the plain `rmSync` succeeded in the same probe.

## What the code does

- **Proof** (`proveSkillsTarget`, after the target exists): `realpath` of cwd, `.claude`, `.claude/skills` is taken ONCE; containment inside cwd is checked on exactly those stored values (`.claude/skills` need not be a child of `.claude`: a link to another directory in the same repo, e.g. `../.agents/skills`, is delivered through, while one leaving the repo is refused); their dev/ino (BigInt, an NTFS file index is 64-bit) is read by `lstat` of those same real paths, so a link swapped in afterwards reads as a link and fails the proof. There is no second resolution between the check and what is stored.
- **Verify** (`verifySkillsProof`): re-checks both realpaths and both identities immediately before each destructive step or write; synchronous, a handful of `realpath`/`lstat` calls, never a fingerprint.
- **Delete** (`removeProvedEntry`, the ONLY recursive delete): verify, then `rmSync` of `<proof.targetReal>/<name>`. The prune and dead-claim sites also pin the entry to the dev/ino read around its fingerprint, so a dir that is not the fingerprinted one (or is a link) is kept. Node's recursive `rmSync` unlinks a nested link or junction instead of following it (checked directly in `skills-prune-swap-race.mjs` T3 on this host), so a link planted INSIDE a skill dir removes only the link.
- **Writes** (`writeProvedJson`): the manifest and fingerprints sidecar (injection and readopt) verify right before and write under the proved dir, never the lexical path. The permission-strip and obsidian-fragment tmp write/rename, `copySkillAtomic`'s copy and rename, and the quarantine steps verify first the same way.
- **A failed or refused delete / re-copy keeps its claim.** A prune that is refused or fails (EBUSY/EPERM) keeps the name in the session's manifest entry. A re-copy of an already-claimed skill that fails (a lock on the old copy) also keeps the claim, so the next pass does not read the still-present dir as "the repo's own" and skip it for ever; `injectSkills` throws its existing "failed to deliver N skill(s)", and `<name>.loom-tmp` is cleaned up on failure. **When no file was deleted**, the next healthy pass retries the prune, and a failing re-copy throws on every pass until a copy succeeds. A partial delete behaves differently (Residuals). Tests: `skills-prune-swap-race.mjs` (F1, F2, F3).

## Residuals

- The race window above is accepted (out of scope), not closed.
- **A partial delete freezes the leftover.** `rmSync` can remove some of a skill dir and then throw (a locked `SKILL.md` beside `references/`). The claim is kept by that pass, but on the next one the remainder no longer matches the fingerprint, so it is released as `modified` and the claim is dropped: the half-deleted copy stays on disk, is neither pruned nor refreshed, and no later pass throws for it. A human has to remove it or re-adopt it. Mainline has the same freeze. Loosening the fingerprint gate to retry it is rejected: the gate cannot tell an interrupted delete from a hand edit, so it would delete real edits.
- A pruned skill dir that fingerprints as Loom's own but cannot be pinned (a link to identical content) is kept, released as `modified`, and its claim dropped.
- A refusal at `place-rename` comes after the previous copy was retired, so the old copy is gone and the new one sits in `<name>.loom-tmp`; the next pass re-copies (the pre-existing rm-then-rename window).
- The quarantine step renames the undeliverable `dest` into `.claude/.loom-quarantined-skills/<name>` after only a verify; that directory sits under the worker-writable `.claude`, so a plant of that dir itself is caught only by the intermediate-link check, not by an identity pin, and a lost race there is out of scope as above.
- The dead-claim cleanup (worktree cwd) has no claim to keep: the dead session's manifest entry is dropped before the delete, so a failed delete there leaves an orphan dir (pre-existing).
- `hideFromGit` writes under the git dir, not `.claude`, and is unchanged.

## Do not

- Do not call `fs.rmSync`/`renameSync`/`writeJsonAtomic` on a path under a session's `.claude` directly; go through `removeProvedEntry` / `resolveProvedPath` / `writeProvedJson`, and never copy the verify logic into a second function.
- Do not reintroduce a rename-aside delete, a trash dir under `LOOM_HOME`, or an age sweep for it. It was reverted: it guards only a racing same-user process (out of scope) and regressed placement on EXDEV and on a held read handle.
- Do not read "act on the proved realpath" as the protection: for a plain tree the proved path is character-identical to the live one and the OS resolves it through a planted junction. The containment check on the stored values and the realpath + dev/ino compare in `verifySkillsProof` are the checks.
- Do not resolve a path twice in `proveSkillsTarget` (containment check on one resolution, stored value from another).
- Do not compare dev/ino as Numbers; read with `{ bigint: true }`.
- Do not re-fingerprint inside the verify; it is on the placement hot path.
- Do not drop a claim when a prune or a re-copy fails; keep it so the next pass retries, and keep surfacing the failure.
- Do not bypass or loosen the fingerprint gate to retry a partial delete.
- Do not require `.claude/skills` to resolve to a child of `.claude`; containment inside cwd is the check.
- Do not retry a refused (proof) delete inside `copySkillAtomic`'s 3-attempt loop; only a failed delete is retried.
- Do not log directory content or fingerprints on a refusal; site label and reason code only.
- Do not set `skillsProofTestHooks` outside a test.

## Rust port (note only)

`loom-skills` removes through `fs_guard::remove_tree(_capped)(root, comps)`: each component is `symlink_metadata`-checked immediately before the delete, rooted at a `Placement` built from canonicalized `.claude`/`.claude/skills`. Under the SAME threat model as above that is the same re-verify-before-delete shape. It lacks the dev/ino pin that this fix adds for the prune and dead-claim sites, and whether its canonicalize-then-split in `resolve_blocking` has the two-resolution shape the TS proof had was not checked here. Card 3562ce8f adopts this threat model.

Tests: `skills-prune-swap-race.mjs`, `skills-released-readopt.mjs` (section 15, both readopt layers).
