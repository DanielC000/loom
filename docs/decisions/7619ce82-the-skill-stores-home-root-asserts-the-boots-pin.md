# 7619ce82 — the skill store's home root asserts the boot's pin

Row B5 of `d13d92cd`, on the guard `300fcdd7` made reachable, the claim/share shape `a2a7ad2a` built and the runtime wording `a2a7ad2a` gave the refusal. A swapped home could overwrite or delete the REAL home's skills store, base snapshots and provenance map.

## The contract

- `fs_guard::Root` gains `admit() -> Result<(), GuardError>` (default `Ok`), and `fs_guard::guarded` calls it first, before any component is looked at. Every `fs_guard` write, delete and rename (`write_atomic`, `write_atomic_unique`, `append_text`, `remove_tree`, `create_dir`, `rename`, `copy_tree`) builds its path through `guarded`, so one root covers all seven with no per-site change.
- `HomeRoot` is the home root `SkillStore::home()` returns. Built by `SkillStore::new` it asserts nothing (a reader, a test); `SkillStore::guarded(Arc<dyn HomeAssert>)` makes it assert the guard at the stage `"the skill store"`, and gives the store's `StoreLock` the same guard.
- `StoreLock::run` takes `claim()` BEFORE the mutex and holds the share until the job returns, so the assertion at each write and the write share one claim, as `loom_store::run_in_home` does for a job. A released pin hands out no claim and the per-write assertion refuses it as released.
- `HomeGuard::guard_skills(store, &HomeClearance)` is the only way the daemon wires it, and takes the boot's clearance, which exists only once the pin does: a guard built before `mark_home_cleared` would read every write as released (the `300fcdd7` review nit). `boot::prepare` builds the guard right after `mark_home_cleared` and wires the store before the boot's own seed; the seed's own `SeedGlobalSkills` boot assertion stays.
- A refusal is `GuardError::Home`, with the runtime wording of `HomeGuard::on_pin` (`RealHomeRefused::at_runtime`), and is logged with it. A route (`guard_failed`) and the setup MCP's `skill_write` answer the fixed `HOME_REFUSED_CLIENT_TEXT` (500) instead: the client sees a fixed text and the full wording, which names the home, is logged. A `Link` or `Io` refusal is not changed: it is not a leak (every writing skill route is `Tier::Human`, an `io::Error` Display carries no path, a `Link` names its path by the D17 design, and the setup MCP's reader is the local agent).
- `write_skill` and `publish_skill_to_bundled` ask the home FIRST, with `self.home().admit()`. An agent write stamps its provenance before it writes, and `write_provenance_map` turns a refusal into `false`, so without the early ask the agent would be told its stamp "could not be recorded" for a write that can never succeed. Publish read the store's text, through a possibly swapped home, and wrote the unfenced bundled asset BEFORE its first home write (the base snapshot); it now asks first, so a refused home neither reads nor writes the asset (the read-before-unguarded-write ordering, fixed). Mutants m8768, m8769.
- A swap landing in the middle of the boot seed is refused by the per-write assertion, so that boot failure carries the `[run]` wording, not the boot's.

## Why `HomeCheck` is not reused

`HomeCheck` (`c477750e`) is a closure type that exists because `loom-engine` cannot depend on `loom-store`. `loom-skills` can (`docs/architecture.md` §2: `loom-store` depends on `loom-contract`, `loom-fspath` and `loom-sqlite-handle` only, so no cycle), and the store needs both halves of `HomeAssert`: `claim` for the lock and `assert` for the root. Taking `Arc<dyn HomeAssert>` is one type; a closure would be two (a claim and an assertion) or a new combined seam. `usage_check_of` stays the engine's adapter.

## Lock order

