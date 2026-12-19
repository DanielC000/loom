# f0f65fc8 — the agent skill write guard compares names ignoring ASCII case

`SkillStore::agent_write_guard` (`crates/loom-skills/src/agent_guard.rs`) refuses an agent skill write whose name matches a bundled asset directory name. The reference compared exactly (`isBundledSkill`, `store.ts`: `bundledNames().has(name)`).

## The rule

- A name is refused when it equals a bundled name under `eq_ignore_ascii_case`. The refusal names the bundled spelling.
- Reason: on a case-insensitive filesystem (Windows, default macOS) a bundled `Worker` and a written `worker` are one store directory, so an exact match lets `skill_write "worker"` through while seeding writes into the same directory. TS has the same bypass; it is latent because every shipped asset directory is lowercase. This is stricter than TS, not a parity fix.
- Every valid name is unchanged against a lowercase asset set: the guard refuses exactly the bundled names (`a_valid_lowercase_bundled_set_refuses_exactly_its_own_names`).
- The bundled-set reader (`try_bundled_names`) and seeding are unchanged. Skipping or refusing a mixed-case asset in the reader was rejected: it deviates from TS seeding, `asset_md("worker")` would still alias into `Worker/` on a case-insensitive filesystem, and refusing the whole set would block every agent write over one stray directory and hand the empty-set callers an empty set.

## Do not

- Do not reduce the match to an exact compare: `m5721` to `m5725` pin both directions of the case fold and the full-name equality.
- Do not switch to Unicode case folding without re-deciding. The request side is `is_valid_skill_name` (lowercase ASCII kebab) and cannot carry a non-ASCII character; the bundled side is unconstrained. On NTFS U+212A, U+017F, U+0130 and U+0131 do not fold to ASCII, so ASCII-only is sufficient there; macOS APFS is unverified.
- Do not split the guard from the write: the guard and the write stay one job under the store lock (`skill_write_job`), so a seed cannot land between them (`m5640`, `m5641`, card `aa6042d4`).
- Do not add the human REST writes to this guard: they may replace a bundled skill's store copy on purpose.

Evidence: `judge/runs/f0f65fc8/`; the Windows premise test ran green in GitHub run `47678643246` on `5d174f312`. Cutover note: `docs/cutover-notes.md`, D5.
