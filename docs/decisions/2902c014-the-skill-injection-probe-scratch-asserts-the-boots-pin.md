# 2902c014 — the skill-injection probe scratch asserts the boot's pin

Follow-up of `7619ce82`, which fenced every `fs_guard` write under `SkillStore::home()` but left the would-place probe's scratch (`<home>/tmp`) on raw `std::fs`.

## The contract

- `InjectEnv.scratch_home` is a `HomeRoot`, the root whose `tmp` directory holds the probe. `InjectEnv::for_home` passes the store's own home root with the stage text `the skill injection probe` (`HomeRoot::staged`), so the probe asks the same home guard and a refusal names the probe, not the skill store. `InjectEnv::new` takes the root explicitly (tests pass a non-asserting `HomeRoot::new`).
- `tmp` is a COMPONENT of every guarded path (`PROBE_AREA`), never part of the root: `guarded` link-checks only components, so a link planted at `<home>/tmp` is refused, where a root at `<home>/tmp` would have been followed (both reviews, mutant m8796). `Probe::create_named` makes the area with `fs_guard::create_dir(root, ["tmp"])` and the probe directory with the new `fs_guard::create_new_dir(root, ["tmp", name])` (an exclusive `mkdir` behind `guarded`: an existing path is `Io(AlreadyExists)`, a link at the name is `Link`, both retry under the next name). `Drop for Probe` removes it with `fs_guard::remove_tree(root, ["tmp", name])`.
- A home that is not the boot's makes no probe: `Probe::create` is `None`, `would_place_fingerprint` is `None`, which its callers read as "cannot verify, keep". A spawn is never broken. In the claimed or re-adopted branch (`inject.rs` ~278-283 and ~318-322) that `None` also records `released: Modified` for the skill, so a refused probe is visible there as a released skill, the same as an unverifiable one.
- A probe dropped after the home moved removes nothing: a raw `remove_dir_all` by the stored path would delete whatever stands at that path now. The stale directory it leaves under the home it was made in is a named residual.

## TS twin

None for the home: `wouldPlaceFingerprint` (`skills/inject.ts`) uses `fs.mkdtempSync(path.join(os.tmpdir(), "loom-skill-wouldplace-"))`, the OS temp directory, with no home check. Putting the scratch under `<home>/tmp` was already a Rust deviation; the pin on it is Rust-only hardening (`docs/cutover-notes.md` D18).

## Named residuals

- **What is copied into a probe directory already made** (`copy_tree`, `apply_placement_transforms`, the `SKILL.md` strip and fragment append) goes through a `UserRoot` on the probe path: first-admit only. The probe directory was created under an admitted home in the same call; a swap landing in the middle of the probe is the `86dda757` shape. `Dir.root` stays a `UserRoot` here; `ad2eeae5` evaluated it and left it (see `docs/decisions/ad2eeae5-*.md`).
- A probe left behind by a refused drop (above).
- **The session scratch** `<home>/tmp/scratch/<sid>` (`crates/loom/src/spawn_env.rs` `ensure_scratch_dir`, built at `spawn/start_input.rs`) is another by-path home write, outside the injection path and outside this card. A follow-up card carries it.
- **Placement into a project whose cwd is under the home.** `inject/target.rs`'s `create_dir_all` of `.claude/skills`, and the copies into it, are a `UserRoot` write in the session's working directory. That is not the home for an ordinary project, but a project created under `<home>/workspaces` (`project_init_routes.rs`) has its cwd under the home, so its placement writes land under the home unpinned. A follow-up card carries it; not fixed here.

## Verdicts

- `7619ce82`: KEEP, and its probe-scratch residual is closed here.
- `3b2a8707` probe design: UPDATE (location under the home, creation and cleanup asserting; the fingerprint semantics are unchanged).
- `56475ff6` copy, never link: KEEP.

## Do not

- Do not create or remove the probe directory by raw `std::fs`: m8790 (area), m8792 (drop), m8794 (exclusive create) are killed by tests that need the guarded calls.
- Do not give the probe a root at `<home>/tmp`, or build `for_home`'s root from `HomeRoot::new`: the first follows a link at `tmp` (m8796), the second does not ask the pin (m8793).
- Do not let `create_new_dir` skip `guarded` (m8791).
