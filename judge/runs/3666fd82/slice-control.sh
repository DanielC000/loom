#!/bin/sh
# The control of the slice-compare leg of card 3666fd82, run by leg.sh's `slice-control` leg inside the uploaded tree on the box: the fixture-only arm of the
# MCP liveness (the judge's fixed table, read in test mode only) is switched off, so the slice's seeded sessions, which have no pty, are refused as the
# production wiring refuses them, and the same slice comparison must then go RED. A green here would mean the slice stays green on something other than
# the fixture arm, and the claim "slice-compare is green only through the fixture-only impl" would be unproven.
set -e
node -e '
const fs = require("fs");
const file = "crates/loom/src/mcp_liveness.rs";
const text = fs.readFileSync(file, "utf8");
const old = "self.fixed.as_ref().is_some_and(|fixed| fixed.knows(session_id))";
if (text.split(old).length !== 2) { console.error("CONTROL INVALID: the fixture arm is not there exactly once"); process.exit(97); }
fs.writeFileSync(file, text.replace(old, () => "false"));
'
echo "control applied: the fixture arm of the MCP liveness answers false"
set +e
sh judge/runs/1d07d071/slice.sh
rc=$?
echo "SLICE-EXIT=$rc"
[ "$rc" != 0 ] && echo "CONTROL RED AS REQUIRED" && exit 0
echo "CONTROL FAILED TO GO RED"
exit 1
