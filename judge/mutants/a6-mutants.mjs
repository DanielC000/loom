// Mutants for the A.6 invariant closing scenarios (scenarios/a6-*.mjs), ids m4171-m4190 and the control m4199. Each is killed by the scenario of its filter, by a check, never by a golden, a timeout or a boot failure.
const ROLES = "session-spawn-disallowed-tools-of-every-role";
const GRID = "session-engine-runs-in-the-projects-pinned-pty-grid";
const STOP = "session-graceful-stop-of-an-engine-ignoring-ctrl-c-sends-four-interrupts-then-escalates";
const LEAP = "worker-message-leapfrog-cap-freezes-a-quiet-message-after-five-displacements";
const FOLLOW = "mainline-watermark-follows-a-managers-branch-create-and-switch-back-so-landings-onto-each-branch-each-file-a-repoint-record-and-no-high-alert";
const HOST = "pty/host.js";
const TASKS = "out.push(...TASK_TRACKING_TOOLS);";
const SCHED = "out.push(...HARNESS_SCHEDULING_TOOLS);";
const HUMAN = "out.push(...HUMAN_PROMPT_TOOLS);";
const COLS = "                cols: opts.geometry.cols,";
const ROWS = "                rows: opts.geometry.rows,";
const STOP1 = 'this.ptyWrite(sessionId, live, "\\x03", "stop-ctrl-c");\n';
const STOP1_SECOND = 'this.ptyWrite(sessionId, live, "\\x03", "stop-ctrl-c"); }, GRACEFUL_STOP_GAP_MS);';
const ESC1 = 'this.ptyWrite(sessionId, live, "\\x03", "stop-escalate-ctrl-c");\n';
const ESC1_SECOND = 'this.ptyWrite(sessionId, live, "\\x03", "stop-escalate-ctrl-c"); }, GRACEFUL_STOP_GAP_MS);';
const FREEZE = "if ((candidate.leapfrogCount ?? 0) >= AGENT_COALESCE_MAX_COUNT)";
const BUMP = "displaced.leapfrogCount = (displaced.leapfrogCount ?? 0) + 1;";
const CREATE_REPOINT = "this.db.repointMainlineWatermark(projectId, repoKey, branch, freshStartSha, managerSessionId);";
const REPOINT = "this.db.repointMainlineWatermark(projectId, repoKey, result.branch, result.sha, managerSessionId);";

const roleOnly = (call, role) => `if (role !== "${role}") ${call}`;

