const BEFORE_REAP = ["b1-rounds-selftest.mjs", "engine-events-selftest.mjs", "git-env-selftest.mjs", "git-shim-release-selftest.mjs", "notes-selftest.mjs", "mcp-init-selftest.mjs", "red-diff-selftest.mjs","fake-claude-stdin-selftest.mjs", "fake-claude-boot-transcript-selftest.mjs", "start-retries-selftest.mjs", "teardown-retry-selftest.mjs", "jobs-selftest.mjs","independent-runner-selftest.mjs", "mutant-verdict-selftest.mjs", "scrub-selftest.mjs", "verdict-of-op-selftest.mjs"];
const AFTER_REAP = ["check-row-notes-selftest.mjs", "check-row-notes.mjs", "check-label-length.mjs", "check-shared-platform-config.mjs"];

/** The tools run before any scenario. The reap selftest spawns real engines (~55 s), so only a full, unfiltered run (what the gate runs) pays for it; the mutant-find check shares that scope (a filtered run, a shard child and a mutant run never check every mutant). */
export function preRunTools({ filter, scenarioId, shard }) {
  const full = !filter && !scenarioId && !shard;
  return full ? [...BEFORE_REAP, "reap-engines-selftest.mjs", "daemon-port-selftest.mjs", "runner-teardown-selftest.mjs", "runner-rejection-selftest.mjs", "start-retry-live-selftest.mjs", "script-flags-selftest.mjs", "scenario-step-selftest.mjs", "check-port-steps.mjs", "check-mutant-finds-selftest.mjs", "check-mutant-finds.mjs", ...AFTER_REAP] : [...BEFORE_REAP, ...AFTER_REAP];
}
