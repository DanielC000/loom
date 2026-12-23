# e06fa256 — child output is masked where it is captured for display, and stays raw where it decides something

A child process's output reaches logs, API answers, the gate history and agents' prompts. It can carry a credential (a registry URL with userinfo, a `_authToken=` line, a hook that prints the push URL). One masker, `security/mask-credentials.ts`, is applied where each tail is captured.

## Do not

- Do not change text that holds no credential: gate output is data that tests and people read.
- Do not mask what a verdict, the content selection or the retry reads: select on raw text, mask the string that is shown.
- Do not mask a cut fragment on its own: it may have lost the `scheme://` or the key. Judge it joined to what the cut took off.
- Do not mask after a slice or a cap: a URL cut before its `@` is not recognised.
- Do not let reading a gate tracker change it: a timeout reads before the kill, and output that arrives during the kill continues the same line.
- Do not put child output into a prompt with a live `[loom:` frame, or into a log with a line that starts at column one.
- Do not treat the masking as complete: see "Not recognised".

## Where it is masked

- Gate and self-check results: the plain tail, the failing test's name, the `FAILURES:` block and the first-failure window (`orchestration/gate-runner.ts`).
- Remote-host runs: the result tail (`hosts/remote-run.ts`), line by line.
- The deploy and importer-check build step (`orchestration/restart.ts`), every exit.
- The pinned npm install's and the shared Python venv's `errorTail`.
- A git push error and a work-tree refusal (`git/writer.ts`).
- Worktree provisioning's log lines (`git/provision-mask.ts`, which re-exports the same functions).

Multi-line output in the daemon log goes through `quoteLines`. In notices it goes through `neutraliseLoomFrames` or `neutraliseOneLineText`. The dist-importer check's build reason is neutralised at the notice only.

A letter or digit before `_auth` makes it another word (`needs_auth=true` is left alone). `_authToken` and `_password` are masked wherever they stand (`x_authToken=`, `db_password=`): provisioning's refusals rely on it. This is the one thing the previous provisioning masker hid and this one shows: a value behind a letter or digit right before `_auth`. That holds for worktree install logs and refusals too.

## What stays raw, and why

- The spill file: it is the full record on the owner's own disk, and a masked copy would hide what really ran. This is a named residual: the file holds whatever the child printed.
- `failTierResult()` and `failTierAllResults()`: the retry reads file names from them.
- Verdicts, exit codes and the lines that are selected.

## Accepted differences

- A line that a bounded capture cut is shown whole, including the part the cut had dropped, once joined masking changed it.
- When what the cut took off is longer than 4096 characters, the fragment loses its first word, then an `=` with its blanks and quotes and the word after it. A line without a credential is then not byte-identical. The rest of the line is kept, because it may be the only failure text there is.
- The restart, venv and npm-pinned tails drop a cut first line whole. A last line longer than the cap is therefore withheld entirely.
- The masker began as the Rust port's `provision/mask.rs` and now differs: it leaves an empty userinfo and a plain `git@` readable.

## Not recognised

A bare token, an `NPM_TOKEN=`-style variable, a `Bearer` header, `--password x`, a JSON key, a `key: value` form, a quoted value holding a space, a scp or proxy form without `//`, a JSON-escaped `https:\/\/`, a percent-encoded URL, userinfo holding a space, a line break, `/`, `?` or `#`, a key cut from its value, and, in gate output, a colour code inside a key or a URL.

A remote run appends a newline to a stderr line over 64 KiB, so a credential that spans that point passes.

## Left out

- Raw error and git text in `[loom:merge-unknown]`, in `gate errored:` and in git-derived reasons: card 9a7fe016.
- The vault committer's push and git errors: card 2f95c2eb.
- One-line push errors lose everything after the first line: card c72dcf99.
- Codescape's output tails and `loom update`'s own log.
