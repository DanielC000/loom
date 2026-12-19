// Usage: node judge/tools/scheduler-mutate.mjs <mutant id[,id...]|all|list> [--root <tree>] [--wide]
// By default a mutant runs only its predicted killer; `--wide` runs the scheduler, owner-gate, scheduled-start and start-prompt tests instead.
// Card f948b2f7: applies ONE production mutant of the schedule runner (and the code it added to the resume start, the start prompt and the store) to a
// tree, runs the tests that must kill it, and restores the file. RED (killed) when the run fails. `all` prints one RED/ALIVE line per mutant, with the
// first failing tests. A mutant is a list of exact-once text edits in one file (a CRLF checkout is handled); an edit that does not match exactly once
// is an ERROR, not a verdict. Each mutant names the test it is predicted to be killed by (`kills`); a run prints whether the prediction held.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const SCH = "crates/loom/src/scheduler.rs";
const GATE = "crates/loom/src/scheduler/owner_gate.rs";
const HOST = "crates/loom/src/scheduler/host.rs";
const FRESH = "crates/loom/src/resume/fresh.rs";
const PROMPT = "crates/loom/src/resume/fresh_prompt.rs";
const SP = "crates/loom/src/start_prompt.rs";
const Q = "crates/loom-store/src/questions.rs";
const LOOM = ["test", "-p", "loom", "--lib", "--no-fail-fast", "--", "scheduler::", "resume::tests::scheduled", "start_prompt::"];
const STORE = ["test", "-p", "loom-store", "--lib", "--no-fail-fast", "--", "questions::"];

const STORE_SCHEDULES = ["test", "-p", "loom-store", "--lib", "--no-fail-fast", "--", "schedules::"];
const SCHEDULES = "crates/loom-store/src/schedules.rs";
const RECYCLE = "crates/loom-store/src/recycle.rs";
const CLAIM_BLOCK =
  "        let claim = self.store.schedule_claim_fire(schedule.id.clone(), schedule.next_fire_at.clone(), now_iso.to_owned(), next);\n" +
  "        if !claim.await.map_err(|e| e.to_string())? {\n            return Ok(Fire::Lost);\n        }\n";

const m = (file, kills, edits, cmd = LOOM) => ({ file, kills, edits, cmd });

