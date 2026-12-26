# e06fa256 — child output is masked where it is captured for display, and stays raw where it decides something

A child process's output reaches logs, API answers, the gate history and agents' prompts. It can carry a credential (a registry URL with userinfo, a `_authToken=` line, a hook that prints the push URL). One masker, `security/mask-credentials.ts`, is applied where each tail is captured. Its rules are shared with the Rust port (card b2da0f96 there; card e6d8415b brought TypeScript level, card b992a91a put it ahead: returns and codes).

## Do not

- Do not change text that holds no credential: gate output is data that tests and people read.
- Do not mask what a verdict, the content selection or the retry reads: select on raw text, mask the string that is shown.
- Do not mask a cut fragment on its own: it may have lost the `scheme://` or the key. Judge it joined to what the cut took off.
- Do not mask after a slice or a cap: a URL cut before its `@` is not recognised.
- Do not strip a line and then mask it: use `maskCutStripped`, or stripping can join a word to `_auth`.
- Do not replace anything before all spans are known: mask the union of userinfo, assignment values and query values.
- Do not change a rule without its rows in `packages/daemon/test/fixtures/mask-rows.json`, and copy that file, never edit it.
- Do not let reading a gate tracker change it: a timeout reads before the kill, and output that arrives during the kill continues the same line.
- Do not put child output into a prompt with a live `[loom:` frame, or into a log with a line that starts at column one.
- Do not mark a run whose `=` a sequence holds: the strip then takes other text, and can show what follows.
- Do not split text at every `\r` before masking it: split at `LINE_BREAK`, or a password in front of a return is masked without the `@` behind it.
- Do not turn returns into line feeds before the masking (`scrubLines`).
- Do not mask an authority for the return alone: `host:8080` in front of one, and `${port}` in front of a CRLF, are ordinary text.
- Do not treat the masking as complete: see "Not recognised".

## Where it is masked

- Gate and self-check results: the plain tail, the failing test's name, the `FAILURES:` block and the first-failure window (`orchestration/gate-runner.ts`).
- Remote-host runs: the result tail (`hosts/remote-run.ts`), line by line.
- The deploy and importer-check build step (`orchestration/restart.ts`), every exit.
- The pinned npm install's and the shared Python venv's `errorTail`.
- A git error's one line (`gitError`, which picks it from `scrubLastWritten`: of a line written over with `\r`, the first part that begins `error:` or `fatal:`, behind an optional `remote:`, else the last that is neither blank nor a bare `remote:`, because git writes over a hook's lone `\r`. A reason without `error:` or `fatal:` can still be lost: `reason\rhint` shows `hint`, and one that ends in a lone `\r`, such as `denied by policy 42\r`, gives `To <url>` or git's `error: failed to push some refs`. An `error:` part that is not the reason can also win: `reason\rerror: 0 warnings` shows the count. Both are accepted: without a word that marks it, a reason cannot be told from the progress text a `\r` writes over, and choosing among several `error:` parts would be a guess about what a hook meant) and a work-tree refusal (`git/writer.ts`).
- The name of a merge driver, which is the repository's text, in both refusals that print it (`git/bounded.ts`, `maskName`). It is shown as written, control characters and all, so that a person can find the key it names, but for what is a credential as written, without its sequences, without its controls, or without both. It is never shown stripped: stripping can take the `?` that marks one of two secrets.
- Worktree provisioning's log lines and names (`git/provision-mask.ts` re-exports the same functions).

Multi-line output in the daemon log goes through `quoteLines`. In notices it goes through `neutraliseLoomFrames` or `neutraliseOneLineText`. The dist-importer check's build reason is neutralised at the notice only.

## What is masked

Keys are compared without case. `test/fixtures/mask-rows.json` holds these row by row.

| Masked | Rule |
| --- | --- |
| URL userinfo | `//user:pass@host`, up to the LAST `@` of the authority. A quote ends an authority only before `,`, `}` or `]`. An empty userinfo and `git` stay. |
| URL userinfo cut by a return before its `@` | decided by what stands behind the return, see "Returns" |
| `_authToken=`, `_password=` | wherever they stand |
| `_auth=` | unless it ends a word: a letter or digit before it (`needs_auth=true`), except one that closes an escape or a terminal code |
| `token`, `access_token`, `private_token`, `auth_token`, `authToken`, `api_key`, `refresh_token`, `id_token`, `client_secret`, `X-Amz-Signature`, `X-Amz-Security-Token`, `X-Goog-Signature` | after `?`, `&`, `&amp;` or `;`; blanks may stand around `=` except after `;` |
| `sig` | after `?`, `&`, `&amp;` |
| `access_token`, `id_token` | also after `#`, without blanks |

