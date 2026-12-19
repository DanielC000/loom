#!/bin/bash
# Compares the reference TIER_1_ROUTES rows with remote_tier.rs TIER_ONE and its test's PORTED+UNPORTED lists.
cd "$1" || exit 9
REF=packages/daemon/src/gateway/trust-tier.ts
RS=crates/loom-gateway/src/remote_tier.rs
echo "# command: bash judge/runs/7c4234d3/r3/tier-table-diff.sh <repo root>   (rows of $REF lines 42-181 against $RS)"
echo "# cwd: <repo root>"
echo "# source sha: $(git rev-parse HEAD)"
ts_rows() {
  local line m p
  while IFS= read -r line; do
    if [[ $line =~ method:\ \"([A-Z]+)\",\ pattern:\ \"([^\"]+)\" ]]; then
      m=${BASH_REMATCH[1]}; p=${BASH_REMATCH[2]}
      while [[ $p =~ ^(.*):([A-Za-z]+)(.*)$ ]]; do p="${BASH_REMATCH[1]}{${BASH_REMATCH[2]}}${BASH_REMATCH[3]}"; done
      echo "$m $p"
    fi
  done < <(awk 'NR>=42 && NR<=181' "$REF" | tr -d '\r')
}
rs_rows() { # $1 = first line, $2 = last line
  awk -v a="$1" -v b="$2" 'NR>=a && NR<=b' "$RS" | tr -d '\r' | grep -oE '\("[A-Z]+", "[^"]+"\)' | tr -d '()",' | awk '{print $1" "$2}'
}
TSF=$(mktemp); TBL=$(mktemp); TST=$(mktemp)
ts_rows | sort > "$TSF"
tbl_start=$(grep -n '^const TIER_ONE' "$RS" | cut -d: -f1)
tbl_end=$(awk -v s="$tbl_start" 'NR>s && /^\];/ {print NR; exit}' "$RS")
rs_rows "$tbl_start" "$tbl_end" | sort > "$TBL"
pu_start=$(grep -n 'const PORTED' "$RS" | cut -d: -f1)
pu_end=$(awk -v s="$(grep -n 'const UNPORTED' "$RS" | cut -d: -f1)" 'NR>s && /^    \];/ {print NR; exit}' "$RS")
rs_rows "$pu_start" "$pu_end" | sort > "$TST"
echo "reference rows: $(wc -l < "$TSF")  TIER_ONE rows: $(wc -l < "$TBL")  PORTED+UNPORTED rows: $(wc -l < "$TST")"
echo "--- reference only (missing from TIER_ONE):"; comm -23 "$TSF" "$TBL"
echo "--- TIER_ONE only (not in reference):"; comm -13 "$TSF" "$TBL"
echo "--- TIER_ONE vs the test's lists, differences:"; diff "$TBL" "$TST" && echo none
echo "--- check: this script finds the mainline-trust row in the reference: $(grep -c 'GET /api/projects/{id}/mainline-trust' "$TSF")"
rm -f "$TSF" "$TBL" "$TST"
echo "EXIT=0"
