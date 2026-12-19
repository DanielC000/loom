#!/bin/sh
# The O30 features leg (card 3666fd82), run at the root of an extracted tree on the box. The earlier proof (judge/runs/916002c3/features-final.txt) counted
# `loom-pty` lines in `loom`'s graph and read 0 because `loom` did not depend on it yet, so a 0 proved nothing. This leg asserts the dependency EXISTS
# first (the positive controls), then that `test-support` is in no normal or build edge of `loom`, then proves the count can go red (the negative control).
set -u
TREE="cargo --locked tree -e normal,build,features -p loom"
count() { sh -c "$1" | grep -c "$2"; }

PTY=$(count "$TREE -i loom-pty" 'loom-pty v')
SESSION=$(count "$TREE -i loom-session" 'loom-session v')
ENGINE=$(count "$TREE -i loom-engine" 'loom-engine v')
TS=$(count "$TREE" 'test-support')
DIRECT_PTY=$(count 'cargo --locked tree -e normal -p loom --depth 1' 'loom-pty v')
DIRECT_SESSION=$(count 'cargo --locked tree -e normal -p loom --depth 1' 'loom-session v')
echo "positive control: loom's own direct dependencies on loom-pty / loom-session: $DIRECT_PTY / $DIRECT_SESSION"
echo "positive control: loom-pty edges in loom's graph: $PTY"
echo "positive control: loom-session edges in loom's graph: $SESSION"
echo "positive control: loom-engine edges in loom's graph: $ENGINE"
echo "test-support lines in loom's normal and build graph: $TS"
echo "dev-edge view (the fake is a dev feature of loom): $(count 'cargo --locked tree -e dev,features -p loom' 'test-support') lines"

# The negative control: the same count on a copy whose normal dependency on loom-pty names the feature must go red.
node -e '
const fs = require("fs");
const file = "crates/loom/Cargo.toml";
const text = fs.readFileSync(file, "utf8");
const old = "loom-pty.workspace = true";
if (text.split(old).length !== 2) { console.error("BAD-SPEC: the normal loom-pty line is not unique"); process.exit(5); }
fs.writeFileSync(file, text.replace(old, () => "loom-pty = { workspace = true, features = [\"test-support\"] }"));
' || { echo "NEGATIVE-CONTROL-SETUP-FAILED"; exit 5; }
BAD=$(count "$TREE" 'test-support')
echo "negative control: test-support lines with the feature seeded into the normal dependency: $BAD"

[ "$DIRECT_PTY" -ge 1 ] && [ "$DIRECT_SESSION" -ge 1 ] && [ "$PTY" -ge 1 ] && [ "$SESSION" -ge 1 ] && [ "$ENGINE" -ge 1 ] || { echo "FEATURES-LEG-RED: loom does not depend on what the proof is about"; exit 1; }
[ "$TS" -eq 0 ] || { echo "FEATURES-LEG-RED: the shipped graph carries test-support"; exit 1; }
[ "$BAD" -ge 1 ] || { echo "FEATURES-LEG-RED: the negative control did not go red, so the count cannot see the feature"; exit 1; }
echo "FEATURES-LEG-GREEN"
