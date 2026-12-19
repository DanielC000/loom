// Mutants for the pty B1 mapping round 2 (scenarios/b1-pty-r2-*.mjs): each is killed by the scenario of its filter.
const raw = String.raw;
const WRITE = "pty-text-reaches-the-engine-without-escape-and-control-bytes";
const CHUNK = "pty-long-text-with-astral-characters-reaches-the-engine-intact-across-write-chunks";
const CRED = "pty-answered-credential-reaches-the-next-session-of-its-project-and-not-after-revoke-or-in-another-project";
const IDLE_NUDGE = "pty-idle-manager-is-nudged-with-its-board-and-escalated-once-after-two-unanswered-nudges";
const IDLE_SKIP = "pty-idle-manager-with-only-a-held-card-or-a-disabled-watcher-or-a-pause-is-skipped";
const IDLE_REPORT = "pty-idle-report-snoozes-or-suppresses-the-nudges-and-working-resumes-them";
const IDLE_DELTA = "pty-idle-nudge-digests-the-board-since-the-managers-own-last-read";
const MEM_FLOOR = "pty-kickoff-memory-floor-notes-ride-as-their-rule-line-unless-short-or-cited";
const MEM_DROP = "pty-kickoff-memory-drop-line-names-each-dropped-note-with-its-title-and-warns-about-a-cited-one";
const MEM_ROTATE = "pty-kickoff-memory-pinned-notes-come-newest-first-and-rotate-until-every-note-was-delivered";
const MEM_LONG = "pty-kickoff-memory-long-notes-are-cut-to-their-lead-and-a-related-note-still-arrives-behind-a-full-pinned-set";
const MEM_RESUME = "pty-resume-sends-the-memory-digest-again-only-after-the-memory-changed";
const MEM_WORKER = "pty-worker-kickoff-carries-the-memory-digest-and-a-project-without-notes-carries-no-memory-tag";
const MULTI = "pty-manager-and-worker-turns-name-the-registered-repos-and-the-target-repos-gate";
const REGISTRY = "pty-repo-registry-change-notes-the-live-manager-only-when-the-registry-really-changed";
const PROFILE_START = "pty-agent-profile-confers-its-role-allowlist-and-model-on-a-default-start-and-a-profile-less-agent-stays-plain";
const PROFILE_RESPAWN = "pty-resume-and-recycle-keep-the-profile-allowlist-and-model-of-a-worker-and-a-manager";
const START_MGR = "pty-manager-turn-carries-the-project-paths-resume-doc-config-reference-repos-and-the-size-note-and-a-recycle-successor-keeps-them";
const START_WORKER = "pty-manager-turn-without-a-vault-says-so-and-a-worker-turn-is-its-brief-then-the-kickoff-without-the-manager-blocks";
const SCHED_STORE = "pty-schedule-prompt-is-stored-trimmed-to-null-when-blank-and-cleared-on-update";
const SCHED_FIRE = "pty-fired-schedule-appends-its-prompt-after-the-agents-own-prompt-for-a-manager-and-a-workspace-auditor";
const VANISHED = "pty-worktree-vanished-notices-reach-the-worker-and-its-manager-once-per-damaged-worktree";
const RESUME_DOC = "pty-resume-doc-growing-past-the-size-budget-draws-one-note-to-a-live-manager-until-it-shrinks";
const RESTART_ONE = "pty-restart-resume-is-one-coherent-turn-per-nudged-session-and-silent-for-the-rest";
const RESTART_DRAFT = "pty-restart-resume-tells-a-session-with-an-unsent-draft-that-the-draft-was-lost";
const RESTART_BYSTANDER = "pty-restart-resume-gives-a-bystander-manager-a-turn-only-when-the-restart-touched-it";
const RESTART_CAP = "pty-restart-resume-names-the-cap-queued-spawns-the-restart-dropped";
const RESTART_REPLAY = "pty-restart-resume-replays-queued-messages-in-order-skipping-a-malformed-one-and-keeps-a-held-one-held";
const RESTART_FLEET = "pty-restart-resume-brings-back-the-whole-captured-fleet-across-projects-and-counts-the-one-it-could-not";
const RESTART_OLD = "pty-restart-resume-of-an-old-format-intent-brings-back-only-the-requester-and-its-workers";
const RESTART_MALFORMED = "pty-restart-resume-skips-malformed-cap-queued-entries-and-still-notes-the-rest";

