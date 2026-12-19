# eae46e99 — the current-plan kickoff injection: resolver and config, no delivery wiring

Rust sibling of primary card `70b6470b` (`feat(orchestration): inject a project's current-plan file at kickoff`). The reference is this repo's
own copy (`packages/daemon/src`, primary `313af3816`): `sessions/current-plan.ts`, `OrchestrationConfig.kickoffPlanFile` (`shared/src/config.ts:706`),
the validators (`mcp/platform.ts:307-315`, `:645`) and the delivery sites in `sessions/service.ts`.

## What this card ships

- `orchestration.kickoffPlanFile` (default `""`) in `loom-contract`: settable by the human REST PATCH and the elevated Lead's `project_configure`,
  clearable by both (`""`), REJECTED on every agent surface (the agent schema omits it, so it is an unrecognised key).
- `loom_contract::current_plan`: the pure text rules (path problems, UTF-16 truncation, control stripping, the frame neutraliser, the block).
- `loom::current_plan`: the read-time confinement and read, `resolve_current_plan_block(&Project, &PlanEnv) -> Option<String>`.
- `loom::canonical_git`: the isolated git the resolver's `check-ignore` and `rev-parse` run through.
- `loom_pty::handle_stat` and a link count on `FileStat` (the hardlink refusal, on both OSes).

## What this card does NOT ship: the delivery boundaries

No Rust kickoff builder, `worker_spawn`, recycle, unpark nudge, wake resume or webhook ingress exists, so nothing calls the resolver yet. Each
boundary carries the same obligation: call `resolve_current_plan_block` ASYNC before the synchronous spawn window (never inside `resume()`), and
stay byte-identical when it returns `None`. Owners: composer incl. plan-before-memory-digest, `worker_spawn`/`worker_recycle`/`recycle_me`, the
REST fresh start: `4da0f214`. Fresh-start prefetch rules: `9b9a1c4c`. Unpark/resume nudge (manager instruction FIRST, plan appended to the SAME
text): `60b192b7`. Timed park wake (plan read AFTER the resume, queued ahead of the wake's own note; the claim-to-note crash window stays an
accepted residual): `2fbc4cf3`. Manager recycle: `c8047eaa`. Codex gets the same text, since kickoff is a post-ready `submit()` on both harnesses:
`c5da447f`.

## Verdicts on the TS decisions

| Record | Verdict | Note |
| --- | --- | --- |
| 70b6470b rulings 1-7 (session-start boundaries only, primary working tree, human-only path, 8000-char cap, block order, codex same text, unset byte-identical) | KEEP | Boundaries are obligations above; the rest is ported. |
| ruling 3's class `too-large-truncated` | OBSOLETE | Truncation is in-band (`[truncated: showing N of M chars]`); the classes are missing, outside-repo, ignored, not-a-file, hardlinked, unreadable. |
| CR M1-M7, N1-N4 (wake read after the resume; unpark read before the refusals; hardlink; path forging; fence; webhook gap) | KEEP | M1/M2/M6 are delivery obligations; M3, M4, M5, N3 are tested here. |
| CR round 2 MAJOR (fence bypass) | KEEP, neutraliser since UPDATED by card `14015517` | `neutralise_loom_frames` prefixes every `[loom:`/`[/loom:` with no line anchor; the strip set, the U+FF3B fold and the match rules were replaced by the projection design in `docs/decisions/14015517-*.md`. |
| `356538ef` canonical git isolation | KEEP (subset) | See the table below. |
| `3a5c5d4a` commondir trust | UPDATE | The pin is consulted FIRST, as in the reference (`PlanEnv.store` prefetch; the live `trusted_toplevel` walk must equal it); only the shapes a primary checkout has are checked without one. |
| `62c4953a` stale `index.lock` refusal | OBSOLETE here | `check-ignore` and `rev-parse` never write the index. |
| `306dd105` unpinned probes need the repo-location env absent | KEEP | Applied, which the reference's `canonicalGit` itself does not do (below). |
| Windows file identity rests on `ino` | UPDATE (stronger) | Both reads here are by HANDLE, so `dev` is real on both and is compared; the reference compares it only when both sides are non-zero. |
| M3: a hardlink is read, TOCTOU | KEEP as residual | The link count is checked before the ignore check and again on the open handle; a link made between the handle check and the read is not caught. |

## Every `canonicalGit` hardening, applied or not applicable

