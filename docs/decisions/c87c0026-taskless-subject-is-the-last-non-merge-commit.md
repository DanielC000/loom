# c87c0026 — a taskless landing's subject is the worker's last non-merge commit, not the branch tip

Amends 7a1a76e9 (tip, not branch name, not first commit): "tip" now means the newest NON-MERGE commit of the worker's own range.

On a stale base the merge path union-merges main into the worker branch before the gate, so the raw tip at landing is that merge commit and its subject became the squash subject, while the review preview (computed earlier) showed the real one. `deriveTasklessSubject` now reads `git log -1 --no-merges HEAD..refs/heads/<branch>`; the preview and the landing share that one function. A branch with no such commit (only merges, or all work already on HEAD) yields `undefined`, so the caller falls back to the branch name, never a "Merge commit" subject.

## Do not

- Do not read `git log -1` on the branch tip for a taskless subject.
- Do not give the preview and the landing separate derivations.
- Do not rewrite existing wrong commits on main.