const MUTANTS = {
  "claim-after-start": m(SCH, "a_start_that_fails_has_already_consumed_its_slot_and_is_recorded_never_retried", [
    [CLAIM_BLOCK + "        let request", "        let request"],
    ["let session_id = self.host.start(kind, request).await?;\n", "let session_id = self.host.start(kind, request).await?;\n" + CLAIM_BLOCK.replace("return Ok(Fire::Lost)", "return Ok(Fire::Started)")],
  ]),
  "no-reentrancy-guard": m(SCH, "two_overlapping_ticks_start_a_due_schedule_once", [
    ["let Ok(_pass) = self.pass.try_lock() else {\n            tracing::debug!(\"[scheduler] a tick is still running; this one is skipped\");\n            return Ok(report);\n        };", "let _pass = ();"],
  ]),
  "pause-ignored": m(SCH, "a_pause_or_a_usage_limit_holds_every_slot_untouched_until_it_clears", [["if self.pause.is_globally_paused() {", "if false {"]]),
  "usage-ignored": m(SCH, "a_pause_or_a_usage_limit_holds_every_slot_untouched_until_it_clears", [["tokio::task::spawn_blocking(move || usage.is_limited()).await.unwrap_or(true)", "{ drop(usage); false }"]]),
  "stop-not-checked-before-the-claim": m(SCH, "a_stop_during_a_pass_starts_no_further_schedule", [["if self.held().await || self.cancel.is_cancelled() {", "if self.held().await {"]]),
  "gates-not-rechecked-before-the-claim": m(SCH, "a_pause_that_begins_during_a_pass_holds_the_schedules_behind_it", [["if self.held().await || self.cancel.is_cancelled() {", "if self.cancel.is_cancelled() {"]]),
  "stop-checked-before-the-gates-read": m(SCH, "a_stop_that_begins_during_the_usage_read_before_a_claim_claims_nothing", [["if self.held().await || self.cancel.is_cancelled() {", "if self.cancel.is_cancelled() || self.held().await {"]]),
  "claim-lost-still-starts": m(SCH, "a_schedule_disabled_deleted_or_moved_between_the_read_and_the_claim_is_not_started", [["        if !claim.await.map_err(|e| e.to_string())? {\n            return Ok(Fire::Lost);\n        }\n", "        let _ = claim.await.map_err(|e| e.to_string())?;\n"]]),
  "next-fire-on-the-runtime": m(SCH, "the_next_fire_is_computed_off_the_runtime_thread", [["match tokio::task::spawn_blocking(move || next_fire.next_fire_at(&cron, from_ms)).await {\n            Ok(next) => next,\n            Err(error) => Err(error.to_string()),\n        }", "next_fire.next_fire_at(&cron, from_ms)"]]),
  "usage-read-on-the-runtime": m(SCH, "the_usage_read_is_made_off_the_runtime_thread", [["tokio::task::spawn_blocking(move || usage.is_limited()).await.unwrap_or(true)", "usage.is_limited()"]]),
  "unfirable-failure-written-every-tick": m(SCH, "a_next_fire_that_throws_fails_that_schedule_only_and_claims_nothing", [["        if !deferral_is_new(schedule, &reason) {\n            tracing::warn!(\"[scheduler] schedule {} ({}) still cannot compute its next fire: {error}\", schedule.id, schedule.cron);\n            return;\n        }\n", ""]]),
  "failed-reconcile-still-arms-the-runner": m(SCH, "a_failed_boot_reconcile_never_arms_the_runner", [["the boot reconcile failed; the runner is not armed\");\n            return;\n", "the boot reconcile failed; the runner is not armed\");\n"]]),
  "fired-event-failure-fails-the-fire": m(SCH, "a_started_session_counts_against_the_cap_even_when_its_fired_event_cannot_be_written", [["        if let Err(error) = self.file(session_id, \"schedule_fired\", detail).await {\n            tracing::error!(%error, schedule = %schedule.id, \"[scheduler] the fired event could not be recorded\");\n        }\n", "        self.file(session_id, \"schedule_fired\", detail).await.map_err(|e| e.to_string())?;\n"]]),
  "cap-counts-standing-managers": m(RECYCLE, "a_standing_manager_never_counts_against_the_manager_cap", [["role = 'manager' AND scheduled_spawn = 1 AND process_state = 'live'", "role = 'manager' AND process_state = 'live'"]]),
  "claim-ignores-the-enabled-flag": m(SCHEDULES, "a_claim_is_made_once_and_only_on_an_enabled_schedule_still_on_the_slot_that_was_read", [["AND enabled = 1 AND next_fire_at = ?4", "AND enabled IN (0, 1) AND next_fire_at = ?4"]], STORE_SCHEDULES),
  "claim-ignores-the-slot": m(SCHEDULES, "a_claim_is_made_once_and_only_on_an_enabled_schedule_still_on_the_slot_that_was_read", [["AND enabled = 1 AND next_fire_at = ?4", "AND enabled = 1 AND ?4 = ?4"]], STORE_SCHEDULES),
  "claim-always-answers-yes": m(SCHEDULES, "a_claim_is_made_once_and_only_on_an_enabled_schedule_still_on_the_slot_that_was_read", [["Ok(changed == 1)", "Ok(changed < 2)"]], STORE_SCHEDULES),
  "deferral-written-every-tick": m(SCH, "the_manager_cap_defers_a_manager_and_records_the_deferral_on_a_transition_only", [["        if !deferral_is_new(schedule, &reason) {\n            return;\n        }\n", ""]]),
  "deferral-ignores-a-changed-reason": m(SCH, "the_manager_cap_defers_a_manager_and_records_the_deferral_on_a_transition_only", [["schedule.last_deferred_reason.as_deref() != Some(reason) ||", ""]]),
  "cap-breaks-the-pass": m(SCH, "a_capped_manager_never_blocks_an_auditor_behind_it_and_the_auditor_budget_is_its_own", [["report.deferred.push(schedule.id);\n                continue;\n            }\n            let Some(agent)", "report.deferred.push(schedule.id);\n                break;\n            }\n            let Some(agent)"]]),
  "no-in-tick-count": m(SCH, "each_start_counts_against_the_budget_within_the_tick", [["                        live_managers += 1;\n", ""]]),
  "manager-cap-counts-auditors": m(SCH, "the_manager_cap_defers_a_manager_and_records_the_deferral_on_a_transition_only", [["let mut live_managers = self.store.count_live_scheduled_managers().await?;", "let mut live_managers = self.store.count_live_auditors().await?;"]]),
  "gone-agent-stays-enabled": m(SCH, "a_schedule_whose_agent_is_gone_is_disabled_silently_and_the_pass_goes_on", [["                self.store.schedule_update(schedule.id.clone(), SchedulePatch { enabled: Some(false), ..SchedulePatch::default() }).await?;\n", ""]]),
  "owner-gate-holds-auditors": m(SCH, "a_manager_schedule_on_a_board_gated_by_the_owner_is_deferred_and_an_auditor_is_not", [["if !kind.is_auditor() && owner_gate::", "if owner_gate::"]]),
  "owner-gate-never-asked": m(SCH, "a_manager_schedule_on_a_board_gated_by_the_owner_is_deferred_and_an_auditor_is_not", [["if !kind.is_auditor() && owner_gate::", "if false && owner_gate::"]]),
  "staleness-read-for-auditors": m(SCH, "the_staleness_is_read_once_per_tick_for_managers_only_and_a_failing_read_never_fails_a_fire", [["if due.iter().any(|s| !SpawnKind::of(&s.kind).is_auditor()) {", "if true {"]]),
  "staleness-note-reaches-auditors": m(SCH, "the_staleness_is_read_once_per_tick_for_managers_only_and_a_failing_read_never_fails_a_fire", [["deploy_note.filter(|_| !kind.is_auditor()).map(str::to_owned)", "deploy_note.map(str::to_owned)"]]),
  "staleness-failure-says-nothing": m(SCH, "the_staleness_is_read_once_per_tick_for_managers_only_and_a_failing_read_never_fails_a_fire", [["DEPLOY_STALENESS_NOT_MEASURED_NOTICE.to_owned()\n            });", "String::new()\n            });"]]),
  "start-trusts-any-schedule": m(FRESH, "only_a_schedule_a_human_created_carries_a_human_set_grant_onto_the_manager_role", [["HumanAuthority::from_schedule(creator.as_deref())", "HumanAuthority::from_schedule(Some(\"human\"))"]]),
  "authority-read-in-a-second-job-schedule-first": m(FRESH, "a_rebind_and_demotion_that_land_between_the_start_reads_never_hand_the_new_profile_the_humans_authority", [[
    "                let (agent, creator) = inner.store.agent_with_schedule_creator(agent_id.to_owned(), start.schedule_id.clone()).await?;\n                (agent, HumanAuthority::from_schedule(creator.as_deref()))\n",
    "                let stored = inner.store.schedule_get(start.schedule_id.clone()).await?;\n                let agent = inner.store.agent_get(agent_id.to_owned()).await?;\n                (agent, stored.and_then(|row| HumanAuthority::from_schedule(row.created_by.as_deref())))\n",
  ]]),
  "schedule-of-another-agent-vouches": m(SCHEDULES, "a_schedule_of_another_agent_vouches_for_nobody", [["get(conn, &schedule_id)?.filter(|row| row.agent_id == agent_id).and_then(", "get(conn, &schedule_id)?.and_then("]]),
  "next-fire-from-the-epoch": m(SCH, "a_due_schedule_starts_its_session_claims_its_slot_and_files_one_fired_event", [["(&schedule.cron, now_ms).await {\n                Ok(next) => next,\n                Err(error) => {\n                    self.fail_unfirable", "(&schedule.cron, 0).await {\n                Ok(next) => next,\n                Err(error) => {\n                    self.fail_unfirable"]]),
  "reconcile-treats-a-disabled-schedule-as-missed": m(SCH, "the_boot_reconcile_skips_a_missed_slot_and_records_it_for_an_enabled_schedule_only", [["let patch = if schedule.enabled {", "let patch = if true {"]]),
  "reconcile-records-a-disabled-miss": m(SCH, "the_boot_reconcile_skips_a_missed_slot_and_records_it_for_an_enabled_schedule_only", [["            if schedule.enabled {\n                let detail = json!({", "            if true {\n                let detail = json!({"]]),
  "reconcile-skips-a-slot-due-now": m(SCH, "the_boot_reconcile_skips_a_missed_slot_and_records_it_for_an_enabled_schedule_only", [["is_none_or(|due| due > now_ms)", "is_none_or(|due| due >= now_ms)"]]),
  "run-skips-the-reconcile": m(SCH, "the_runner_reconciles_first_then_ticks_until_it_is_cancelled", [["        if let Err(error) = self.reconcile_missed(system_now_ms()).await {\n            tracing::error!(%error, \"[scheduler] the boot reconcile failed; the runner is not armed\");\n            return;\n        }\n", ""]]),
  "gate-on-an-empty-board-alone": m(GATE, "a_board_with_no_actionable_card_is_not_gated_without_a_pending_request", [["    if !store.question_has_pending_for_project(project_id.to_owned()).await? {\n        return Ok(false);\n    }\n", ""]]),
  "gate-claims-a-missing-project": m(GATE, "a_board_that_cannot_be_read_or_a_missing_project_never_gates", [["let Some(project) = store.project_get(project_id.to_owned()).await? else {\n        return Ok(false);", "let Some(project) = store.project_get(project_id.to_owned()).await? else {\n        return Ok(true);"]]),
  "gate-claims-unreadable-columns": m(GATE, "a_board_that_cannot_be_read_or_a_missing_project_never_gates", [["resolve_kanban_columns(project.config.get(\"kanbanColumns\")) else {\n        return Ok(false);", "resolve_kanban_columns(project.config.get(\"kanbanColumns\")) else {\n        return Ok(true);"]]),
  "gate-claims-a-read-fault": m(GATE, "a_card_list_that_cannot_be_read_never_gates", [["could not be read; the schedule is not held\");\n            false", "could not be read; the schedule is not held\");\n            true"]]),
  "gate-ignores-the-review-lane": m(GATE, "a_card_in_the_review_lane_is_always_actionable", [["if open.iter().any(|task| Some(task.column_key.as_str()) == review) {", "if false && open.iter().any(|task| Some(task.column_key.as_str()) == review) {"]]),
  "gate-counts-a-held-card": m(GATE, "a_pending_request_gates_an_empty_board_and_a_board_of_only_waiting_cards", [["        !task.held\n            && (!task.deferred", "        (!task.deferred"]]),
  "gate-ignores-a-stuck-deferral": m(GATE, "one_actionable_card_keeps_the_project_open_and_a_stuck_deferral_counts_as_actionable", [["(!task.deferred || task.deferred_stuck)", "!task.deferred"]]),
  "gate-counts-a-terminal-card": m(GATE, "a_pending_request_gates_an_empty_board_and_a_board_of_only_waiting_cards", [["Some(task.column_key.as_str()) != terminal)", "true)"]]),
  "gate-ignores-an-excluded-column": m(GATE, "a_column_excluded_from_the_idle_watchdog_holds_no_actionable_card", [["            && !excluded.contains(task.column_key.as_str())\n", ""]]),
  "gate-prefix-without-a-dash": m(GATE, "a_card_with_its_own_pending_request_is_waiting_and_a_legacy_prefix_link_matches_on_a_dash_boundary", [["format!(\"{prefix}-\")", "format!(\"{prefix}\")"]]),
  "gate-any-length-is-a-prefix": m(GATE, "a_card_with_its_own_pending_request_is_waiting_and_a_legacy_prefix_link_matches_on_a_dash_boundary", [["js_length(id) == 8", "js_length(id) > 0"]]),
  "host-falls-back-to-a-manager": m(HOST, "the_host_starts_managers_and_never_falls_back_to_one_for_an_auditor", [["if kind != SpawnKind::Manager {", "if false {"]]),
  "start-not-pinned-scheduled": m(FRESH, "a_scheduled_start_pins_scheduled_spawn_and_carries_the_schedule_prompt_after_the_manager_block", [["scheduled_spawn: scheduled,", "scheduled_spawn: false,"]]),
  "start-never-vouches-for-the-human": m(FRESH, "only_a_schedule_a_human_created_carries_a_human_set_grant_onto_the_manager_role", [["let check = match authority {", "let check = match None::<HumanAuthority> {"]]),
  "start-reads-its-own-staleness": m(PROMPT, "a_scheduled_start_pins_scheduled_spawn_and_carries_the_schedule_prompt_after_the_manager_block", [["(true, Some(supplied)) => supplied,", "(true, Some(_)) => prefetch_note(&*inner.staleness).await,"]]),
  "prompt-drops-the-schedule-block": m(SP, "a_scheduled_prompt_follows_the_composed_one_under_its_heading_and_precedes_the_plan_and_the_memory", [["let base = append_scheduled_prompt(base, input.scheduled_prompt);", "let base = base;"]]),
  "store-counts-an-answered-request": m(Q, "a_project_has_a_pending_request_whether_or_not_a_card_is_linked_and_only_while_it_is_pending", [["WHERE project_id = ? AND state = 'pending' LIMIT 1", "WHERE project_id = ? LIMIT 1"]], STORE),
  "store-counts-any-projects-request": m(Q, "a_project_has_a_pending_request_whether_or_not_a_card_is_linked_and_only_while_it_is_pending", [["WHERE project_id = ? AND state = 'pending' LIMIT 1", "WHERE state = 'pending' AND ?1 IS NOT NULL LIMIT 1"]], STORE),
};

