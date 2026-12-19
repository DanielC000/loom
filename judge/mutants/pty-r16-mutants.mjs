// Mutants for the pty B1 mapping round 14 of card ec1fe86d (scenarios/b1-pty-r16-*.mjs), ids m8467-m8490. Each is killed by the scenario of its filter, by a check, never by a golden, a timeout or a boot failure.
// m8474-m8479 are hand-made mutants of the vault-lint asset (packages/daemon/assets/vault-lint.mjs): run-mutants edits the compiled daemon only, so they are not entries of this file; see judge/runs/ec1fe86d-r14/README.md.
const PENDING = "pty-idle-notice-queued-behind-a-busy-manager-is-dropped-when-its-worker-merges-and-a-siblings-stays";
const STOP_GATE = "pty-rate-limit-clear-on-a-parked-session-that-is-being-stopped-holds-the-killed-turn-and-types-nothing-while-an-unstopped-one-replays-it";
const RESCUE = "pty-kickoff-memory-cited-note-the-plain-rotation-drops-is-packed-first";
const COUNT = "pty-kickoff-memory-cited-reserve-takes-at-most-three-notes-and-the-rest-keep-their-rotation-place";
const FRACTION = "pty-kickoff-memory-cited-reserve-stops-at-half-the-token-cap-and-a-note-past-it-keeps-its-rotation-place";
const LEAD = "pty-platform-lead-lineages-each-get-their-own-resume-doc-in-their-first-turn-and-a-recycle-successor-keeps-it";
const VAULT_LINT = "pty-session-vault-lint-hook-checks-note-size-and-opt-in-wikilinks-and-honours-the-opt-out-the-fences-and-the-code-spans";
const RECALL = "sessions/project-memory-recall.js";

export default [
  { id: "m8467-the-merge-purge-never-drops-an-idle-notice-queued-behind-the-busy-manager", file: "pty/host.js", filter: PENDING, find: "if (prefixes.some((p) => stripPossibleDuplicateFrame(m.text).startsWith(p))) {", replace: "if (false) {", what: "purgeQueuedWorkerIdleNudges no longer scans the manager's queue, so the idle notice of a worker that just merged stays queued and drains after the merge claiming the worker still awaits a reply" },

  { id: "m8468-a-rate-limit-clear-replays-the-killed-turn-into-a-session-being-stopped", file: "pty/host.js", filter: STOP_GATE, find: "const blocked = live.stopping || live.drainHeld || this.isBlockedOnUnresolvedBootDialog(live);", replace: "const blocked = live.drainHeld || this.isBlockedOnUnresolvedBootDialog(live);", what: "the resume after a rate-limit clear no longer holds the killed turn while the session is being stopped, so it is typed into the dying engine and lost" },

  { id: "m8469-a-note-the-kickoff-cites-is-never-moved-to-the-front-of-the-rotation", file: RECALL, filter: RESCUE, find: "const prioritizedCitedIds = new Set(packCitedRestPrefix(citedRest, citedReserveTokens, annotate));", replace: "const prioritizedCitedIds = new Set([]);", what: "the citation-priority reserve selects no note, so a cited pinned note the plain rotation drops is dropped and the warning about it is all the kickoff carries" },

  { id: "m8470-the-cited-reserve-has-no-count-bound", file: RECALL, filter: COUNT, find: "const CITED_REST_RESERVE_MAX_COUNT = 3;", replace: "const CITED_REST_RESERVE_MAX_COUNT = 99;", what: "every cited note fitting the token bound is moved ahead of the uncited ones, so a kickoff citing many keys starves the rest of the pinned tier" },

  { id: "m8471-the-cited-reserve-may-fill-the-whole-token-cap", file: RECALL, filter: FRACTION, find: "const CITED_REST_RESERVE_FRACTION = 0.5;", replace: "const CITED_REST_RESERVE_FRACTION = 1;", what: "the cited reserve may take the whole pinned cap instead of half of it, so a second large cited note is moved ahead of the uncited ones" },

  { id: "m8473-every-platform-lead-lineage-claims-the-plain-resume-doc", file: "sessions/platform-lead-prompt.js", filter: LEAD, find: "if (primary === lineageId)", replace: "if (true)", what: "a Lead of a later lineage resolves to the plain resume doc file, so two Leads of different lineages share one file" },

  { id: "m8490-control-identity-pty-r16-scenarios", control: true, file: "index.js", find: "", replace: "", filter: [PENDING, STOP_GATE, RESCUE, COUNT, FRACTION, LEAD, VAULT_LINT].join(","), what: "the unmutated daemon: the round's scenarios are green without any mutant" },
];
