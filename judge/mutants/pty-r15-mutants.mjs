// Mutants for the pty B1 mapping round 13 (scenarios/b1-pty-r15-*.mjs and the archived-conversation check of b1-pty-r14-persona.mjs), ids m8020-m8049. Each is killed by the scenario of its filter, by a check, never by a golden, a timeout or a boot failure.
const NEW = "pty-companion-new-clears-then-types-the-persona-again-and-starts-an-empty-history";
const CAP = "pty-weekly-usage-cap-reply-with-a-clean-stop-parks-the-session-and-holds-its-queue";
const PROSE = "pty-weekly-limit-prose-without-a-reset-clock-time-is-an-ordinary-reply-and-its-queue-drains";
const BUSY = "pty-rate-limit-clear-on-a-busy-session-that-was-never-parked-types-nothing-again";
const VAULT_LINT = "pty-session-vault-lint-hook-flags-an-append-marker-in-a-vault-note-and-stays-silent-on-a-clean-note-a-non-note-and-a-file-outside-the-vault";
const MERGE_REUSE = "pty-worker-idle-while-its-verdict-reusing-merge-confirm-is-in-flight-never-has-its-merge-parked-notice-reach-the-manager";
const RESOLVER = "pty-manager-idle-tick-never-reads-the-repo-of-a-landed-fix-linked-to-an-escalation-relocated-onto-its-board";
const SERVICE = "sessions/service.js";
const SINGLE = "pty-message-never-confirmed-after-every-redelivery-parks-and-its-sender-is-told-once";
const SUPERSEDED = "pty-wedged-message-superseded-by-a-newer-directive-parks-without-a-notice-while-the-newer-one-still-gets-its-own";
const REINJECT ="pty.enqueueStdin(sid, `[loom:persona-reinject] ${prompt}`, \"system\");";

export default [
  { id: "m8020-the-persona-reinject-is-stored-as-an-owner-message-before-the-new-archive", file: "index.js", filter: NEW, find: REINJECT, replace: `${REINJECT} db.insertCompanionMessage({ id: \`mutant-\${Date.now()}\`, sessionId: sid, channel: "in-app", chatId: "cockpit", author: "user", text: prompt, createdAt: new Date().toISOString(), viaVoice: false, proactive: false });`, what: "the persona reinject is also recorded as an owner chat message; /new reinjects before it archives, so the row lands in the archived conversation (the m7893 edit, once a survivor)" },

  { id: "m8021-the-weekly-cap-sentinel-never-matches-the-engines-reply", file: "pty/host.js", filter: CAP, find: "if (stats?.lastAssistantText && isWeeklyUsageLimitSentinel(stats.lastAssistantText)) {", replace: "if (stats?.lastAssistantText && false && isWeeklyUsageLimitSentinel(stats.lastAssistantText)) {", what: "a clean Stop whose reply is the weekly-cap text no longer parks the session" },
  { id: "m8022-the-weekly-cap-sentinel-ignores-the-reset-clock-time", file: "orchestration/usage-limit.js", filter: PROSE, find: "WEEKLY_LIMIT_HIT_RE.test(text) && WEEKLY_LIMIT_RESET_CLOCK_RE.test(text)", replace: "WEEKLY_LIMIT_HIT_RE.test(text) && /\\bresets?\\b/i.test(text)", what: "the sentinel needs only the hit-your-limit phrase and the word resets, so prose with a bare number after resets parks the session" },
  { id: "m8023-the-weekly-cap-sentinel-matches-every-reply", file: "pty/host.js", filter: [CAP, PROSE].join(","), find: "if (stats?.lastAssistantText && isWeeklyUsageLimitSentinel(stats.lastAssistantText)) {", replace: "if (stats?.lastAssistantText) {", what: "every reply the engine ends a turn with parks the session" },

  { id: "m8024-a-rate-limit-clear-replays-the-last-prompt-into-a-busy-session", file: "pty/host.js", filter: BUSY, find: "if (live.lastPrompt != null && !live.busy) {", replace: "if (live.lastPrompt != null) {", what: "the resume after a rate-limit clear no longer checks that the session is idle, so a mid-turn session is typed its last prompt a second time" },

  { id: "m8026-the-vault-lint-hook-is-scoped-to-another-folder-than-the-projects-vault", file: "pty/claude-settings.js", filter: VAULT_LINT, find: "node \"${VAULT_LINT_SCRIPT}\" \"${vaultPath}\"", replace: "node \"${VAULT_LINT_SCRIPT}\" \"${vaultPath}-other\"", what: "the hook command names a vault folder that is not the project's, so a note in the real vault is outside it and gets no advisory" },

  { id: "m8027-a-verdict-reusing-merge-confirm-leaves-the-workers-queued-idle-notice-in-place", file: "sessions/service.js", filter: MERGE_REUSE, find: "this.pty.purgeQueuedWorkerIdleNudges(owner, workerSessionId);", replace: "void 0;", what: "the confirm that returns merged inline no longer purges the worker's held parked-merge notice, so it rides the manager's next turn describing a merge that already settled" },

  { id: "m8028-the-manager-idle-watcher-refreshes-the-linked-fixes-of-its-own-board", file: "orchestration/idle-watcher.js", filter: RESOLVER, find: "if (m.role === \"platform\")", replace: "if (true)", what: "the linked-fixes refresh runs for every idle manager, so its tick reads the repo of the fix card linked to an escalation relocated onto its board (the m7720 edit, a survivor in round 12)" },

  { id: "m8029-every-parked-chain-has-its-notice-suppressed-as-a-duplicate", file: SERVICE, filter: SINGLE, find: "const mootReason = joinedOntoParkedRoot && rawMootReason === \"duplicate-parked\" ? null : rawMootReason;", replace: "const mootReason = \"duplicate-parked\";", what: "every parked chain is read as a duplicate, so no genuinely wedged message ever gets its notice" },
  { id: "m8030-a-newer-directive-never-supersedes-an-older-wedged-one", file: SERVICE, filter: SUPERSEDED, find: "return \"superseded-by-newer-directive\";", replace: "return null;", what: "an older wedged directive that a newer one superseded still has its notice sent" },

  { id: "m8031-a-chain-with-no-moot-reason-is-never-recorded-as-parked", file: SERVICE, filter: SUPERSEDED, find: "chainDepth, outcome: \"parked\", ...(mootReason", replace: "chainDepth, outcome: mootReason ? \"parked\" : \"unparked\", ...(mootReason", what: "a parked chain that nothing made moot is recorded under another outcome, so the newer directive of a supersede has no parked event of its own" },

  { id: "m8025-control-identity-pty-r15-scenarios", control: true, file: "index.js", find: "", replace: "", filter: [NEW, CAP, PROSE, BUSY, VAULT_LINT, MERGE_REUSE, RESOLVER, SINGLE, SUPERSEDED, "pty-usage-cap-park-with-an-empty-queue-holds-a-message-sent-while-parked-until-the-killed-turn-is-replayed"].join(","), what: "no change; the round 13 scenarios must stay green" },
];
