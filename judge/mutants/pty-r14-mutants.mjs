// Mutants for the pty B1 mapping round 12 (scenarios/b1-pty-r14-*.mjs), ids m7720-m7738 and m7890-m7893. Each is killed by the scenario of its filter, by a check, never by a golden, a timeout or a boot failure. m7720 and m7893 are survivors, outside the corpus.
const LINKED_MGR = "pty-manager-idle-nudge-carries-no-linked-fixes-line-for-a-landed-fix-escalation-relocated-onto-its-board";
const ROUTE = "pty-companion-turn-killed-by-a-usage-cap-is-replayed-with-its-reply-route-and-owner-text";
const PARK = "pty-usage-cap-park-holds-queued-messages-and-replays-the-killed-turn-before-them";
const REFRESH = "pty-companion-refresh-types-the-persona-again-with-no-clear-and-leaves-history-and-viewer-untouched";
const NEW = "pty-companion-new-clears-then-types-the-persona-again-and-starts-an-empty-history";
const ESC_STAMP = "pty-escalation-notice-states-its-filing-instant-and-the-cards-column-read-at-delivery";
const ESC_GONE = "pty-escalation-notice-of-a-card-deleted-while-queued-is-still-delivered-and-says-the-column-is-unknown";
const PARK_EMPTY = "pty-usage-cap-park-with-an-empty-queue-holds-a-message-sent-while-parked-until-the-killed-turn-is-replayed";
const IDLE_MANAGER = "pty-idle-manager-is-nudged-with-its-board-and-escalated-once-after-two-unanswered-nudges";
const IDLE = "orchestration/idle-watcher.js";
const HOST = "pty/host.js";
const GATEWAY = "companion/chat-gateway.js";
const SERVICE = "sessions/service.js";
const REFRESH_GATE = 'if (m.role === "platform")';
const LINE_GATE = "const finalMsg = isPlatform";
const SUBMIT_ROUTE = "this.submit(sessionId, live.lastPrompt, live.lastPromptRoute ?? undefined,";
const SUBMIT_OWNER = "live.lastPromptOwnerText ?? undefined, live.lastPromptProactive, live.lastPromptSenderId, \"rate-limit-replay\", replayOrigin ?? undefined,";
const DRAIN_GUARD = "if (live.rateLimited)\n            return;";
const IDLE_GUARD = "!live.rateLimited && !live.drainHeld && !contextExhaustedHold";
const PARK_FLAG = "live.rateLimited = true;\n                            this.events.onRateLimited(sessionId, until, { resetsAtSeconds";
const RESET_SUBMIT = "this.submitTurn(sessionId, resetCmd);";
const RESET_PERSONA = "this.refreshPersona(sessionId);";
const REINJECT = "pty.enqueueStdin(sid, `[loom:persona-reinject] ${prompt}`, \"system\");";
const TAIL_ARG = "{ resolveTailAtDelivery }";
const AS_OF = "const asOf = new Date().toISOString();";
const TERMINAL = "(terminal)` : ` · column as of";
const UNKNOWN = 'return " · column: unknown";';

// The one single-site probe outside the corpus is NOT in it because a full mutants run reads a survivor as a failure. A leg that records it appends this array to the default export in its own copy of the tree.
export const survivors = [
  { id: "m7720-the-manager-idle-watcher-also-refreshes-the-linked-fixes-line-for-a-manager", file: IDLE, filter: LINKED_MGR, find: REFRESH_GATE, replace: "if (true)", what: "the linked-fixes refresh runs for every idle manager, not only the Lead; the nudge still appends the line for the Lead only, so the nudge text does not show it (the resolver's git work, asked === 0 in the TS test, is not observed)" },
  { id: "m7893-the-persona-reinject-is-stored-as-an-owner-message-on-new-alone", file: "index.js", filter: NEW, find: REINJECT, replace: `${REINJECT} db.insertCompanionMessage({ id: \`mutant-\${Date.now()}\`, sessionId: sid, channel: "in-app", chatId: "cockpit", author: "user", text: prompt, createdAt: new Date().toISOString(), viaVoice: false, proactive: false });`, what: "the m7733 edit run on the /new scenario alone SURVIVED on judgebox: the /new scenario does not see the stored persona: a missing /new check, since the persona row lands in the archived conversation, killable via GET /api/companion/conversations/:sessionId/:seq" },
];

