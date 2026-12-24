# 81ed9147 — the automatic vault commit runs no program that only the repository's own config names

Code: `vault/repo-config.ts` (the judgement), `vault/versioner.ts` `repoConfigSteps` (the one place it is asked from). This covers the automatic vault commit only (`commitVault`, the timer, the shutdown flush). Other git calls Loom makes, on a vault-only project's repository included, keep owner decision `b0fb1e26` (record `356538ef`).

## Do not

- Do not decide from `.gitattributes`: `vault_write` can write that file, so an attribute check can be flipped after it passed. The definitions decide.
- Do not run `status`, `add` or `commit` on a vault before the judgement; `status` runs a clean filter too.
- Do not let a repository's `lfs.extension.*` pass, not even one equal to the owner's: git-lfs runs it as a command.
- Do not accept a known clean command without looking at `PATH`: a hit through a relative or empty entry, or inside the repository, disqualifies it.
- Do not drop either form of the hook switch: git 2.54 ignores `hook.<event>.enabled`, and only the by-event form covers a hook added after the listing.
- Do not put a value, or a command to paste, into the owner-facing text: a planted value must not be easy to make global.
- Do not switch filters off instead of refusing: large files or secrets would be committed as they are.
- Do not let a failed listing commit, at shutdown either.

## Rule

`git config --list --show-scope --show-origin` in the root that would be committed. Scopes `system`, `global` and `command` are the owner's; every other one, includes followed, is the repository's.

A repository value of `filter.<name>.clean` or `.process` passes only when it equals a value the owner's config sets for that key, or is one of:

