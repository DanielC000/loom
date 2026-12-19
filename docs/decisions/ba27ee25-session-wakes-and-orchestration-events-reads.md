# ba27ee25: the session wakes and orchestration events reads

`GET /api/sessions/:id/wakes` and `GET /api/orchestration/events`, both `Tier::Public` reads (`crates/loom-gateway/src/event_routes.rs`). TS: `gateway/server.ts` 7226-7227 and 1439-1450, over `Db.listWakesForSession`, `listEvents` and `listRecentEventsByKinds`.

## Behaviour

- **Wakes:** the session's pending wakes, soonest first, as `{id, sessionId, wakeAt, note, createdAt, route?}`. `route` is the stored JSON parsed; a missing or empty one leaves the key out. An unknown session has none and answers `200 []`, never a 404.
- **Events:** `kinds` (comma separated, trimmed, blanks dropped) wins over `managerId`. Any kind outside the 181 known ones is a `400 {"error":"unknown event kind in 'kinds'"}` before the database is read. A `kinds` read is every manager's newest events of those kinds, newest first, capped at 500. A `managerId` read is that manager's own log, oldest first. Neither (or only blanks) is `200 []` by construction. The event shape is the store's `OrchestrationEvent`: `workerSessionId` and `taskId` are `null` when absent, `detail` is left out when absent.
- The kind list is `loom_contract::event_kinds::ORCHESTRATION_EVENT_KINDS`, the keys of `ORCHESTRATION_EVENT_KIND_MEMBERSHIP` in order; a test pins its length at 181 and that none repeats.

## Verdicts on the TS records

| Record | Verdict |
|---|---|
| `@decision 43084723` (kinds validated against the real enum before the database is read; no per-manager fan-out, the cross-session read stays reachable after its filing manager stops; the 500 limit is a safety ceiling, not a paging value) | KEEP |
| "An unfiltered events read returns `[]` by construction" (no `managerId` and no `kinds`) | KEEP: the log is unbounded and a human page has no use for all of it |
| The reference answering 500 for a repeated query parameter (see below) | OBSOLETE: not ported; the first value wins |

## Intentional deviation: a repeated query parameter

The reference parses the query with fast-querystring, which turns a repeated key into an array. A repeated `kinds` makes `kinds.split` throw, and a repeated `managerId` with no `kinds` is bound as an array by better-sqlite3, which throws a `RangeError`; both answer 500. Rust reads the first value of each. A consequence: `kinds=&kinds=x` has an empty first `kinds`, so it falls through to `managerId` (and answers `[]` with none), where the reference would see the array `["", "x"]`.

First-value is kept because the read has no trust consequence, the reference's 500 is an unhandled crash and not a contract anyone relies on, and no in-tree caller repeats either parameter.

## Not covered

- A stored wake `route` that is not JSON is a 500 in both, but not with the same body. Rust answers `{"error":"internal error"}` and logs nothing; the reference (Fastify) answers `{"statusCode":500,"error":"Internal Server Error","message":"<the JSON.parse text>"}`. This is not parity; follow-up card `fb27d1ee`. The read tests pin the failure only at the store.
- The sibling `GET /api/sessions/wakes?ids=` (TS 7251) is a different handler family (a bulk read keyed by an id list, grouped by session) and is not ported here.
- Neither route has a judge scenario of its own: the parity tests are cargo tests; the judge scenarios that read them (`b1-db-r18-strand`, card `1a3ce834`) are that card's acceptance.