const args = process.argv.slice(2);
const id = args[0];
const root = path.resolve(args.includes("--root") ? args[args.indexOf("--root") + 1] : ".");
if (id === "list" || !id) {
  for (const k of Object.keys(MUTANTS)) console.log(k);
  process.exit(0);
}

function run(name) {
  const mutant = MUTANTS[name];
  const target = path.join(root, mutant.file);
  const original = fs.readFileSync(target, "utf8");
  const crlf = original.includes("\r\n");
  const eol = (text) => (crlf ? text.replaceAll("\n", "\r\n") : text);
  let mutated = original;
  for (const [from, to] of mutant.edits) {
    if (mutated.split(eol(from)).length !== 2) return { name, error: `an edit must match exactly once in ${mutant.file}: ${from.slice(0, 70)}` };
    mutated = mutated.replace(eol(from), () => eol(to));
  }
  fs.writeFileSync(target, mutated);
  try {
    const cut = mutant.cmd.indexOf("--");
    const argv = args.includes("--wide") ? mutant.cmd : [...mutant.cmd.slice(0, cut), "--", mutant.kills];
    const r = spawnSync("cargo", [argv[0], "--locked", ...argv.slice(1)], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 });
    const text = `${r.stdout}${r.stderr}`;
    const failing = [...new Set([...text.matchAll(/^test (\S+) \.\.\. FAILED$/gm)].map((x) => x[1]))];
    const panics = [...text.matchAll(/panicked at [^\n]*\n[^\n]*/g)].map((x) => x[0].replace(/\r/g, ""));
    return { name, status: r.status, failing, panics, brokeBuild: /^error: could not compile/m.test(text), kills: mutant.kills };
  } finally {
    fs.writeFileSync(target, original);
  }
}

const names = id === "all" ? Object.keys(MUTANTS) : id.split(",");
let notKilled = 0;
for (const name of names) {
  if (!MUTANTS[name]) {
    console.error(`unknown mutant ${name}`);
    process.exit(2);
  }
  const r = run(name);
  if (r.error) {
    console.log(`ERROR     ${name}  ${r.error}`);
    notKilled++;
  } else if (r.brokeBuild) {
    console.log(`BUILD-ERR ${name}  (the mutant did not compile; not a verdict)`);
    notKilled++;
  } else if (r.status === 0) {
    console.log(`ALIVE     ${name}`);
    notKilled++;
  } else {
    const predicted = r.failing.some((t) => t.endsWith(r.kills)) ? "predicted-killer-failed" : "PREDICTED-KILLER-DID-NOT-FAIL";
    const shown = r.failing.slice(0, 3).join(", ");
    console.log(`RED       ${name}  [${predicted}] <- ${shown}${r.failing.length > 3 ? ` (+${r.failing.length - 3})` : ""}`);
    if (args.includes("--detail")) for (const panic of r.panics) console.log(`          ${panic.replaceAll("\n", " | ")}`);
  }
}
process.exit(notKilled === 0 ? 0 : 1);
