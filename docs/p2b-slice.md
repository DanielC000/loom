# P2(b): the Rust thin vertical slice

Card `a86610e4`, built on `docs/architecture.md`. A read-only Rust daemon that serves `GET /api/sessions`, `GET /api/projects/:id/board` and the
`loom-tasks` MCP router (`tasks_get`, `tasks_list`) at `/mcp/:sessionId`, over a copy of a database written by the reference TS daemon.

## What was built

Five crates, no more (a crate with no boundary yet stays a module; the 14-crate map is not scaffolded):

| Crate | Owns | Notes |
|---|---|---|
| `loom-contract` | wire types (`SessionListItem`, `Task`), `ErrorKind`/`Classify`, `JsNumber`, the board column default and role lookup, the pure task views | no I/O, no async |
| `loom-store` | the one DB thread, read-only connection, the sessions and tasks aggregates | the only `rusqlite` user |
| `loom-mcp` | the `rmcp` adapter, per-session bearer authorization, the two tools | the only `rmcp` user |
| `loom-gateway` | axum app, `TieredRouter`, request guards, the loopback secret | the only `axum` user |
| `loom` | composition root: reads the judge's env contract, serves | |

`unsafe` is forbidden by a workspace lint; `unwrap`/`expect`/`panic` are denied outside tests. `serde_json` runs with `preserve_order`, so every
response keeps the reference's key order (a struct's field order, or the order a view inserts).

### Trust boundary

- A route cannot be registered without a tier: `TieredRouter`'s router is private to its module and `add(Tier, path, handlers)` is the only way in,
  the MCP mount included. Tiers: `Public`, `Human` (loopback peer plus the loopback secret as a bearer token, constant-time compare),
  `McpSession` (that session's own token, then a known session that mounts the task tools: 401, then 404 `unknown or expired session`).
- One guard runs on every request first, in the reference's order: (1) a proxy-shaped header (`Forwarded`, `Via`, `X-Real-IP`, `X-Forwarded-*`,
  `Tailscale-*`) makes the loopback peer remote, and every route refuses remote callers with the reference's exact 403 body; (2) a present `Origin`
  must be a loopback origin; (3) `Sec-Fetch-Site: cross-site` with no `Origin` on an `/api/*` route is refused; (4) `Host` must be loopback.
  `Origin` and `Host` are parsed strictly as `scheme://host[:port]`, with the reference's results for `127.1`, an empty `Origin` (absent), `[::1]`
  (refused) and `http://evil.com#@localhost` (refused).
- The loopback secret is created once with `create_new` and mode 0600 on Unix, and reused on every later boot (never rotated); an empty file is
  rewritten owner-only.
- `McpCaller` has private fields and only `authorize` builds one, so a handler cannot serve a caller that was not checked. A `projectId` argument
  is accepted and ignored; the project always comes from the session.
- MCP bearer tokens come from `<LOOM_HOME>/slice-mcp-tokens.json` (`{sessionId: token}`), read once at boot; a missing or malformed file (the latter
  is logged) means every MCP call is refused. This is the slice's stand-in for the session registry that mints them in the TS daemon.

### Fails closed, never guessed

A card state whose read-time resolution is not built is refused with a tool error. A card is refused when its project is bound to a path (or a
registered repo path) that exists on disk, because git finds a repository by walking up, so a subdirectory of a monorepo has a ship state too, and a
silent `null` for `merged` would be wrong; when the repo registry does not parse; when it has its own `repoKey`; when it is
deferred or named by a deferral edge; when deferred items point to or from it; when a Request is linked or it is held by one; and when the project
has card policies. `?doneLimit=` on the board route, a result or card too large to inline (the reference spills those to a file) and a project
whose `kanbanColumns` does not parse are refused too. Board columns are returned exactly as stored (`accentColor`, `wipLimit`,
`excludeFromIdleWatchdog`, an absent `role`).

## Evidence

All numbers are from this branch on the Windows host, 2026-11-16, unless a line says WSL.

**Comparison** (`node judge/tools/slice-compare.mjs --candidate '["target/debug/loom.exe"]'`). The reference TS daemon and the Rust binary each
boot on their own copy of `judge/fixtures/slice/loom.db` and are driven through the judge's launcher and MCP client. It compares four things, and
exits 1 on any difference:

1. **Parsed value**, normalised with `judge/lib/normalize.mjs` (key order kept, ids and timestamps folded, epoch numbers kept so card positions
   count): 36 of 36 equal (sessions, 2 boards, unknown-project 404, `initialize` server info, the two `tools/list` entries, 13 `tasks_get`, 16
   `tasks_list`, and the MCP envelope).
2. **Raw response text**, with only ids, timestamps, shas and ports folded and keys NOT sorted, so key order, escapes and number formatting count:
   34 of 34 bodies equal. A scan of every raw body for number tokens JavaScript would never print (`42.0`, exponents) also passes.
