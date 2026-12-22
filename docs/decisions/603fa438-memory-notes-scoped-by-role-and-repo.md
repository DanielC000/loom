# 603fa438 — project-memory notes scoped by role and repo; resume re-sends only changed notes

`ProjectMemoryEntry.roles` / `.repoKeys` (optional, `memory_write` params) filter a note out of every
kickoff tier for a session whose role / repo key is not listed. Unset on both = every session, byte-identical
to before this card.

## Decisions

- Scope is evaluated FIRST (`noteAppliesToScope`, `project-memory-recall.ts`), before the pinned /
  never-drop / `triggerGlob` rules. So a pinned or never-drop note CAN be role-scoped: "always, for the
  roles it applies to". A never-drop note's guarantee is about budget drops, never about reaching a session
  it was scoped away from.
- A scoped note applies only when every set dimension matches. A role-less (plain) session matches no
  role-scoped note; a null repo key is `"primary"`.
- Validated at write time: unknown role (not in `SESSION_ROLES`) or an unregistered repo key is refused.
- Scope gates kickoff delivery only: `memory_read` / `memory_list` / the Memory page still show the note.
- The related (FTS) tier over-fetches 3x when a scope is in force, then cuts back to `topK`, so scoped-away
  hits do not shrink it.
- Resume: the session row keeps `last_project_memory_versions` ({key: version} of the scoped pool it last
  saw). A resume whose pool identity changed re-sends only added/changed keys (`onlyKeys`; the related tier
  is skipped) plus one short line naming keys that left the pool. A row stamped before this card has no
  versions and gets the full digest once.

## Do not

- Do not apply the scope filter after the never-drop / pinned partition: a never-drop note would then
  bypass it.
- Do not treat a scope as deletion or hide the note from `memory_read` / `memory_list`.
- Do not hash the UNSCOPED pinned pool for the resume gate: a change to a note scoped away from a session
  would re-fire its resume re-inject for nothing.
- Do not re-send the full digest on resume when per-key versions are known.
