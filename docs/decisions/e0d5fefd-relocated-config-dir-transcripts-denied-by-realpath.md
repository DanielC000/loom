# e0d5fefd — a relocated `CLAUDE_CONFIG_DIR`'s transcripts are denied by realpath as well as by the raw spelling

Rust sibling of primary card `c8681b1f` (TS `relocatedRootBases` / `rulesOverBases`, record `a92a0913` on primary). Code: `crates/loom-engine/src/deny_rules.rs` (`spawn_transcript_bases`, `relocated_root_bases`, `rules_over_bases`); the one caller is `crates/loom/src/spawn/prepare.rs` `deny_list`, which resolves the bases ONCE per spawn and hands them to every builder and to `spawn_deny_list` through `SpawnDenyInputs::transcript_bases`. The bases are resolved only when a rule of this spawn splices them (a blanket-set role, or any other project exists), so a root that feeds no rule is not glob-checked and the opt-out's warning fires once.

## What it does

Only when `CLAUDE_CONFIG_DIR` is set, the transcript-root and per-other-project `Read()` rules are built over a list of bases: the raw `projects` root, then each DISTINCT realpath of two inputs. `canonicalize(<raw projects root>)` covers a link planted AT `projects`; `canonicalize(<config dir>)` joined with `projects` covers a link at the config dir whose `projects` does not exist yet (a realpath has no partial resolution, so that window would otherwise keep raw-only rules for the session's life). A realpath equal to the RESOLVED raw root (`resolved_text`, TS `path.resolve(root)`: a relative `CLAUDE_CONFIG_DIR` has an absolute realpath without being aliased; compared by `comparison_key`, case- and slash-folded on Windows only) adds nothing. The unset case is byte-identical to before, and so is an un-aliased absolute one. The rules over the bases are de-duplicated within the batch: rule text is forward-slashed on every platform, so on POSIX a realpath that differs from the raw root only by `\` against `/` yields a rule byte-identical to the raw one.

Glob safety is asserted on the raw `CLAUDE_CONFIG_DIR`, the raw root and both realpaths, each exactly as the filesystem names it (decisions `4719181f`, `86cf53d9`): a clean alias of a bracketed real directory is refused at spawn.

## Verdicts on the TS records

- `a92a0913` (realpath rule beside the raw one, never instead of it; every applicable form applies): KEEP.
- `4719181f` (assert on the UNFOLDED realpath): KEEP.
- `d78f8217` (per-other-project deny is best-effort, never a structural guarantee): KEEP, and the realpath rules inherit the same limit.
- `f2bb9dbe` (realpath read per spawn, so a junction made since boot is covered): KEEP; `canonicalize` runs inside every spawn's rule build.

## Measured on Windows 11 (Rust `std::fs::canonicalize`, `\\?\` stripped by `real_path`)

A junction at the config dir, a junction at `projects`, and an 8.3 short name all resolve to the long real path. A case-variant spelling resolves to the real on-disk case, and gets no separate rule when it differs from the raw root only by case (the TS residual, kept: whether the engine matches the rule case-sensitively is unmeasured). A trailing-dot spelling (`dir.\projects` or `projects.`) RESOLVES to the real directory, because Win32 strips the dot; Node's `realpathSync` throws ENOENT and falls back to the raw spelling. So the alias is covered here and remains a TS residual: a deliberate Rust improvement, not parity (pinned by `a_trailing_dot_alias_resolves_to_the_real_dir_and_is_denied`). A trailing-space spelling is NotFound and falls back to the resolved spelling. A trailing-dot TARGET that is glob-unsafe (e.g. `cfg.` resolving into a bracketed directory) is REFUSED in Rust, where TS spawns because it cannot realpath the alias: fail-closed, consistent with 4719181f.

## Named residuals

- The boot warning for an unsafe `CLAUDE_CONFIG_DIR` (card `8e5b85c0`) checks only the raw value; a clean alias of a bracketed real directory passes it and is refused at the first spawn instead.
- A case-variant alias gets no separate rule (above).
- The second realpath covers ONE level: a link at an ANCESTOR above a not-yet-existing config dir (macOS `/tmp` -> `/private/tmp`) leaves the first session's rules raw-only. TS has the same gap; the fix is a deepest-existing-ancestor walk (follow-up filed by the Lead, both ports).
- Windows case folding (`comparison_key`) uses Unicode `to_lowercase`, not the NTFS upcase table (the KELVIN SIGN folds to `k` here, not on NTFS); it can only add a redundant or miss a case-alias base.
- A RELATIVE `CLAUDE_CONFIG_DIR`'s realpaths resolve against the DAEMON's working directory, not the session's.
- FAIL-CLOSED residual, Windows: an un-aliased drive-less rooted dir (`\srv`, `/srv`) or a drive-relative one (`C:foo`) resolves to a drive-qualified or cwd-based absolute spelling that differs from its raw text, so it gets one extra base and its rules. Never narrower than TS, so it denies more, not less.
- The opt-out's (`LOOM_ALLOW_UNSAFE_DENY_ROOTS=1`) glob warning for the realpaths now fires once per spawn; TS fires it once per call (once per builder call). A harmless deviation.
- Like every rule here, this is a deny list over a path set, not a filesystem boundary (`d78f8217`).

## Do not

- Do not drop the realpath bases, or assert glob safety on the raw values alone.
- Do not assert on a forward-slashed twin of a realpath, and do not compare realpaths slash-folded on POSIX (`86cf53d9`).
- Do not rely on the union against the pre-batch list for de-duplication: build each batch's rules once (`rules_over_bases`).
- Do not resolve the bases inside each builder: `deny_list` resolves them once per spawn (realpaths and the opt-out warning are per spawn, not per other project).
- Do not key the skip-equal check by the unresolved root text: a relative dir would get an extra absolute base TS does not emit.
- Do not feed a POSIX-simulated path through a host path API in a test (`encode_project_dir`, `resolve`, `PathBuf::join`, including a `/`-joined name): build the expected value with the same encoder, or use strings and an injected `canonicalize`.
