#!/bin/sh
# The control of the slice-compare leg of card f11011ce, run by leg.sh's `slice-control` leg inside the uploaded tree on the box: the MCP liveness is
# switched from AlwaysReachable to "no session is reachable" (what switching it to the session registry would do to the slice's seeded sessions, which
# have no pty), and the same slice comparison must then go RED. A green here would mean the slice comparison cannot see the liveness line at all.
set -e
before=$(grep -c 'liveness: Arc::new(loom_mcp::AlwaysReachable),' crates/loom/src/wiring.rs)
[ "$before" = 1 ] || { echo "CONTROL INVALID: the liveness line is not there exactly once ($before)"; exit 97; }
sed -i 's|liveness: Arc::new(loom_mcp::AlwaysReachable),|liveness: Arc::new(\|_: \&str\| false),|' crates/loom/src/wiring.rs
after=$(grep -c 'liveness: Arc::new(|_: &str| false),' crates/loom/src/wiring.rs)
[ "$after" = 1 ] || { echo "CONTROL INVALID: the mutation did not apply"; exit 98; }
echo "control applied: MCP liveness answers false for every session"
set +e
sh judge/runs/1d07d071/slice.sh
rc=$?
echo "SLICE-EXIT=$rc"
[ "$rc" != 0 ] && echo "CONTROL RED AS REQUIRED" && exit 0
echo "CONTROL FAILED TO GO RED"
exit 1