HomeLock share, then the `StoreLock` mutex, always. `claim()` is a clone of the boot's `HomePin` (an `Arc` clone out of a slot guarded by a short `std` mutex): it never waits on the claim, a close or the store mutex, and it fails only after the store's close took the pin (`None`, so no share and the per-write assertion refuses as `PinReleased`; pinned by `a_released_pin_hands_out_no_share_and_refuses_every_write` and `a_skill_write_after_the_store_closed_is_refused_as_a_released_pin_and_does_not_mark_the_home_refused`). There is no exclusive acquire of the home claim that a pending close could hold against a share: `HomeLock::acquire_once_released` only POLLS for the last share to drop (and nothing under the store mutex awaits it), so a close waits for the job and never the other way round. Every taker of the mutex (`boot.rs` seed, the gateway's `on_pool`, the setup MCP's `locked`, the injector's `inject`/`released` entries) goes through `StoreLock::run`, and none of them takes a claim while it holds the mutex: the only `claim()` callers are `run_in_home` (backup, a different path with no store mutex), `usage_check_of` (the claude-usage record, no store mutex) and `StoreLock::run` itself. The boot's seed runs inside `held(&lock, ...)`, which holds its own HomeLock share first: share, share, mutex, the same order. `a_call_waiting_for_the_mutex_already_holds_its_share` pins claim-before-mutex.

## Verdicts

- `d13d92cd` B5: DONE.
- `86dda757`, `070dec1a`, `300fcdd7`, `a2a7ad2a`, `c477750e`: KEEP, all honoured (assert the boot's pin as the first statement, never a fresh one; the claim lives with the write; the refusal keeps the runtime wording; the client sees a fixed text).
- Triage item (1), where the assertion lives: the root, not the callers. Item (2), a share for the write that follows: the lock's claim. Item (3), the runtime wording: from `a2a7ad2a`, reused.
- TS twin: none; the TS store writes by path with no check. Rust-only hardening (`docs/cutover-notes.md` D18).

## The write inventory (all `fs_guard`, all under `SkillStore::home()`, all now asserting)

`store.rs`: `write_skill` (create_dir, write_atomic), `make_skill_dir` (create_dir), `delete_skill` (remove_tree), `reset_skill_to_bundled` (remove_tree, copy_tree), `publish_skill_to_bundled`'s base write; `seed.rs`: `seed_global_skills` (copy_tree), the retire and rename-aside paths (remove_tree, rename, write_atomic); `tracked.rs`: the base, file-base, store-extra and fast-forward writes (write_atomic); `provenance.rs`: the provenance map (write_atomic) and the corrupt-map rename. The bypass grep over the final tree (`judge/runs/7619ce82/`) found no write to `skills/`, `skill-base/` or `skill-provenance.json` outside `fs_guard`.

## Not under the pin, on purpose or as a named residual

- **`UserRoot`** (a session worktree's `.claude/skills`, the repository's `.git/info/exclude`): a user's working directory, not the home. By design, except for the one `UserRoot` that points INTO the home: the would-place probe's (next item).
- **The bundled-asset root** (`publish_skill_to_bundled`'s `write_atomic(root, ...)`, `store.rs`): `root` is `SkillStore::bundled_root()`, i.e. `assets`, which `LOOM_ASSET_SKILLS` or the checkout fixes. Its one caller is the dev/self-host-only, human-only publish route. It is never the home unless a human points `LOOM_ASSET_SKILLS` inside it, which is the owner's own configuration; not guarded. Since `ad2eeae5` it is an `AssetRoot`, not a bare path (`docs/decisions/ad2eeae5-*.md`).
- **`<home>/tmp` would-place probe scratch** (closed by card `2902c014`, see `docs/decisions/2902c014-*.md`; the paragraph below is the state at 7619ce82): `inject/env.rs:127` names `store.home().join("tmp")` as the probe's scratch area; `inject/place.rs:152` `create_dir_all`, `:155` `create_dir` and `:185` `remove_dir_all` write there by raw `std::fs`, not through `fs_guard`, and `place.rs:196-198` (`copy_tree` of the store's skill into the probe) and `apply_placement_transforms` write under the probe through a `UserRoot` built on the probe directory: a root that is by-design unfenced elsewhere but is under the home HERE. It is per-session scratch, not the skills store. `inject/target.rs:79` (`create_dir_all` of `.claude/skills`) is NOT part of it: it creates the directory in the session's own working directory, the `UserRoot` case above.
- **A swap between the assertion and the write** (the `86dda757` residual).
- **Reads** (`skills_dir`, `read_skill`, `list_skills`, the injector's copies out of the store) follow a swapped home; only writes are fenced.

## Do not

- Do not build the daemon's `SkillStore` without `HomeGuard::guard_skills`, and do not clone the store before it: a clone made earlier keeps an unguarded lock. Mutant m8754.
- Do not make `HomeRoot::admit` pass, or move it below the component checks. Mutant m8752.
- Do not drop the lock's share before the job returns, or take it after the mutex. Mutant m8753.
- Do not move the home ask below the provenance stamp in `write_skill` (m8768) or below the asset read and write in `publish_skill_to_bundled` (m8769).
- Do not show a client the refusal's own text.
- Do not route the bundled-asset root or a `UserRoot` through `HomeRoot`.