export default [
  { id: "m4171-the-platform-lead-also-drops-native-task-tracking-not", file: HOST, filter: ROLES, find: TASKS, replace: roleOnly(TASKS, "platform"), what: "a platform session spawns without the native task-tracking tools disallowed" },
  { id: "m4172-the-auditor-keeps-native-task-tracking", file: HOST, filter: ROLES, find: TASKS, replace: roleOnly(TASKS, "auditor"), what: "an auditor session spawns without the native task-tracking tools disallowed" },
  { id: "m4173-the-manager-keeps-native-task-tracking", file: HOST, filter: ROLES, find: TASKS, replace: roleOnly(TASKS, "manager"), what: "a manager session spawns without the native task-tracking tools disallowed" },
  { id: "m4174-the-setup-assistant-may-self-schedule", file: HOST, filter: ROLES, find: SCHED, replace: roleOnly(SCHED, "setup"), what: "a setup session spawns without the self-scheduling tools disallowed" },
  { id: "m4175-the-assistant-may-self-schedule", file: HOST, filter: ROLES, find: SCHED, replace: roleOnly(SCHED, "assistant"), what: "an assistant session spawns without the self-scheduling tools disallowed" },
  { id: "m4176-the-workspace-auditor-may-ask-the-human", file: HOST, filter: ROLES, find: HUMAN, replace: roleOnly(HUMAN, "workspace-auditor"), what: "a workspace-auditor session spawns without the human-prompt tools disallowed" },
  { id: "m4177-the-auditor-may-ask-the-human", file: HOST, filter: ROLES, find: HUMAN, replace: roleOnly(HUMAN, "auditor"), what: "an auditor session spawns without the human-prompt tools disallowed" },
  { id: "m4178-the-engine-pty-ignores-the-pinned-columns", file: HOST, filter: GRID, find: COLS, replace: "                cols: 80,", what: "the engine's pty is opened with the platform column count whatever the project pins" },
  { id: "m4179-the-engine-pty-ignores-the-pinned-rows", file: HOST, filter: GRID, find: ROWS, replace: "                rows: 24,", what: "the engine's pty is opened with the platform row count whatever the project pins" },
  { id: "m4180-a-graceful-stop-writes-one-interrupt-at-first", file: HOST, filter: STOP, find: STOP1_SECOND, replace: "; }, GRACEFUL_STOP_GAP_MS);", what: "the graceful stop's first stage writes one Ctrl-C instead of two" },
  { id: "m4181-a-graceful-stop-writes-three-interrupts-at-first", file: HOST, filter: STOP, find: STOP1, replace: STOP1 + '            this.ptyWrite(sessionId, live, "\\x03", "stop-ctrl-c");\n', what: "the graceful stop's first stage writes three Ctrl-C instead of two" },
  { id: "m4182-the-escalation-retry-writes-one-interrupt", file: HOST, filter: STOP, find: ESC1_SECOND, replace: "; }, GRACEFUL_STOP_GAP_MS);", what: "the escalation retry writes one Ctrl-C instead of two" },
  { id: "m4183-the-escalation-retry-writes-no-interrupt-at-first", file: HOST, filter: STOP, find: ESC1, replace: "", what: "the escalation retry's first Ctrl-C is dropped, leaving one of its two" },
  { id: "m4184-the-escalation-retry-writes-three-interrupts", file: HOST, filter: STOP, find: ESC1, replace: ESC1 + '            this.ptyWrite(sessionId, live, "\\x03", "stop-escalate-ctrl-c");\n', what: "the escalation retry writes three Ctrl-C instead of two" },
  { id: "m4185-a-displaced-message-is-never-frozen", file: HOST, filter: LEAP, find: FREEZE, replace: "if (false)", what: "the reorder scan no longer stops at an entry that has been displaced the cap number of times" },
  { id: "m4186-the-leapfrog-count-is-never-bumped", file: HOST, filter: LEAP, find: BUMP, replace: "", what: "a displaced entry's leapfrog count stays zero, so it can be displaced without bound" },
  { id: "m4187-a-message-is-frozen-after-three-displacements", file: HOST, filter: LEAP, find: FREEZE, replace: "if ((candidate.leapfrogCount ?? 0) >= 3)", what: "the leapfrog cap is three instead of five" },
  { id: "m4188-a-message-is-frozen-only-after-seven-displacements", file: HOST, filter: LEAP, find: FREEZE, replace: "if ((candidate.leapfrogCount ?? 0) >= 7)", what: "the leapfrog cap is seven instead of five" },
  { id: "m4189-a-manager-checkout-does-not-repoint-the-watermark", file: "sessions/service.js", filter: FOLLOW, find: REPOINT, replace: "", what: "a successful project_checkout_branch leaves the mainline watermark on the old branch" },
  { id: "m4190-a-manager-checkout-repoints-to-the-wrong-sha", file: "sessions/service.js", filter: FOLLOW, find: REPOINT, replace: REPOINT.replace("result.sha", "oldWatermark?.sha ?? result.sha"), what: "the re-point after a checkout records the previous branch's tip instead of the checked-out tip" },
  { id: "m4191-a-manager-branch-create-does-not-repoint-the-watermark", file: "sessions/service.js", filter: FOLLOW, find: CREATE_REPOINT, replace: "", what: "a successful project_checkout_branch create:true leaves the mainline watermark on the old branch" },
  { id: "m4192-a-manager-branch-create-repoints-to-the-old-branch", file: "sessions/service.js", filter: FOLLOW, find: CREATE_REPOINT, replace: CREATE_REPOINT.replace("branch, freshStartSha", "w.branch, freshStartSha"), what: "the re-point after a create records the previous branch's name instead of the new branch" },
  { id: "m4199-control-identity-a6-scenarios", control: true, file: "index.js", find: "", replace: "", filter: [ROLES, GRID, STOP, LEAP, FOLLOW].join(","), what: "no change; the A.6 invariant scenarios must stay green" },
];
