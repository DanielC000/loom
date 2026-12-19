// Mutants for the fs-git B1 mapping round 35: m7104 to m7115 (m7115 is the status-shapes control; the first-alert and keep-work-failsafe scenarios each get their own control below only if a leg needs one).
// PREDICTIONS (written before any run):
//  Item 1, scenario boot-filed-first-sight-defer-notice-is-delivered-...:
//   m7104 deliverPendingBootAlerts never delivers (returns 0 before its loop): the first manager's first MCP call delivers nothing, so the one-copy check and the claimed-marker check fail.
//   m7105 onOrchestrationMcpFirstSeen no longer calls deliverPendingBootAlerts: the same checks fail; no other caller runs between the boot and the manager's first call (every boot-time caller ran with no manager live).
//   m7106 the already-delivered guard (`alert.nudgedAt`) is removed: the first manager still gets exactly one copy, and the SECOND manager's first call delivers it again: killed by the second manager's no-copy check.
//   m7107 the claim keeps nudgedAt null: the marker is never marked claimed (the claimed-marker check fails) and the second manager receives a second copy.
//   m7108 the no-live-manager early return is removed: the boot's own deliverPendingBootAlerts call (no manager live) claims the marker, so the filed marker already reads delivered (the boot-three check fails) and no manager ever gets a copy.
//  Item 2, scenario boot-reconcile-keeps-a-clean-worktree-whose-dirty-tree-read-hangs-or-cannot-be-read (the new bound check):
//   m7109 the status read's time bound is lowered to two seconds at Pass B's call: the hung workers are still kept (fail-safe), the pass finishes seconds after the last hung call started, and only the bound check fails.
//  Item 2, scenario boot-reconcile-classifies-a-stopped-worktree-by-the-shape-of-its-git-status:
//   m7110 a tracked modification outside .claude is not work: the tracked-edit worker loses its worktree.
//   m7111 the status predicate reads every status, even an empty one, as work: the three clean workers keep their worktrees.
//   m7112 a skill file counts as work unless it is unstaged-modified: the staged-skill worker is kept.
//   m7113 an untracked .claude path is no longer noise: the .claude-churn worker is kept.
//   m7114 a tracked edit under .claude is noise: the tracked-.claude worker loses its worktree.
//   m7115 is the control (unchanged daemon).
const ALERT = "boot-filed-first-sight-defer-notice";
const KEEP = "boot-reconcile-keeps-a-clean-worktree";
const SHAPES = "boot-reconcile-classifies-a-stopped-worktree";
const LOOP = "for (const row of this.db.listMetaByPrefix(`${MAINLINE_BOOT_ALERT_PREFIX}${projectId}:`)) {";
const EARLY = `if (managers.length === 0)\n                return 0;\n            ${LOOP}`;
const WORK = "for (const e of parsePorcelainStatusZ(porcelainZ)) {\n        if (e.untracked && isDoctrineArtifactPath(e.path))\n            continue;";

export default [
  { id: "m7104-alert-delivery-never-delivers-r35", file: "sessions/service.js", filter: ALERT, find: EARLY, replace: `return 0;\n            ${LOOP}`, what: "deliverPendingBootAlerts returns before it reads any marker, so no manager is ever told" },
  { id: "m7105-first-call-no-longer-delivers-r35", file: "sessions/service.js", filter: ALERT, find: "this.deliverPendingBootAlerts(s.projectId);\n                this.deliverPendingWatermarkFinalizeSkipNotices(s.projectId);", replace: "this.deliverPendingWatermarkFinalizeSkipNotices(s.projectId);", what: "onOrchestrationMcpFirstSeen no longer delivers the pending boot alerts" },
  { id: "m7106-delivered-alert-delivered-again-r35", file: "sessions/service.js", filter: ALERT, find: "if (!alert || alert.nudgedAt)\n                    continue;\n                const claimed", replace: "if (!alert)\n                    continue;\n                const claimed", what: "the already-delivered guard is removed, so a later manager's first call delivers the same notice again" },
  { id: "m7107-claim-never-marks-delivered-r35", file: "sessions/service.js", filter: ALERT, find: "const claimed = JSON.stringify({ ...alert, nudgedAt: new Date().toISOString() });\n                if (!this.db.compareAndSetMeta(row.key, row.value, claimed))\n                    continue; // another path claimed it\n                const repoKey = row.key.slice(`${MAINLINE_BOOT_ALERT_PREFIX}${projectId}:`.length);", replace: "const claimed = row.value;\n                const repoKey = row.key.slice(`${MAINLINE_BOOT_ALERT_PREFIX}${projectId}:`.length);", what: "the claim never marks the alert delivered, so every manager's first call delivers it again" },
  { id: "m7108-alert-claimed-with-no-manager-r35", file: "sessions/service.js", filter: ALERT, find: EARLY, replace: LOOP, what: "the no-live-manager early return is removed, so the boot's own call claims the alert with nobody to tell" },
  { id: "m7109-status-read-bound-is-two-secs-r35", file: "sessions/service.js", filter: KEEP, find: "const workCheck = await worktreeHasWorkDetailed(repoPath, worktreePath, s.branch ?? null, base, { timeoutMs: this.gitOpMs });", replace: "const workCheck = await worktreeHasWorkDetailed(repoPath, worktreePath, s.branch ?? null, base, { timeoutMs: 2000 });", what: "boot Pass B bounds the dirty-tree read at two seconds instead of the configured git bound" },
  { id: "m7110-tracked-edit-is-not-work-r35", file: "git/worktrees.js", filter: SHAPES, find: WORK, replace: `for (const e of parsePorcelainStatusZ(porcelainZ)) {\n        if (e.status === " M" && !e.path.startsWith(".claude/"))\n            continue;\n        if (e.untracked && isDoctrineArtifactPath(e.path))\n            continue;`, what: "an unstaged modification of a tracked file outside .claude no longer counts as work" },
  { id: "m7111-every-status-reads-as-work-r35", file: "git/worktrees.js", filter: SHAPES, find: "return uncommittedWorkFiles(porcelainZ).length > 0;", replace: "return uncommittedWorkFiles(porcelainZ).length >= 0;", what: "worktreeStatusHasWork is true for any status, including an empty one" },
  { id: "m7112-staged-skill-counts-as-work-r35", file: "git/worktrees.js", filter: SHAPES, find: "if (isDoctrineSkillsPath(e.path))\n            continue;\n        if (e.untracked && isCodexDoctrinePath(e.path))", replace: "if (isDoctrineSkillsPath(e.path) && e.status[0] === \" \")\n            continue;\n        if (e.untracked && isCodexDoctrinePath(e.path))", what: "a skill file with a staged change is no longer ignored as injected noise" },
  { id: "m7113-untracked-claude-counts-as-work-r35", file: "git/worktrees.js", filter: SHAPES, find: WORK, replace: "for (const e of parsePorcelainStatusZ(porcelainZ)) {", what: "an untracked path under .claude outside the skills subtree is no longer ignored" },
  { id: "m7114-tracked-claude-edit-is-noise-r35", file: "git/worktrees.js", filter: SHAPES, find: WORK, replace: `for (const e of parsePorcelainStatusZ(porcelainZ)) {\n        if (!e.untracked && isDoctrineArtifactPath(e.path))\n            continue;\n        if (e.untracked && isDoctrineArtifactPath(e.path))\n            continue;`, what: "a tracked file under .claude edited by the worker is ignored as noise" },
  { id: "m7115-control-status-shapes-r35", control: true, file: "index.js", find: "", replace: "", filter: SHAPES, what: "an unchanged daemon, to prove the status-shapes scenario is green on it" },
];