3. **MCP envelope**: HTTP status, content type (`application/json`), no session header, and the result object minus its content (key order included,
   no `isError` key on success).
4. **Git-backed project** (new phase): the alpha project is pointed at a real git repository holding a commit with a `Loom-Worker-Branch` trailer for the
   epic card. The reference computes `merged` (`{sha, date, verification: "trailer-only"}`, and one row of `tasks_list` carries it); the candidate must
   answer a tool error, and does, for `tasks_get` and `tasks_list`.

What this proves: for these requests, on this fixture, the two daemons' response bodies are identical text up to folded ids/timestamps/shas/ports,
in the same key order. What it does not: other HTTP headers, whitespace outside bodies, and anything the fixture does not contain (below).

**Negative controls** (source edited, rebuilt, re-run, restored): `JsNumber` printing integral values as floats turned the number scan red (21 raw
bodies); dropping the open-blocker test from `ready` turned exactly `tasks_list ready` red; `git_backed` forced false turned the git-backed phase
red (the candidate answered with no error and no `merged`); the raw comparison was red on a real defect before it was fixed (`bodyGrepMatches` was
emitted before `bodyExcerpt`; the parsed comparison had called that response equal). Gateway tests: the bearer check forced true, MCP token
verification forced true, the proxy-header check forced off and the cross-site check forced off each failed their own test.

**A real `claude`** (`LOOM_ALLOW_REAL_ENGINE=1 node judge/tools/slice-real-claude.mjs ...`, `judge/slice-runs/real-claude.json`): claude 2.1.325
called `tasks_list` then `tasks_get` on the Rust router (3 tool results including its own `ToolSearch`, 0 errors) and answered with the card title.
It was spawned twice in total: once on the first build (event-stream replies), and once more after the transport changed to plain JSON replies.
It ran as `claude -p` with `--mcp-config`/`--strict-mcp-config` and an allowlist, not as the interactive PTY session Loom drives: it proves the MCP
client side (initialize, `tools/list`, `tools/call`, bearer header), not the spawn recipe. The excerpt is built by selecting tool calls, results and
the answer, and was checked for the host user name, `Users\`, `/home/` and session-id patterns before it was written.

**Rust checks**: 50 tests on Windows (contract 12, gateway 7 + 11 over a real socket, mcp 5, store 15; WSL runs one more, the Unix-only secret
file-mode test). `cargo fmt --check`, `cargo clippy --workspace --all-targets -- -D warnings` and `cargo test --workspace` are clean on Windows
(rustc 1.99) and in WSL Ubuntu-22.04 (rustc 1.100, run from a copy of the worktree's Rust files and the fixture; clippy 8 s and tests 15 s on a warm
cache). On WSL the file-mode test fails when the file is created with 0644 (mode 420 against 384), so it does test the permission.

**Build time (risk 18)**, `-j 2`, dev profile, one `target/` in the worktree: clean `cargo build --workspace` 51 s including every dependency (axum,
rmcp, bundled SQLite); a one-line change in `loom-contract` rebuilds and relinks in 2.5 s, in `loom-gateway` in 2.0 s (measured before the review
round; the crate set is unchanged). Link time is not the cost at five crates. Peak memory was not measured.

## What the slice does not test (named gaps, not passes)

- Risk 6: the `Human`/`Elevated`/`Agent` witness types, the per-tier mint features and the `cargo metadata` check are not built; `Tier` is a plain
  enum with the three tiers the slice needs. One router, one role, so role-varying `tools/list` is untested.
- Risks 1, 2, 4, 5, 8, 12-16, 21, 22: no write path, no migrations (the file is opened read-only), no actors, PTY, gates or hooks.
- `tools/list` serves 2 of the reference router's 17 tools. The reference SDK adds `execution: {taskSupport: "forbidden"}` to each; rmcp 3.10's
  `Tool` has no such field, so that key is dropped from both sides of the comparison. This is a wire-shape divergence (risk 3); an absent
  `taskSupport` most likely reads as "forbidden" to a client, but that was not checked.
- **S5, liveness**: the reference authenticates `verifyMcpToken` AND `isMcpReachable` (a live engine for that session). The slice has no engines,
  so any listed session with its token is served, including an exited or archived one.
- **S6, board-read recording**: the reference's `tasks_list` calls `recordBoardRead` for manager and platform sessions (it feeds the idle-watcher's
  delta digest). The slice records nothing.
- The reference's `loom-tasks` router mounts per role through `mountsTaskMcp`; the slice implements the same predicate (every role but `run`), with a
  store test, but has only plain sessions in its fixture.
- Merged, deferred, request-linked and policy-bound cards are refused, so their reference behaviour is unverified here. The git-backed phase proves
  the refusal, not an answer; the lookup itself (trailer scan, gone-branch and worker-tip ledgers) is not ported.
- Wire divergences recorded, not fixed: `/api/version` reports the crate version (`0.0.0`), not the reference's version string; `bodySlice` that
  cuts a surrogate pair writes U+FFFD where `JSON.stringify` writes a lone `\udXXX` escape; the 403 for a non-loopback peer on `/internal/shutdown`
  is unreachable while the listener binds 127.0.0.1; arguments the reference validates with zod are rejected with a JSON-RPC invalid-params error
  whose text differs; `pendingMerge` is always `null` (no gates run here).
- Host/Origin parsing is the reference's WHATWG result for the forms tested. It refuses MORE than the reference for: hexadecimal IPv4 spellings of
  loopback (`0x7f.0.0.1`), and octal or leading-zero ones (`0177.0.0.1`, `127.0.0.01`), which the reference reads as 127.0.0.1 and accepts; a
  leading-zero spelling that is not loopback (`0127.0.0.1` is 87.0.0.1) is refused by both. `Origin: file://localhost` is refused by both. When several proxy-shaped headers arrive together, the 403 names the first one the HTTP library iterates, not necessarily the first on
  the wire. The remote listener, the trusted-proxy listener, the trust-tier wall, Funnel refusal and WebSocket routes are not ported (loopback bind only).
