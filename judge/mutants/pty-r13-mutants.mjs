// Mutants for the pty B1 mapping round 11 (scenarios/b1-pty-r13-*.mjs), ids m4016-m4043 and m4045, and the control m4109. Each is killed by the scenario of its filter, by a check, never by a golden, a timeout or a boot failure.
const LIVE_SUCCESSOR = "pty-session-message-to-a-live-session-that-has-a-successor-is-dropped-naming-it-and-nothing-is-delivered-redirected-or-boarded-for-the-lead-and-the-companion";
const ROUTING = "pty-session-message-to-a-dead-session-routes-to-its-live-successor-and-a-retry-after-a-drop-is-not-a-replayed-non-delivery";
const RESUME_PIN = "pty-resume-of-a-worker-or-assistant-whose-agent-is-gone-boots-in-auto-while-a-manager-with-no-agent-follows-the-projects-mode";
const HUMAN_HOLD = "pty-message-queued-behind-a-turn-and-a-human-line-typed-during-it-is-delivered-only-after-the-humans-own-turn-has-ended";
const LINKED_FIXES = "pty-lead-idle-nudge-names-the-escalation-cards-whose-linked-fix-landed-and-leaves-out-unlanded-terminal-and-unlinked-ones";
const SERVICE = "sessions/service.js";
const HOST = "pty/host.js";
const FIXES = "orchestration/linked-fixes.js";
const RESUME_FALLBACK = ": withRolePermissionModeCyclesPin(config.permission, session.role ?? undefined);";
const PINNED_ROLES = 'return role === "worker" || role === "assistant"';
const ARM_LATCH = "live.humanSubmitHeldArmedDuringTurn = live.busy;";
const ARM_HOLD = "live.humanSubmitHeldUntil = Date.now() + HUMAN_SUBMIT_CONFIRM_HOLD_MS;";
const STOP_LATCH = "if (live.humanSubmitHeldArmedDuringTurn) {";
const DRAIN_HOLD = "if (this.isHumanSubmitHeld(live))";
const HOLD_BOUND = "if (Date.now() < live.humanSubmitHeldUntil)";
const CLEAR_BRANCH = "else if (wasDirty && live.composerLen === 0) {";
const IDLE_GATE = "&& !stillGiveUpHeld && !this.isHumanSubmitHeld(live) &&";
const ANSWERED = "pty-answered-question-its-manager-has-not-pulled-for-fifteen-minutes-draws-one-re-nudge-each-and-none-for-a-young-pending-consumed-or-notice-question-a-snoozed-paused-or-done-manager";
const SNOOZE_SKIP = "if (state && state.policy !== \"watching\")\n                continue; // manager itself flagged waiting/suppressed";
const HUMAN_RACE = "pty-message-queued-during-a-human-draft-waits-for-the-engine-to-confirm-the-humans-turn-and-a-ctrl-c-or-backspace-clear-does-not-hold-it";
const HUMAN_EXPIRY = "pty-message-queued-behind-a-human-turn-whose-hook-never-confirms-is-delivered-once-the-hold-bound-expires";
const DISCLOSE = "// disclose it via `replacedBy` and let the caller re-address it.\n            const successor = this.db.getSuccessor(sessionId);";
const DROPPED = 'return { deliveryStatus: "dropped", replacedBy: successor.id };';
const AUDIT_DETAIL = "detail: { replacedBy: successor.id },";
const CACHE_GUARD = 'if (result.deliveryStatus !== "dropped")';
const LINEAGE = "const successor = liveLineageSuccessor(this.db, sessionId);";
const DUPLICATE = "return { ...prior.result, duplicate: true };";
const COMPANION_EVENT = 'recordSupersededEvent(target, resolved.session, resolved.replacedBy, "session_message");';
const COMPANION_GATE = 'if (onSuperseded === "disclose" && target.processState === "live") {';

