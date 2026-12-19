# f120b18f — a path Windows would alias is missing at the canonicalize-only sites

Follow-up to `0227fdcc`, which applied the refusal where a `std::path::absolute` call was replaced. These sites had no `absolute` call: they hand a configurable or caller-supplied path straight to `std::fs`.

## Measured (Windows, node v22.16.0; `judge/runs/f120b18f/node-measurement.txt`, script `measure-node-sites.mjs`)

Node's `fs` is literal everywhere: `statSync`, `realpathSync`, `existsSync` and `readFileSync` of `sub./x.js`, `app.js.`, `proj./s1.jsonl`, `repo.` are ENOENT while the stripped sibling exists, and `mkdirSync` / `writeFileSync` of `proj.` create a directory of that exact name, which a plain path then finds. Rust `std` strips the dot (any segment) and a final space, so it opens the sibling and cannot address the literal directory without `\\?\`.

## What changed

`loom_fspath::aliases_on_windows` (the one predicate) is applied before the `std::fs` call at:

- NOT `web.rs` `find_file`: its candidate is built on `canonicalize(root)`, a `\\?\` verbatim path that Win32 does not strip, so it is already literal like Node (measured on Windows, run `49766295481`). A parity-pin test only; the guard first written there was inferred, never measured, and was deleted.
- NOT `spawn/skill_scan.rs` `read_dir` of `<cwd>/.claude/skills`: a deliberate non-guard, because it scans what the child process actually loads, and the child's cwd is stripped by Windows the same way.
- `archive_routes.rs`: `snapshots::confined_path` (path of the snapshot, so read, exists and remove) and `snapshots::ids`.
- `loom-skills` `inject/target.rs` `locate`: one guard for the cwd, `.claude` and `.claude/skills`, logged like an escape.
- `vault_guard::walk`: the root and every child directory.
- `spawn/canonical_root.rs`: the existing-ancestor probe, the `.git` presence check and the `.git` stat. `cwd` is the session's working directory, so a configurable path reaches it; the `gitdir:` pointer's own targets are not guarded (residual).
- `InjectEnv::for_home`: the Obsidian fragment follows TS `OBSIDIAN_PREFLIGHT_FRAGMENT` (`__dirname`), carried as `SkillStore::package_assets()` (`discover::hook_assets()` at boot) instead of `assets_dir().parent()`. With no package assets directory there is no fragment: an empty path that reads as a missing file.

## Verdicts

| Record | Verdict |
| --- | --- |
| `0227fdcc` the alias refusal before `std::fs` | KEEP; four more sites and the fragment path |
| `647839e6` an aliasing path is treated as missing | KEEP |
| `8b38b920` `resolveSkillsTargetDir` is the one chokepoint | KEEP; the new refusal is in that one function, and the per-skill directory needs none (skill names are `[a-z0-9-]`) |
| `7673d096` the git root walk is a synchronous filesystem walk | KEEP |

## Deliberate deviations

- **No snapshot is written for a project id ending in a dot or space.** Node writes into the literal directory; Rust cannot open it. Before, the snapshot went into another project's directory. Real ids are UUIDs, and `recover/snapshot.rs` already returns `false` when `confined_path` answers `None`.
- **A cwd with such a segment gets no skills.** Node's `escapedAncestor` treats an unresolvable cwd as not escaped and `mkdirSync` then creates a literal directory; Rust skips injection and the released-skill reads and re-adopts. Before, skills landed in the stripped sibling's `.claude/skills`.
- **The Obsidian fragment no longer follows `LOOM_ASSET_SKILLS`** (it did not in TS either), and is absent when no package assets directory was found at boot.

## Named residuals

- A child directory literally named with a trailing dot or space (made through `\\?\`) is listed by Node's `listVaultTree` and skipped by Rust.
- **The "a space is stripped only from the final segment" rule is per Win32 path as the API sees it, not per Rust `Path`.** Measured on windows-2025 (run `49779159687`): `std::fs::read_dir(<dir>\"x ")` is an ERROR, because `read_dir` looks up `<path>\*` and the space is then an intermediate segment. So the final-space rows of `archive_routes` (`ids(.., "proj ")`) and `vault_guard` (`tree(spaced_root)`) are PARITY rows with the premise `read_dir(spaced).is_err()`, not refusals; r2 had relabelled them refusals with the premise `read_dir(..).is_ok()`, which was wrong. The `confined_path(.., "proj ", ..)` row is a consistent, non-discriminating refusal (the file path carries the space as an intermediate segment, which `metadata` opens in neither). The final-space rows that use `metadata`/`canonicalize` premises (vault final segment, `canonical_root` `repo `) stay refusals: they passed on the same Windows run.
- An intermediate trailing space is refused though Win32 does not strip it (as in `0227fdcc`): Node reports it missing too, so there is no divergence for an ordinary path.
- The package assets directory is not itself checked for an aliased segment; it comes from the binary's location.
- The `gitdir:` pointer targets in `canonical_root.rs` are read as written, and so are those in `loom-skills` `FsGitDirs::common_dir` (`inject/env.rs`), whose answer `hide_from_git` APPENDS to `<common>/info/exclude`.
- The package assets directory is discovered once at boot; a directory that appears later is not seen by the fragment path.

## Do not

- Do not write a second copy of the trailing-dot/space predicate; call `loom_fspath::aliases_on_windows`.
- Do not open a placeholder or the stripped path for a refused one.
- Do not derive the Obsidian fragment path from `assets_dir()`: `LOOM_ASSET_SKILLS` moves the bundled skills, never the package's own assets.