- `task_context` and `task_on_other_project` are two database calls; harmless while read-only, and against the DB thread's own one-closure rule
  once anything writes. rmcp's own `allowed_hosts` check is a second, harmless gate in front of the same decision.
- Fixture coverage is what `judge/fixtures/slice/PROVENANCE.md` lists; WAL-mode databases, very large bodies and live sessions are not in it.

## Decision records in scope (rust-port CLAUDE.md porting step 1)

| Record | Verdict | Where it lands |
|---|---|---|
| `4cbbc343` (trust class follows the listener; proxy-shaped header downgrade) | KEEP for the loopback listener (the downgrade is unconditional, never config-gated); the remote and proxy listeners are OBSOLETE until a remote bind is ported | `guard::request_guard`, tested per header family and for the exact body |
| `b49e7983` (`Sec-Fetch-Site: cross-site` backstop) | KEEP | `guard::request_guard`, after the Origin check, `/api/*` matched routes only |
| `c2ccc4b0` (`mountsTaskMcp`, one shared predicate) | KEEP | `sessions::project_of` (every role but `run`), store test |
| `84f6ac42` (completeness signal from a real count) | KEEP | `tasks_list`: `total` is the filtered count before the slice |
| `57cb355d` (bare rows only when uncapped and unpaged, else the envelope) | KEEP, in the shape `84f6ac42` reused | `tasks_list` page envelope; `list_all_tasks` itself is out of scope |
| `634edd2b` (`mergedVerificationAtMerge` replaces the flat field) | KEEP | `card()` in `loom-mcp` |
| `9983eed6` (`merged` from one cached git-log scan per repo) | UPDATE: reimplement with the bounded git runner; the slice refuses every card of a project bound to an existing path instead | store `repo_refusal`, compare phase 4 |
| `9ccedbee` (loopback human-only-write guard; the secret stays plaintext-recoverable and is read once at boot) | KEEP | `LoopbackSecret`: never hashed, created once 0600 and reused, `Human` tier on `/internal/shutdown` (the only human route here) |
| `4a22aab8` (register the websocket plugin before guard hooks) | OBSOLETE as a mechanism (a Fastify plugin ordering fact); re-check the rejected-upgrade behaviour when `/ws` is ported | none |

## Departures from `docs/architecture.md`, for the reviewer

- The pure task views (relation view, board roll-up, id-prefix resolution) live in `loom-contract::task`. The sketch keeps `loom-contract` free of
  behaviour beyond resolution and classification, but both the board route and the MCP tools need them and no crate sits between. If the reviewer
  prefers, they move to a module of `loom-store`.
- The loopback secret is a module of `loom-gateway`, not a `loom-keys` crate (one user, no second boundary yet).
- MCP session scoping uses rmcp's request `Parts` extension: the service factory has no request access, so the gateway guard mints an `McpCaller`
  (after the token and session checks) and the handler reads it. Stateless mode (`NeverSessionManager`, legacy sessions off) with plain JSON replies
  matched the reference's per-request server and the judge's client.

## Rerun

```sh
cargo build -j 2 -p loom
node judge/tools/slice-compare.mjs --candidate '["<abs path>/target/debug/loom.exe"]'
node judge/tools/slice-fixture.mjs       # rebuild the fixture (new ids); node judge/tools/slice-tool-defs.mjs refreshes crates/loom-mcp/assets/tools.json
```
