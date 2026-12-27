# f6152255 — a tool restriction survives where grants are dropped

A run and a forced plain start drop a profile's grants on purpose. Both also dropped `restrictedTools`, so a restricted agent got its shell back, and a run carries the caller's text on its first turn. Dropping a grant is safe; dropping a restriction is not.

## The rule

- `Db.insertSession` decides what a new row holds. There are three kinds:
  - A **new start** is restricted if the caller says so OR the agent's current profile does.
  - A **carried row** (a fork; a worker, manager or Lead recycle) takes the source row's stored value, read by id.
  - A **revive** (`worker_revive`) takes over a merged worker's conversation in a new row. It is restricted if the source row is OR if a new start would be. A manager can call it, so it takes the strict side of both.
- A source row that is not there makes either of the last two a new start.
- `PtyHost.createPty` (and the codex report) restricts if the spawn options OR the session row say so. A row read that throws refuses the spawn. A row that is missing reads as unrestricted, so the spawn options decide; no start path spawns without its row.
- A run on a codex profile with the flag is refused before anything is spawned, and recorded as a failed run.
- The human runs routes give `restrictedTools` out from the run's session row. `null` means there is no row to read: unknown, not unrestricted.

## The callers of `insertSession`

New starts (caller OR profile): `startNew`, `startManager`, `startPlatformLead`, `startAuditor`, `startWorkspaceAuditor`, `startSetup`, `startRun`, `spawnWorker`, and the two e2e seeding routes in `gateway/server.ts`.

Carried rows (the source row's value): `forkSession` (passes `continuesSessionId`); `recycleWorker`, and `recycleManager` and `recyclePlatformLead` through `insertRecycleSuccessor` (all three set `recycledFrom`).

Revive (the source row OR the new start): `reviveWorker`, through `spawnWorker` (passes `revivesSessionId`).

Resume and the Companion's recycle and upgrade respawn on their own row and insert none.

## Do not

- Do not take a carried row's value from the caller, or from the profile: the owner switches a restriction off for one session, and a fork or recycle of it must not turn it on again.
- Do not treat a revive as a carried row: the source's `false` must not beat a profile restricted since.
- Do not re-read the profile at resume, for the same reason. Existing rows are never rewritten.
- Do not let the spawn chokepoint lift a restriction the row holds.
- Do not move the rule out to the start paths: a new path would forget it.
- Do not add a path that continues a row or takes over its conversation without saying which of the three kinds it is. A carried row sets `recycledFrom` or `continuesSessionId`, a revive passes `revivesSessionId`; a path that sets none of them is a new start, and the source row is never read.

## Accepted

- A fork of an old plain session of a restricted agent, written before this rule, stays as that session is.
- A null or dangling `profileId` adds nothing, as on every other start. Deleting a restricted profile still un-restricts later starts.
- A revive whose source row is deleted while the revive is being prepared counts as a new start.

## Not covered

- The Companion's recycle and live upgrade reuse their row and re-pin it from the profile, in both directions, so they can turn a switched-off restriction on again, or take one off. The upgrade is not only a person's act: it also runs by itself at every daemon start of an enabled Companion that has started before. So a restriction switched off, or on, for that Companion's session does not outlast a restart if the profile says otherwise. The row cannot tell the owner's switch from an old profile value (card `2f59c92e`). "/new" spawns nothing and changes nothing.
- On codex only a run is refused. A worker or a role-less start of a restricted agent whose profile says codex, and the resume of an older row already pinned to codex, go ahead with their tools and are only reported (`codex_unsupported_capability`). A forced plain start comes up on claude: it reads no profile, and the default harness does not apply to it.
- A group chat: any allowlisted member can ask for and confirm a Companion `session_spawn`, and `session-steer` can then message that session with no confirm.
- A forced plain start still drops the profile's skill subset and the role's tool denials.

Tests: `packages/daemon/test/restricted-survives-run-and-plain.mjs`, `packages/daemon/test/restricted-tools-wiring-pin.mjs`.