The query keys `key`, `code`, `password`, `Signature`, `apikey` and `api-key` stay readable on purpose.

`scrub`, `scrubLines` and `scrubLastWritten` mark the `_auth` keys (U+FFFF), strip sequences and controls, mask, unmark and mask once more. `maskCredentials` and `maskCut` strip nothing. A value ends at white space or a quote (`&` too for a query value); the byte-order mark and U+0085 end none.

Codes may stand between `=` and a value: any CSI (`ESC [` or U+009B, parameters, a final character), an `ESC (` designation, SO and SI (`tput sgr0` writes these). They are passed over when a blank or a quote follows, for all four key forms and after a lost start; after `;` and `#` blanks are passed only behind such a code. A code directly before the value is the value's start. No OSC is passed: its payload has no bound, and a repeated key would rescan it.

The stripping functions would take out the codes that say a blank is no source text, so each run of codes between `=` and a blank or quote is replaced by a noncharacter first and taken out after the masking. The noncharacter is one the text does not hold (U+FFFE, then U+FDD0 to U+FDEF), so none of the text's own is removed; a text that holds all of them gets no mark. No run that holds an `@` (a code's final character) is marked: the gate's own stripping leaves such a code in, and its `@` may be what makes the text in front a userinfo. No run is marked behind an `=` that itself stands inside a sequence: the run's ESC may be what ends an unfinished title there, or the `=` may belong to an unfinished CSI and be stripped with it. Behind any other `=` no sequence is open, so the marked and the unmarked text are stripped at the same places. `test/mask-rows.mjs` checks on generated text that nothing hidden without marks is readable with them. An `ESC (B` in such a run leaves with it, where stripping alone left `(B` behind.

When a cut took the start of a line (`withoutLostStart`) and the first word left is only a code or a piece of one (`36m`), the word behind a blank or quote goes with it: the `=` may be what was cut off.

The run before a value is walked by hand, so it has no length limit: one repeating pattern threw `RangeError` at 8 MiB, and a masker that throws loses the error it formats.

## Returns

A hook that reads a password from a CRLF file prints `https://bot:PASSWORD<CR>@host`. The return ends the authority, so nothing said the word in front was userinfo. From a remote hook git writes it as `PASSWORD`, blanks or `ESC [K`, `<CR>remote: @host`. Behind the return, past blanks, codes, further returns and `remote: `:

- `@`: everything in front of it is userinfo and is masked, also when that part already holds an `@` (a password's own);
- `:` (the return split a user name from its password): the password is masked, and the user name too when it holds an `@` (an e-mail address);
- the end of the text (cut, last chunk, stream closed): an authority `user:password` is masked, not a port of 1 to 5 digits (with closing punctuation) and not a bracketed address. A line feed is not the end, so CRLF text is unchanged;
- anything else: unchanged.

`LINE_BREAK` keeps a return of the first two kinds inside its line, for the gate's line splitter and for `maskCut`. The gate's ring also carries a character that two chunks split over to the kept side: decoded apart, half a U+009B hid a colour code.

The price: `https://host:8080<CR>@scope`, `https://bot:x@host<CR>@scope`, `//host<CR>@param`, `//@ts-ignore<CR>@Component()` and `ssh://git@host<CR>@scope` are masked up to the return (a lone return only), and a gate read taken between the `\r` and the `\n` of `http://127.0.0.1:${port}` masks it.

The look back that decides whether a letter closes an escape is linear by construction, not bounded: the escapes are read from the six characters before the key, and the walk back over a terminal code crosses parameter characters only (`0x20`–`0x3F`), so no two walks overlap.

A gate line is also joined with what follows a lone return in front of `@` or `:`: `PASS a<CR>: error ...` is one PASS line, and a cargo header with `<CR>@` behind it is not recognised. Only the names a gate reports and its retry are touched; the exit code still decides the gate. In the same way `FAILURES:<CR>@...` no longer starts the failure block, so the whole block is missing from the answer.

## Lines a person reads that are now hidden or changed

Kept as the table has them: hiding one word too many in a code line is acceptable, a shown secret is not.

- `a&&token===null` shows `a&&token=***`. Only a second `=` directly behind the first, with no third, reads as a comparison, and JavaScript writes three.
- Minified `i++;token=next()` shows `;token=***`. Only the spaced form (`;token = next()`) is read as code.
- `&token==X`, and `&token== X` too, is shown: a second `=` directly after a plain `&`'s first reads as a comparison, whatever follows but a third.
- A text's own U+FFFF is removed by the three stripping functions and by `maskCutStripped`: it is the mark, and could split a key.
- `scrub` removes whole terminal sequences from a name, not only their control characters. Removing a sequence can take the character that marks a key: in `ESC [ ?token=X`, a terminal code somebody left unfinished, the code takes `?t`, and `X` is shown. Accepted: it takes a broken code written into a name, and `scrub` serves only names.

## Where TypeScript differs from the Rust port

- The rules for codes before a value and for returns are ahead of the Rust table: Rust owes them and its rows, which stand in `test/mask-rows.mjs`.
- `maskCutStripped` is TypeScript's own, and the shared table does not cover it. The gate runner strips colour codes from a line itself (the failing test's name and the first-failure window), so it marks the keys before that strip.
- `dropCutLine`, `quoteLines` and `createMaskedTail` have no rows.
- `scrubLastWritten` calls a part blank by JavaScript's `trim`, which counts a byte-order mark.

