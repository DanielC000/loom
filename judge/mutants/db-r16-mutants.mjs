// Mutants for the DB-protocol B1 mapping round 16 (scenarios/b1-db-r16-*.mjs): each is killed by the scenario of its filter.
const SERVICE = "sessions/service.js";
const DB = "db.js";
const MAINLINE = "git/mainline-watch.js";
const READS = "db-mainline-boot-reads";
const SKIP = "db-mainline-boot-pass-skips";
const CLEAN = "db-mainline-boot-clean-boot";
const STRAY_BOOT = "db-mainline-boot-first-sight-on-a-stray-branch";
const BATCH = "db-mainline-batch-landings-start";
const BATCH_STRAY = "db-mainline-batch-first-sight-on-a-stray-branch";
const PASS_ALL = "db-mainline-boot-,db-mainline-divert-,db-mainline-landed-batch";
const DIVERT = "db-mainline-divert-boot-alert";
const DIVERT_RAW = "db-mainline-divert-a-raw-write";
const LEDGER = "db-mainline-ledger-worker-branch-column-is-added";
const BOOT_ALERT_MARKER = "this.db.setMeta(alertKey, JSON.stringify({ branch: head.branch, from: w.sha, to: head.tip, evidence: v.evidence, suspectShas: v.suspectShas, nudgedAt: null }));";
const DIVERT_MARKER = "this.db.setMeta(alertKey, JSON.stringify({ branch: head.branch, from: w.sha, to: head.tip, evidence, suspectShas: [head.tip], expectedBranch: w.branch, source: boot ? \"boot\" : \"landing\", nudgedAt:";
const DIVERT_TEXT = "not the expected mainline branch \"${expected}\"${a.atBoot ? \" (found when the daemon started)\" : \"\"} (evidence: branch-diverted";
const DIVERT_DETAIL = "expectedBranch: w.branch, observedBranch: head.branch }";
const SAME_MOVE = "const sameMoveMarker = !!(prev && prev.from === w.sha && prev.to === head.tip && prev.evidence.includes(\"branch-diverted\"));";
const LANDING_NUDGE = "if (!sameMove || (sameMoveMarker && !prev?.nudgedAt)) {";
const BOOT_WORDING = "atBoot: alert.source !== \"landing\", expectedBranch: alert.expectedBranch });";
const HEAD_READ = "const head = await this.boundedByDeadline(this.mainlineHeadReader(a.repoPath, ms), deadlineAt, 0, \"head read\");";
const DECLINED = "this.recordFirstSightDeclined({ projectId: a.projectId, repoKey: a.repoKey, branch: head.branch, defaultBranch: defaultBranch, source: \"boot\"";
const STORE = "const store = () => { if (this.db.getMeta(key) === rawW) {";
const FREEZE_BATCH = "this.fileLandingTrustFreezeEvent({ projectId, repoKey, branch: head.branch, managerSessionId, taskId: null }, trustedBefore, checkedTip);";
const UNREADABLE_BATCH = "return { ok: false, opId, landed: [], fallback: notStarted, branchDiverted: true, watermarkUnreadable: true, reason };";
const SEED_BATCH = "seedStray = () => this.recordFirstSightSeededStray({ projectId, repoKey, branch: head.branch, tip: batchHeadSha,";
const FAIL_OPEN = "console.warn(`[mainline-watch] check skipped (fail-open): ${err instanceof Error ? err.message : String(err)}`);";
const MOVED_BOOT = "(() => { try { return JSON.parse(rawW).sha !== head.tip; } catch { return false; } })()";
const skipMovedBoot = (skipWhen) => HEAD_READ + ` if (head && a.source === "boot" && a.repoKey === "primary" && ${MOVED_BOOT}) { const ck = "judge-moved-boots:" + a.projectId; const n = Number(this.db.getMeta(ck) ?? 0); this.db.setMeta(ck, String(n + 1)); if (${skipWhen}) return null; }`;
const ADD_BRANCH = "this.db.exec(\"ALTER TABLE mainline_landed_commits ADD COLUMN worker_branch TEXT\");";
const LEDGER_INSERT = ".run(projectId, repoKey, branch, tip, base, new Date().toISOString(), workerLandedTip ?? null, workerBranch ?? null);";

