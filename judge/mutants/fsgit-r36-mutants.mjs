// Mutants for the fs-git B1 mapping round 36: ids m7225 to m7236 (this round's range; unused ids go back to the lead).
// PREDICTIONS (written before any run), scenario boot-filed-first-sight-defer-notice-reaches-a-manager-that-is-live-at-boot-...:
//   m7225 the first-sight defer branch no longer calls deliverPendingBootAlerts (service.ts:27245): the marker is filed with the manager live, nobody delivers it (the resumed engine makes no MCP call), so the claimed-marker check and the notice-arrival check fail.
//   m7226 the claim never marks the alert delivered: the notice still arrives once, the marker stays unclaimed, so only the claimed-marker check fails.
//   m7227 deliverPendingBootAlerts enqueues the notice twice per live manager: the marker is claimed and the notice arrives, twice, so only the exactly-once check fails.
// Items 4 and 5, scenario boot-reconcile-classifies-a-stopped-worktree-by-the-shape-of-its-git-status (the r35 scenario, extended with a settings.local.json worker and the unfiltered daemon-form status):
//   m7228 an untracked .claude/settings.local.json counts as work: the settings worker keeps its worktree, so only the removal check of the four clean workers fails.
//   m7229 the git-exclude entries stop naming the injected skills (the settings.local.json entry stays): the empty worker's own daemon-form status is no longer empty, so the daemon-form status check fails; the pass itself still treats the skills as noise.
const SHAPES = "boot-reconcile-classifies-a-stopped-worktree";
const LIVE ="boot-filed-first-sight-defer-notice-reaches-a-manager-that-is-live-at-boot";
const COMMENT_END = "onOrchestrationMcpFirstSeen, which may have already fired before this streak crossed its threshold.\n                ";
const ENQUEUE = "this.enqueueDurableMessage(m.id, text, { sender: \"system\", kind: \"warning\", taskId: null });";
const FOR = "would leave a claimed alert with no record if the daemon died in that window.\n                    for (const m of managers)\n                        ";

export default [
  { id: "m7225-defer-branch-no-longer-delivers-r36", file: "sessions/service.js", filter: LIVE, find: `${COMMENT_END}this.deliverPendingBootAlerts(a.projectId);\n                return head.tip;`, replace: `${COMMENT_END}return head.tip;`, what: "the first-sight defer branch no longer delivers the notice it just filed to the live manager" },
  { id: "m7226-live-claim-never-marks-delivered-r36", file: "sessions/service.js", filter: LIVE, find: "const claimed = JSON.stringify({ ...alert, nudgedAt: new Date().toISOString() });\n                if (!this.db.compareAndSetMeta(row.key, row.value, claimed))\n                    continue; // another path claimed it\n                const repoKey = row.key.slice(`${MAINLINE_BOOT_ALERT_PREFIX}${projectId}:`.length);", replace: "const claimed = row.value;\n                const repoKey = row.key.slice(`${MAINLINE_BOOT_ALERT_PREFIX}${projectId}:`.length);", what: "the claim never marks the alert delivered, so the marker the live manager was told about still reads undelivered" },
  { id: "m7228-settings-local-json-is-work-r36", file: "git/worktrees.js", filter: SHAPES, find: "for (const e of parsePorcelainStatusZ(porcelainZ)) {\n        if (e.untracked && isDoctrineArtifactPath(e.path))\n            continue;", replace: "for (const e of parsePorcelainStatusZ(porcelainZ)) {\n        if (e.untracked && isDoctrineArtifactPath(e.path) && e.path !== \".claude/settings.local.json\")\n            continue;", what: "an untracked .claude/settings.local.json no longer counts as injected noise" },
  { id: "m7229-exclude-forgets-injected-skills-r36", file: "pty/claude-doctrine.js", filter: SHAPES, find: "...skillNames.map((n) => `/${CLAUDE_DOCTRINE_DIR}/skills/${n}`),", replace: "...[],", what: "the git-exclude entries no longer name the injected skills, so git reports them untracked" },
  { id: "m7227-live-manager-told-twice-r36", file: "sessions/service.js", filter: LIVE, find: `${FOR}${ENQUEUE}`, replace: `${FOR}{ ${ENQUEUE} ${ENQUEUE} }`, what: "every live manager is enqueued the boot alert twice" },
];
