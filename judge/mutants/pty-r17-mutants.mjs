// Mutants for the pty B1 mapping round 15 of card ec1fe86d (scenarios/b1-pty-r17-*.mjs), ids m8687-m8699. Each is killed by the scenario of its filter, by a check, never by a golden, a timeout or a boot failure.
const STALE = "pty-kickoff-banner-warns-a-new-project-claim-only-on-a-board-of-more-than-ten-cards-and-never-on-a-conditional-or-quoted-claim-or-a-worker";
const DEV = "pty-platform-lead-first-turn-carries-the-dev-addendum-exactly-once-under-loom-dev-at-spawn-and-at-recycle";
const NODEV = "pty-platform-lead-first-turn-carries-no-dev-addendum-without-loom-dev-at-spawn-and-at-recycle";
const FLUSH = "pty-worker-flush-on-a-clean-composer-answers-composer-empty-and-writes-nothing-to-the-engine";
const KEYS = "pty-message-queued-behind-a-human-draft-is-not-released-by-a-lone-esc-an-arrow-key-or-a-multi-line-paste-only-by-ctrl-c";
const DONE = "pty-merge-done-notice-of-a-confirm-pending-when-the-manager-recycled-reaches-the-successor-and-never-the-predecessor";
const REJECTED = "pty-merge-rejected-notice-of-a-confirm-pending-when-the-manager-recycled-reaches-the-successor-and-never-the-predecessor";
const BANNER = "sessions/prompt-stale-banner.js";
const LEAD = "sessions/platform-lead-prompt.js";
const arrowBlock = (tail) => [
  "            // the normal printable/newline path on later iterations.",
  "            if (data.startsWith(BRACKET_PASTE_START, i)) {",
  "                inPaste = true;",
  "                i += BRACKET_PASTE_START.length - 1;",
  "                continue;",
  "            }",
  "            if (data.startsWith(BRACKET_PASTE_END, i)) {",
  "                inPaste = false;",
  "                i += BRACKET_PASTE_END.length - 1;",
  "                continue;",
  "            }",
  "            const next = data[i + 1];",
  ...tail,
].join("\n");

