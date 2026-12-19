# d19b16a8 — `loom_fspath::resolve` appends a Normal segment literally

Follow-up to `647839e6` and `0227fdcc` (found in the review of `6a7ca130`).

## Measured (Windows, run 49759612491; `judge/runs/d19b16a8/measure/`, Node values in `node-resolve-measurement.txt`)

- `PathBuf::push` re-reads its argument as a path, and an argument with a prefix and no root REPLACES the buffer. `resolve` pushed every segment, in `anchored` and again in its fold loop, so `C:\x\D:\repo`, `C:\x\D:repo`, `C:\x\a\..\D:\repo` and `\\?\C:\x\D:\repo` all resolved to the drive-relative `D:repo`. Node's `path.win32.resolve` keeps `D:` as a name, and `existsSync` of such a path is false.
- Verbatim paths written with `/` (`\\?\C:\fake\x./../repo`, `…\repo/.`, `…\repo/./`, and the `\\?\UNC\` forms) folded to Node's string on the OLD code, but only by accident: std splits a `\\?\` path on `\` alone, so `x./../repo` is one segment, and `PathBuf::push` re-parsed that segment with `/` as a separator and folded it. The literal append removes that re-parse, and the first fix run (49770029830) went red on rows 5 and the fs test. So a verbatim path is rewritten `/` to `\` first (`verbatim_backslashed`).

## What changed

- `push_component` appends a Normal segment as a plain string (`push_literal`, joined with `\` on Windows, `PathBuf::push` elsewhere, where it is already literal). Prefix and root components still go through `push`. Both `anchored` and the fold loop use it.
- `verbatim_backslashed`: only when the first component is a verbatim prefix, every `/` becomes `\` on the path's own code units (a non-Unicode path is not re-encoded), before the components are read. Non-verbatim paths are untouched.
- `canonicalize_for_containment` (setup-host) re-joined the walk's missing tail with `PathBuf::push`, the same replace quirk, and no earlier guard refuses a `:` segment (`is_unsafe_to_canonicalize` and `has_win32_unsafe_trailing_segment` do not look at it), so it was reachable with a real ancestor. It now uses the one `loom_fspath::push_literal`. TS `vault-path.ts` uses `path.join`, which keeps the name.
- Identity change in `project_key` (and the worktree identity and commondir pin keys, which resolve first): a path with a mid-path drive-like segment keyed as `D:/repo` and now keys as `C:/x/D:/repo`; a verbatim path with `/` keys as the folded path as before.
- Callers keep their signatures. Only a path with a Normal segment that looks like a drive (`X:`) behaves differently; `walk_up_to_git` and the containment walk get the fix through `resolve`.

## Verdicts

| Record | Verdict |
| --- | --- |
| `2bac6209` never call `absolute` on a whole path | KEEP |
| `647839e6` alias predicate and probe | KEEP, unchanged |
| `0227fdcc` refuse an alias before `std::fs` | KEEP, unchanged |

## Not covered

POSIX is unchanged (a colon is an ordinary name there; the fold loop's `/` rewrite is Windows only). A real `D:` directory cannot be created on Windows, so the fs test shows the resolved path stays under its own directory and reaches nothing, not a positive hit on a literal `D:` directory.

A `..` that reaches a verbatim DRIVE root clamps as Node does (rows 10-11, Node values). `..` above a verbatim UNC share: Node climbs out of it (`\\?\UNC\srv\share/../x` gives `\\?\UNC\srv\x`, rows 12-13). Rust stops at the share root instead (measured, Windows run 49810417536, row 12: `\\?\UNC\srv\share\x`; row 13 never ran, since the test stopped at row 12). That is a KNOWN DIVERGENCE FROM NODE, pinned as Rust's current value by `a_dotdot_above_a_verbatim_unc_share_stops_at_the_share_root_unlike_node` (row 12 only), whose message names it; whether to clamp or climb is card `a97c8560`, and the pin is to be changed there, not here. The clamp predates this card: the review's local transliteration of the pre-card fold (not a Windows run of the old code) clamps both rows 12 and 13 at the share root, and the fold loop's `..` branch is not touched here.

## Do not

- Do not `push` a Normal segment onto a `PathBuf` on Windows; use `push_component`.
- Do not drop the `/` to `\` rewrite of a verbatim path: nothing else folds `x./..` once the segment is appended literally.
- Do not rewrite `/` in the body of a NON-verbatim path (std already splits it on `/`); a UNC or device prefix written with `/` still goes through `backslashed`, and the verbatim rewrite covers the whole path including its prefix (row 10 needs that).
- Do not re-join a walk tail onto a real path with `PathBuf::push`; use `loom_fspath::push_literal` (`canonicalize_for_containment` does).