export default [
  { id: "m4016-a-live-session-with-a-recycle-successor-is-delivered-into", file: SERVICE, filter: LIVE_SUCCESSOR, find: DISCLOSE, replace: DISCLOSE.replace("this.db.getSuccessor(sessionId)", "undefined"), what: "the Lead's session_message no longer looks for a successor of a live target, so the message is delivered into the superseded session" },
  { id: "m4017-a-live-session-with-a-recycle-successor-is-silently-redirected", file: SERVICE, filter: LIVE_SUCCESSOR, find: DROPPED, replace: "return { ...deliverLive(successor), routedTo: successor.id };", what: "a live-but-recycled target's message is delivered to its successor and reported as routed instead of dropped" },
  { id: "m4018-the-drop-audit-event-does-not-name-the-successor", file: SERVICE, filter: LIVE_SUCCESSOR, find: AUDIT_DETAIL, replace: "detail: { replaced: true },", what: "the audit event filed for a dropped message no longer carries replacedBy" },
  { id: "m4019-a-dropped-send-is-cached-for-the-dedupe-window", file: SERVICE, filter: ROUTING, find: CACHE_GUARD, replace: "if (true)", what: "the Lead's retry dedupe also caches a dropped result, so a retry after the predecessor stopped replays the drop" },
  { id: "m4020-a-dropped-result-omits-the-successor-id", file: SERVICE, filter: LIVE_SUCCESSOR, find: DROPPED, replace: 'return { deliveryStatus: "dropped" };', what: "a dropped result no longer names the successor" },
  { id: "m4021-a-dead-session-with-a-live-successor-is-boarded-not-routed", file: SERVICE, filter: ROUTING, find: LINEAGE, replace: "const successor = null;", what: "a not-live target is never resolved to its live lineage successor, so the message is boarded as a card" },
  { id: "m4022-a-repeated-send-is-not-flagged-as-a-duplicate", file: SERVICE, filter: ROUTING, find: DUPLICATE, replace: "return { ...prior.result };", what: "a deduped replay of the Lead's message no longer carries duplicate:true" },
  { id: "m4023-the-companions-drop-files-no-audit-event", file: "companion/capabilities.js", filter: LIVE_SUCCESSOR, find: COMPANION_EVENT, replace: "", what: "the companion's disclosure of a superseded session_message target no longer records the audit event" },
  { id: "m4024-the-companions-own-superseded-check-is-off-for-a-message", file: "companion/capabilities.js", filter: LIVE_SUCCESSOR, find: COMPANION_GATE, replace: "if (false) {", what: "the companion layer no longer discloses a superseded live target, leaving the service's own drop to answer without the companion's note" },
  { id: "m4025-a-resume-with-no-agent-row-drops-the-role-mode-pin", file: SERVICE, filter: RESUME_PIN, find: RESUME_FALLBACK, replace: ": config.permission;", what: "the resume fallback for a missing agent row uses the project's bare permission, so a worker or assistant resumes in the project's own mode" },
  { id: "m4026-the-role-mode-pin-leaves-out-the-assistant", file: SERVICE, filter: RESUME_PIN, find: PINNED_ROLES, replace: 'return role === "worker"', what: "only the worker role is pinned to the auto-reaching cycle count, for a resume with or without its agent" },
  { id: "m4027-the-role-mode-pin-also-covers-the-manager", file: SERVICE, filter: RESUME_PIN, find: PINNED_ROLES, replace: 'return role === "worker" || role === "assistant" || role === "manager"', what: "a manager is pinned to the auto-reaching cycle count too" },
  { id: "m4028-a-resume-with-no-agent-row-pins-every-role", file: SERVICE, filter: RESUME_PIN, find: RESUME_FALLBACK, replace: ': withRolePermissionModeCyclesPin(config.permission, "worker");', what: "the resume fallback pins whatever the session's role, so a manager with no agent row resumes in auto" },
  { id: "m4029-a-human-line-typed-during-a-turn-does-not-latch-that-turn", file: HOST, filter: HUMAN_HOLD, find: ARM_LATCH, replace: "live.humanSubmitHeldArmedDuringTurn = false;", what: "the human-submit hold forgets that a turn was already in flight when it was armed, so that turn's own Stop clears it" },
  { id: "m4030-a-human-line-typed-into-the-terminal-arms-no-hold", file: HOST, filter: HUMAN_HOLD, find: ARM_HOLD, replace: "live.humanSubmitHeldUntil = null;", what: "a genuine Enter-submit never holds the daemon's queued messages" },
  { id: "m4031-a-stop-clears-the-hold-even-when-it-was-armed-during-a-turn", file: HOST, filter: HUMAN_HOLD, find: STOP_LATCH, replace: "if (false) {", what: "the Stop hook consumes no latch and clears the hold on the first Stop whatever turn it belongs to" },
  { id: "m4032-the-queue-drain-ignores-the-human-submit-hold", file: HOST, filter: HUMAN_HOLD, find: DRAIN_HOLD, replace: "if (false)", what: "drainPending no longer checks the hold, so the first Stop hands the queued message over" },
  { id: "m4033-an-escalation-whose-fix-is-not-merged-is-named", file: FIXES, filter: LINKED_FIXES, find: "if (merged)", replace: "if (true)", what: "the Lead's linked-fixes list names every open linked escalation, merged or not" },
  { id: "m4034-an-escalation-in-the-terminal-column-is-named", file: FIXES, filter: LINKED_FIXES, find: "terminalKey, LINKED_FIXES_MAX_LINKS", replace: '"no-such-column", LINKED_FIXES_MAX_LINKS', what: "the scan no longer leaves out escalations already in the terminal column" },
  { id: "m4035-a-single-linked-fix-is-worded-as-plural-cards", file: FIXES, filter: LINKED_FIXES, find: 'ids.length === 1 ? " has a" : "s have"', replace: 'ids.length === 2 ? " has a" : "s have"', what: "one card is worded as 'cards have' in the nudge line" },
  { id: "m4036-the-linked-fixes-line-names-a-six-character-id", file: FIXES, filter: LINKED_FIXES, find: 'id.slice(0, 8)).join(", ")', replace: 'id.slice(0, 6)).join(", ")', what: "the nudge line names each card by six characters of its id instead of eight" },
  { id: "m4037-the-lead-never-refreshes-its-linked-fixes", file: "orchestration/idle-watcher.js", filter: LINKED_FIXES, find: 'if (m.role === "platform")', replace: "if (false)", what: "the idle watcher never refreshes the linked-fixes line for the Lead, so no nudge carries it" },
  { id: "m4038-a-human-enter-drains-the-queue-at-once", file: HOST, filter: HUMAN_RACE, find: ARM_HOLD, replace: "live.humanSubmitHeldUntil = null; this.drainPending(sessionId);", what: "a genuine Enter-submit hands the queued message to the engine in the same call, before the engine has confirmed the human's turn" },
  { id: "m4039-the-human-submit-hold-never-expires", file: HOST, filter: HUMAN_EXPIRY, find: HOLD_BOUND, replace: "if (true)", what: "the hold bound is ignored, so a queued message waits for a hook that never comes" },
  { id: "m4040-a-ctrl-c-clear-arms-a-hold-and-drains-nothing", file: HOST, filter: HUMAN_RACE, find: CLEAR_BRANCH, replace: "else if (wasDirty && live.composerLen === 0 && (live.humanSubmitHeldUntil = Date.now() + HUMAN_SUBMIT_CONFIRM_HOLD_MS) && false) {", what: "clearing the draft arms the human-submit hold instead of draining the queue" },
  { id: "m4041-a-message-arriving-in-the-unconfirmed-gap-is-submitted-at-once", file: HOST, filter: HUMAN_RACE, find: IDLE_GATE, replace: "&& !stillGiveUpHeld &&", what: "the immediate-submit gate no longer honours the hold, so a message arriving after the human's Enter is pasted at once" },
  { id: "m4043-the-human-submit-hold-bound-never-holds", file: HOST, filter: HUMAN_EXPIRY, find: HOLD_BOUND, replace: "if (false)", what: "the hold bound is treated as already expired, so a message queued behind a human Enter is handed over at once" },
  { id: "m4045-the-companions-dropped-answer-also-claims-routing-to-the-successor", file: "companion/capabilities.js", filter: LIVE_SUCCESSOR, find: "note: `session ${target} has already been replaced by its recycle successor ${resolved.replacedBy} — not delivered;", replace: "routedTo: resolved.replacedBy, note: `session ${target} has already been replaced by its recycle successor ${resolved.replacedBy} — not delivered;", what: "the companion's dropped answer to a superseded session_message also carries routedTo naming the successor" },
  { id: "m4109-control-identity-pty-r13-scenarios", control: true, file: "index.js", find: "", replace: "", filter: [LIVE_SUCCESSOR, ROUTING, RESUME_PIN, HUMAN_HOLD, LINKED_FIXES, HUMAN_RACE, HUMAN_EXPIRY, ANSWERED].join(","), what: "no change; the round 11 scenarios must stay green" },
  { id: "m4042-a-snoozed-manager-is-told-its-answered-question-eight-seconds-late", file: "orchestration/idle-watcher.js", filter: ANSWERED, find: SNOOZE_SKIP, replace: SNOOZE_SKIP.replace('state.policy !== "watching")', 'state.policy !== "watching" && !(state.policy === "snoozed" && Date.now() - (globalThis.__judgeLateSnooze ??= Date.now()) > 8000))'), what: "the answered-stuck scan skips a snoozed manager only for its first eight seconds of being judged, then nudges it while it is still snoozed" },
];
