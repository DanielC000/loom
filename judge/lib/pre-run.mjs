const BEFORE_REAP = ["b1-rounds-selftest.mjs", "engine-events-selftest.mjs", "git-env-selftest.mjs", "git-shim-release-selftest.mjs", "notes-selftest.mjs", "fake-claude-stdin-selftest.mjs", "start-retries-selftest.mjs", "scrub-selftest.mjs", "verdict-of-op-selftest.mjs"];
const AFTER_REAP = ["check-row-notes-selftest.mjs", "check-row-notes.mjs", "check-label-length.mjs"];

/** The tools run before any scenario. The reap selftest spawns real engines (~55 s), so only a full, unfiltered run (what the gate runs) pays for it. */
export function preRunTools({ filter, scenarioId, shard }) {
  const full = !filter && !scenarioId && !shard;
  return full ? [...BEFORE_REAP, "reap-engines-selftest.mjs", "daemon-port-selftest.mjs", "start-retry-live-selftest.mjs", "script-flags-selftest.mjs", ...AFTER_REAP] : [...BEFORE_REAP, ...AFTER_REAP];
}
