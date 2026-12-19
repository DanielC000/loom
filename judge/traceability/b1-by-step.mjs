// Groups the B1 tests still "not yet" by the P8 port step that must pass them (docs/port-order.md). Read-only; first match wins, so order is priority; the name patterns are an approximation by test-file name family. DRIVEN overrides them for tests whose step was set by reading what they drive.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const STEPS = [
  ["P8-11 cli, supervisor, hook, packaging", /^(cli-|daemon-supervisor|start-guard|dev-server|bundled-helper|update-check|decision-records|instructions-loaded|daemon-restart|crashlog)/],
  ["P8-10 companion", /companion|voice/],
  ["P8-9 satellites (vault, connections, capabilities, codescape, python, alerts)", /codescape|capabilit|github|shadcn|image-gen|connections|ssh-|oauth|alert-webhook|integration|usage-status|usage-sampler|mcp-config-secret|settings-dir|vault|unanchored|decision-record|npm-pinned|user-audit|workspace-auditor|attachment|browser-testing|document-conversion|registry-env|proxy-env|env-isolation/],
  ["P8-2 gateway, keys, skills (the loom-skills store and seed, config and listener guards)", /^(profile-grant-reach|remote-listener|seed-endpoint|skill-|skills-(?!subset-spawn))/],
  ["P8-6 git foundation (worktrees, runner, writers)", /createworktree|git-writer|git-log|git-env|git-askpass|reserved-home|loom-home-write|^worktrees?-|identity-fallback-probe|claude-config$|project-checkout-branch|pass-a-/],
  ["P8-8 landing, quarantine, trust ledger", /merge-quarantine|batch|^merge-(?!gate)|mergebatch|mainline|watermark|cut-base|commondir|canonical-git|landed|finalize|branch-identity|codex-auto-commit|codex-worker-auto-commit|commit-trailers|confirmworkermerge|tolerant-loom|card-policy-merge|dist-importer|gate-output|gate-spill|solo-landed|stale-generation|pending-gate|until-settled|worktree-gone|tip-ledger|union-merge/],
  ["P8-4 pty and engine (spawn recipe, boot, mode, env)", /claude-boot|claude-config-dir|claude-mid|pty-mode|pty-ready|spawn-command-line|trust-lock|broken-spawn|mcp-ready|prompt-stale-banner/],
  ["P8-3 board, memory, requests, tasks MCP", /^(task-|question|project-memory|memory)/],
  ["P8-1 store, config, migrations", /^(queued-message|latest-event|pristine|platform-prompt|profiles$|db-backup|default-harness)/],
  ["P8-7 orchestration (gates, workers, wakes, scheduler, platform)", /gate|worker-|peer-message|platform|notify-lead|wake|recycle-(?!giveup)|orch-|post-spawn|project-work|scratch|served-status|no-commit|subagent|stale-directive|transcript|spill|inbox|repeated-tool|explicit-role|agent-profile|deploy-own|orphaned-project|unresolved-cascade|redrive|restart|carry-pending|pending-op|redelivery|mcp-/],
  ["P8-5 session actors (catch-all: every test no earlier pattern claims, so a remainder, not a bound; drain, kickoff, give-up, watchers, resume, the SessionService-driven skills-subset-spawn)", /./],
];
// Read by hand (docs/port-order.md section 1): a test that calls reconcileOrchestrationOnBoot, confirmWorkerMerge or getTaskMergedInfo and seeds or asserts a landing (merge_done, a Loom-Worker-Branch trailer, the ledger) is P8-8; one that only exercises boot GC of worktrees and branches is P8-7; one that only lists or reclaims worktree directories is P8-6.
const DRIVEN = new Map([
  ["stale-worktree-leftovers", "P8-6"],
  ["node-modules-reclaim", "P8-6"],
  ["spawn-recut-stale-branch", "P8-6"],
  ["skill-permission-frontmatter-scan", "P8-5"],
  ["skill-store-staleness", "P8-7"],
  ["profile-grant-reach", "P8-7"],
  ["seed-endpoint", "P8-10"],
  ...["boot-reconcile", "boot-reconcile-keep-work", "reconcile-pass-b-stale-project-map", "confirmworkermerge-reserved-home-guard", "pass-a-own-row-cleanup-deletes-branch", "pass-a-stuck-worktree-no-replay", "reconcile-pass-a-task-map-live-update", "tip-ledger-branch-fallback-spawn-order", "worktree-gone-landing-unconfirmed", "worktree-nested-repo-guard", "worktree-path-identity-alias", "worktree-process-reap", "worktree-recycle-alias-protection"].map((n) => [n, "P8-8"]),
  ...["worktree-branch-gc", "worktree-removal-never-reaches-repo", "worktree-review-base-reclaim", "worktree-wedge-retry"].map((n) => [n, "P8-7"]),
]);
const rows = fs.readFileSync(path.join(here, "b1-tests.tsv"), "utf8").split("\n").slice(1).filter(Boolean).map((l) => l.split("\t"));
const counts = new Map();
for (const r of rows) {
  if (r[3] !== "not yet") continue;
  const name = r[0].replace(/\.mjs$/, "");
  const [step] = DRIVEN.has(name) ? STEPS.find(([label]) => label.split(" ")[0] === DRIVEN.get(name)) : STEPS.find(([, re]) => re.test(name));
  counts.set(step, (counts.get(step) ?? 0) + 1);
}
for (const [step] of STEPS) console.log(String(counts.get(step) ?? 0).padStart(4), step);