export default [
  { id: "m1883-typed-text-keeps-the-c1-control-characters", file: "security/control-chars.js", filter: WRITE, platforms: ["linux", "darwin"], platformReason: "measured: on Windows the scenario stays green with this mutant (the engine's turn holds no C1 character whether or not the daemon strips it there; the cause was not isolated, the ConPTY transform is only suspected), while on Linux four checks kill it", find: raw`/[\x00-\x08\x0B\x0C\x0E-\x1F\x80-\x9F]/g`, replace: raw`/[\x00-\x08\x0B\x0C\x0E-\x1F]/g`, what: "the C1 control characters are no longer stripped from what the daemon types into an engine" },
  { id: "m1832-typed-text-keeps-the-escape-character", file: "security/control-chars.js", filter: WRITE, find: raw`/[\x00-\x08\x0B\x0C\x0E-\x1F\x80-\x9F]/g`, replace: raw`/[\x00-\x08\x0B\x0C\x0E-\x1A\x1C-\x1F\x80-\x9F]/g`, what: "the escape character is no longer stripped from what the daemon types into an engine" },
  { id: "m1833-write-chunk-splits-a-surrogate-pair", file: "pty/host.js", filter: CHUNK, find: "return end - 1;", replace: "return end;", what: "a chunk boundary inside a surrogate pair is no longer moved back, so the emoji arrives as two lone halves" },

  { id: "m1834-credential-env-never-yields-to-the-project-session-env", file: "pty/host.js", filter: CRED, find: "{ ...credentialEnv, ...opts.sessionEnv }, opts.cwd, isPassAnthropicEnvEnabled());", replace: "{ ...opts.sessionEnv, ...credentialEnv }, opts.cwd, isPassAnthropicEnvEnabled());", what: "a stored credential overrides a project sessionEnv entry of the same name" },
  { id: "m1835-credential-answered-twice-keeps-the-older-answer", file: "db.js", filter: CRED, find: "ORDER BY delivered_at ASC, id ASC`).all(projectId);", replace: "ORDER BY delivered_at DESC, id DESC`).all(projectId);", what: "the oldest delivery of a rotated name is applied last, so it wins" },
  { id: "m1836-credential-reaches-every-project", file: "db.js", filter: CRED, find: "WHERE project_id = ? AND revoked_at IS NULL", replace: "WHERE ? IS NOT NULL AND revoked_at IS NULL", what: "the delivered credentials of every project reach a session of any project" },

  { id: "m1837-idle-manager-gets-a-third-nudge-before-escalating", file: "orchestration/idle-watcher.js", filter: IDLE_NUDGE, find: "if (state.unanswered >= cfg.maxUnansweredNudges) {", replace: "if (state.unanswered > cfg.maxUnansweredNudges) {", what: "the escalation waits for one more unanswered nudge than the cap" },
  { id: "m1838-idle-nudge-counts-a-held-card-as-open", file: "orchestration/idle-watcher.js", filter: IDLE_SKIP, find: "const openCards = nonTerminal.filter((t) => t.held !== true", replace: "const openCards = nonTerminal.filter((t) => true", what: "a held card makes a manager actionable and is named in the nudge" },
  { id: "m1839-idle-nudge-ignores-the-projects-off-switch", file: "orchestration/idle-watcher.js", filter: IDLE_SKIP, find: "if (idleMinutes === 0) {", replace: "if (false) {", what: "a project that turned the idle nudge off still has its manager nudged" },
  { id: "m1841-idle-report-done-no-longer-suppresses-the-nudges", file: "sessions/service.js", filter: IDLE_REPORT, find: 'this.db.setIdleNudgePolicy(sessionId, "suppressed");', replace: 'this.db.setIdleNudgePolicy(sessionId, "watching");', what: "a manager that reports done is nudged again" },
  { id: "m1842-board-delta-never-reports-a-created-card", file: "orchestration/board-read.js", filter: IDLE_DELTA, find: "created.push({ id: t.id, title: t.title });", replace: "void 0;", what: "a card created since the manager's last board read is not counted in the delta" },

  { id: "m1843-floor-note-short-limit-is-ignored", file: "sessions/project-memory-recall.js", filter: MEM_FLOOR, find: "if (text.length <= FLOOR_SHORT_NOTE_MAX_CHARS)", replace: "if (false)", what: "a short never-drop note is cut to a rule line and a pointer too" },
  { id: "m1844-floor-rule-line-takes-the-provenance-line", file: "sessions/project-memory-recall.js", filter: MEM_FLOOR, find: "|| PROVENANCE_LINE_RE.test(content)", replace: "|| false", what: "a provenance line is taken as the rule line of a floor note" },
  { id: "m1845-floor-notes-come-after-the-other-pinned-notes", file: "sessions/project-memory-recall.js", filter: MEM_FLOOR, find: "const pinnedOrdered = [...floorSorted, ...restOrdered];", replace: "const pinnedOrdered = [...restOrdered, ...floorSorted];", what: "the never-drop notes are placed after the ordinary pinned notes" },
  { id: "m1846-dropped-long-title-is-not-cut", file: "sessions/project-memory-recall.js", filter: MEM_DROP, find: "const truncated = t.length > DROPPED_TITLE_MAX_CHARS ?", replace: "const truncated = false ?", what: "a dropped note's long title is listed in full" },
  { id: "m1848-cited-dropped-note-draws-no-warning", file: "sessions/project-memory-recall.js", filter: MEM_DROP, find: "if (citedRestKeys.length > 0) {", replace: "if (false) {", what: "the warning for dropped notes the kickoff cited is never added" },
  { id: "m1849-pinned-notes-are-taken-oldest-first", file: "sessions/project-memory-recall.js", filter: MEM_ROTATE, find: "return b.updatedAt.localeCompare(a.updatedAt) || a.key.localeCompare(b.key);", replace: "return a.updatedAt.localeCompare(b.updatedAt) || a.key.localeCompare(b.key);", what: "among equally fresh notes the oldest are delivered first" },
  { id: "m1850-delivered-notes-are-not-recorded-as-retrieved", file: "sessions/project-memory-recall.js", filter: MEM_ROTATE, find: "db.touchProjectMemoryRetrieved(includedIds);", replace: "void 0;", what: "a kickoff never records which notes it delivered, so nothing rotates and every drop reads never delivered" },
  { id: "m1851-long-ordinary-note-is-never-cut", file: "sessions/project-memory-recall.js", filter: MEM_LONG, find: "export const DIGEST_NOTE_TRUNCATE_OVER_CHARS = 1500;", replace: "export const DIGEST_NOTE_TRUNCATE_OVER_CHARS = 1500000;", what: "a long ordinary pinned note is carried whole" },
  { id: "m1852-pinned-notes-overrun-the-budget-and-crowd-out-related-notes", file: "sessions/project-memory-recall.js", filter: MEM_LONG, find: "const restCap = Math.max(0, budgetTokens - relatedNeed);", replace: "const restCap = budgetTokens * 3;", what: "the pinned tier is allowed three times the budget, so nothing pinned is dropped and no room is left for a related note" },
  { id: "m1853-resume-always-resends-the-memory-digest", file: "sessions/service.js", filter: MEM_RESUME, find: "if (poolIdentity !== this.db.getLastProjectMemoryDigest(session.id)) {", replace: "if (true) {", what: "every resume sends the memory digest again, changed or not" },
  { id: "m1854-worker-kickoff-carries-no-memory-digest", file: "sessions/service.js", filter: MEM_WORKER, find: "retrieveProjectMemoryForKickoff(this.db, project.id, opts.kickoffPrompt, { taskTitle })", replace: "null", what: "a worker spawned on a card gets no project memory digest" },

  { id: "m1855-worker-lists-its-own-repo-among-the-others", file: "sessions/worker-prompt.js", filter: MULTI, find: "const others = repoContext.registry.filter((r) => r.key !== repoContext.targetKey);", replace: "const others = repoContext.registry;", what: "a worker's other-repos list includes the repo its card targets" },

  { id: "m1857-registry-change-of-an-existing-key-is-not-reported", file: "projects/repos.js", filter: REGISTRY, find: "else if (JSON.stringify(prior) !== JSON.stringify(entry))", replace: "else if (false)", what: "a reconfigured registry entry is not named as reconfigured" },
  { id: "m1858-manager-registry-note-names-the-project", file: "gateway/server.js", filter: REGISTRY, find: "const managerNote = composeRepoRegistryChangeNote(repoRegistryDiff);", replace: "const managerNote = composeRepoRegistryChangeNote(repoRegistryDiff, { projectName });", what: "the note to a manager carries the project name" },
  { id: "m1859-primary-repo-rebind-notifies-the-manager", file: "gateway/server.js", filter: REGISTRY, find: "let repoRegistryDiff;", replace: "let repoRegistryDiff = { added: [], removed: [], updated: [] };", what: "a PATCH that does not touch the registry, such as a rebind of the primary repo path, still sends a registry note" },

  { id: "m1860-profile-model-is-not-pinned-at-spawn", file: "sessions/service.js", filter: PROFILE_START, find: "model: resolved.model || undefined,", replace: "model: undefined,", what: "the profile's pinned model never reaches the spawn" },
  { id: "m1861-platform-profile-confers-its-role-on-a-default-start", file: "sessions/service.js", filter: PROFILE_START, find: "return role != null && PROFILE_SPAWNABLE_ROLES.has(role) ? role : undefined;", replace: "return role != null ? role : undefined;", what: "an agent bound to a platform or setup profile starts elevated on a default start" },
  { id: "m1862-recycled-worker-loses-the-profile-model", file: "sessions/service.js", filter: PROFILE_RESPAWN, find: "model: workerSpawn?.model,", replace: "model: undefined,", what: "a recycled worker's successor is spawned without the profile's pinned model" },

  { id: "m1863-manager-size-note-comes-after-the-paths-block", file: "sessions/manager-prompt.js", filter: START_MGR, find: "[invalidNote, sizeNote, deployStaleNote, block]", replace: "[invalidNote, deployStaleNote, block, sizeNote]", what: "the resume-doc size note follows the paths block instead of leading it" },
  { id: "m1864-manager-turn-prints-a-fixed-worker-cap", file: "sessions/manager-prompt.js", filter: START_MGR, find: "${loc.orchestration.maxConcurrentWorkers}", replace: "3", what: "the manager's orchestration block names 3 as the worker cap whatever the project resolved" },
  { id: "m1865-manager-turn-names-the-default-resume-doc-filename", file: "sessions/manager-prompt.js", filter: START_MGR, find: "resolveResumeDocPath(loc.vaultPath, loc.resumeDocFilename)", replace: "resolveResumeDocPath(loc.vaultPath, undefined)", what: "a project's resume doc filename override is ignored in the manager's turn" },
  { id: "m1866-worker-turn-puts-the-kickoff-before-its-brief", file: "sessions/worker-prompt.js", filter: START_WORKER, find: "`${base}\\n\\n---\\n\\n${dynamicPart}`", replace: "`${dynamicPart}\\n\\n---\\n\\n${base}`", what: "the worker's own brief comes after the kickoff instead of before it" },

  { id: "m1867-blank-schedule-prompt-is-stored-as-text", file: "db.js", filter: SCHED_STORE, find: "return prompt.trim().length === 0 ? null : prompt;", replace: "return prompt;", what: "a white-space-only schedule prompt is stored instead of null" },
  { id: "m1868-fired-schedule-without-a-prompt-still-appends-a-block", file: "sessions/manager-prompt.js", filter: SCHED_FIRE, find: "if (!custom)", replace: "if (false)", what: "a schedule with no prompt gives a Scheduled task block with no text" },

  { id: "m1870-dangling-worktree-pointer-is-judged-intact", file: "orchestration/worktree-vanished-watcher.js", filter: VANISHED, find: "return fs.existsSync(target) ? { status: \"intact\" }", replace: "return true ? { status: \"intact\" }", what: "a .git pointer naming a missing git directory is not flagged" },
  { id: "m1871-vanished-worktree-is-reported-on-every-tick", file: "orchestration/worktree-vanished-watcher.js", filter: VANISHED, find: "if (already)", replace: "if (false)", what: "a damaged worktree draws a new event and notices on every tick" },
  { id: "m1872-resume-doc-note-repeats-every-tick", file: "orchestration/resume-doc-watcher.js", filter: RESUME_DOC, find: "if (last != null && now - last < cooldownMs)", replace: "if (false)", what: "the size note is re-sent on every tick while the doc stays large" },
  { id: "m1873-resume-doc-note-never-rearms-after-the-doc-shrinks", file: "orchestration/resume-doc-watcher.js", filter: RESUME_DOC, find: "this.lastNudgeAtMs.delete(m.id);", replace: "void 0;", what: "a doc that shrank and grew again is not sent a fresh note" },

  { id: "m1874-restart-turn-loses-the-file-read-reset-wording", file: "orchestration/resume-nudge.js", filter: RESTART_ONE, find: "Read a file again before you Edit it", replace: "Re-read before editing", what: "the daemon-restarted turn no longer says to read a file again before editing it" },
  { id: "m1875-restart-gives-a-quiet-bystander-manager-a-turn", file: "sessions/service.js", filter: RESTART_ONE, find: "if (isNoOpManagerWake(impact)) {", replace: "if (false) {", what: "a bystander manager with nothing to do is told another manager restarted the daemon" },
  { id: "m1876-restart-draft-loss-note-is-reworded", file: "orchestration/resume-nudge.js", filter: RESTART_DRAFT, find: "you had an UNSENT draft sitting in your raw-terminal input box", replace: "your input box held something", what: "the lost-draft note no longer names the unsent draft" },
  { id: "m1877-bystander-manager-gets-the-worker-continue-wording", file: "sessions/service.js", filter: RESTART_BYSTANDER, find: "Resume orchestrating from where you left off", replace: "Continue your assigned task from where you left off", what: "a touched bystander manager is told to continue its assigned task" },
  { id: "m1878-cap-queued-note-drops-the-card-id", file: "sessions/service.js", filter: RESTART_CAP, find: 'const taskId = typeof c.taskId === "string" ? c.taskId : "taskless";', replace: 'const taskId = "taskless";', what: "the note on a dropped cap-queued spawn never names its card" },
  { id: "m1879-replayed-message-ignores-its-give-up-hold", file: "sessions/service.js", filter: RESTART_REPLAY, find: "const giveUpHeldUntil = typeof holds[i] === \"number\" ? holds[i] : undefined;", replace: "const giveUpHeldUntil = undefined;", what: "a replayed message whose hold the intent carried is delivered at once" },
  { id: "m1880-boot-fleet-line-hides-the-unresumable-count", file: "index.js", filter: RESTART_FLEET, find: "(failed.length ? `, ${failed.length} unresumable (skipped)` : \"\") +\n            (retiredSkipped.length ? `, ${retiredSkipped.length} skipped as a retired recycle successor (see the reconcile line above)` : \"\") +\n            // Card 39b58667", replace: "(false ? `, ${failed.length} unresumable (skipped)` : \"\") +\n            (retiredSkipped.length ? `, ${retiredSkipped.length} skipped as a retired recycle successor (see the reconcile line above)` : \"\") +\n            // Card 39b58667", what: "the boot's fleet line does not count a captured id that could not be resumed" },
  { id: "m1881-old-format-intent-resumes-its-workers-as-managers", file: "orchestration/restart.js", filter: RESTART_OLD, find: 'out.push({ sessionId: w, role: "worker", parentSessionId: intent.managerSessionId });', replace: 'out.push({ sessionId: w, role: "manager", parentSessionId: intent.managerSessionId });', what: "the flat worker ids of an old intent are resumed as managers and get no task turn" },
  { id: "m1882-malformed-cap-queued-entry-is-reported", file: "sessions/service.js", filter: RESTART_MALFORMED, find: 'typeof c.opId !== "string" || typeof c.kickoffLabel !== "string"', replace: "false", what: "a cap-queued entry with a non-string op id is listed in the note" },
];