| Hardening (reference) | Here | Why |
| --- | --- | --- |
| `-c core.useReplaceRefs=false -c core.commitGraph=false` on every command | applied | test: a replace ref does not change `log`; the mutant removes the pair. |
| `GIT_GRAFT_FILE` / `GIT_SHALLOW_FILE` = a fresh nonexistent absolute path per call | applied; the shallow file is not hidden for the deploy-staleness reader, the only caller that opts in (`CanonicalGit::honouring_shallow`, card 5a43c478), because hiding it makes `log` and `merge-base` fail on a shallow checkout and its notice is advisory | test: fresh per call, under the sentinel dir, never created; a planted `info/grafts` does not shorten history (skipped where git ignores grafts). |
| strip `GIT_EDITOR GIT_SEQUENCE_EDITOR EDITOR GIT_PAGER PAGER GIT_EXTERNAL_DIFF` | applied | env unit test, case-insensitive on Windows only. |
| strip `GIT_CONFIG` (builtin-only) | applied | same. `GIT_CONFIG_GLOBAL`/`GIT_CONFIG_SYSTEM`/`GIT_EXEC_PATH` pass through, so the global excludes file IS honoured exactly as the reference sees it (test with `core.excludesFile`). |
| strip every `GIT_TEST_*` | applied | same. |
| strip transport keys (`GIT_ASKPASS SSH_ASKPASS GIT_SSH GIT_SSH_COMMAND GIT_PROXY_COMMAND GIT_TEMPLATE_DIR GIT_CONFIG_COUNT`) | applied | the reference strips them for the one consumer that never talks to a remote; so do these two calls. |
| `GIT_CEILING_DIRECTORIES` = the repo's parent, an ambient value appended | applied | env test (`:` and `;`). |
| merge-driver enumeration, `-c merge.<n>.driver=` blanking, post-check that every key reads empty (deny-by-default; pure reads skip it) | applied | `check-ignore` is not a named pure read, so it runs the whole check as in the reference; `rev-parse` skips it. Tests: blanked, last-wins, `=` in a name refused, valueless key live. |
| `checkCommondirTrust`: `.git` missing / a link / a FILE / a directory with `commondir` | applied | shape tests incl. a `.git` junction on Windows. |
| `checkCommondirTrust`: durable pin consult, FIRST, whatever the shape on disk | applied | `shape::check_pinned`: the live walk must succeed and equal the pin (a failed walk and a different toplevel both refuse); no pin and no `.git` refuses. Tests: a pinned subdir-bound project reads its plan; a `git init` in it after pinning is refused; a pin whose walk fails is refused. |
| `checkCommondirTrust`: `trustedMainRoot` equality, gitdir pointer grammar | not applicable | A primary checkout has a directory `.git`; a FILE `.git` is refused outright, as the reference refuses one with no `trustedMainRoot`. |
| the idle block timeout | applied, different | A wall-clock bound of 10 s over the child AND its pipe reads, so a descendant holding a pipe open cannot hold the call (test: a grandchild that holds the pipe returns at a 500 ms bound plus a small grace). The reference's simple-git returns about 50 ms after the child exits whatever a descendant holds; here such a call fails at the bound instead. The child is killed and reaped on every exit path (`Drop`). |
| abort-signal / tree kill / win-job-launcher (`spawnCanonicalGitTree`, `killableCanonicalRaw`) | not applied, NAMED RESIDUAL | `git check-ignore` runs the command named by `core.fsmonitor` (reproduced), so a hook descendant can exist. Only the git child is killed on a timeout; on Windows `Git\cmd\git.exe` is a wrapper over `mingw64` git, `sh` and the hook, and the wrapper's children survive. The command-executing config class of a shared `.git` (`core.fsmonitor` named) is the owner's accepted un-hardened residual: `docs/decisions/356538ef-*.md` "Residual and NOT hardened here", request `b0fb1e26`, card `88dedf8c`; the reference runs it too. Never give "the command spawns no hook" as a reason. |
| absolute `git.exe` on Windows (`5b50eede`) | not applicable | Rust's `Command` never searches the child's working directory; test plants a `git.exe` in the repo (Windows). |
| `detectShallowCanonicalRepo` | not applicable | Not part of `canonicalGit`; the shallow file is neutralised for the read anyway. |
| `customBinary` refusal, simple-git's unsafe-plugin flags, slow-failure log | not applicable | No simple-git; the error is returned, not logged. |
| strip `GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_NAMESPACE` | applied, beyond the reference | The reference's `canonicalGit` leaves them (its repository probes strip them); an ambient `GIT_DIR` would answer for another repository while succeeding. |
| simple-git success rule: `isTaskError = exitCode && stdErr.length` | kept for exit 1 only, stricter elsewhere | `raw` keeps the rule (a non-zero exit with empty stderr is a success; stderr emptiness is its RAW length). `is_ignored` reads the exit status itself: exit 0 ignored, exit 1 with empty stderr not ignored, exit 1 WITH stderr is `unreadable`, as simple-git throws on a non-zero exit with any stderr (an unreadable per-directory `.gitignore` gives a warning and exit 1; an unreadable `.git/info/exclude` or `core.excludesFile` gives exit 128). Declared fail-closed deviations, where simple-git would succeed: no exit code (a signal) is `unreadable`; a non-zero exit other than 1 with EMPTY stderr is `unreadable` (TS: "not ignored"); exit 0 with empty stdout is `ignored` (TS: "not ignored"). |

## Confinement order (read-time)

path problem → realpath(root) → lexical join inside root → realpath(file) (ENOENT is `missing`, anything else `unreadable`) → inside root →
no `.git` segment in the real relative path → regular file → link count 1 and a comparable (not 0,0) identity → `git check-ignore` (exit 0 ignored, exit 1 with
empty stderr not ignored, anything else `unreadable`, never read) → open (non-blocking on unix), handle stat: regular file, same identity (dev and ino; a mismatch is
labelled `hardlinked`, as in the reference), link count 1 → resolve the path again: inside the root, no `.git` segment, same identity as the handle →
read at most 1 MiB → decode, strip, cap, neutralise, stamp. The whole resolve sits under an outer 25 s timeout (`unreadable`).

## Do not

- Do not run any git for a plan read except through `canonical_git`; do not drop an applied hardening above without moving it to the
  not-applicable rows with a reason.
- Do not make a refusal throw or block a spawn: every refusal is a one-line `unavailable` note; only an unset key is `None`.
- Do not echo a path with control, invisible or `]` characters into a note; do not let the body carry a `[loom:` opener or the closing fence.
- Do not call the resolver inside `resume()` or after a synchronous spawn window has begun.