- `git-lfs clean -- %f` (or the older `git-lfs clean %f`), `git-lfs filter-process`, `git-lfs filter-process --skip` (filter `lfs`), also when `git-lfs` is nowhere on `PATH`; never `git lfs …`, which a repository alias could steer;
- `"git-crypt" clean` with `--key-name=<k>` for filter `git-crypt-<k>`, or the same with an absolute path that is the file `PATH` finds (git-crypt's Windows form).

`lfs.extension.*` never passes. `lfs.storage` passes only when equal to the owner's, or when it resolves inside the repository's git folder.

Config-based hooks are switched off, not refused: `hook.<event>.enabled=false` on every vault git call, and `hook.<name>.enabled=false` for every name the listing holds. A name that cannot be spelled in `-c` (`=`, a control character, a byte that did not decode) is refused.

A refusal is the `untrusted-git-answer` episode of `e96aebf2`, per vault, retried without a file change.

## Measured (throwaway repositories, 2026-12-24)

- Before: a repository's `filter.<x>.clean` or `.process` ran through `commitVault`, the timer and `flushSync`, also through `include.path`, `includeIf`, `.git/info/attributes`, `core.attributesFile` and `config.worktree` (Linux, git 2.43). `smudge` never runs on add or commit.
- `lfs.extension.<n>.clean` in the repository ran a command with only the owner's global git-lfs (Windows, git-lfs 3.5.1). In `.lfsconfig` git-lfs ignores it.
- `lfs.storage` in the repository made `git-lfs clean` write the file's bytes outside the vault (absolute and `../`). In `.lfsconfig` ignored.
- Config hooks ran despite `core.hooksPath` and `--no-verify` (Windows, git 2.54.0 and 2.56.1): `post-index-change` on add; also `prepare-commit-msg`, `reference-transaction`, `post-commit` on commit.
- git-crypt writes its filter only into the repository's config (read in its `commands.cpp`), so "honour only global filters" would refuse every user of it.

## Accepted costs and limits

- Another filter installed per repository (`nbstripout --install`) is refused until its owner defines it globally. So is an unused definition.
- Check to use: config written between the listing and `add` or `commit` still wins, as in `e96aebf2`. A hook added in that window is stopped only on git 2.55 and later.
- The `PATH` looked at is the daemon's; git prepends its own program folders.
- A value equal to the owner's passes without the `PATH` look: the same program runs with no repository setting at all.
- git-crypt itself starts `git`; on Windows that search includes the current folder, which is the vault. Not measured (git-crypt was not available).
- `git config --show-scope` needs git 2.26; an older git commits no vault.

## Further routes (probed 2026-12-24, through `commitVault`, timer and `flushSync`)

| route | how it starts | ruling |
|---|---|---|
| lazy fetch: `remote.<p>.uploadpack`, `core.sshCommand`, `ext::` url, `core.gitProxy`, `remote.<p>.vcs` | partial-clone config and one missing object, at the first `status` | vault calls that need no network get `GIT_NO_LAZY_FETCH=1`, `GIT_ALLOW_PROTOCOL=none`, `-c core.unsetenvvars=PERL5LIB` (on Windows a repository could otherwise strip those variables). A clone lacking a needed object is refused visibly. Calls that push or fetch for the owner keep the network. |
| `merge.<x>.driver` | `git commit` replays rerere (planted `MERGE_RR` and `rr-cache`) | `-c rerere.enabled=false`; not a refusal of the key, which repositories hold for honest reasons. Cost: the automatic commit records no conflict resolution. |
| nested repository's filter | `status`, `add .` of an unmoved dirty gitlink, `commit` with nothing to commit | `status --ignore-submodules=dirty`; `add .` around the unmoved gitlinks; `commit` only with something staged or a merge to conclude. A nested repository commits as `add .` would commit it. |
| git's own cleanup: `gc.recentObjectsHook`, `gc.repackFilterTo`, `gc.pruneExpire`, a link in the git folder | auto gc/maintenance after the commit | see "Git's cleanup" below |

Planted and nothing ran: `textconv`, `diff.external`, `diff.<x>.command`, `log.showSignature`/`gpg.program`, `trailer.*`, editor/pager/askPass, `maintenance.prefetch`, alternates, `core.alternateRefsCommand`. Only read in git's source or docs, not run: `alias`, `difftool`/`mergetool`/`guitool`, `man`/`web`/`browser`/`instaweb`, `tar.*.command`, `interactive.diffFilter`, `sendemail`, `receive.*`, `submodule.<n>.update`, `uploadpack.packObjectsHook`, `http`/`credential`, git-lfs transfer agents.

The four routes above are live on `main` until this card lands and is deployed.

### Built

- Do not give a vault git call the network: `git/no-programs.ts` holds the switches. No call in `vault/versioner.ts` pushes or fetches; the pushes for the owner go through `git/writer.ts` and are unchanged.
- Do not use the switches of `git/no-programs.ts` on a call that pushes or fetches.
- Do not let `add` see an unmoved gitlink that holds a `.git`: it looks inside whatever `.gitmodules` or `diff.ignoreSubmodules` says. A moved one stays with `add`, which records it without looking and applies its own rules (git 2.54 and later leave one under `ignore=all` unstaged).
- Do not stage gitlinks with `update-index`. It was tried: it recorded what a newer `add .` leaves alone, dropped a skip-worktree entry from the index, and needed its own handling below a linked folder. `diff-files` names what moved (a skip-worktree or assume-unchanged entry never, one beyond a symbolic link always), and that leaves each of those to `add`.
- Do not run `git commit` with nothing staged and no merge to conclude: it prints the long status, which starts a git in every nested repository. The same check decides `committed`: true only when `HEAD` moved.
- Keep `--allow-empty` on that `commit`: without it, an index emptied after the check prints the status all the same. An open cherry-pick with nothing staged is not concluded.
- `status` needs `--ignore-submodules=dirty`, which beats `submodule.<n>.ignore`.
- A nested repository's name that is not UTF-8 refuses the vault: decoded, it names nothing, looks absent and would be entered.
- Keys that decide where git writes outside its folder: `gc.repackFilterTo` (cleanup only, see below) and git-lfs's `lfs.storage`. From git's config docs, the others that name an output path are not reached: `format.outputDirectory` (format-patch), `http.saveCookies` (network), `trace2.*` (owner scopes only), `fsmonitor.socketDir` (off); `core.worktree` and `extensions.refStorage` are `e96aebf2`'s.
- Accepted: a merge to conclude with nothing that `status` lists stays open, as before. It was also concluded before when only a nested work tree was dirty, which is no longer looked at.
- Accepted window: a nested `HEAD` moved back between `diff-files` and `add` would be looked into.
- No other submodule setting is passed: none stopped anything in a run.
- A partial clone's good answer is noted only after git has read what it needed, so a missing-object refusal is not cleared and re-filed on every tick.
- `.git/COMMIT_EDITMSG` is one of the parts a commit writes that `git/toplevel.ts` keeps inside the git folder.
- Rows: `test/vault-commit-routes.mjs`.

## Git's cleanup

Git's automatic cleanup deletes and writes through links in the git folder (seen with plain git 2.47 on Windows: `.git/worktrees`, `worktrees/x`, `refs/tags`, `rr-cache/x`, `info`), and runs or follows repository settings. Code: `vault/pack.ts`.

- Every vault git call carries `-c gc.auto=0 -c maintenance.auto=false`. Both: with `gc.auto=0` alone git 2.54 still runs maintenance tasks.
- Loom runs `git gc --auto` itself, after a `commitVault` commit, at most once a day per vault and daemon run, never from `flushSync`, with `-c gc.worktreePruneExpire=never` (a worktree on an unplugged drive keeps its git data).
- Only when the repository is positively clean: `.git` is not a link, no link or junction is in the git folder or common folder (walked without following; only the top-level `lfs`, link or folder, is left alone), and no `gc.*`, `maintenance.*`, `repack.*` or `pack.*` setting of its own beyond the list of booleans and capped numbers in `vault/pack.ts`. No expiry is on it: a repository's `gc.pruneExpire=now` deleted a fresh object. A huge `pack.window` or `pack.threads` made the call run into its limit. Unreadable is not clean.
- Do not pack through a linked `objects`: a store shared with a second repository lost that one's month-old objects. Limit: a vault whose `objects` was moved behind a link is committed and never packed, so it grows.
- `maintenance.auto=false` or `gc.auto=0` in any scope opts out.
- Not clean means committed as always and not packed, one log line per cause. Such a vault grows.
- Do not add the cleanup switches to the packing call, or drop them from any other: git 2.54 and 2.56.1 start nothing with both.
- Limit: a link planted between the check and `gc`.
- Limit: somebody else borrowing FROM the vault (`git clone --shared`, or their `objects` linked into the vault's `.git`) leaves no trace in the vault, so packing can remove objects only they still use, as git's own automatic packing did before.
- Limit: a submodule with a linked LFS store stops packing (the safe side).
- Git for Windows 2.54.0 and 2.56.1 no longer delete through a junction at `.git/worktrees/x` (2.47 does), so that row's plain-git control runs on older versions only. The rule holds for all of them.
- Rows: `test/vault-commit-gc.mjs`.

## Tests

Breaks a review found green, and this round's own lines. Each one, applied alone, turned a row red (Linux, git 2.43). Rows are in `vault-commit-repo-config.mjs` unless named.

| id | break | red row |
|---|---|---|
| m10927 | judge the first value of a doubled key | the owner's value, then another |
| m10928 | accept the lfs form without the `PATH` look | lfs form, a relative `PATH` entry |
| m10929 | ignore a program that links into the repository | lfs form, a link into the vault (not on an account without file links) |
| m10930 | an `lfs.extension` equal to the owner's passes | lfs.extension equal to the owner's |
| m10931 | no `~` test on `lfs.storage` | lfs.storage below the home folder |
| m10932, m10933 | drop `GIT_ALLOW_PROTOCOL` or `GIT_NO_LAZY_FETCH` | the brakes that back each other up (the values, not a fetch: either alone stops one here) |
| m10934, m10935 | drop a hook event | the brakes (the list: only git 2.55 and later honours it) |
| m10936 | a nested folder that cannot be looked at goes to `add` | EACCES: kept out of `add` |
| m10937, m10938, m10939 | a way of committing loses the hook switch by name | kill-confirmed path, identity fallback, flushSync (read from git's trace) |
| m10940 | no judgement before the first `status` | config planted after the first judgement |
| m10941, m10942 | a call loses one cleanup switch | every one carries `gc.auto=0` / `maintenance.auto=false` |
| m10943, m10944 | ignore an opt-out; accept every cleanup setting | gc: opted out; a repository's cleanup settings |
| m11010, m11151 | accept every link; walk `lfs` | gc: a link in the git folder; still packed |
| m11017 | (gone: no link in `objects` is allowed any more, so nothing is walked behind it) | gc: objects a link |
| m11011, m11012 | no worktree pin; pack on every commit | gc: unplugged worktree; does not pack again |
| m11013, m11014 | `commit` without `--allow-empty` | routes: the index emptied just before `commit` |
| m11015 | `COMMIT_EDITMSG` not kept inside | gc: a linked COMMIT_EDITMSG |
| m11016 | refuse the older lfs form | the clean command older git-lfs wrote |
| m11152 | staged check without the submodule flag | routes: a staged move under ignore=all |
| m11153, m11154, m11155 | no cap on numbers; a linked `.git` is packed; git's first line is logged | gc: the capped settings; `.git` itself a link; a failing gc |
| m11156, m11157, m11158 | a linked `objects` is allowed; no packing on the merge-eligible path; packing without the hook switches | gc: objects a link; the kill-confirmed path packed; switches the configured hook off |
| m11159 | `lfs` left alone at any depth | gc: a link at `.git/refs/heads/lfs` |
| m11160 | the owner's `gc.auto=0` is no opt-out | gc: the owner's gc.auto=0 under the repository's own gc.auto |

A second review's nine further breaks:

| break | answer |
|---|---|
| any value accepted for a number key | killed: the capped settings and `gc.auto=yes please` |
| the `gc.auto=0` opt-out ignored | m11160 (git honours the key itself only while the repository does not set its own) |
| one log line per packing instead of per cause | no row: a second packing of a vault comes a day later |
| only the common folder walked | equivalent: a linked worktree's git folder lies inside it |
| the unmerged check dropped, `commitVault` and `flushSync` | equivalent: `git commit` refuses an unmerged index itself and enters no nested repository |
| `flushSync` reports a commit without comparing `HEAD` | equivalent: with `--allow-empty` a `commit` either moves `HEAD` or fails |
| any `lstat` error leaves a nested folder to `add` | m10936 |
| the lfs form without the `PATH` look | m10928 |
