# Second copies: the other sites a mutant's find used to match

`run-mutants.mjs` applies a `find` to its first match only, so before it refused non-unique finds, 25 mutants silently mutated whichever copy came first in the dist. Each is now anchored to one site. This note records, for every one that had a second site, whether that site deserves its own mutant. "Deferred" means no sibling mutant was written and no scenario was run against that site, so it is **untested**, not shown harmless. Counts are matches of the old find in `packages/daemon/dist` at the time of the sweep (`node judge/mutants/run-mutants.mjs --check-finds`, 1037 mutants, all unique afterwards). Re-kill logs: `judge/runs/find-uniqueness/` (`summary-c1..c4.txt` per chunk; `mutant-m02-...txt` is the last run of m02, an environment crash, see below).

| mutant | before | after | site kept | other site(s) and decision |
|---|---|---|---|---|
| m02 task-priority | 2 | 1 | `POST /api/projects/:id/tasks` | `POST /api/tasks/:id` (update) has the same check. Deferred: no sibling yet. m02 itself has no `filter`, so it runs the whole judge; two runs on a loaded host crashed (`worker_spawn failed: null`, engine-boot timeout), so its kill is **not** re-confirmed |
| m11 | 0 | 1 | `const pending = refusing;` | none. The old find was stale against the current dist and was re-derived |
| m20 | 0 | 1 | `INTERNAL_BEARER_EXEMPT` | none. Stale, re-derived: `/internal/*` is default-deny now, so the mutant exempts `/internal/shutdown` |
| m76 vault traversal | 3 | 1 | `writeVaultFile` | `createVaultFile`, `deleteVaultFile` carry the same refusal. Deferred: one-line siblings once a scenario drives vault create and delete with an escaping path |
| m85 companion scope | 4 | 1 | `session-status` lever | three other levers (lines ~536, ~996, ~1727 of `companion/capabilities.js`) each re-check scope. Deferred: one sibling per lever, each needs its own scenario call |
| m137 duplicate name | 3 | 1 | `createConnection` | `createSshConnection`, `createOAuthConnection`. Deferred: the scenario is named "across kinds", so likely killable, unverified |
| m228 description | 78 | 1 | `gate_queue` | 77 other tool descriptions. **No**: m228 stands for "any description that grants a connection capability", the scenario scans every description, so another site proves nothing new |
| m329 deny glob | 2 | 1 | setup `project_create` | setup `project_init` builds the same default. Deferred: needs a scenario creating a project through `project_init` |
| m330 escape message | 2 | 1 | lexical escape | the symlink-escape message (`... (symlink)`) is a different string. Deferred: needs a golden for the symlink case |
| m415 CSP | 2 | 1 | non-PDF raw vault file | the second `Content-Security-Policy` header (attachment serving, ~line 7843) is a separate route. Deferred: check that `e2e-gateway-remote-vault-and-attachments` asserts it, then add a sibling |
| m467 | 2 | 1 | `toProfile` | `toSession` maps the session's own copy of the field. Deferred |
| m504 | 2 | 1 | `claimTaskWorktreeRefusal` | `spawnMintConflict` has the same live-holder test. Deferred |
| m623 trim | 3 | 1 | `spawnWorker` | the trims in `spawnWorkerTracked` and `reviveWorkerTracked` feed the dedupe key and revive, not the resolve step. Deferred: not equivalent, each needs its own check |
| m793 | 2 | 1 | `diffNameStatus` (review) | `machineReadablePathSet` has the same `-z` argv. Deferred |
| m1512 | 2 | 1 | `worker_message` | `worker_redirect` has the same alias line (~line 4037). Deferred |
| m800 | 2 | 1 | tasks added columns | `PROJECT_MEMORY_ADDED_COLUMNS.version` is the same default for a different table. Deferred |
| m803 | 3 | 1 | `toTask` read | now the read site its `what` names. The old first match, `appendDeferredItem`, became **m1700**. The third site, `setDeferredItemStatus`, is deferred |
| m1204 | 2 | 1 | tracked-dirty reason | the untracked-file reason ("also adds") is its own message. Deferred; m1205..m1208 cover that refusal's behaviour, not its wording |
| m1215 | 2 | 1 | unreported empty-stage return | now the site its `what` names. The old first match, the `orphaned_zero_ahead` return, became **m1701** |
| m1235 | 2 | 2 edits | both detection paths | none left: the mutant now makes both the fs-only path and the git fallback return null |
| m1385 | 2 | 1 | setup `project_configure` | the second site is `project_update`, already its own mutant, **m1386** (a leading newline separates the two indentations) |
| m1389, m1390, m1391 | 2 each | 1 each | `recordProjectConfigChange` | `recordPlatformConfigChange` has the same three lines. **No for now**: no scenario reads the platform config history (`b1-db-r3-config.mjs` only reads project history), so a sibling would survive by construction. Add them with the first scenario that does |

Siblings added in this card: **m1700** (`appendDeferredItem` reads `cur.deferred_items || "[]"`, killed by "a hand-off appends to the migrated row and starts open") and **m1701** (the `orphaned_zero_ahead` return's `emptyKind`, killed by "(b2) the confirm fails closed as STAGE_EMPTY_RETRY"). Both were run alone with `--only <exact id>` and killed by assertion.

`--only` is a substring match: `--only m20-` also selects m1220-. Pass the full id.
