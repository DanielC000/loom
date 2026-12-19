# Loom judge: black-box parity harness

A standalone harness that launches a Loom **daemon process** in a hermetic `LOOM_HOME`, drives it only over its
real protocols (REST, WebSocket, MCP streamable-HTTP, and the `/internal/hook` endpoint) and checks what comes
back. It imports **no daemon code** and has **zero npm dependencies** (Node >= 22: built-in `fetch`/`WebSocket`),
so the same scenarios can later judge the Rust daemon.

## Run it

```sh
pnpm build                       # the TS daemon must be built once (packages/daemon/dist)
node judge/run.mjs               # all scenarios against the TS daemon in this checkout
node judge/run.mjs --list        # scenario ids
node judge/run.mjs --filter mcp- # a subset (substring of id or title)
node judge/run.mjs --bail        # stop at the first red scenario
node judge/run.mjs --filter a,b  # comma-separated substrings are alternatives
node judge/run.mjs --scenario-id a,b   # EXACT scenario ids (an unknown id, a missing value, or --filter together with it exits 2); what rule-3 confirmation runs each killing scenario alone with
node judge/run.mjs --coverage judge/traceability/coverage.json   # record what each scenario sent (merges into an existing file)
```

Exit code: `0` all selected scenarios green, `1` any red, `2` harness/usage error (e.g. a stale mutant, a
duplicate scenario id). A full unfiltered run splits the scenarios across shard processes: `--jobs <n>`, else `LOOM_JUDGE_JOBS`, else `adaptiveJobs` in `lib/shards.mjs` (clamp(min(floor((free RAM - 4 GiB) / 1.5 GiB), floor(CPUs / 2)), 2, 6); the header line names the choice and its inputs; `node judge/tools/jobs-selftest.mjs`; measurements and the proposals dropped: `runs/74f0c202/README.md`; `--jobs` and `LOOM_JUDGE_JOBS` take a plain integer from 1 to 8; `--filter` and `--shard <i>/<n>` run in-process; `--bail` keeps the shards and stops each one at its next scenario boundary once any shard has a red, through a flag file), each with its own daemon, and takes about 3.5 minutes on Windows (about 6 minutes serial with `--jobs 1`) before the merge-quarantine family, whose ten scenarios add about 14 minutes of serial time (every raise waits out two 15 s git timeouts); that run was not re-timed whole.

