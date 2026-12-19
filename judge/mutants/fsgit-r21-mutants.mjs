// Control for the fs-git B1 mapping round 21 (scenarios/b1-fsgit-r21-*.mjs). The mutants it serves, m4075 and m4076, live in fsgit-r19-mutants.mjs and now also list these scenarios.
const ACTIVE = "merge-quarantine-clear-by-path-records-a-cleared-token-durably-unless-a-temp-file-in-a-strict-name-still-holds-it-active-tier";
const PENDING = "merge-quarantine-clear-by-path-records-a-cleared-token-durably-unless-a-temp-file-of-the-same-repository-in-a-strict-name-holds-another-token-pending-tier";

export default [
  { id: "m5815-control-identity-fsgit-r21-scenarios", control: true, file: "index.js", find: "", replace: "", filter: `${ACTIVE},${PENDING}`, what: "an unchanged daemon, to prove the round 21 scenarios are green on it" },
];
