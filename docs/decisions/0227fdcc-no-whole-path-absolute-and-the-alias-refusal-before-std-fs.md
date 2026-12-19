# 0227fdcc — no whole-path `std::path::absolute`; a path Windows would alias is refused before `std::fs`

Follow-up to `647839e6`: the remaining `absolute` sites ported a TS `path.resolve`, and where the result reaches `std::fs`, string parity was not filesystem parity.

## Measured (Windows, node v22.16.0; `judge/runs/0227fdcc/node-measurement.txt`, script `measure-node-sites.mjs`)

`existsSync`, `readdirSync` and `realpathSync(.native)` of `vault.`, `vault `, `sub./deep.md`, `sub /deep.md` and `repo./.git` are all false or ENOENT, while the stripped sibling exists. Rust `std` opens the sibling. `path.win32.resolve` and `path.win32.relative` keep the dot or space in their segment.

## What changed

- `loom_fspath::resolve` is the only `path.resolve`: `loom-contract` (worktree identity key), `loom-skills` (`is_worktree_cwd`), `loom-store` (`literal_repo_path_key`), `loom-gateway` (vault guard root) and `loom` (`web_dist`, `resolve_repo_root`) use it. The private copy in `deploy_staleness/source.rs` and the one in `worktree_identity.rs` are gone.
- `aliases_on_windows` and `has_win32_unsafe_trailing_segment` moved from `loom-setup-host` into `loom-fspath` (setup-host re-exports them, its callers and tests are unchanged), so every layer can refuse before `std::fs`.
- Where the result reaches `std::fs` the path is treated as missing: the vault guard (root and the joined target), `discover::web_serves`, `resolve_repo_root`, and the skill store's bundled-asset reads (`SkillStore::bundled_root`).
- Layers: `loom-contract` to `loom-fspath` is the one same-layer edge added (`xtask/src/layers.rs`, `docs/architecture.md` section 2). fspath is std only, so no cycle.

## Verdicts

| Record | Verdict |
| --- | --- |
| `647839e6` the probe treats an aliasing path as missing | KEEP; the predicate now lives in `loom-fspath` and four more sites use it |
| `2bac6209` fold once, no realpath, no case fold | KEEP |
| `3a5c5d4a` the pin key is literal, never a filesystem walk | KEEP; the key is still a pure string |
| `31f997e7` `isWorktreeCwd` is purely lexical | KEEP |

## Deliberate deviations (an empty path)

Node's `path.resolve("")` and `path.relative` read an empty path as the working directory. Four Rust sites refuse or keep it empty instead, each by an explicit guard and a test on both OSes:

- `vault_guard::resolve` refuses an empty vault root itself and does not rely on its caller (`vault_of`): `loom_fspath::resolve("")` anchors on the working directory on Windows. `resolve_repo_root(Some(""))` has no guard of its own; it relies on `env.rs:186` filtering empty variables.

- `literal_repo_path_key("")` is `""`: an empty stored repo path must never share a pin key with whatever the daemon's working directory is.
- `norm_for_compare("")` / `worktree_identity_key("")` is `""`: an empty identity must never equal the working directory's (`/` also keys `""` on POSIX, so "a real one" would overclaim). TS guards its own caller (`claude-config.ts` 960-966), so no TS path reaches it.
- `is_worktree_cwd` is false for an empty worktrees directory or cwd. Without the guard an empty directory would make every cwd a worktree cwd on POSIX.

On Windows these guards (the empty-root one included) are the only thing that differs from `resolve("")`, so their mutants are Windows kills (`loom_fspath::resolve("")` is `""` off Windows) except the `is_worktree_cwd` one, which also fails on Linux.

## Intentional behaviour changes

- A trailing dot or space is part of a segment in the worktree identity key, the commondir pin key and `is_worktree_cwd`, as in Node. The old `std::path::absolute` stripped it on Windows, so `X\repo.` and `X\repo` shared a key.
- `is_worktree_cwd` no longer climbs past the root on `..` (Node's `path.relative` resolves both sides first).
- `LOOM_ASSET_SKILLS` is no longer made absolute: TS `skills/seed.ts` uses the raw value. `LOOM_WEB_DIST` stays resolved (`paths.ts` `resolveWebDistDir`).
- `discover::web_serves` moved out of `main.rs` so it can be tested.
- The vault root now goes through `loom_fspath::resolve`, so on POSIX a `..` in the root is folded lexically before any link is followed (`<link>/../vault` is the vault beside the link, as `path.resolve` says). `std::path::absolute` left the `..` for the OS, which followed the link first.
- A skill store whose bundled directory would alias on Windows has NO bundled directory: `SkillStore::bundled_root()` is `None` and every reader treats the set as missing. No placeholder path is opened or logged.

## Named residual: an intermediate trailing space

Measured on windows-2025 through Rust `std` (`judge/runs/0227fdcc/win-r1-clean`): Win32 strips a trailing DOT from any segment, but a trailing SPACE only from the FINAL segment. An intermediate `sub ` is not stripped, so `std` looks up a literal `sub ` and finds nothing, as Node does. `aliases_on_windows` refuses a segment ending in a dot or a space anywhere after the prefix, so it also refuses an intermediate trailing space that Win32 would not strip. That is conservative: Node reports it missing too, so there is no divergence for an ordinary path. The one edge: a directory literally named `sub ` (creatable through `\\?\`) is found by Node and refused by Rust. The predicate is not narrowed to a final-segment rule for spaces without a Node measurement that shows the narrower rule matches. The tests carry the intermediate-space spellings as parity rows (both `std` and the code find nothing), and the dot spellings, intermediate and final, plus the final space as refusal rows.

## Not covered

The `canonicalize`-only sites (gateway `web.rs`, `archive_routes.rs`, skills `target.rs`) and `vault_guard::tree`'s `read_dir` have no `absolute` call and are not changed here; they are a follow-up card. `assets_dir()` is still `pub` and returns the raw path; the fragment path is its only production raw reader (`f120b18f`), and only an INTERMEDIATE aliased segment reaches the fragment. POSIX is unchanged for a trailing dot or space: it is an ordinary name there. `clippy` never lints the `#[cfg(windows)]` tests (the box is Linux); they are type-checked by `cargo check` on Windows and run by the Windows request.

## Do not

- Do not call `std::path::absolute` on a whole path; ask the OS only for a missing head (`loom_fspath::resolve`).
- Do not rely on `resolve` alone where the result reaches `std::fs`: refuse with `aliases_on_windows` first.
- Do not make an empty path key to the working directory (the pin key, the worktree identity key) or a worktree cwd.
- Do not open a placeholder path for a refused bundled directory; the store has none.