**Gate-command candidate** (what the owner could set as this repo's `gateCommand`):

```sh
pnpm build && node judge/run.mjs
```

## The reference copy and how it is synced

The judge pins this repo's own copy of the TS source (`packages/**`, `bin/**`, `docs/decisions/**`; the daemon loads `bin/lib` at boot), recorded in
`reference.json` and printed on the first line of every run. Bugfix-lane fixes reach it only by a deliberate
sync of those paths from primary main, never by hand-patching single hunks. The sync is a scripted checkout of
the paths from a fetched primary main (not a merge: this repo's own `CLAUDE.md`, `README.md`, `docs/architecture.md`,
`judge/**` and the Rust work must not be touched, and a merge would drag primary's history of them in), done in one commit
that touches nothing outside those paths, apart from the rust-port edits kept through it (`working-tree-eol-guard.mjs`, the
`dac52d7d` record, the note in the `d5e3fa82` record and the Rust-port section of the `08c81809` record). Get the paths either by `git archive` extracted into a scratch directory (check the extract succeeded before
removing anything) or, as the 011789bca sync did on a host whose `tar` could not take the extract path, by `git fetch`-ing the target sha from the primary checkout and `git checkout <sha> -- packages bin docs/decisions` (identical blobs, staged at once, so no `git add -f` for the `.log` files), then restoring the kept rust-port files from `HEAD`. Compare the staged blob ids with primary's `git ls-tree` afterwards: `.gitignore` skips tracked `*.log` files such as
`packages/daemon/test/census/raw/*.log`, which need `git add -f`. The pin's `sha` must be a commit of primary main that resolves there (a branch tip that a squash replaced does not). Then: rebuild, run the judge, and for every red decide whether it is a
post-fork contract change (re-pin the scenario and cite the primary commit) or a judge bug (fix it). Record each in the
reference sync table (`traceability/reference-sync.tsv`, rendered into `TRACEABILITY.md`), re-run
`extract-inventory.mjs` against the synced tree so the route and tool inventory follows, re-run the mutants of every
re-pinned scenario, update `reference.json`, and rebuild the matrix. Last, re-anchor the row notes: the sync moves lines in the
reference TS tests, so `check-row-notes.mjs` reports every round file STALE. For each file, re-check the `Asserted:` and
`Not asserted:` line numbers of the rows whose TS test the sync changed (`node judge/tools/check-row-notes.mjs --list --file
<tsv>` prints each site with its label), fix them, then run `node judge/tools/check-row-notes.mjs --anchor <tsv>`. A sync must also leave
`node judge/mutants/run-mutants.mjs --check-finds` (every mutant, whatever its platform tag) at 0 non-unique finds: the sync moves source text,
so a mutant's find can match 0 or 2 times afterwards, and re-pin each such find to the site its rows mean (retire it with the reason in `gaps-round4.tsv` if that site no
longer means the same). A full unfiltered `node judge/run.mjs` runs that check as a pre-run tool (`tools/check-mutant-finds.mjs`), so a sync's gated landing is red until it is done.

The reference copy has no hand-carried changes: every file under the synced paths is primary's, except `packages/daemon/test/working-tree-eol-guard.mjs`, the rust-port-only records under `docs/decisions/` (which primary does not have), the note in `docs/decisions/d5e3fa82-*.md` and the Rust-port section of `docs/decisions/08c81809-*.md`. The root `package.json` and `pnpm-lock.yaml` are not synced (the build does not need them; the version they carry is normalised as volatile), so they still differ from primary's.

## Running Linux checks from Windows (WSL2)

Linux runs use the WSL2 `Ubuntu-22.04` distro with user-space tooling only: rustup stable (clippy, rustfmt) in
`~/.cargo/bin`, and a Linux pnpm from corepack in `~/.local/bin`, pinned to the root `packageManager`. Both are on
PATH via `~/.profile`, so use a login shell (`bash -lc`); otherwise `pnpm` resolves to the Windows one through
interop. Check the toolchain with `bash scripts/wsl-check.sh` (prints versions, non-zero if anything is missing or
pnpm is the Windows one).

- Work in a clone under the WSL home (`~/loom-rust`), never `/mnt/c`: it is slow and mixes line endings. Clone
  from the Windows repo with `git -c core.autocrlf=false clone -b <branch> /mnt/c/Users/<you>/Documents/GitHub/loom-rust ~/loom-rust`
  (a worktree directory cannot be cloned; use the main repo path), and `git pull` new commits into it.
  A clone made from `git archive` of a tip carries no `.git`, so its run reports have `judgeSha` and `judgeDirty` null; the tip is then named in the run notes instead. Such a tree is checked against the committed tip by hashing every path of `git ls-tree -r <tip>` against the file in the clone, with and without carriage returns: the MCP round 7 fix round's WSL clone (`git -c core.autocrlf=false -c core.eol=lf archive` of tip `379f5aef`) matched 8328 of 8329 paths byte for byte and the remaining one after the carriage returns were stripped (`runs/mcp-r7-fix/README.md`). The `judgeSha` `1401f266` of the earlier round 7 WSL records is a commit of a local WSL clone and is not an object in this repository. Its tree against the committed tip `69f45488` (blob ids from `git ls-tree -r`) differs in 68 paths: 54 under `judge/runs/`, the fsgit round 6 files that tip had merged in from `rust-port` and not the clone (`judge/lib/fsgit.mjs`, `judge/mutants/fsgit-r6-mutants.mjs`, `judge/mutants/mutants.mjs`) and the generated `judge/TRACEABILITY.md`, `b1-review.tsv`, `b1-tests.tsv` and `row-notes-anchor.json`; no MCP scenario, MCP mutant list or daemon path differs. This compares blob ids, so it is not a carriage-return-stripped comparison.
- Run one command at a time: `wsl -d Ubuntu-22.04 -- bash -lc 'cd ~/loom-rust && pnpm install --frozen-lockfile && pnpm build && node judge/run.mjs'`.
  Long runs started from a tool call get cut off when the calling shell ends, so launch them with
  `nohup setsid bash -c '… > ~/run.log 2>&1; echo EXIT=$? >> ~/run.log' </dev/null &` and poll the log.
- A run that must be of an exact committed tip syncs the clone's working tree from `git archive <sha>` (extracted over the clone with `core.eol=lf`), not from a pull. The clone's own `.git` is then older than the tree: for the round 5 records the clone dated from 11-21 with a snapshot commit (ccbd5b54) layered on it, and only the packages tree was identical (88340cae) to the repo's. A record names such a tree as "a git archive of the committed tip extracted into the clone", never as a fresh clone.
- The VM is capped at 8 GB: one build at a time, and leave nothing running afterwards.
- Windows paths reach WSL via `wslpath -u 'C:\\…'`; WSL paths reach Windows at `\\wsl$\Ubuntu-22.04\home\<user>`.
- Goldens that differ on Linux are findings to report. Never re-record them to get green.
- A tree's line endings did not decide any Linux result: the four `merge-quarantine` solo-confirm scenarios (`solo-transient`, `leaked-index-lock-removed-and-retried`, `auto-clears-when-the-held-process-dies`, `clear-by-id-and-by-path`) failed identically on an LF and a CRLF WSL tree of the same sha, so no earlier round's Linux green is attributed to a CRLF tree (`runs/0a592654-r1/01-lf-vs-crlf.txt`). They failed because they read the verdict of a squash refusal, a transient refusal or a quarantine from a re-call made after the op settled, which the TS daemon never replays (a new merge starts); it worked only while the op outlasted the rejection event (under 100 ms on an idle WSL, `runs/0a592654-r1/03-event-vs-settle-gap.txt`). Two earlier fixes moved the race instead of closing it: a sequential re-call after a 1 s sleep (the op can settle in the gap and the call is then a fresh merge), then overlapping calls every 4 s in `callSettled` (any op past 4 s got overlapping calls, a call started just after the settle minted a fresh op whose verdict could lose the race, and `deploy` and the `merge_batch` fallback are not attach-idempotent); the second is reverted (`runs/0a592654-r2/README.md`, `runs/0a592654-r3/README.md`). The `merge-quarantine` scenarios now make exactly ONE mutating call per op and never repeat it (`lib/verdict-of-op.mjs`, self-tested without a daemon by `tools/verdict-of-op-selftest.mjs`): a solo confirm is one `POST /api/sessions/:id/merge`, which starts the op and waits inside the daemon for that op's id, and its body must carry the op id of the op's `merge_rejected` event; a batch is one `merge_batch` call, and a `pending` answer is followed only by the read-only `gate_status(opId)` until it settles. `callSettled` itself is unchanged: it still re-calls after a pending answer with a 1 s sleep, so every other scenario that reads a never-cached outcome (`NEVER_CACHED_OUTCOMES`, `packages/daemon/src/orchestration/pending-ops.ts:78` in the reference daemon) from an op that outlasts the 12 s sync wait still has that hole; it is carded as a follow-up and is not fixed judge-wide here.

## Point it at another binary

The daemon under test comes from `JUDGE_DAEMON_CMD`: a command line, or a JSON array for exact argv.

```sh
JUDGE_DAEMON_CMD="/path/to/loom-daemon" node judge/run.mjs
JUDGE_DAEMON_CMD='["/path/with space/loom-daemon","--flag"]' node judge/run.mjs
```

`JUDGE_TARGET=rust` says the daemon under test is the Rust port. Unset (the TS reference, a mutant, any other value) every inventory sweep walks every route and mount. With it set, a sweep skips the routes `docs/port-order.md` section 7 ("Sweep prune") lists for it, because the port does not serve them yet or ever (the dropped C05 and C06, the port-later O22, C03, T03, H03, P06), and the read sweep compares its golden only for the routes it walked. The sweep checks that the skipped set is exactly those rows, so a stale row fails it. It is explicit, never derived from `JUDGE_DAEMON_CMD`, because a mutant also sets that and must sweep everything.

The harness gives the daemon this contract (a Rust daemon must honour it; it is exactly what the TS daemon does):

| Env | Meaning |
| --- | --- |
| `LOOM_HOME` | hermetic temp data dir (short path, fresh per daemon) |
| `LOOM_PORT` | a free loopback port |
| `LOOM_CLAUDE_BIN` | the external fake claude (see below) |
| `LOOM_SCHEDULER_ENABLED=0`, `LOOM_SUPPRESS_FIRST_RUN_LAUNCH=1`, `LOOM_PYTHON_NO_PROVISION=1` | no background spawns |
| `HOME` / `USERPROFILE` | a sandbox dir, so `~/.claude` is never the owner's |

Everything starting with `LOOM_`, `CLAUDE`, `ANTHROPIC_`, `OPENAI_`, `CODEX_` is scrubbed from the inherited env
first. Readiness = `<LOOM_HOME>/gateway-loopback.key` exists and `GET /api/version` answers. REST writes use that
file's secret as `Authorization: Bearer`. Shutdown = `POST /internal/shutdown` (expect exit code 0).

`LOOM_TEST` is not set: the scenarios use no test-only seams.

## What is in here

| Path | Role |
| --- | --- |
| `run.mjs` | entry point / runner CLI |
| `lib/daemon.mjs` | process launcher (`DaemonProcess`: start, stop, `restart`, `crashAndRestart`, `killEditStart(edit)`: SIGKILL, edit the stopped home's DB with `node:sqlite`, boot the same home; `whileEngineCannotStart(fn)`: moves the fixture's own engine binary aside so a spawn or resume inside `fn` throws synchronously on Windows (on POSIX node-pty forks first and the failure arrives asynchronously, so the `b1-db-r6-spawnfail` scenarios skip their checks there)) |
| `lib/client.mjs` | REST client, hand-rolled MCP JSON-RPC client, WS collector, hook poster |
| `lib/normalize.mjs` | normaliser: ids -> `<id:n>`, timestamps, 40-hex shas, ports, temp paths, epoch numbers, path separators; object key order is KEPT everywhere (no judged site has an order the reference leaves unfixed; every golden re-recorded on the reference was matched by a second, independent reference run) |
| `lib/raw-compare.mjs` | order-preserving comparison of raw response text (only ids, timestamps, shas, ports folded; keys unsorted, backslashes kept), shared by the slice tool |
| `lib/runner.mjs` | scenario context (`check`, `eq`, `status`, `golden`, `project`, `session`, `mcp`) and the loop |
| `lib/legacy-db.mjs` | legacy-DB scenarios (`scenarios/b1-db-*.mjs`, all `own`): `downgradeAndBoot(c, edit)` stops the scenario's own daemon, rewrites the DB the judge owns with `node:sqlite` into an older release's shape (the daemon's own schema minus migrated columns or tables, synthetic rows) and boots the daemon over it; `rebootManager` also re-attaches a manager's MCP client. Never a copy of anyone's real DB |
| `fixtures/fake-claude.mjs` | **external** fake engine, launched by the daemon in a real PTY via `LOOM_CLAUDE_BIN` |
| `fixtures/git-shim.mjs`, `fixtures/git-shim.cs`, `lib/git-shim.mjs` | the `git` stand-in a `shimOwn` scenario puts first on its own daemon's PATH (see "Raising a merge quarantine") |
| `lib/coverage.mjs` | passive recorder of what each scenario sent (REST, WS, MCP tool calls); feeds the matrix |
| `lib/feed.mjs` | long-lived WebSocket recorder (`Feed`, built-in WebSocket) and `HostFeed` (hand-rolled RFC 6455 client that can set `Host`); `mark()` takes a cursor before an action so only a later frame satisfies `next`/`expect` |
| `lib/raw-http.mjs` | `rawHttp`: one request to a daemon with exactly the headers given (`Host`, `Origin`, `Sec-Fetch-Site`) and the path as written |
| `lib/cli.mjs` | `runCli`: runs the management CLI (`JUDGE_CLI_CMD`, else `bin/loom.mjs`) as a subprocess with a judge-owned `LOOM_HOME` and `LOOM_PORT`, never the host's own install or default port. `run-mutants.mjs` mutates a copy of `bin/` for a mutant edit whose file starts with `bin/` and points `JUDGE_CLI_CMD` at it. The fake engine's boot record carries `probeEnv` (the `JUDGE_PROBE_*` variables the daemon gave it), which is how a scenario reads a stored `sessionEnv` value back |
| `lib/remote.mjs` | `startRemote`: turns a scenario's own daemon into one with a trusted-proxy listener (gateway token + `remoteAccess` config + restart), returning a Host-correct HTTP/WS client for remote-origin checks |
| `scenarios/*.mjs` | the scenarios (`rest`, `sessions`, `mcp`, `persistence`, `trust`, `orchestration`, `board`, `session-tools`, and the web-e2e-derived `e2e-board`, `e2e-settings`, `e2e-fleet-ws`, `e2e-terminal-ws`, `e2e-gateway`, `e2e-gateway-assets`) |
| `traceability/` | route/tool inventory extracted from the frozen TS source, status and invariant tables, the matrix builder |
| `TRACEABILITY.md` | generated matrix: every route, tool and A.6 invariant with its scenarios or a reason |
| `goldens/*.json` | normalised snapshots recorded from the TS daemon |
| `mutants/` | seeded mutants + `run-mutants.mjs` |

### The fake claude

`fixtures/fake-claude.mjs` is a standalone executable (a node-shebang script on POSIX, an npm-cmd-shim-shaped
`.cmd` on Windows; `fixtures/install-fake-claude.mjs` materialises it). Like the real CLI it reads `--settings`
and fires the configured hook relay for `SessionStart` / `UserPromptSubmit` / `Stop`, reads `--mcp-config` and the
`LOOM_MCP_TOKEN` env var, writes a transcript under `<HOME>/.claude/projects/...` (the daemon refuses to resume
without one), and treats each stdin line as a prompt. `FAKE:MCP <server> <tool> <json>` makes it call a real
daemon MCP tool with the real per-session bearer token (words after the JSON object stay in the turn text but are not
arguments: the companion scenarios use that to type an owner's confirm code in the same turn); `FAKE:EXIT <n>` exits. Everything it does is appended to
`$JUDGE_FAKE_CLAUDE_LOG` as JSON lines (the harness reads the MCP URL/token from its `boot` record).
There is no codex fixture yet.

### Teardown retry (`TEARDOWN-RETRY`)

Two full merge gates on a loaded host (2 shards for 5 h beside agent sessions, ~1.5-2 GB free) went red ONLY on teardown, every scenario check green: `stopNewSessions` saw a hard-stopped
session still `live` after its 20 s, or `reapEngines` found fake engines alive after its 30 s (`lib/teardown.mjs`, `lib/runner.mjs`). All four scenarios restart the daemon and resume sessions (resumed fake
engines, `--resume`). Each passed alone on this host (4/4) and on GitHub Windows and Linux. The scenarios themselves ran 97-116 s in the gate against seconds alone, so the host was ~10x slower.
A scenario that was GREEN until its teardown (`res.teardownFailure`, set by `teardownOnlyFailure`; never a failed check, a thrown scenario or a scenario with no checks) is re-run ONCE alone
by its shard after the shard's last scenario (`lib/teardown-retry.mjs`). Green again: counted green. Red again: stays red, so a leak INSIDE ONE scenario (it repeats in isolation) still fails. A cross-scenario leak on a shared daemon is NOT caught by the retry: a session one scenario's
daemon respawns late can land in the next scenario's window, turn that one red, and pass when retried alone (the runner does not know which sessions a scenario itself started, so it cannot refuse that retry; the count of retries and the per-scenario first-attempt counts below are the only trace). Every retry prints
`TEARDOWN-RETRY <scenario> first failure: <error> (first attempt: N engines stuck, M outlived a stop) -> green in isolation | red again: <error>`; the summary counts them (`N teardown retries`, summed over the shards) and a run's own summary adds `teardown retries by scenario: ...` with the first attempt's counts.
The verdict (`settleTeardown`) and the retry step (`retryTeardownIfEligible`) are pure functions in `lib/teardown-retry.mjs` that the runner calls. A teardown failure is only the intended shapes: a stopped session still live at the bound (`daemon still reports N stopped session(s)`) and/or fake engines still alive. A dead daemon (`fetch failed`, any other stop error, or a daemon that exited) is a crash and is never retried, so it can never be counted green by a rerun on a fresh daemon. `tools/teardown-retry-selftest.mjs` pins those functions and `tools/runner-teardown-selftest.mjs` drives the real `runScenarios` (a real shared daemon, planted scenarios, a `reap` seam that injects one stuck engine); it needs the built `packages/daemon/dist`, so it runs in the full-run pre-run slot next to the reap selftest and is not in a filtered run's pre-run list.

- More than 8 teardown retries (`MAX_TEARDOWN_RETRIES`) in one `run.mjs` process fail it, named in the summary. The cap is PER PROCESS: the merge gate is one process and sums its shards; remote chunk jobs each run their own process and get their own cap, as start retries already do. A systematic slow stop therefore cannot hide behind retries.
- Allowed exactly where a start retry is (`retriesAllowed()`): refused when `JUDGE_DAEMON_CMD` is set or under `--mutant-run`. Not done under `--bail`. `--filter`, `--scenario-id` and `--shard` runs retry inside their own process.
- A mutant run that is red ONLY by teardown (no `x` line, every `!` line a slow-stop or stuck-engine one, never a daemon crash such as `teardown: fetch failed`) is classified `inconclusive-teardown` by `mutants/verdict.mjs`: never a kill, never a survivor (`INCONCLUSIVE: teardown` in `run-mutants.mjs`, its own bucket in the independent runner).
- Proofs: `tools/teardown-retry-selftest.mjs` (a planted engine that outlives the first bound and dies within the longer one retries green; one that never exits is red both times; a failed check is never retried; a refused retry runs nothing; thrown, failed-check and no-check scenarios are never teardown failures; nothing is retried under `--bail`; the default allowance refuses a daemon under judgement; the bound), `tools/independent-runner-selftest.mjs` (now in the pre-run list with `mutant-verdict-selftest.mjs`) and the `inconclusive-teardown` cases in `tools/mutant-verdict-selftest.mjs`.
- NOT covered: the retry does not make the stop faster, and it cannot tell a daemon that is slow under load from one that is slow always (the bound of 8 is the only guard). Unproven hypothesis for the slowness: Windows node-pty's hard kill goes through the console-list helper (5 s timeout) and the pty `exit` event that flips `processState` follows it, so a ~10x slower host can exceed 20 s; I read the stop path (`PtyHost.stop`: hard stop = kill + root verify; graceful escalation 2 s / 6 s is not on this path) and found no daemon defect, but did not reproduce the slowness.

### Session-start retry (`RETRIED-START`)

node-pty on Windows kills a hard-stopped session late, through a helper (`conpty_console_list_agent`) that lists the console's processes first, so the kill can land on a pid the
OS has since given to a new fake engine. A session start whose engine dies that way would fail a scenario for a reason that is not the daemon's. `Ctx.startSession` therefore retries
a start ONCE (`lib/start-retries.mjs`), and only on evidence that the engine was killed from outside: the daemon logged its pty exit as not intended and the fake engine's own log holds
no `engine-exit`/`engine-fatal` for it (a death before any boot record is retryable only if no engine ended on its own since the start was posted). Each retry prints
`RETRIED-START <scenario> <session> <pid> (...)` and is counted in the summary (`N start retries`, summed over the shards).

- A run can be GREEN with up to 3 retries (`MAX_START_RETRIES`): the race is real and rare, and a retry that succeeds proves the daemon behaved. More than 3 fails the run (the parent sums the shards), and a second death of the same start fails it at once.
- The retry is REFUSED (the start fails on the first death) when `JUDGE_DAEMON_CMD` is set or under `--mutant-run`: it covers the TS reference's known race only, so a daemon under judgement is never excused for killing a reused pid and a mutant cannot survive by retry.
- Before a start, `settleKills` waits (bounded) for any running kill helper, skipping the query when no daemon logged a pty exit/reap for 8 s. An unreadable process table is logged once and given up on after 2 s.
- A red scenario keeps its daemon output and fake-engine events (credentials removed, home scrubbed) in `<tmp>/judge-failures`, or in `JUDGE_KEEP_FAILURES_DIR` when set, because the temp home is deleted at teardown. The directory keeps the newest 50 dumps and at most 200 MB, oldest deleted first; only files named `<scenario>-<epoch ms>.log` are ever pruned.

### Raising a merge quarantine (`shimOwn`, `scenarios/merge-quarantine.mjs`)

A merge quarantine is raised when a canonical git call is killed on timeout and the kill cannot be confirmed (a hook child that escaped the
tree kill). The judge raises it through the daemon's real seam, which is which `git` the daemon finds on its PATH: a `shimOwn(...)` scenario runs on
its own daemon whose PATH starts with a directory holding a `git` stand-in (`lib/git-shim.mjs`; a shell script on POSIX, a `git.exe` the judge
compiles from `fixtures/git-shim.cs` with the in-box .NET Framework `csc.exe` on win32; a host without it skips these scenarios and the run
reports PARTIAL). The stand-in passes every call to the real git until the scenario arms a rule (`ctx.daemon.gitShim.arm({ sub, has, mode, once, holdMs, leakLock })`):
the next call whose subcommand is `sub` and whose args include each entry of `has` then hangs. `mode: "hold"` hands the call's stdout and stderr to a
detached process and exits, so the daemon's kill of the git child cannot reach it and the call never closes (unconfirmed: a quarantine);
`mode: "sleep"` hangs the call itself, so the kill is confirmed (a transient failure, never a quarantine); `leakLock` leaves a lock file behind as a killed git does.
Safety: the stand-in exists only on that one daemon's PATH, every hang ends by itself after `holdMs` (default 120 s), a detached process records its pid and
expiry and the judge ends it at teardown by that recorded pid only (never by name or port) and only before the expiry, and a quarantine-raising scenario owns its
daemon, so a latch never reaches the shared one. A daemon restart in the same scenario keeps the held process alive on purpose (a latch restored at boot has no
listener for the kill to be confirmed to). On win32 the daemon reaches git through its direct taskkill path unless `win-job-launcher.exe` is built, which it is not in this
tree; the scenarios never build it, so that path is the one they exercise. Each raise takes about 35 s (the daemon waits its 15 s git timeout, then another 15 s before giving up).

### Goldens

`ctx.golden(label, value)` normalises `value` and compares it byte-for-byte to
`goldens/<scenario>.<label>.json`. Regenerate against the **reference** daemon only:

```sh
node judge/run.mjs --update-goldens
```

then review the diff. Never regenerate goldens against the daemon you are judging: `--update-goldens` exits 2 in CI-like mode
(`CI`, `GITHUB_ACTIONS`, `TF_BUILD`, `BUILDKITE`, `JENKINS_URL` or `GITLAB_CI` set) and whenever `JUDGE_DAEMON_CMD` is set, so a regenerated golden is always a
deliberate, reviewed commit against the reference daemon. A string value is stored as `.txt` (commit messages, prompts), anything else as JSON in the reference's own key order (architecture §5.3: key order is contract; a port that emits alphabetical keys fails every golden).
JavaScript puts integer-like keys first whatever their insertion order, so a key such as `"1"` cannot be order-checked.
A mismatch prints the file name and a line diff (`-` golden, `+` actual, cut around the first differing character on long lines).

### Contract goldens (`scenarios/contract-*.mjs`)

They pin the wording and the whole shape, not key sets: every router's full `tools/list` per role surface (`contract-tools-list-*`, name,
description, `inputSchema`; the `loom-tasks` list is recorded once on the plain session and every other role must serve it identically), one full response
per tool family (`contract-responses-*`) and the main REST reads (`contract-rest-*`), the full `%B` of a solo-landed and of every batch-landed commit
(`contract-*-landing-*`), the prompts the engine's stdin received (worker kickoff, manager startup, manager continuation, platform handoff:
`contract-*-text`) and the loopback `/internal/*` answers (`contract-internal-routes`). The text is the reference copy's (`reference.json`); a reference
sync re-pins it deliberately (re-run `--update-goldens` on the reference, review the diff, cite the primary commit). Every golden is compared whole, line breaks included, on Windows and on Linux. The fake engine reads its stdin raw on
win32, so the prompts it receives keep their line breaks and the daemon raises no prompt-mismatch notice there (measured on the five `contract-*-text` scenarios and the
two `contract-responses-orchestration` scenarios against goldens recorded on WSL Ubuntu: all green with no normalisation).

Normaliser rules (`lib/normalize.mjs`), what each rewrites and why. Always: ISO timestamps of exactly the form `YYYY-MM-DDTHH:MM:SS.mmmZ` (what `toISOString` writes; any other form stays visible) -> `<ts>` (clock), lowercase UUIDs -> `<id:n>` by first appearance
(random ids; two distinct ids stay distinct; an uppercase id stays visible), 40-hex shas -> `<sha>` (commit hashes), `127.0.0.1:<digits>` -> `127.0.0.1:<port>` (free port), the harness's
own temp paths -> `<home>`/`<repo>` (host paths), `loom/<12 hex>` -> `loom/<branch>` and the 12-hex directory after `worktrees/<id>/` -> `<branch>` (the
random worktree/branch id). A 64-hex `Loom-Worker-PathSet` digest is deliberately NOT rewritten: it is a pure function of the changed paths. Optional:
`volatileKeys` (default on, off for contract goldens) turns strings and numbers under `version|token|mcpToken|hookToken|secret|pid` into `<volatile>`;
`epochs` (default on, off for tool schemas and texts) turns numbers between 1.4e12 and 4e12 into `<epoch>`; `keepBackslashes` (on for tool schemas) skips
folding `\` into `/` (path separators, Windows vs POSIX), which would otherwise rewrite an escape in a description. Tool lists are additionally checked to
be untouched by the normaliser (`isDeepStrictEqual` before/after), so they are compared as served. Call-site drops (`lib/contract.mjs`, named at each
call): `nowLocal`/`wakeAtLocal`/`nextFireAtLocal` on every pinned call (host timezone and locale renderings of the ISO value pinned beside them), timing
keys on the calls that name them, the win32-only drops named above, the auditor's `skipped`/`skippedCount` (they list binaries of the tree the judge runs in), and git author fields. List tools
that answer one JSON object per line are parsed into an array first so numbers inside are normalised. Known limits of the normaliser, not closed: `<epoch>` (on for
the responses) matches any number between 1.4e12 and 4e12 whatever its key; backslash runs fold into `/` in any string of a non-tool golden; `<id:n>` restarts in
every golden, so an id shared between two goldens (a gate op id on `run_gate` and on the merge confirm) is not pinned as the same id; goldens pin the hermetic
daemon (`LOOM_*` scrubbed), so tools that exist only under a supervised or dev daemon, linked-project peer tools and an agent startup prompt, memory or reference-repo
block in the kickoff are not pinned.

## State-machine sequences and MCP conformance

**Sequences** (`scenarios/seq-*.mjs`, generator in `lib/sequence.mjs`): seeded random command sequences over the board (`seq-board-state-machine`), the session lifecycle (`seq-session-lifecycle`) and the gate queue (`seq-gate-queue`). A pure model predicts every accepted and refused command; after each command the scenario reads the daemon back and asserts invariants (board: model match, version moves by exactly one only on a title or body change, blockers resolve exactly in the done lane, no dependency cycle stored, refused writes change nothing; sessions: at most one live worker per task, the worker cap including the daemon's at-cap refusal, `worker_list` and `/api/sessions` against the model, engine processes alive exactly when the model says live; gates: running ops never exceed the cap, arrival order, a queued op is cancelled strictly, op outcomes match the command, the `gate_cancel` answer and the branch colour, a merge reuses its worker's own green self-check without a second gate, merges land exactly when green, the queue drains). One check is emitted per seed and invariant (`held n/n steps`); a violation prints the first failing step, the last commands and the replay line.
Which commands may run depends on the model alone (board and sessions), and the gate scenario is a fixed round plan that drains and waits out `run_gate`'s 5 s retain window (finding F6) between rounds, so a seed draws the same command list on every run (the ten traced Windows runs in `runs/seq-gate-loop.txt` carry one command-list hash). The driver is coverage-guided: it runs the base number of commands and keeps going, up to a cap (board 40/80, sessions 16/48), until every declared command kind has run, drawing a not-yet-run kind 30 times as often while the model allows it, and **a seed fails unless every declared command kind ran at least once** (`finish()` lists the missing ones). Seeds therefore are not tuned: `node judge/tools/seq-sessions-sim.mjs` runs the session sequence's real driver, model and invariants against an in-memory daemon over seeds 20261100-20262099, and all 1000 run every kind (the same sequence at 16 commands and boost 8 covered 380 of 1000). The seeds are constants at the top of each file and appear in the scenario title and every check label. Replay: `JUDGE_SEQ_SEEDS=<seed> node judge/run.mjs --filter <scenario id> --jobs 1` (a comma list runs several; `JUDGE_SEQ_TRACE=1` prints each seed's command list). Board seeds 101-104 are simply the first four of 101-112; another 30 seeds (201-230) were run to harden the model and showed no invariant violation. The model is derived from observed TS behaviour (a deferral onto a card also adds a live blocker, and `blockedBy:[]` does not clear it; a repeat `run_gate` inside the retain window replays the earlier op; a merge of a branch whose head already passed its own `run_gate` skips the second gate). `seq-finding-resume-ignores-the-task-holder` pins the 409 refusal of a resume onto a task another worker holds, a state the sequences deliberately avoid (see `conformance/FINDINGS.md` F1, fixed upstream). The kill evidence for mutants m500-m506 is `runs/seq-mutants.txt`.

Run records: `runs/windows-seq-chunk-*of16.txt` and `runs/linux-seq-chunk-*` are the full judge in 16 chunks (the WSL record has `13of32` and `29of32` instead of `13of16`: that chunk was killed for memory, exit 137, and re-run split in two). After the review rounds the chunks holding the sequence and protocol scenarios (0, 3, 4, 13, 14, 15 of 16) were re-run as `runs/windows-seq2-chunk-*` / `runs/linux-seq2-chunk-*` (first round) and `runs/windows-seq3-chunk-*` / `runs/linux-seq3-chunk-*` (final code). `runs/seq-gate-loop.txt` is ten consecutive Windows runs of `seq-gate-queue` on the final code (all green, one command-list hash), `runs/seq-mutants.txt` the kill evidence for mutants m500-m508 and `runs/seq-sessions-sim.txt` the simulator result. On WSL (git 2.34) `seq-gate-queue` reports two SKIPPED checks: the daemon's verification of a union-merged branch needs `git --attr-source` (git 2.40 or newer), see finding F7.

**Conformance** (`scenarios/mcp-conformance.mjs`, `lib/conformance.mjs`): the official suite `@modelcontextprotocol/conformance`, pinned to an exact version in the root `package.json` (installed by `pnpm install --frozen-lockfile`, registry only, never fetched at test time), is run in server mode against each router mount through a loopback proxy that adds the bearer token. The per-check results are goldens (`goldens/mcp-conformance-suite.*.json`); `mcp-protocol-edges` pins the protocol edge behaviour the suite does not reach. A host without the package skips the conformance scenario (reported as PARTIAL). Results and deviations: `conformance/FINDINGS.md`.

## Mutation validation

`node judge/mutants/run-mutants.mjs` copies the built `packages/daemon/dist` to a sibling directory
(`.judge-mutant-<id>`), applies one exact-string replacement from `mutants/mutants.mjs`, runs the judge against
the copy and requires **red**. An identity "mutant" (`m00-control-identity`) must stay **green**, proving the
copy mechanism is not itself the cause of a red. A `find` must match its target file exactly once: a pattern that no longer occurs, or occurs more than once (the replacement would hit only the first, possibly unrelated, site), makes the run exit 2 naming the mutant and the count before anything is copied, and `--check-finds` checks every selected mutant that way without running a judge. `mutants/SECOND-COPIES.md` records, per mutant, the other sites its find used to match and whether they deserve their own mutant.
The real `dist/` and the source tree are never modified. A mutant with a `filter` runs only the scenario(s) named there
(it is killed by the intended scenario or it survives); the contract mutants (`mutants/contract-mutants.mjs`) count as killed only when a golden comparison (`x golden ...`)
is the first failing check, and any other red is reported as `KILLED, BUT NOT BY A GOLDEN` and fails the run; `--log-dir <dir>` keeps each mutant's whole judge output; `--help` prints the usage, and an unknown flag or a flag without its value prints it on stderr and exits 2 without running anything. A mutant with `platforms: [...]` (and a `platformReason`) is one only killable on those host platforms (m765 and m1062 and m1191 on win32, m766 on POSIX): on any other host it is reported `SKIPPED (platform)`, never killed or survived, and the summary ends `K skipped (platform), R skipped (requirement)`. A mutant with `requires: { git: ">=X.Y" }` is one whose only killing checks `c.skip` on an older git (m188, m242, m245, m252, m316, m317, m1372, m3040 need 2.38; m1232 needs 2.41, for `--attr-source`): on such a host it is reported `SKIPPED (requirement)`, never survived (`JUDGE_HOST_GIT=2.34` simulates an old host; it is a test seam, so run-mutants exits 2 rather than run a real mutant while it is set, and exits 2 on an unreadable host git or a malformed `requires` instead of skipping). The requirement is declared, not derived from the run's skips, because a run's skipped checks do not say whether a skipped check was the one that would have killed the mutant: m49, m1234, m1370 and m1371 each have a killing check that runs before the skip and are not marked. Exit codes: 0 every mutant that ran was OK, 1 one was BAD, 2 bad arguments or setup, 3 nothing ran (empty selection, or every selected mutant skipped). The older mutants run the whole suite with `--bail`. A mutant marked `noop: true` is a rewrite that must stay green (m336 rebuilds a response from spreads in the same key order, where m335 swaps two keys and must be killed by a golden). The report line
prints the first failing check, so a kill by a real assertion can be told from a kill by a boot failure.

## Traceability matrix

`TRACEABILITY.md` is generated, never hand-edited: `node judge/traceability/extract-inventory.mjs <frozen packages/daemon/src>`
refreshes `routes.tsv`/`tools.tsv` (only against the synced reference tree, after a sync), `node judge/run.mjs --coverage judge/traceability/coverage.json`
records what the scenarios actually sent, and `node judge/traceability/build-matrix.mjs` rebuilds the file
(`--check` fails when the committed copy is stale). Rows no scenario exercises get their verdict from `traceability/status.tsv`;
the A.6 invariants live in `traceability/invariants.tsv`.

`traceability/b1-tests.tsv` is generated by `node judge/traceability/map-b1.mjs` (`--check` writes nothing and exits 1 unless
regeneration reproduces the committed file). Both inputs are in the repo: `traceability/classification-v2.csv`, the classification of the
corpus note (vault `Design/Rust Rewrite — Test Corpus Classification (v0.32.0)`, which stays the human source; the CSV is the generator's
pinned copy), and the frozen `packages/daemon/test` tree, which is `git archive` of the repo's `v0.32.0` tag (a clone without tags fails
loudly: `git fetch --tags`). Optional arguments `<csv> <test dir>` override both. A row's verdict comes from, in order: the latest
`b1-<family>-round<N>.tsv` naming it, then `b1-review.tsv`, then the mechanical guess. The round files carry the row as it lands in
`b1-tests.tsv` in their trailing `row_status`, `row_scenarios` and `row_note` columns (the matrix prints the long `note` column; the
row keeps a condensed one). Edit a round row there, never in `b1-tests.tsv`. Round numbers are per family: a later round of the SAME family
overrides an earlier one (`--check` lists each superseded row, old to new status, as information); a test whose latest rows in two
different families disagree is an error; a `b1-review.tsv` row for a test a round owns is an error (delete it; the 183 that existed were deleted, git history keeps their pre-round verdicts); `b1-round4.tsv` has no row
columns and is only checked for naming real B1 tests.
`build-matrix.mjs --check` runs the full `map-b1.mjs --check` (about 2 s) and fails when any committed row is not what regeneration produces,
and when a round row is not exactly what `b1-tests.tsv` holds (`tools/b1-rounds-selftest.mjs` covers the round-file rules and runs before every judge run).

### Row-notes check (`tools/check-row-notes.mjs`)

Every `pinned` and `pinned in part` row of a `traceability/b1-<family>-round<N>.tsv` must account for every assertion of its TS
test (the reference copy under `packages/daemon/test`). The extractor takes each call of a local assertion helper (a function
whose body counts a failure, such as `check`, and wrappers that forward their label, such as `rejects`; `assert(...)` when
`node:assert` is imported) plus bare `failures++` sites, and reports each by its line and leading label. The note accounts for
them as TS line numbers of that file, in one or two clauses separated by `;`:

```
Asserted: L101, L105-L107, L113; Not asserted: L116 (a held card in the workReady lane), L122.
```

A site counts as accounted when its line falls in either list; free prose is ignored, so the prose can say why. A fully
`pinned` row may not list anything as not asserted. Only a clause that starts with `Asserted:` or `Not asserted:` (after an
optional `TS lines:`) counts; every listed line and every range endpoint must itself be an extracted site, and a range covers
only the sites inside it, so `L1-L99999` is an error, as is unparseable range text and a site on both lists. A line a scenario
asserts only in part goes under `Not asserted:` with the reason in parentheses. A TS file that yields no sites fails its row.
Each round file's line numbers are anchored to a reference sha in `traceability/row-notes-anchor.json`; a row file anchored to
another sha (or to none) is STALE and fails when strict. The check never changes a verdict: it only fails
`build-matrix.mjs --check` for rounds at or above the family's strict-from (`STRICT_FROM`: mcp 2, db 2; any other or new
family 1), and reports earlier rounds (mcp and db round 1) as information only. `--strict-from <N>` overrides it for every file.

```sh
node judge/tools/check-row-notes.mjs --list                 # every row's unaccounted sites with labels, all rounds
node judge/tools/check-row-notes.mjs --list --file b1-mcp-round1.tsv
node judge/tools/check-row-notes.mjs --strict-from 1        # treat every round as strict (exits 1 while any row is incomplete)
node judge/tools/check-row-notes.mjs --anchor b1-mcp-round2.tsv   # record the current reference sha after re-checking its lines
node judge/tools/check-row-notes-selftest.mjs               # extractor cases and negative controls on real rows
node judge/tools/git-env-selftest.mjs                       # the hostile-git-env scrub (lib/git-env.mjs) of the daemon child and the judge's own git helpers; runs before every judge run
node judge/tools/git-shim-release-selftest.mjs             # the git stand-in's "release" mode (a matching git call held until a release file appears, then run unchanged); runs before every judge run, skips where the stand-in cannot be built
node judge/tools/scrub-selftest.mjs                         # the home-path scrub that run-chunk.mjs and run-mutants.mjs apply to everything they print
node judge/tools/gated-run.mjs <log> -- <cmd> [args...]     # RAM-gated, scrubbed (UTF-16 wsl.exe output included) launcher: run judge legs through it, never redirect raw output into a committed log; `gated-run-selftest.mjs` is its selftest
node judge/tools/scrub-log.mjs <log>...                      # scrubs a log a raw redirect already wrote
node judge/tools/run-mutants-cli-selftest.mjs               # run-mutants.mjs's flag refusal, --help, platform skip and exit 3; never starts a real mutant
node judge/tools/mutant-scripts-cli-selftest.mjs            # --help / unknown-flag handling of confirm-kills, run-independent, slice-fixture, slice-tool-defs; runs a scratch copy, never a real run
node judge/tools/teardown-retry-selftest.mjs                # the teardown retry: planted slow-exit and leaking engines, a failed check never retried, the retry bound; runs before every judge run
node judge/tools/start-retries-selftest.mjs                 # the start-retry evidence rule and its refusals, settleKills, the shard retry bound and summary parse, dump pruning; runs before every judge run
node judge/tools/start-retry-live-selftest.mjs              # boots a daemon and kills a session's first engine from outside: one loud retry, a second kill fails; full runs only
node judge/tools/daemon-port-selftest.mjs                   # the daemon start's occupied-port retry; full runs only
```

`node judge/run.mjs` runs the selftest and then this check (strict rules) before any daemon boots, and exits 1 without running a
scenario if either fails; shard children and `--list` skip it. `--skip-notes-check` skips both for a `--filter`ed dev run only
and is refused on an unfiltered run. Mutant runners pass `--mutant-run` instead (refused unless `JUDGE_DAEMON_CMD` names a `.judge-mutant-` copy), which skips the
check, so a stale row note can never exit 1 before any scenario and read as a kill. `run-mutants.mjs` also counts a kill only when
the output holds the exact scenario `FAIL` line, the `N/M scenarios green` summary and an assertion (`x`) line under it; a red with
only a `!` line (boot crash, exception) is reported as `NOT KILLED (crash/error only)`, and one whose `!` lines are all teardown failures as `INCONCLUSIVE: teardown`. A runner that spawns `run.mjs --shard` already skips it. The verdict rule is `mutants/verdict.mjs`; `node judge/tools/mutant-verdict-selftest.mjs` pins it on real captured outputs (`fixtures/mutant-verdict/`); `run-mutants.mjs` runs it at startup and stops if it fails.

Limits: it counts call sites, not branches (an assertion in a loop is one site), reads labels only when the first argument is a
literal, and does not check that a claimed line is really asserted by the scenario; a reviewer still does.

## Not covered yet / known limits

- **MCP conformance:** run for four routers only (loom-tasks, loom-orchestration, loom-platform, loom-setup); the audit, user-audit, run and companion mounts need session kinds with no fixture yet. Most of the suite's scenarios expect its own fixture server and fail on Loom by absence; see `conformance/FINDINGS.md`.
- Merge quarantine is driven for the raises a hung canonical git call can produce (solo squash, batch fast-forward, a human git commit) and for the clear routes, the
  restart, the auto-clear, the transient and leaked-lock paths and the present-lock refusals (`merge-quarantine-*`); the latches the daemon builds from several
  raises, from legacy or corrupt latch files at boot and from failed unlinks are not driven (most of the `merge-quarantine-*` tests in `b1-tests.tsv` stay `not yet`).
- The merge gate (`GateSemaphore`, `gateCommand`, merge intervals, the ungated-landing check and the gate cap) and `merge_batch` are
  driven (`merge-gate-*`, `gate-concurrency-*`, `orch-merge-batch`); the `merge_batch` landing is skipped on a host whose git lacks
  `merge-tree --write-tree` (git before 2.38) and the run reports that as SKIPPED, never as a pass. The codex harness, the companion's
  Telegram channel and voice, webhooks, the runs API, remote-bind and the non-loopback trust tier, and the web UI are not driven
  yet. The companion's fleet levers are, through the in-app chat socket as the owner (`lib/companion.mjs`). `TRACEABILITY.md` lists
  every route and tool with its verdict, and the remaining gap to gate G2 in numbers.
- **TS oddity, not pinned: the queued `[loom:worker-idle]` copies never reach an IDLE manager.** The stranded, parked-ack and taskless copies are enqueued from the
  worker's busy-to-idle edge, inside `PtyHost`'s turn-finalize window, where the host-wide `finalizingTurn` flag is set. For a manager that is idle (ready, not busy,
  empty queue) `enqueueStdin` takes the idle-submit path, sees the flag and throws `M2 invariant violated` (`pty/host.ts`, the two throws named in that message);
  `notifyManagerOfIdleWorker`'s call site catches and drops it (`catch { /* manager not live */ }`), so the nudge is lost with no log line. A manager that is busy at the
  edge gets it queued and delivered. The wake-parked, background-parked and merge-parked copies are not affected: they go out as fyi notices, held on the manager
  (`heldFyi`) instead of enqueued, and ride its next real turn, so the judge asserts those against an idle manager. The same shape holds at reference 7166e73f and
  on primary main at 4ed90ffe (found by card c323e6d1, filed for primary). The judge deliberately does not pin the drop, since a Rust daemon must not reproduce it:
  the scenarios for the queued copies (`scenarios/b1-idle-r1-nudges.mjs`) hold the manager busy with `FAKE:SLEEP` across the worker's idle edge, check it is still busy
  once the edge has passed and read the nudge by its text, so each row asserts those copies for a BUSY manager only. Once the primary fix reaches this repo's TS reference
  through a deliberate sync, delivery of those copies to an idle manager can be pinned too. A turn can carry several notices (a coalesced run joined by a rule, a held fyi bundle), so those scenarios count the `[loom:worker-idle] worker <id>` tags (never
  lines or turns) and run every positive and negative check on the notice's own segment, from its tag to the next `[loom:` tag. Round 2 (`scenarios/b1-idle-r2-parks.mjs`,
  `scenarios/b1-idle-r2-timers.mjs`) shares those helpers through `lib/idle.mjs` and reads the timed paths through their seams in own daemons (`LOOM_IDLE_WATCH_INTERVAL_MS`,
  `LOOM_IDLE_NUDGE_MINUTES`, `LOOM_WAKE_INTERVAL_MS`, `LOOM_CRASH_RECOVERY_WATCH_INTERVAL_MS`, the project's `idleWorkerMinutes`); the two-minute worker reminder has no seam
  and is waited for as an event. A gate or merge gate that must stay in flight uses a command that runs until a release file exists. **Rust port note (watcher marker):** the round 4 watcher scenarios (`scenarios/b1-idle-r4-watcher.mjs`) read a watcher-quiet
  after a second project's parked copy, the marker. That is sound only because one TS watcher pass is atomic against queue reads (`tickIdleWorkers` has no await and `listLiveWorkers` is a synchronous `.all()`), so a visible marker means the pass that sent it has already walked every worker. If the Rust
  watcher awaits per worker, switch to an order-free marker, e.g. wait for a SECOND pass's marker, before trusting those quiet reads. Round 5 (`scenarios/b1-idle-r5-purge.mjs`) pins the queued `[loom:worker-report]` copy a busy manager holds: dropped by reading that exact report, carried and dropped after a recycle, dropped for every report of a worker once it lands, not by a merge review.
- Scenarios that need a platform or setup session run on their own daemon (`own(...)`): the Platform Lead is a
  singleton per install. Fleet-global controls (`/api/orchestration/pause|kill`) also run on their own daemon. A
  scenario can add environment to its own daemon with `env` (`S(id, title, covers, run, { own: true, env: { LOOM_DEV: "1" } })`):
  `audit_file_finding` files onto the dev-only Platform home, which exists only under `LOOM_DEV=1`.
- The fake engine reads its stdin raw on every platform whenever it is a terminal (`fixtures/fake-claude.mjs`; the judge always spawns it on a pty). A cooked read drops a pasted line feed on Windows and cuts a line at 4095 characters on Linux, so a long turn would reach the engine shortened and the daemon would file a `[loom:prompt-mismatch]` notice that is the fake's doing; `tools/fake-claude-stdin-selftest.mjs` pins a 9000-character line arriving whole. The drain helper (`lib/drain.mjs`) and the merge-warning scenarios therefore assert on every platform that no such notice arrives. Raw mode on POSIX also turns tty echo off (the old Linux fake echoed typed bytes back, which changed the daemon's give-up branch) and stops Ctrl-C signalling the whole process group (so `session-stop-escalates-and-reaps-descendants` depends on the daemon's own kill path alone); both bring Linux in line with Windows. What the change did to the turns the engine reads: `runs/a465dfae/README.md`.
- Everything is written POSIX-portable (no shell, no drive letters; the Windows `.cmd` shim is only used when
  `process.platform === "win32"`); see the WSL section for the Linux runs.
- The older goldens were recorded on Windows; the contract goldens on Windows too, except the prompt and fleet ones, which were recorded on Linux (see Contract goldens). A Rust daemon must match them after normalisation.
