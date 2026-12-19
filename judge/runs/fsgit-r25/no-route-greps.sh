S=packages/daemon/src; H=packages/shared/src
echo "1 target keptReasonForRefsTestOnly in daemon+shared src (expect the definition only)"
grep -rn "keptReasonForRefsTestOnly" $S $H | cut -c1-110
echo "2 CONTROL same dirs, the keptReasonForRefs word (expect 4 hits: def, TestOnly wrapper, :9527, :10383)"
grep -rn "keptReasonForRefs\b" $S $H | cut -c1-80
echo "3 gateway: files naming any TestOnly export"
grep -rln "TestOnly" $S/gateway || echo none
echo "3c CONTROL gateway names a merge-quarantine route (expect a count above 0)"
grep -c "merge-quarantine/list" $S/gateway/server.ts
echo "4 mcp routers: any import of the merge-quarantine module"
grep -rln "merge-quarantine\.js\|from \".*merge-quarantine" $S/mcp || echo none
echo "4c CONTROL mcp has worker_report"
grep -rl "worker_report" $S/mcp | head -2
echo "5 event-detail writers and tool result objects naming a kept-reason builder outside the module"
grep -rln "keptReasonFor" $S --include=*.ts | grep -v "git/merge-quarantine.ts" || echo none
echo "5c CONTROL same tree, a known name"
grep -rln "clearMergeQuarantineReporting" $S --include=*.ts
echo "6 watchers: files with setInterval that mention merge-quarantine (a same-file overlap, not a call)"
grep -rl "setInterval" $S | xargs grep -l "merge-quarantine" || echo none
echo "6c CONTROL files with setInterval"
grep -rl "setInterval" $S | wc -l
echo "7 env knobs: quarantine in shared config.ts"
grep -ci "quarantine" $H/config.ts
echo "7c CONTROL resolveConfig in config.ts"
grep -c "resolveConfig" $H/config.ts
echo "8 namespace import of the merge-quarantine module anywhere"
grep -rn "import \* as [A-Za-z]* from .*merge-quarantine" $S $H || echo none
echo "8b no import * as of ANY module in the daemon src (so no namespace access exists to hide a TestOnly name)"
grep -rn "import \* as" $S || echo none
echo "8c CONTROL the pattern itself: a sample line it must match (expect the line printed)"
echo 'import * as mq from "./merge-quarantine.js"' | grep "import \* as [A-Za-z]* from .*merge-quarantine"
echo "8d CONTROL the same module IS imported by name (expect hits)"
grep -rn "import {[^}]*} from \"\.\./git/merge-quarantine\.js\"" $S | head -2 | cut -c1-110
