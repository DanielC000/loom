# a9af877c — a listed name gets a Git Bash command in single quotes, or no command

A start text names files, links and folders of a worker's worktree, and the reader runs commands on them. A name is data a repository controls. `rm -- "x$y"` removes the file `x`, not the link `x$y`; pwsh also reads `[ ] * ?` as a pattern inside single quotes, so `rm -- 'a[1].txt'` there removes `a1.txt` (run, pwsh 7.6.10).

Rules, built in `git/shell-name.ts`: every command that takes a listed name is given for Git Bash only, the name in single quotes, a single quote inside it written `'\''`. A name with a character that cannot be seen or is not valid (control, format or ignorable character, any space but U+0020, U+2800, a lone surrogate, U+FFFD), or one the prompt would rewrite, gets no command. The lists keep the JSON form and say it is not what to type. Where the reader fills a name in, the command shows `'<path>'` and the text carries the same rule. (An apostrophe first got no command: an ordinary `it's.md` then stopped a card at every start.)

A name with no command is the manager's to decide. Every unseen character is shown as `\uXXXX` or `\u{XXXXX}` before anything neutralises the text, which drops some of them and would show a neighbour's name. These names come last, are counted apart, never use up a list's places, keep their kind and a link's target, and no folder above one is listed for `rmdir` or a move. A file that must be copied out and has none is named as NOT COPIED, to the worker and the manager.

A move or a copy has one shared sentence each (`MOVE_HOW`, `COPY_HOW`), once per text: the same relative path, its folder made first, `-n`, the destination ending in `/`, the variable in double quotes outside the single-quoted folder, then "the original is gone" or `cmp`. Without them two equal base names overwrite each other with exit 0, and `'$LOOM_PROJECT_WORK_DIR/…'` makes that folder inside the worktree.

Git Bash rewrites arguments such as `@/x` or `a=/b` for `git.exe`, which then exits 0 and does nothing: a git command with a listed path carries `MSYS_NO_PATHCONV=1`, except `git commit`, whose hooks would inherit it.

A HEAD that cannot be read is said like any other look that failed: on a reuse, on a re-attach and beside an open operation, whether or not the branch is behind, and then no command is named to anybody.

A path counts as removed by a write only when the index holds it. A branch that took a file out of git, ignored it and edited it, under a main that deleted that path and put a file or folder there, lost the draft to the hand merge after a stop for another reason: the path was skipped as "removed". The preview's changes take their old mode from the index too, so an untracking that is only staged counts the same.

What only Loom's own reset would discard needs no copy by hand: Loom saves it first (card `4c31cc0a`), so a checkout that writes no edited file is named with nothing to copy. Where a step is taken by hand that can discard (a checkout that writes an edited file, or cannot be named), and where a text says files were copied, the list is everything at risk (what the checkout writes and what the next start would discard), whole, up to `MAX_COPIED` (100). A cut list lost the 21st file: the text said "copy each of these", named the checkout, and the next start re-cut the branch. So did a list of only what the checkout writes. Above 100 the worker is named no checkout and copies nothing; the manager gets the number and one command that saves every changed tracked file, with what it does not save. It skips submodules (`--ignore-submodules=all`): `cp` refuses a folder, and the text says any message means stop.

While a link is not shown, no folder is listed to move (the link may be inside it). While a name the manager decides about is not shown, the manager is told not to reset.

## Do not

- Do not cut a list of files that are to be copied before a step that can discard them; above the limit name no such step.
- Do not count a path the index does not hold as removed, or take a change's old mode from a tree when it is asked whether the path is tracked.
- Do not put a listed name into double quotes, or into a command meant for PowerShell.
- Do not give a command for a name `bashName` refuses, or name a checkout while a file that must be copied first has none.
- Do not offer a ready command that moves a name into a folder, or ask for a move or a copy without its shared sentence.
- Do not neutralise a name before its unseen characters are escaped.
- Do not drop an unread HEAD, or name a command beside one.
