#!/bin/sh
# Usage: sh judge/runs/7619ce82/bypass-grep.sh   (from the repo root; run it through judge/tools/gated-run.mjs so the output is the log)
# Does any write under the skill store (skills/, skill-base/, skill-provenance.json) bypass fs_guard? Each grep is followed by a control run over a place the pattern
# is KNOWN to hit, so a zero is a zero and not a broken pattern.
set -u
cd "$(git rev-parse --show-toplevel)"
X='--exclude=tests.rs --exclude=testing.rs --exclude=home_root_tests.rs --exclude-dir=tests --exclude-dir=pin_tests'
P='fs::(write|remove_file|remove_dir|remove_dir_all|rename|create_dir|create_dir_all|copy|OpenOptions)|File::create|OpenOptions::new'
echo "== 1. raw mutators in crates/loom-skills/src outside fs_guard.rs and tests (expect only the session scratch dir sites)"
grep -rnE "$P" $X --exclude=fs_guard.rs crates/loom-skills/src
echo "== 1c. CONTROL: the same pattern on fs_guard.rs (known present)"
grep -cE "$P" crates/loom-skills/src/fs_guard.rs
echo "== 1d. CONTROL: the same pattern on inject/place.rs (known present, the scratch dir)"
grep -cE "$P" crates/loom-skills/src/inject/place.rs
echo "== 2. the same pattern in the other crates' non-test source that mention a skill path"
grep -rnE "$P" $X crates/loom-gateway/src crates/loom-mcp/src crates/loom/src crates/loom-engine/src crates/loom-session/src | grep -iE "skill|provenance" || echo "(none)"
echo "== 2c. CONTROL: the same two-stage pipeline on a file that names both a raw mutator and 'skill' (gateway skills_routes tests, which the excludes would hide)"
grep -rnE "$P" crates/loom-gateway/src/skills_routes/tests.rs | grep -ic "skill"
echo "== 3. users of the store's path accessors outside crates/loom-skills/src (reads or writes)"
grep -rnE 'skills_dir\(\)|base_dir\(\)|provenance_file\(\)|\.home\(\)' $X crates --include=*.rs | grep -v '^crates/loom-skills/src' || echo "(none)"
echo "== 3c. CONTROL: the same accessor pattern inside crates/loom-skills/src (known present)"
grep -rcE 'skills_dir\(\)|base_dir\(\)|provenance_file\(\)' $X crates/loom-skills/src --include=*.rs | grep -v ':0$' | head -5
echo "== 4. fs_guard calls under a home root, by file (every one is covered by HomeRoot::admit)"
grep -rnE 'self\.home\(\)' $X crates/loom-skills/src | grep -E 'write_atomic|remove_tree|create_dir|rename|copy_tree|append_text' | cut -d: -f1 | sort | uniq -c
echo "== 4c. the same fs_guard calls whose first argument is NOT self.home() (the roots outside the pin)"
grep -rnE '(write_atomic|write_atomic_unique|remove_tree|create_dir|rename|copy_tree|append_text)\(' $X crates/loom-skills/src --exclude=fs_guard.rs | grep -v 'self\.home()' | grep -v 'fn ' | cut -c1-170
