# The P2(b) slice fixture

`loom.db` is a database written by the reference TS daemon in this checkout (`packages/daemon`, the copy `judge/reference.json` pins), in a
hermetic temp `LOOM_HOME` with the judge's fake claude. It is never a copy of an owner's real database, and nothing here came from `~/.loom`.

Rebuild it with `node judge/tools/slice-fixture.mjs` (it writes a new set of ids; `ids.json` names the ones the comparison uses).

## What is in it

- two projects (`slice-alpha`, `slice-beta`; beta stores its own board layout: `review` renamed to "Needs Review", three optional column keys on `todo`, and a `qa` column with no role), one agent and one exited plain session each;
- on alpha: an epic with two children, a blocker and a card it blocks, a related card, one held card, one card in the terminal lane (so the board
  route drops its body to `hasBody`), cards in `backlog`, `todo`, `in_progress` and `done`; on beta: one card (to prove project scoping);
- no card is merged, deferred, request-linked or policy-bound, and no session pins a codex provider. The Rust slice refuses those states instead of
  answering them (see `docs/p2b-slice.md`).

## What the post-processing below could hide

Steps 2 and 3 change what the reference daemon can see, so they can hide a difference the Rust slice would otherwise show:

- **Repo paths.** Rewriting the temp paths to `/nonexistent/loom-fixture` (and deleting the temp repos) leaves every project without a readable git repository, so in this
  file the reference daemon cannot compute a card's `merged`; `null` is equal on both sides by construction. A silent `merged: null` in the Rust
  slice would pass a comparison on this file alone. That is why `judge/tools/slice-compare.mjs` has a separate git-backed phase: it points the alpha
  project at a real repository with a landed card at run time, shows the reference computing `merged`, and requires the Rust slice to refuse. The Rust slice refuses every card of a project bound to a path that EXISTS, so each comparison run first
  re-points the two projects at a path under its own temp root that nothing has created (the reference daemon creates it when it starts a session
  there; the recorded fixture paths would otherwise be created on the host and make a later run refuse).
- **Sessions.** Un-archiving and marking them dead removes the reference daemon's boot-time rewriting, so a live session, a resumed one, an archived
  one, or a pinned codex provider is not covered by this file.
- **Not hidden, and covered:** beta's board layout is stored with a renamed column, `accentColor`/`wipLimit`/`excludeFromIdleWatchdog` on one
  column and a column with no `role`, so column pass-through is compared on real stored data.

## What was done to it after the daemon wrote it

1. The WAL was folded in and the journal mode set to DELETE, so the file is self-contained (the Rust slice opens it read-only).
2. Both sessions are un-archived and marked `resumability = 'dead'`. The daemon archives a plain session when its engine exits, and its boot
   reconcile marks a session with no transcript dead; the list route reads only unarchived rows, so without this the reference daemon would
   rewrite the rows between the file and the first request.
3. The absolute temp paths the daemon recorded (repo, vault and cwd paths, trust pins) were rewritten from the host user's temp directory to `/nonexistent/loom-fixture`
   in every text column, then the file was vacuumed. The builder fails if the host user name, `Users\` or `/home/` survives in any shipped byte.

`schema.sql` is the schema of that file (tables first, then indexes and triggers; internal and full-text shadow tables left out), used by the
store's unit tests.

SHA-256 of `loom.db` at the commit that added it: `0e392cc853e65e7e0102468c3c7b2523b98fcaaa6c93fce48c220074f83e34c9`.