export default [
  { id: "m7722-the-linked-fixes-line-reaches-a-managers-idle-nudge-through-both-gates", file: IDLE, filter: LINKED_MGR, edits: [{ find: REFRESH_GATE, replace: "if (true)" }, { find: LINE_GATE, replace: "const finalMsg = true" }], what: "the refresh runs for managers and their nudge appends its line, so a landed-fix escalation relocated onto a manager's board is named in the manager's nudge" },
  { id: "m7723-the-leads-linked-fixes-scan-reads-escalations-of-every-board", file: "db.js", filter: LINKED_MGR, find: "AND t.project_id = ? AND (? IS NULL", replace: "AND (t.project_id = ? OR 1) AND (? IS NULL", what: "the Platform board's linked-fix scan no longer keys on the board the escalation lives on, so the Lead is told about the one relocated away" },

  { id: "m7721-a-manager-idle-nudge-takes-the-lead-branch-of-the-nudge-text", file: IDLE, filter: [LINKED_MGR, IDLE_MANAGER].join(","), find: LINE_GATE, replace: "const finalMsg = true", what: "every idle nudge takes the Lead branch of its text, which appends the linked-fixes line and drops the bounded board hint a manager's nudge carries" },

  { id: "m7724-a-usage-cap-replay-drops-the-turns-reply-route", file: HOST, filter: ROUTE, find: SUBMIT_ROUTE, replace: "this.submit(sessionId, live.lastPrompt, undefined,", what: "the resume replays the killed companion turn without its reply-to route" },
  { id: "m7725-a-usage-cap-replay-drops-the-turns-owner-text", file: HOST, filter: ROUTE, find: SUBMIT_OWNER, replace: "undefined, live.lastPromptProactive, live.lastPromptSenderId, \"rate-limit-replay\", undefined,", what: "the resume replays the killed companion turn without the owner text the daemon attested for it" },

  { id: "m7726-a-parked-session-drains-its-queue-on-the-next-stop", file: HOST, filter: PARK, find: DRAIN_GUARD, replace: "", what: "the drain no longer stops at the usage-cap park flag, so the engine's own Stop types the queued messages before the replay" },
  { id: "m7727-a-message-sent-to-a-parked-idle-session-is-typed-at-once", file: HOST, filter: PARK_EMPTY, find: IDLE_GUARD, replace: "!live.drainHeld && !contextExhaustedHold", what: "the idle-submit path of the stdin queue ignores the park flag, so a message sent to a parked session with an empty queue is typed at once instead of held" },
  { id: "m7728-a-usage-cap-park-leaves-the-session-unparked", file: HOST, filter: PARK, find: PARK_FLAG, replace: "this.events.onRateLimited(sessionId, until, { resetsAtSeconds", what: "the StopFailure hook reports the cap but never sets the park flag, so nothing is held" },

  { id: "m7729-refresh-also-clears-the-conversation", file: "companion/commands.js", filter: REFRESH, find: "const ok = deps.refreshPersona(route.sessionId);", replace: "const ok = (void deps.resetConversation(route.sessionId), deps.refreshPersona(route.sessionId));", what: "the /refresh command also resets the conversation, so the engine is typed the clear" },
  { id: "m7730-the-persona-reinject-reports-success-and-types-nothing", file: GATEWAY, filter: [REFRESH, NEW].join(","), find: "return this.reinjectPersona(sessionId);", replace: "return true;", what: "the reinject side channel is never called but /refresh and /new still report it done" },
  { id: "m7731-new-types-no-clear", file: GATEWAY, filter: NEW, find: RESET_SUBMIT, replace: ";", what: "the /new command no longer types the engine's clear before the persona" },
  { id: "m7732-new-types-the-persona-before-the-clear", file: GATEWAY, filter: NEW, edits: [{ find: RESET_PERSONA, replace: ";" }, { find: RESET_SUBMIT, replace: "this.refreshPersona(sessionId);\n                this.submitTurn(sessionId, resetCmd);" }], what: "the /new command types the persona first and the clear after it" },
  { id: "m7733-the-persona-reinject-is-stored-as-an-owner-message", file: "index.js", filter: [REFRESH, NEW].join(","), find: "pty.enqueueStdin(sid, `[loom:persona-reinject] ${prompt}`, \"system\");", replace: "pty.enqueueStdin(sid, `[loom:persona-reinject] ${prompt}`, \"system\"); db.insertCompanionMessage({ id: `mutant-${Date.now()}`, sessionId: sid, channel: \"in-app\", chatId: \"cockpit\", author: \"user\", text: prompt, createdAt: new Date().toISOString(), viaVoice: false, proactive: false });", what: "the persona reinject is also recorded as a chat message of the owner" },

  { id: "m7890-the-persona-reinject-is-typed-twice-after-a-refresh", file: "index.js", filter: REFRESH, find: REINJECT, replace: `${REINJECT} ${REINJECT}`, what: "the persona reinject is queued twice, so the engine is typed the persona two times for one /refresh" },
  { id: "m7891-the-persona-reinject-is-typed-twice-after-a-new", file: "index.js", filter: NEW, find: REINJECT, replace: `${REINJECT} ${REINJECT}`, what: "the persona reinject is queued twice, so the engine is typed the persona two times for one /new" },
  { id: "m7892-the-persona-reinject-reports-success-and-types-nothing-on-new-alone", file: GATEWAY, filter: NEW, find: "return this.reinjectPersona(sessionId);", replace: "return true;", what: "the m7730 edit run on the /new scenario alone, which the first-red bail of the two-filter run never reached" },

  { id: "m7734-the-escalation-notice-column-is-read-at-filing", file: SERVICE, filter: ESC_STAMP, find: TAIL_ARG, replace: "{ resolveTailAtDelivery: ((tail) => () => tail)(resolveTailAtDelivery()) }", what: "the column tail is resolved when the notice is queued, so a card closed meanwhile still reads as open" },
  { id: "m7735-the-column-tail-is-stamped-with-the-filing-instant", file: SERVICE, filter: ESC_STAMP, find: AS_OF, replace: "const asOf = now;", what: "the tail's read time is the filing instant instead of the delivery read" },
  { id: "m7736-a-closed-column-is-not-marked-terminal", file: SERVICE, filter: ESC_STAMP, find: TERMINAL, replace: "` : ` · column as of", what: "the tail of a closed card no longer says terminal" },
  { id: "m7737-a-deleted-card-leaves-no-column-marker", file: SERVICE, filter: ESC_GONE, find: UNKNOWN, replace: "return undefined;", what: "a notice whose card is gone carries no unknown-column marker" },

  { id: "m7738-control-identity-pty-r14-scenarios", control: true, file: "index.js", find: "", replace: "", filter: [LINKED_MGR, IDLE_MANAGER, ROUTE, PARK, PARK_EMPTY, REFRESH, NEW, ESC_STAMP, ESC_GONE].join(","), what: "no change; the round 12 scenarios must stay green" },
];
