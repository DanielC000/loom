# ad2eeae5 — an unpinned skill-store root does not compile

Nit 5 of the `7619ce82` review. `fs_guard` had `impl Root for Path` and `for PathBuf`, which use the default (non-asserting) `admit`, and `HomeRoot` derefs to `Path`. So `write_atomic(&self.skills_dir(), …)` compiled and skipped the home pin; the bypass grep of `7619ce82` was a one-time check, not a structural one.

## What changed

- `fs_guard::AssetRoot`: the bundled-asset directory, admitting always. Its constructor is `pub(crate)` and production calls it only in `SkillStore::new`, from the `assets` argument. `AssetRoot::new(self.skills_dir())` would be the same bypass under another name.
- The `Path` and `PathBuf` `Root` impls are gone, in test builds too: a `cfg(test)` impl would let the lib's own unit-test build compile a bypass. Tests wrap their temp directory in `AssetRoot`.
- `read_text_unlinked(base: &Path, rule: LinkRule, rel)` takes no root: it only reads (`symlink_metadata`, `fs::read`), never writes or creates.
- Round 2 (review findings): `HomeRoot::new` is `pub(crate)` (it builds a NON-asserting root, so `write_atomic(&HomeRoot::new(store.skills_dir()), …)` compiled in any crate), and `Root` is sealed by a private supertrait (`sealed::Sealed`), so no other crate can implement it with the default `admit`.
- Six doctests on `Root` (`crates/loom-skills/src/fs_guard.rs`), five `compile_fail,E0277/E0624` and one `no_run` positive twin using only `store.home()`: a local type implementing `Root`, `&Path`, `&PathBuf`, `&store.skills_dir()` and `HomeRoot::new(store.skills_dir())` as write roots. A doctest sees only public items, so the twin cannot use `AssetRoot`. Rustdoc checks the error codes only on nightly.

## Verdicts

- `7619ce82`: KEEP. Its "do not route the bundled-asset root through `HomeRoot`" now has a type behind it.
- `2902c014`: KEEP.

## Named residuals

- **The would-place probe's contents** (`place.rs:206`) are written through a `UserRoot` on a path inside the home (first-admit only). Typing it as a home root would add `admit` refusals to probe writes, which is a behaviour change, and needs `Dir.root` to carry either kind of root (a wide `place.rs`/`target.rs` change). Card `683a5dd2` carries it.
- **`UserRoot(pub PathBuf)`** can be built from any path, admits by default and uses `NameSurrogate`. That is inherent: a working directory comes from runtime. So the guarantee is "no UNTYPED root", not "no unpinned root under the home". Its two production uses that can land on the home: the probe above, and `target.rs:90` (`Placement` under a session cwd that is under the home, card `e908902c`).
- **`inject/target.rs:79`** (`create_dir_all` of `.claude/skills` by raw `std::fs`) is a user working-directory write, the `e908902c` family; not touched.
- **`SkillStore::new` is `pub` and returns an UNGUARDED store**; the boot opts in with `.guarded()`. A second store built on the home path is a whole-store bypass. A follow-up card carries it.

## Do not

- Do not add a `Root` impl for `Path`/`PathBuf`, make `AssetRoot::new` wider than `pub(crate)`, or build an `AssetRoot` from anything under the home. Mutant m8811 (re-adds the `PathBuf` impl; the `compile_fail` doctests go red).
- Do not make `AssetRoot::admit` refuse (it holds no home handle and the default admits): the bundled write is fenced by `publish_skill_to_bundled`'s own ask of the home first. Mutant m8812 (`admit` returns an error; the publish tests go red).
- Do not pass a root to `read_text_unlinked` again; a read never goes through `admit`.
- Do not make `HomeRoot::new` public again: mutant m8819 (the `HomeRoot::new(store.skills_dir())` doctest goes FAILED).
- Do not drop the `sealed::Sealed` supertrait of `Root`: mutant m8820 (the local-type doctest goes FAILED).
- Do not re-add `impl Root for Path` (with its `Sealed` impl): mutant m8821 (the `&Path` doctest goes FAILED).
- `m8813` is unused; the round-1 mutants were m8811 and m8812, round 2 uses m8819 to m8821.
