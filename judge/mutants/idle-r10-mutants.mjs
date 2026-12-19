// Mutants for the idle-worker B1 mapping round 10 (scenarios/b1-idle-r10-kickoff-pending.mjs): the unconfirmed-large-kickoff signals of worker_list, worker_status and worker_stop.
// m8108 (both turn guards dropped, scenarios of the first pass) is a recorded survivor SUPERSEDED by m8255, which runs the scenario whose composer stays marked past the confirmation.
const PENDING = "large-held-kickoff-reads-pending";
const STOP = "worker-stop-of-a-large-unconfirmed-kickoff";
const SIZE = "large-size-with-a-started-first-turn";
const BOTH = `${PENDING},${STOP}`;
const FIELD = "return pending && kickoffConfirmWindowMs(pending.composerDirtyLen) > 0 ? pending : null;";
const STOP_GUARD = "if (!pending || kickoffConfirmWindowMs(pending.composerDirtyLen) <= 0)";
const WINDOW = "const windowMs = BROKEN_SPAWN_HOLDOFF_MS + kickoffConfirmWindowMs(composerDirtyLen);";
const FIRST_TURN = { file: "pty/host.js", find: "pty.hasFirstTurnStarted(sessionId))", replace: "false)" };
const TURN_SEQ = { file: "pty/host.js", find: "if ((turnSeq ?? 0) !== 0)", replace: "if (false)" };

export default [
  { id: "m8105-pending-field-always-null", file: "mcp/orchestration.js", filter: PENDING, find: FIELD, replace: "return null;", what: "worker_list and worker_status never report a pending kickoff confirmation" },
  { id: "m8106-pending-field-for-ordinary-kickoffs", file: "mcp/orchestration.js", filter: PENDING, find: FIELD, replace: "return pending ? pending : null;", what: "an ordinary-sized unconfirmed kickoff reports a pending confirmation too" },
  { id: "m8107-window-without-floor", file: "pty/host.js", filter: BOTH, find: WINDOW, replace: "const windowMs = kickoffConfirmWindowMs(composerDirtyLen);", what: "the plausible-confirm window drops its flat floor and is only the scaled extra" },
  { id: "m8108-window-outlives-the-first-turn", filter: BOTH, edits: [TURN_SEQ, FIRST_TURN], what: "a kickoff stays pending after its first turn ran, on the field and on the stop warning (SUPERSEDED survivor)" },
  { id: "m8109-stop-never-warns", file: "sessions/service.js", filter: STOP, find: STOP_GUARD, replace: "if (true)", what: "worker_stop never carries the pending-kickoff warning" },
  { id: "m8110-stop-warns-for-ordinary-kickoffs", file: "sessions/service.js", filter: STOP, find: STOP_GUARD, replace: "if (!pending)", what: "worker_stop warns for an ordinary-sized unconfirmed kickoff too" },
  { id: "m8111-stop-warning-names-zero-chars", file: "sessions/service.js", filter: STOP, find: "kickoff (${pending.composerDirtyLen} chars) had not yet confirmed", replace: "kickoff (0 chars) had not yet confirmed", what: "the stop warning names a zero character count" },
  { id: "m8112-control-pending", control: true, file: "index.js", filter: PENDING, find: "", replace: "", what: "no change; the pending-kickoff field scenario must stay green" },
  { id: "m8113-control-stop", control: true, file: "index.js", filter: STOP, find: "", replace: "", what: "no change; the stop-warning scenario must stay green" },
  { id: "m8253-first-turn-started-guard-dropped", filter: SIZE, edits: [FIRST_TURN], what: "a kickoff whose first turn started (engine output after the daemon's Enter) still reads pending while its composer is marked" },
  { id: "m8254-turn-seq-guard-dropped", filter: SIZE, edits: [TURN_SEQ], what: "the completed-turn guard of the confirm window is dropped on its own (a recorded survivor: the built scenarios never reach turnSeq above 0 with firstTurnStarted false)" },
  { id: "m8255-both-turn-guards-dropped", filter: SIZE, edits: [TURN_SEQ, FIRST_TURN], what: "a kickoff stays pending after its first turn started and after it completed while its composer is still marked" },
  { id: "m8256-window-without-floor-stop-only", file: "pty/host.js", filter: STOP, find: WINDOW, replace: "const windowMs = kickoffConfirmWindowMs(composerDirtyLen);", what: "the stop warning names a window without the flat floor" },
  { id: "m8257-control-size", control: true, file: "index.js", filter: SIZE, find: "", replace: "", what: "no change; the marked-size scenario must stay green" },
];
