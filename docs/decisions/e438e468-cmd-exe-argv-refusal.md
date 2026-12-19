# e438e468 — a `.cmd` claude spawn is refused when cmd.exe would execute part of its argv, and a profile `model` is charset-validated

Rust sibling of TS card `725bd13b`. Ported from primary `172b9e9ca` (its landing): `docs/decisions/725bd13b-claude-cmd-shim-argv-metacharacters.md`, `findCmdExeInjection` and `preflightWindowsCommandLine` in `packages/daemon/src/pty/host.ts`, `PROFILE_MODEL_RE` in `profiles/validate.ts`, and `packages/daemon/test/cmd-exe-metachar-preflight.mjs`. This worktree's own reference copy predates that commit, so none of those is cited here by a reference-copy line.

## What is built

1. **Spawn-time refusal** (`crates/loom-engine/src/cmd_exe_scan.rs`, called from `preflight_windows_command_line` in `cmdline.rs`, which `spawn/prepare.rs` runs on Windows for every claude spawn). When the bin ends in `.cmd`/`.bat` (any case), `find_cmd_exe_injection` scans the composed line `loom_pty::windows_command_line` builds, which is the exact line the ConPTY spawn hands `CreateProcessW` (decision 66761a5b: node-pty's `argsToCommandLine`, NULL application name). Check order is NUL, then the cmd.exe scan, then length, as in TS.
   - Refused in any argument value: `"`, `%`, CR, LF.
   - Refused outside quotes only, tracking the quote state across the whole line: `& | < > ^ ( )`. The bin region is not scanned.
   - Allowed: `!`.
   - The refusal (`CommandLineRefused::CmdExe(CmdExeHit)`) carries the 1-based argument index, the class text, and the immediately preceding argument only when it is a known value-taking Loom flag (a `&'static str` taken from the const list, never from the argument). It cannot hold a value, so the message cannot echo one.
2. **`model` charset** (`is_profile_model` in `crates/loom-contract/src/profile/validate.rs`, attached to the `model` field of `profile_spec`): empty, or an ASCII alphanumeric then `. _ : / @ + [ ] -`, at most 200 characters; message identical to TS `PROFILE_MODEL_MESSAGE`. There is no `regex` crate in the workspace, so it is a hand-written predicate with explicit boundary tests.

## Evidence

Linux legs and the 21 mutants (m7031 to m7051, all killed) ran on judgebox; the logs are in `judge/runs/e438e468/`. Windows: GitHub cargo run 48940326577, snapshot `3fe04025c8883fa0003871f3c3dee128ac497dab`, sourceTree `a8ed8ccefa036dfa510fee0acd5c48c1745d264e` (sourceTip `91e0e93684e444668f1182eea6ce9842975eea4e`), Windows 41 passed and Linux 40 passed, collected with `--snapshot` into `judge/runs/e438e468/windows-cargo/`. Nine expected tests ran and passed on Windows, including `cmd_exe_scan::tests::the_line_the_conpty_spawn_composes_is_the_line_that_is_scanned`, which was `#[cfg(windows)]` then and is now the platform-neutral `the_scan_reads_the_line_windows_command_line_composes` (no Windows re-run for the rename). That run is a control on the unmutated tree; no mutant ran on Windows.

## Where a profile `model` can come from (every writer)

- `crates/loom-gateway/src/profile_routes.rs` POST (line 110) and PUT (line 161): both call `validate_profile`.
- `crates/loom-mcp/src/setup_tools/profile_writers.rs` `profile_create` (line 40) and `profile_update` (line 138, the merge is re-validated): both call `validate_profile`.
- `profile_update_with` (`loom-store/src/agent_writes.rs:305`) is a generic transaction wrapper. Its only non-test caller is `profile_update` above (`grep -rn "profile_update_with" crates --include=*.rs`).
- `loom-store/src/profile_customization.rs:85` (`patch_of`, used by reset-to-bundled and adopt-update) writes `model` only from the stored row (`mine`), the bundled catalogue entry (every shipped entry has `model` null, `bundled.rs:38`) or the stored base snapshot. It cannot introduce a value that was not already stored, so a stored legacy value stays stored (not migrated) and the spawn preflight is its guard.
- Bundled seeding (`loom-store/src/seed/profiles.rs:27`) inserts the catalogue entries, `model` null.
- No Rust Platform Lead MCP profile tool exists yet (`grep -rn "profile_create" crates --include=*.rs` finds only the setup tool and the REST routes). When one is ported it must call `validate_profile`; this is a named gap, not a covered writer.
- Every store write of a profile row outside tests: `grep -rnE "profiles::(update|insert)\(|\.profile_(insert|update)\(|update\(conn, &before.id" crates --include=*.rs`. The finds, and what each writes: `Store::profile_insert` and `Store::profile_update` (called only by the REST routes and the setup tools above, validated); `agent_writes.rs:319` `profiles::update` (the `profile_update_with` plan, validated by setup `profile_update`); `profile_customization.rs:108` (reset and adopt, covered above: stored, null or snapshot values only); `seed/profiles.rs:27` `profiles::insert` (bundled entries, `model` null); `seed/retire.rs:103` `profiles::update` (a patch of `role` only, every other field left unset). None writes an unvalidated `model` that was not already stored.
- Existing stored values are not migrated. Both the TS and the Rust update paths re-validate the MERGED row (TS `server.ts:5102`, `setup.ts:819` and `platform.ts:2312` call `validateProfile({ ...base, ...patch })`; Rust `profile_routes.rs` PUT and setup `decide_profile_update` validate the merged map), so a stored legacy bad `model` blocks every update of that profile until its model is fixed, in both. Pinned for the setup path by `a_stored_legacy_model_with_an_operator_blocks_an_unrelated_update_until_the_model_is_fixed`; the REST PUT is matched by reading only, with no test of its own.

## Where `--model` in the claude argv comes from

`loom-engine/src/argv.rs` `req.model` is `PrepareInput.model`, built only from `StartShape.model`. `grep -rn "StartShape {" crates --include=*.rs` finds `resume/fresh.rs:62` (`model: parts.model`, the resolved profile model) and `resume/assemble.rs:65` (`model: None`).

| Source | Charset-validated at write? | Spawn preflight |
|---|---|---|
| bound profile `model` (`resolve_profile` → `ResolvedSpawn.model` → `PrepareParts.model`) | yes for every new write; not for a value stored before this card | yes, on a `.cmd`/`.bat` bin |
| agent row | has no `model` field (`grep -n model crates/loom-contract/src/agent.rs` finds only `Profile`) | n/a |
| session spawn parameter | none: a resume passes `model: None` | n/a |
| platform / project config default | none (`grep -rn "\.model" crates/loom/src crates/loom-gateway/src crates/loom-mcp/src` finds no config read) | n/a |

## Verdicts on the TS decision text

- KEEP: scan the composed line statefully; the operator set `& | < > ^ ( )` outside quotes; `"`, `%`, CR/LF anywhere; `!` allowed; refuse via the existing preflight error path; name index, class and the preceding value-taking flag only; never echo a value; a `.exe` or extension-less bin is never refused; the charset is a superset of the codex model id set; layer 1 stays after layer 2.
- UPDATE: the TS scan measures UTF-16 offsets; the Rust scan counts chars of the same composed line and maps an offset to an argument through the char length of each prefix line, so a non-BMP argument still attributes correctly. The refusal is a typed `CommandLineRefused` variant instead of a `{ok:false,message}` object.
- UPDATE: TS keeps the codex id regex in `pty/codex-host.ts`; Rust has no such regex (`grep -rniE "codex_model|model_id|model_re" crates --include=*.rs` finds none), so the superset property is pinned by the charset tests and the TS record, not by a cross-check.
- OBSOLETE: the TS test-fixture notes (tests that spawn a fake claude through a `.cmd` wrapper must pass an mcpToken); they describe TS test files only and are not carried.
- Residuals carried over unchanged: the resume engine session id is not shape-validated; the inline `--mcp-config` JSON is refused on a `.cmd`; a `%` in a home path is refused until claude is routed around cmd.exe (TS `6373e7f8`); argv[0] is not scanned.

## Do not

- Do not remove or narrow the spawn-time scan because the `model` charset exists: the charset does not cover stored values, other writers of a future argument, or the resume id.
- Do not widen `is_profile_model` to admit a space, quote or any of `& | < > ^ ( ) % !` to make a fixture pass; fix the fixture. Do not narrow it below the codex model id set (`. _ : / @ + -`, max 128).
- Do not turn the scan back into a per-argument character set: it over-refuses a spaced home path.
- Do not echo an argument value in the refusal or a log line.
- Do not add a `cmd.exe`/shell fallback for a `.cmd` claude.
- Do not exempt the `--mcp-config` argument from the scan.