export default [
  { id: "m8687-the-stale-banner-fires-on-a-board-of-exactly-ten-cards", file: BANNER, filter: STALE, find: "    if (!(cards > PROMPT_STALE_BOARD_THRESHOLD))", replace: "    if (!(cards >= PROMPT_STALE_BOARD_THRESHOLD))", what: "the banner's card threshold becomes at-least-ten instead of more-than-ten, so a 10-card board is told its brief is stale" },

  { id: "m8688-a-conditional-claim-is-read-as-an-assertive-one", file: BANNER, filter: STALE, find: "            if (CONDITIONAL_LEAD.test(s.slice(0, m.index)))", replace: "            if (false)", what: "the conditional-lead veto is gone, so \"If the board is empty, bootstrap it\" is read as a claim and bannered" },

  { id: "m8689-a-claim-inside-a-code-span-is-read-as-the-briefs-own-claim", file: BANNER, filter: STALE, find: "        .replace(/`[^`\\n]*`/g, \" \")", replace: "        .replace(/(?!)/g, \" \")", what: "code spans are no longer stripped from the brief before the detector reads it, so a quoted \"This is a new project\" is bannered" },

  { id: "m8690-a-worker-kickoff-is-bannered", file: BANNER, filter: STALE, find: "ctx.role === \"worker\" || ", replace: "", what: "the worker exemption is gone, so a worker's per-task kickoff that quotes the claim is bannered on a full board" },

  { id: "m8691-a-lead-without-loom-dev-is-handed-the-dev-addendum", file: LEAD, filter: NODEV, find: "return isLoomDev() ? `${withOwn}\\n\\n${PLATFORM_LEAD_PROMPT_DEV_ADDENDUM}` : withOwn;", replace: "return `${withOwn}\\n\\n${PLATFORM_LEAD_PROMPT_DEV_ADDENDUM}`;", what: "the dev addendum is appended on every install, so an end user's Lead is told it owns Loom's self-hosting deploy" },

  { id: "m8692-a-lead-under-loom-dev-loses-the-dev-addendum", file: LEAD, filter: DEV, find: "return isLoomDev() ? `${withOwn}\\n\\n${PLATFORM_LEAD_PROMPT_DEV_ADDENDUM}` : withOwn;", replace: "return withOwn;", what: "the dev addendum is never appended, so the self-hosting Lead loses its daemon_restart and deploy framing" },

  { id: "m8693-a-flush-on-a-clean-composer-goes-on-to-press-enter", file: "pty/host.js", filter: FLUSH, find: "        if (!stranded)\n            return Promise.resolve({ ok: false, reason: \"composer-empty\" });", replace: "        if (false)\n            return Promise.resolve({ ok: false, reason: \"composer-empty\" });", what: "the clean-composer refusal is skipped, so worker_flush reasserts the paste boundary and presses Enter on an empty composer and answers something other than composer-empty" },

  { id: "m8694-a-flush-on-a-clean-composer-presses-enter-and-still-answers-composer-empty", file: "pty/host.js", filter: FLUSH, find: "        if (!stranded)\n            return Promise.resolve({ ok: false, reason: \"composer-empty\" });", replace: "        if (!stranded) {\n            this.ptyWrite(sessionId, live, \"\\r\", \"flush-clean\");\n            return Promise.resolve({ ok: false, reason: \"composer-empty\" });\n        }", what: "the refusal still says composer-empty but a bare Enter is written first, so only the engine's own stdin shows that the no-op was not one" },

  { id: "m8695-a-lone-esc-frees-the-composer-draft", file: "pty/host.js", filter: KEYS, find: "    if (data === ESC_KEY)\n        return opts?.doubleEsc ? 0 : prevLen;", replace: "    if (data === ESC_KEY)\n        return 0;", what: "a lone Esc is counted as clearing the draft, so a message queued behind a human's draft is delivered after one Esc" },

  { id: "m8696-an-arrow-key-frees-the-composer-draft", file: "pty/host.js", filter: KEYS, find: arrowBlock(["            if (next === \"[\" || next === \"O\") {", "                i += 2;"]), replace: arrowBlock(["            if (next === \"[\" || next === \"O\") {", "                return 0;"]), what: "any CSI or SS3 key sequence frees the draft, so a message queued behind a draft is delivered after an arrow key" },

  { id: "m8697-a-newline-inside-a-bracketed-paste-frees-the-composer-draft", file: "pty/host.js", filter: KEYS, find: "            if (c === 0x0d || c === 0x0a)\n                len++;\n            continue;", replace: "            if (c === 0x0d || c === 0x0a)\n                return 0;\n            continue;", what: "a newline inside a bracketed paste clears the draft instead of counting toward it, so a multi-line paste no longer holds a queued message" },

  { id: "m8698-the-settle-notice-goes-to-the-session-that-started-the-op", file: "sessions/service.js", filter: [DONE, REJECTED].join(","), find: "    resolveSettleNudgeTarget(sessionId) {", replace: "    resolveSettleNudgeTarget(sessionId) {\n        if (true)\n            return sessionId;", what: "the settle nudge always targets the originating session, so a manager that recycled while its merge was pending never hears the verdict and its dead predecessor is handed it" },

  { id: "m8755-the-settle-notice-is-enqueued-twice", file: "sessions/service.js", filter: DONE, find: "                    const r = this.enqueueDurableMessage(target, msg + this.settleNudgeAttribution(target, managerSessionId) + stampSuffix, { sender: \"system\", taskId, kind: \"warning\" });", replace: "                    this.enqueueDurableMessage(target, msg + this.settleNudgeAttribution(target, managerSessionId) + stampSuffix, { sender: \"system\", taskId, kind: \"warning\" });\n                    const r = this.enqueueDurableMessage(target, msg + this.settleNudgeAttribution(target, managerSessionId) + stampSuffix, { sender: \"system\", taskId, kind: \"warning\" });", what: "the generic merge-done settle push runs twice, so the successor is handed two copies that coalesce into one turn and only an occurrence count sees both" },

  { id: "m8756-a-flush-on-a-clean-composer-reasserts-the-paste-boundary-and-still-answers-composer-empty", file: "pty/host.js", filter: FLUSH, find: "        if (!stranded)\n            return Promise.resolve({ ok: false, reason: \"composer-empty\" });", replace: "        if (!stranded) {\n            this.ptyWrite(sessionId, live, BRACKET_PASTE_START + BRACKET_PASTE_END, \"reassert-paste\");\n            return Promise.resolve({ ok: false, reason: \"composer-empty\" });\n        }", what: "the refusal still says composer-empty but the empty paste pair is written first, which only the engine's own stdin shows (killed on Linux and on hosted Windows; survived once on a local Windows run, so whether the empty pair reaches the engine depends on the host)" },

  { id: "m8781-the-settle-notice-goes-to-the-session-that-started-the-op-rejected-only", file: "sessions/service.js", filter: REJECTED, find: "    resolveSettleNudgeTarget(sessionId) {", replace: "    resolveSettleNudgeTarget(sessionId) {\n        if (true)\n            return sessionId;", what: "m8698 run against the merge-rejected scenario alone: the settle nudge always targets the originating session, so a manager that recycled while its merge was pending never hears the rejection and its dead predecessor is handed it (m8698 stops at the merge-done scenario under --bail, so this is the only run that reaches the rejected scenario's predecessor slot)" },

  { id: "m8699-control-identity-pty-r17-scenarios", control: true, file: "index.js", find: "", replace: "", filter: [STALE, DEV, NODEV, FLUSH, KEYS, DONE, REJECTED].join(","), what: "the unmutated daemon: the round's scenarios are green without any mutant" },
];
