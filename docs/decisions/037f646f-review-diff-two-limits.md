# 037f646f — the review diff asks for a patch only when the changed files are small enough

A branch with 4 GB of committed JSON that nobody merged made the web review route (`GET /api/sessions/:id/diff`) ask git for its whole patch each time its session view was opened. On a 424 MB patch in a test repo one request took the daemon to 1.34 GB and the answer stayed in the cache; above the general output limit the answer was `null`, shown as "no diff".

## Decision

`workerDiff` has two limits (`WORKER_DIFF_LIMITS`), for all three of its stages:

- `contentBytes`, 32 MiB: old plus new size of every changed file, plus its headers (below). Above it the patch is never asked for. It protects the daemon.
- `patchBytes`, 8 MiB: a patch above it is neither sent nor kept. It protects the web and the cache.

The answer then has the full counts, an empty `patch` and `patchOmitted` (which limit, the measured number, the limit). Under both limits it is what it was before. The web shows the reason and no risk summary.

The sizes are of files, not of the patch, on purpose: a patch cannot be sized without making it, and git makes all of it even when the daemon stops reading (see 7080d68c). So a one-line change in a file above the first limit is left out too.

Too large is an answer and is cached like any other. Accepted: a request can join a run that began just before the latest commit, and gets that run's answer. A read that failed is not cached, and a size that could not be read gives `unreadable`, not "too large". Requests for one branch that overlap share one run.

Why 32 MiB (peak memory of a fresh process that starts at about 86 MB, changed files just under the limit; 80-character lines / 2-character lines / 2-character lines with one non-Latin-1 character):

- 32 MiB: about 190 / 245 / 290 MB, 1 to 8 s.
- 64 MiB: about 290 / 390 / 485 MB, and the short-line patches took 12 to 17 s against git's 15 s bound.

## What counts, and the settings the patch call fixes

numstat measures, so the patch must not be able to say more than numstat counted.

- Every changed file, binaries and pure renames too, also adds 300 bytes plus 4 x (old path + new path, in bytes): the patch's header lines. Without it 150,000 tiny files asked for a 101 MB patch at 0.14 MiB of "content". A lower output limit on the patch call itself, which would also cover a file that grows between the size check and the patch, belongs to card 208caeb3.
- Hunk headers are not in the estimate: an artificial file of blank lines made a 224 MB patch from a 29.2 MiB estimate (peak 349 MB, 14.6 s). That limit of card 208caeb3 will cover it too.
- A damaged ref also makes git say "Needed a single revision", so the worker-tip ledger fallback takes it for a clean no. No caller reaches that line with a failure callback today.
- A file numstat gives as binary counts 0 content on both sides, and so does a pure rename or copy: the patch holds none of its content.
- Every other file with no added and no deleted line counts its size: a regular file turned into a link to the same blob is one, and the patch holds it twice (2.6 MB of file, 5.6 MB of patch). So a mere mode change of a very large file leaves the patch out: accepted.
- Every patch call of the review diff, `worker_merge`'s full patch included, passes `--no-textconv --no-ext-diff --submodule=short --no-color`: four settings. `color.ui=always` made the patch 7 to 9 times the estimate (240 MB at 30.5 MiB) and put colour codes into it. A textconv turned a binary that numstat gave as `-` into a patch of its converted text (15 MB in a test), and `diff.submodule=diff` turned a `1 1` submodule bump into the submodule's whole diff (197 B without the setting, 1.5 MB with it). `worker_merge` therefore shows content itself, never a conversion. This is about size and truth, not security (356538ef stands).
- Also run, no change needed: `diff.context` set very high (the patch can then hold a whole text file, whose size is counted) and `diff.renames=copies`.
- Gap: a large LFS file in a live worktree counts with its size on disk.

## Reading the sizes

Only the files that count are asked for, in one `cat-file --batch-check` with the names on stdin.

- Committed and merged stages: object ids from a raw diff of the two trees. A side with mode 000000 has no file, a submodule (160000) is a commit and is not asked for. A missing object is `unreadable`.
- Live worktree: canonical git refuses a raw diff against a working tree (1143e6c3), so the names numstat gives are asked as `<base>:<path>`, and the new side is the file on disk. git answers `missing` alike for a file the base never had, a submodule entry and an object that is gone, so `ls-tree` is asked about those names: no entry is size 0, mode 160000 has no size, a file entry is `unreadable`. It runs only if the sizes already read (disk and `cat-file`) are within the limit, and at most once: by path while the names fit a command line, else the whole base tree without sizes.
- git 2.51 and later answer `<object id> submodule` for a submodule entry instead of `missing` (not run here: the tests give that answer through the size seam). It is size 0. Any other unknown answer is `unreadable`.
- A name with a newline cannot be asked on a line (`cat-file -z` needs git 2.38, which Loom does not require), and a name that is not UTF-8 would look absent. Both are `unreadable`.

Both whole trees were listed before this. In a repository of 70,000 files with a 3-file diff, one call, committed / live: 1.0 s and 160 MB / 1.2 to 1.5 s and 134 MB before; 0.4 to 0.8 s and 90 MB / 1.0 s and 89 MB after (the first live runs after writing the repository took up to 3 s).

Many new files in a live worktree, one call: 7,000 took 3.8 to 4.7 s and 114 MB, 30,000 took 13 to 14 s and 148 MB, 7,000 beside 70,000 unchanged (the whole-tree listing) 4.8 s and 129 MB. With `ls-tree` by path in chunks, 7,000 had taken 10 s.

## Do not

- Do not ask git for the patch first and measure it: the first limit is what keeps the memory flat.
- Do not let a left-out patch fall through to another stage: the committed diff in place of a live worktree's hides the uncommitted work.
- Do not show a risk summary, "no changes" or any other statement about the content when `patchOmitted` is set.
- Do not cache an answer built past a failed read, and do not report an unread size as too large.
- Do not use `diff --raw` or `--name-status` against a working tree: canonical git refuses them (1143e6c3).
- Do not add a patch call without all four flags above, and do not count a file the patch cannot show. Do not let a name holding U+FFFD count 0 in the committed and merged stages: two names that are not UTF-8 decode alike, and a binary then hid the text file beside it. Do not read 0/0 as "prints nothing" without a rename.
- Do not list a whole tree with sizes (`ls-tree -l`) to size a diff, and do not read `missing` as either size 0 or a failure without asking `ls-tree` which it is.
