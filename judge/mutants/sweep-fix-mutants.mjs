// Mutants for card 59e23773 (the full-judge reds left by the reference sync): the Tier-1 allowlist entry of the mainline-trust read and the periodic snapshot tick. Each killing mutant is killed by a check, never by a golden or a boot failure.
const TICK = "periodic-snapshot-tick-leaves-an-archive-that-is-already-current-alone";
const WALL = "rest-remote-tier-wall-classifies-every-route";

export default [
  { id: "m4950-control-identity-sweep-fix-scenarios", control: true, file: "index.js", find: "", replace: "", filter: [TICK, WALL, "rest-parameterless-reads-answer"].join(","), what: "no change; the scenarios of card 59e23773 must stay green" },
  { id: "m4951-mainline-trust-read-leaves-tier-1", file: "gateway/trust-tier.js", filter: WALL, find: '{ method: "GET", pattern: "/api/projects/:id/mainline-trust" },', replace: "", what: "GET /api/projects/:id/mainline-trust is refused to a remote token holder" },
  { id: "m4952-a-tick-that-fires-every-hundred-milliseconds", noop: true, pairsWith: "m4051", file: "index.js", filter: TICK, find: "}, snapshotMs);", replace: "}, 100);", what: "the periodic snapshot tick runs every 100 ms whatever the configured cadence; the scenario's reads must not depend on a tick arriving late, so it must stay green" },
];