export default [
  { id: "m3541-a-rewind-with-a-raw-reflog-is-no-longer-an-alert", file: MAINLINE, filter: READS, find: "if (!f.forward) {", replace: "if (false) {", what: "a move that is not forward and carries a raw reflog message adds no rewind evidence" },
  { id: "m3542-a-watermark-naming-no-commit-is-explained", file: MAINLINE, filter: READS, find: "return out(\"alert\", [\"watermark-missing\"], [f.tip]);", replace: "return out(\"explained\");", what: "a watermark that no longer resolves classifies as an explained move" },
  { id: "m3543-the-loom-branch-signal-is-ignored", file: MAINLINE, filter: READS, find: "if (f.loomTipHits.length > 0) {", replace: "if (false) {", what: "a move onto a commit authored on a loom branch adds no loom-branch evidence" },
  { id: "m3544-every-reflog-entry-counts-as-raw", file: MAINLINE, filter: READS, find: ".filter((e) => isRawReflogMessage(e.msg)).map((e) => e.msg);", replace: ".map((e) => e.msg);", what: "porcelain reflog messages are collected as raw, so a forward commit, a reset and an amend alert" },
  { id: "m3545-a-skipped-check-deletes-the-watermark", file: SERVICE, filter: SKIP, find: HEAD_READ, replace: HEAD_READ.replace("deadlineAt, 0, \"head read\");", "deadlineAt, 0, \"head read\").then((h) => { if (!h) this.db.deleteMeta(key); return h; });"), what: "a check whose head read finds no branch deletes the stored watermark instead of leaving it" },
  { id: "m3546-a-declined-boot-first-sight-files-nothing", file: SERVICE, filter: STRAY_BOOT, find: DECLINED, replace: DECLINED.replace("this.recordFirstSightDeclined(", "void ("), what: "the boot first sight on a branch other than the resolvable default is left unseeded without its event" },
  { id: "m3547-a-delivered-boot-alert-is-worded-as-a-landing-one", file: SERVICE, filter: CLEAN, find: BOOT_WORDING, replace: "atBoot: false, expectedBranch: alert.expectedBranch });", what: "the nudge for a boot-sourced alert is worded as if it were found at a landing" },
  { id: "m3548-an-alerting-boot-pass-absorbs-the-move", file: SERVICE, filter: CLEAN, find: BOOT_ALERT_MARKER, replace: `${BOOT_ALERT_MARKER} store();`, what: "after filing its boot alert the pass stores the watermark at the new tip" },
  { id: "m3549-a-batch-over-a-moved-tip-files-no-trust-freeze", file: SERVICE, filter: BATCH, requires: { git: ">=2.38" }, find: FREEZE_BATCH, replace: "void 0;", what: "a batch landing on a tip that does not match the trusted baseline files no freeze event" },
  { id: "m3550-a-corrupt-watermark-refusal-drops-its-flag", file: SERVICE, filter: BATCH_STRAY, requires: { git: ">=2.38" }, find: UNREADABLE_BATCH, replace: UNREADABLE_BATCH.replace("watermarkUnreadable: true", "watermarkUnreadable: false"), what: "the batch refusal over an unreadable watermark row no longer says it is unreadable" },
  { id: "m3551-a-divert-moves-the-watermark-to-the-stray-branch", file: SERVICE, filter: DIVERT, find: DIVERT_MARKER, replace: `store(), ${DIVERT_MARKER}`, what: "filing a branch divert also stores the watermark on the stray branch" },
  { id: "m3552-the-divert-nudge-drops-its-found-at-startup-note", file: MAINLINE, filter: DIVERT, find: DIVERT_TEXT, replace: "not the expected mainline branch \"${expected}\" (evidence: branch-diverted", what: "the divert nudge no longer says it was found when the daemon started" },
  { id: "m3553-a-repeated-divert-is-never-the-same-move", file: SERVICE, filter: DIVERT, find: SAME_MOVE, replace: "const sameMoveMarker = false;", what: "the divert dedupe on the stored marker never matches" },
  { id: "m3554-the-divert-event-swaps-the-expected-and-observed-branch", file: SERVICE, filter: DIVERT, find: DIVERT_DETAIL, replace: "expectedBranch: head.branch, observedBranch: w.branch }", what: "the divert event names the checked-out branch as expected and the watermark's as observed" },
  { id: "m3555-a-landing-path-divert-sends-no-nudge", file: SERVICE, filter: DIVERT, find: LANDING_NUDGE, replace: "if (false) {", what: "the landing-path divert alert never nudges the manager" },
  { id: "m3556-an-untrailered-forward-raw-write-is-ignored", file: MAINLINE, filter: DIVERT_RAW, find: "else if (f.untrailered.length > 0) {", replace: "else if (false) {", what: "a forward move written raw with commits carrying no loom trailer adds no raw-write evidence" },
  { id: "m3557-the-worker-branch-column-is-added-with-a-default", file: DB, filter: LEDGER, find: ADD_BRANCH, replace: ADD_BRANCH.replace("worker_branch TEXT", "worker_branch TEXT DEFAULT 'legacy'"), what: "the migration backfills the worker branch of an old ledger row with a value instead of leaving it null" },
  { id: "m3558-a-landing-writes-no-worker-branch", file: DB, filter: LEDGER, find: LEDGER_INSERT, replace: LEDGER_INSERT.replace("workerBranch ?? null", "null"), what: "the ledger row of a landing carries its worker's tip but no worker branch" },
  { id: "m3559-a-clean-boot-over-a-stored-watermark-does-not-store", file: SERVICE, filter: CLEAN, find: STORE, replace: "const store = () => { if (this.db.getMeta(key) === rawW && (rawW === undefined || a.source !== \"boot\")) {", what: "a boot check stores the watermark only on a first sight, so a clean boot leaves it behind a human commit" },
  { id: "m3560-a-first-sight-batch-on-a-stray-branch-files-no-notice", file: SERVICE, filter: BATCH_STRAY, requires: { git: ">=2.38" }, find: SEED_BATCH, replace: SEED_BATCH.replace("this.recordFirstSightSeededStray(", "void ("), what: "a first-sight batch landing on a branch other than the default seeds the watermark without its event and nudge" },
  { id: "m3308-a-failing-ancestry-read-deletes-the-watermark", file: SERVICE, filter: SKIP, find: FAIL_OPEN, replace: `${FAIL_OPEN} try { this.db.deleteMeta(mainlineWatermarkKey(a.projectId, a.repoKey)); } catch { /* mutant */ }`, what: "a check whose git read errors deletes the stored watermark instead of leaving it" },
  { id: "m3641-the-first-boot-that-finds-main-moved-skips-its-check", file: SERVICE, filter: PASS_ALL, find: HEAD_READ, replace: skipMovedBoot("n === 0"), what: "the primary repo's boot check skips, silently, the first boot per project that finds main moved past the watermark (a counter in app_meta)" },
  { id: "m3642-every-other-boot-that-finds-main-moved-skips-its-check", file: SERVICE, filter: PASS_ALL, find: HEAD_READ, replace: skipMovedBoot("n % 2 === 0"), what: "the primary repo's boot check skips, silently, every other boot per project that finds main moved past the watermark" },
  { id: "m3643-every-boot-that-finds-main-moved-skips-its-check", file: SERVICE, filter: PASS_ALL, find: HEAD_READ, replace: skipMovedBoot("true"), what: "the primary repo's boot check skips, silently, every boot that finds main moved past the watermark" },
];
