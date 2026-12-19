# 6f09b933: the resume claim builder and the spawn carry-overs (P8-5 3c-4b-1)

Scope: leaf pieces only. No route, no boot pass, no daemon wiring. What was built is in `docs/cutover-notes.md`, "the resume claim builder and the spawn carry-overs"; evidence in `judge/runs/6f09b933/README.md`.

## Decisions

- **D1, a fact that cannot be read refuses the start.** TS: `claimTaskWorktreeRefusal` is called synchronously in `spawnWorker` (service.ts:11234) and `recycleWorker` (:17851), before any worktree or pty side effect, and a database error from `listParkedSessionsForTask` throws out of it, so the start never goes ahead and the tool answers an error. Rust: the facts closure returns `ClaimRefused` of kind `FactsUnavailable` (transient, text never a resume refusal), the registry gives the id back and nothing is written. Outward difference: a typed refusal in place of a thrown database error, without the database's own message. **Corrected by the reviews (RPR m2):** `FactsUnavailable` comes only from the spawn and recycle facts (`spawn_side_fact`); a resume never reads the parked fact, so no REST route and no boot pass ever receives it. It is answered ONLY by `worker_spawn` and `worker_recycle`, as a tool ERROR (`isError`) carrying Rust's own fixed text, never as `CapQueueRejected` and never as a cap-queue entry (the queue takes only `CapFull`). No 3c-4b card owns that wiring: **P8-7 owes it** (the spawn and recycle tools). The `claim.rs:114-116` doc that names a REST route and a boot pass as consumers is wrong and is carried to 3c-4b-4 (`2fbc4cf3`), the next card to edit `claim.rs`.
- **D2, `Handle::block_on` in the parked fact.** The closure runs on the registry's blocking pool, outside the sessions lock. The store call waits on a oneshot the DB thread answers, so no runtime worker is needed and it cannot deadlock on either runtime flavour. Do not move the read onto the async side before the slot exists: a parked worker sets its marker before it gives its slot back, and a read taken before the slot is placed could miss one.
- **D3, the explicit-role grant check sees a slice, never the bound profile.** Parity with service.ts:3989-3993: `codex_provider` is never passed. Do not pass the profile whole.
- **D4, the `[pty] spawn` line names no path.** TS prints the binary and the working directory; this port's logs name no path, so both are left out and the settings and mcp-config file paths print as `<path>`.

- **D5, the skill-scan event shape is a DEVIATION until 3c-4b-2 (RPR m1; the Lead decided PARITY).** TS persists `incompleteEntries[].errno` (a string or null) and `truncated[].mtimeMs` (a fraction) in the `skill_permission_frontmatter_warning` detail and in the dedupe keys `skill-perm-incomplete-last:` and `skill-perm-warn-last:` (service.ts:14858-14882, :14899). As built, `skill_scan` carries an `io::ErrorKind` and an integer `mtime_ms` (`skill_scan.rs:52`, `:56`, `:203`), so a key written by the TS daemon would not match across the cutover. Nothing persists them yet. **3c-4b-2 (`f11011ce`)**, which wires the scan and its emitter, switches to `raw_os_error` rendered as the errno string and an `f64` `mtimeMs`; until it does, the integer mtime is the recorded deviation.
- **D6, redaction is shared with TS, and the hole is known (CR 2).** TS redacts on the JSON-serialized argv, one secret at a time in list order, so a secret that JSON escapes (a quote, a backslash, a control character) is missed and a secret that is a prefix of a longer one breaks the longer one. `spawn_log::redact_secrets` copies that behaviour. **3c-4b-2 (`f11011ce`)** redacts per argument before serializing and longest-first, and records it as a SAFER deviation. Do not call the current redaction complete.
- **D7, the parked read has no timeout (CR 5).** While a DB job is wedged the read waits with it; there is no deadlock and no fail-open (`db_thread.rs:133-152`). TS parity: a wedged database freezes the whole TS daemon too. Record only, no card.
- **D8, the grants check is the caller's to skip (RPR m3).** TS runs it only when `!skipGrantCarryoverCheck && !spawnHumanAuthorized` (service.ts:3982) and skips it on resume (:5293) and recycle (:17861), decision acd3c688. `explicit_role_grant_carryover` has no such switch; its callers in **3c-4b-2 (`f11011ce`)** must skip it on resume and recycle.
- **D9, `worker_resume` and park-wake lack TS's session-gate fact (RPR M1, MAJOR).** TS refuses a merge in flight on `(taskId && mergeInFlightOpIdForTask) || hasLiveGateForSession(worker.id)` (service.ts:12788). `MergeTracker` has only `op_for_task`, and a taskless worker gets no fact at all (`claim.rs`, `resume` and `capped_resume`). Not a defect of the paths built here (a plain resume and spawn/recycle do not use the session gate); it is owed by **3c-4b-4 (`2fbc4cf3`)** (a session-keyed fact such as `op_for_session`, applied to taskless workers too) and, for the real gate registry, by **P8-7**.