## What stays raw, and why

- The spill file: it is the full record on the owner's own disk, and a masked copy would hide what really ran. This is a named residual: the file holds whatever the child printed.
- `failTierResult()` and `failTierAllResults()`: the retry reads file names from them.
- Verdicts, exit codes and the lines that are selected.

## Accepted differences

- A line that a bounded capture cut is shown whole, including the part the cut had dropped, once joined masking changed it.
- When what the cut took off is longer than 4096 characters, the fragment loses its first word, then, as long as an `=` follows, that `=` with its blanks and quotes and the word after it. A line without a credential is then not byte-identical. The rest of the line is kept, because it may be the only failure text there is.
- The restart, venv and npm-pinned tails drop a cut first line whole. A last line longer than the cap is therefore withheld entirely.

## Known limit: two streams in one buffer

The gate runner, the restart build step, the venv and npm-pinned installs and worktree provisioning feed stdout and stderr chunks into ONE buffer. A line of one stream that arrives inside a credential of the other splits it, and both halves are shown (`https://bob:SEC`, a warning line, `RET@host`). No masking rule can repair that; the capture has to keep whole lines per stream. Card 6f8f88ba. The remote-host tail already merges whole lines.

## Not recognised

A bare token, an `NPM_TOKEN=`-style variable, a `Bearer` header, `--password x`, a JSON key, a `key: value` form, a quoted value holding a space (masked up to it), a value in backslash-escaped quotes, a scp or proxy form without `//`, `http:///u:p@h`, a JSON-escaped `https:\/\/`, a percent-encoded URL, userinfo holding a space, a line break, `/`, `?` or `#`, a key cut from its value, a key split by a control whose removal also joins it to a word, `\u0026token=`, `?token[]=`, a zero-width character between a key and its `=`, and, in gate output, a colour code inside a key or a URL.

A `\r` ends a value, so what follows it there is kept. Around a userinfo these are still shown: a line feed (or a CRLF) between password and `@`; a return inside the password; with nothing behind the return, a token without `:`, an all-digit password, a password whose user name was split off by a return too, or an unfinished `remote:`; a password cut before any return; a gate ring cut that falls between a user name's return and its `:`; and past `LINE_BREAK`'s bounds (8 returns or codes, 64 blanks); with nothing behind the return, a password that holds `@` (what follows its `@` reads as the host); a no-break space in front of the return, or a tab or byte-order mark behind it; `remote:` followed by two blanks; and, in the functions that strip nothing, an OSC behind the return. In a gate line, `;token=` inside an unfinished title gets no mark, so its value is shown as before card b992a91a. U+2028 and a CSI holding `?` inside a password hide it from the functions that strip nothing. A U+009D opens a terminal title with no end here: stripping drops the rest of its line.

A cut that falls inside a colour code can show the value behind it where the piece left does not end in `m`, or `maskCutStripped` strips the two halves apart. A fragment with a lost start that begins with a quote and a blank (`" X`) keeps the value: the quote is taken for the first word.

A remote run appends a newline to a stderr line over 64 KiB, so a credential that spans that point passes.

## Left out

- Raw error and git text in `[loom:merge-unknown]`, in `gate errored:` and in git-derived reasons: card 9a7fe016.
- The vault committer's push and git errors: card 2f95c2eb.
- A push outcome stored before card b992a91a (`.git/loom-push-outcome.json`) holds the text as it was shown then; the vault push check reads it back and logs it without masking it again.
- One-line push errors lose everything after the first line: card c72dcf99.
- Codescape's output tails and `loom update`'s own log.
