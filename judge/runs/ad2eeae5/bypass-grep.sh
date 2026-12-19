#!/bin/sh
# Usage: sh judge/runs/ad2eeae5/bypass-grep.sh   (from the repo root; run it through judge/tools/gated-run.mjs so the output is the log)
# The 7619ce82 bypass grep re-run, plus the structural checks of ad2eeae5. Each grep is followed by a control run over a place the pattern is KNOWN to hit.
set -u
cd "$(git rev-parse --show-toplevel)"
X='--exclude=tests.rs --exclude=testing.rs --exclude=home_root_tests.rs --exclude-dir=tests --exclude-dir=pin_tests'
P='fs::(write|remove_file|remove_dir|remove_dir_all|rename|create_dir|create_dir_all|copy|OpenOptions)|File::create|OpenOptions::new'
echo "== 1. raw mutators in crates/loom-skills/src outside fs_guard.rs and tests (expect only inject/target.rs:79, the session working directory)"
grep -rnE "$P" $X --exclude=fs_guard.rs crates/loom-skills/src
echo "== 1c. CONTROL: the same pattern on fs_guard.rs (known present)"
grep -cE "$P" crates/loom-skills/src/fs_guard.rs
echo "== 1d. CONTROL: the same pattern on inject/target.rs (known present)"
grep -cE "$P" crates/loom-skills/src/inject/target.rs
echo "== 2. the same pattern in the other crates' non-test source that mention a skill path"
grep -rnE "$P" $X crates/loom-gateway/src crates/loom-mcp/src crates/loom/src crates/loom-engine/src crates/loom-session/src | grep -iE "skill|provenance" || echo "(none)"
echo "== 2c. CONTROL: a file that names both a raw mutator and 'skill' (gateway skills_routes tests, which the excludes would hide)"
grep -rnE "$P" crates/loom-gateway/src/skills_routes/tests.rs | grep -ic "skill"
echo "== 3. users of the store's path accessors outside crates/loom-skills/src"
grep -rnE --include=*.rs 'skills_dir\(\)|base_dir\(\)|provenance_file\(\)|\.home\(\)' $X crates | grep -v '^crates/loom-skills/src' || echo "(none)"
echo "== 3c. CONTROL: the same accessor pattern inside crates/loom-skills/src (known present)"
grep -rcE --include=*.rs 'skills_dir\(\)|base_dir\(\)|provenance_file\(\)' $X crates/loom-skills/src | grep -v ':0$' | head -5
echo "== 4. no Root impl for a bare path anywhere (expect none)"
grep -rnE 'impl Root for (Path|PathBuf|&)' crates || echo "(none)"
echo "== 4c. CONTROL: the same grep for a Root impl that exists (expect 3: AssetRoot, UserRoot, HomeRoot)"
grep -rnE 'impl Root for (AssetRoot|UserRoot|HomeRoot)' crates | wc -l
echo "== 4d. AssetRoot::new outside tests (expect exactly one: SkillStore::new in paths.rs)"
grep -rn 'AssetRoot::new(' $X crates || echo "(none)"
echo "== 4f. public constructors in fs_guard.rs (expect none: HomeRoot::new and AssetRoot::new are pub(crate); UserRoot's tuple field is the named residual)"
grep -nE 'pub fn new' crates/loom-skills/src/fs_guard.rs || echo "(none)"
echo "== 4g. CONTROL: the crate-private constructors in the same file (expect 2)"
grep -cE 'pub\(crate\) fn new' crates/loom-skills/src/fs_guard.rs
echo "== 4h. the Root trait is sealed (expect the supertrait and three Sealed impls)"
grep -nE 'trait Root: sealed::Sealed|impl sealed::Sealed for' crates/loom-skills/src/fs_guard.rs
echo "== 4e. fs_guard write calls whose first argument is not self.home() (expect placement roots, UserRoot, the probe's HomeRoot, the bundled root)"
grep -rnE '(write_atomic|write_atomic_unique|remove_tree|create_dir|create_new_dir|rename|copy_tree|append_text)\(' $X crates/loom-skills/src --exclude=fs_guard.rs | grep -v 'self\.home()' | grep -v 'fn ' | cut -c1-170