## Review items, each with its owning card

Reviews: RPR `db7ef9ec` and CR `a766b09a`, both at `6b81ad9dc`, neither found a blocker. The crates are frozen at the Windows-tested tree, so each item below is a record plus a carry-over to the card that next edits the file. Card bodies and notes carry the detail; this table only routes.

| Item | Owning card |
|---|---|
| RPR M1: the session-gate fact (D9) | `2fbc4cf3` (3c-4b-4) and P8-7 |
| RPR m1: errno string and f64 mtime (D5) | `f11011ce` (3c-4b-2) |
| RPR m2: `FactsUnavailable` consumers (D1); the `claim.rs:114-116` doc | tool error: P8-7; doc: `2fbc4cf3` |
| RPR m3: skip the grants check on resume and recycle (D8) | `f11011ce` |
| RPR m4 and CR 1: one secret collector yielding the JS string of each truthy value, `has_secret = !is_empty()`, FAIL CLOSED on any truthy non-object block or server map (a headers array, a non-empty string block); the `settings.rs` doc "cannot appear in text as a literal" is false | `f11011ce` |
| RPR m5: park-wake reads the row's `parent_session_id` for the cap and the seat (service.ts:12818-12822); `worker_resume` relies on the caller's "not your worker" precheck (:12771) | `2fbc4cf3` |
| CR 2: per-argument, longest-first redaction (D6) | `f11011ce` |
| CR 3: the `SKILL.md` open follows a symlink with no file-type check, so a link to a tty or a FIFO blocks the scan thread that holds the start's reservation; require a regular file (stat first, or `O_NONBLOCK` and `fstat`), else incomplete | `f11011ce` |
| CR 4: log injection through skill directory names; escape them Debug-style | `f11011ce` |
| CR 5: no timeout on the parked read (D7) | record only |
| NIT: `skill_scan.rs:604` a failed `file_type()` is skipped silently, not marked incomplete | `f11011ce` |
| NIT: no test pins that a PANICKING facts closure frees the id | `f11011ce` |
| NIT: `skill_scan.rs:184-192` the terse labels sit apart from `permission_guard`'s verbose ones (TS keeps one `VECTOR_TEXT`, f39341d5); `other => other` should be exhaustive | `f11011ce` |
| NIT: `settings/tests.rs:413` the test name; `redact_secrets` is `pub` with only an internal caller | `f11011ce` |
| NIT: `SpawnWorld` derives `Default` with public fields (`world.rs:21`), so a hand-built world passes the guard (a `cfg(test)` `Default` or a constructor) | the next card to edit `world.rs` (`f11011ce` if it does) |
| NIT: `MergeTracker::op_for_task` cannot say "unknown" (`claim.rs`); state the contract on the trait or return a `Result` that maps to `FactsUnavailable` | `2fbc4cf3`, and P8-7 for the real implementation |
| Follow-up: extract the `isWorkerParked` epoch predicate before a per-session copy is needed (service.ts:5236, :12776, :12818, :17845) | `2fbc4cf3` |
| Follow-up: once `buildMcpServers` is ported, an inline `--mcp-config` whose `command` is an absolute path prints a path `spawn_log` does not elide | `f11011ce` |
| Follow-up: `judge/runs/cc7649ae/mutate.mjs` should log an integration test's `Err` line (the m6534 and m6535 kills die through an `Err` return, so the reason is read from the code, not the log) | whoever next edits `mutate.mjs` |

Wrong doc comments inside `crates/` are recorded here, not edited (the crates are frozen): `loom-session/src/claim.rs:114-116` (D1) and the `settings.rs` text "cannot appear in text as a literal" (the collector row above).

## Verdicts on the TS decision records and guards met

- 015fdb23 (the cwd skill permission scan, gated on a Loom-driven role): KEEP, ported as `skill_scan`.
- 936dd348 (a resume's claim is judged on verified liveness, never lifted by an option): KEEP, in the builder (`resume`) and the registry.
- 641cc62c (one shared claim predicate for spawn and recycle): KEEP, one builder for both.
- e6277d9c (a parked worker still owns its task; a resume is the parked row itself): KEEP, the parked fact is spawn-side only.
- 509176c8 / caca806c / afe1bc90 / acd3c688 (grant carryover): KEEP, unchanged in `loom-contract`; only the caller's projection is new.
- The `claimedFingerprints` trust rule of 015fdb23 round 3: KEEP (`is_unmodified_placement`).
