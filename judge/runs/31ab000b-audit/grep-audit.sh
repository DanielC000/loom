#!/usr/bin/env bash
# Re-runnable: from the repo root, `bash judge/runs/31ab000b-audit/grep-audit.sh > judge/runs/31ab000b-audit/grep-log.txt`
cd "$(dirname "$0")/../../../packages/daemon/src" || exit 1
g() { printf '\n## %s\n' "$1"; grep -nE "$1" gateway/*.ts mcp/*.ts | cut -c1-170; printf 'hits=%s\n' "$(grep -cE "$1" gateway/*.ts mcp/*.ts | awk -F: '{s+=$2} END{print s+0}')"; }
g 'mainlineWatermark|mainline-watermark|mainline-trust|parseMainlineWatermark|MAINLINE_BRANCH_TRUST'
g 'worker_landed_tip|workerLandedTip|landedTip'
g 'ungatedLandingCheckTimeoutMs|startupModeCycles'
g 'resolveConfig\(.*\)\.(orchestration|permission)'
g 'urfaced(Signatures|Question)|questionSurfaced|surfaced_signature'
g 'waivedBy|listCardPolicyWaivers'
g 'card_policy_waived'
g 'sticky'
g 'unanswered(Count|Nudge)|lastNudgeAt|nudgeCount'
g 'subscribers|getSubscriber|subscriberCount'
g 'sub:events|subscriptions'
g 'answeredVia'
g 'listOpenQuestions|getQuestionInboxItem|question_pull'
g 'getPendingEntries'
g 'orphanLatchFiles|latch.?tokens?'
# Widened (fix round 1): the whole src tree (event-detail writers in orchestration/, db.ts, sessions/, companion/, pty/, and MCP result objects),
# case-insensitive, spaced / camelCase / snake_case. Hits are read by hand into README.md; a count alone is not a verdict.
w() { printf '\n## WIDE %s\n' "$1"; grep -rnEi "$1" --include=*.ts . | cut -c1-170; printf 'hits=%s\n' "$(grep -rcEi "$1" --include=*.ts . | awk -F: '{s+=$2} END{print s+0}')"; }
w 'mainline.?watermark|previousBranch'
w 'worker.?landed.?tip'
w 'ungated.?landing.?check'
w 'startup.?mode.?cycles'
w 'waived.?by'
w 'surfaced.?(sig|question)|alreadySurfaced'
w 'unanswered'
w 'idle.?nudge.?(unanswered|state)|last.?idle.?nudge'
w 'subscriber.?(count|list)|getSubscribers|subscribersFor|attachedClients'
w 'latch.?tokens?'
w 'detail: \{[^}]*(sha|tip|watermark)'
printf '\n## the merge-quarantine list handler body (gateway/server.ts, 3740-3790) mentions tokens\n'
printf 'hits=%s\n' "$(sed -n 3740,3790p gateway/server.ts | grep -c 'tokens')"
w 'decisionSurfaceSignature|alreadySurfaced'
