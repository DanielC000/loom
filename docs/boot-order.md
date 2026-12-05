# Boot order

The Rust `loom` bin starts in the order of the TS `main()` (`packages/daemon/src/index.ts:88`). `crates/loom/src/boot.rs` holds the sequence as `BOOT_ORDER`; `crates/loom/tests/boot_order.rs` runs the ported steps against a real store and checks them against it. The variables the boot reads are in `crates/loom/tests/env-vars.tsv`. Card 54c1676e.

## The sequence

| # | `Step` | TS (`index.ts` line) | Rust |
|---|---|---|---|
| 1 | `ReadEnv` | module-load reads in `paths.ts` and at each use | ported: `Env::read`, once, first |
| 2 | `CaptureBootContext` | 93-108: boot time, supervisor iteration, prior crash log | later, P8-11 (read the prior crash log before step 3 rotates it, decision 2f146782; `Env.prior_crashlog` carries `LOOM_PRIOR_CRASHLOG`) |
| 3 | `InstallCrashHandlers` | 113-122: EPIPE-tolerant stdio, crash log, hard-shutdown watchdog record | later, P8-11 |
| 4 | `InstallShutdownHandlers` | 126-138: boot-safe graceful-shutdown stub, signal handlers | later, P8-2 (`/internal/shutdown`); decision f1366911: install the handlers once, before the first await, and let the stub touch nothing later steps create |
| 5 | `EnsureDirs` | 139: `ensureDirs` and `ensureLoomHomeGitignore` (`paths.ts:866`) | ported, with the home `.gitignore` (`secret.key`, `*.key`, `*.pem`): written before the key file can exist, appended to and never rewritten, a read error counts as empty and bytes that are not UTF-8 are judged on a lossy decode, as in TS |
| 6 | `SeedGlobalSkills` | 140 | later, P8-2 (`loom-skills`) |
| 7 | `PreMigrationBackup` | 149-150: `takeBackup` before the migrating open | later, P8-2 (`db-backup`) |
| 8 | `OpenStore` | 154: `new Db()` opens and migrates | ported: `Store::boot` takes the home lock, opens, migrates |
| 9 | `SeedAgentsAndProfiles` | 157-373: call recorder, trust pin, profiles, setup, auditor, companion and platform homes | later, P8-2 |
| 10 | `ResolveConfig` | 423-431: platform override from the DB, then `resolveConfig` | ported with the env layer only; the stored platform override needs a `loom-store` getter, so it joins when the store has one |
| 11 | `ReconcileSessions` | 474-482: boot reconcile, dead-session sweep, transcript watchers | later, P8-5 |
| 12 | `CreatePtyHost` | 486 | later, P8-4 |
| 13 | `CreateSessionService` | 832-862 | later, P8-5 |
| 14 | `ReadRestartIntent` | 870-875: restart intent and shutdown marker | later, P8-11 |
| 15 | `ConstructServices` | 937-1214: wakes, companion, the MCP routers, usage poller, update check | later, P8-3 onward |
| 16 | `BindListener` | 1302: `startGatewayListeners` (loopback listen) | ported |
| 17 | `StartRemoteListener` | 1302: `startGatewayListeners` opens the remote and proxy listeners (`remote-listener.ts:248`) | ported, inside `Serve` (see below) |
| 18 | `WriteLoopbackSecret` | 1226: `getOrCreateLoopbackSecret` | ported, after the bind (see below) |
| 19 | `StartWatchers` | 1415-1774: merge-danger latches, companion start, scheduler and every watcher | later, P8-5 onward |
| 20 | `Serve` | the listener starts accepting once step 16 returns | ported: the accept loop runs last |

## Deviations from the TS order

- **The loopback key is written after the bind.** TS writes it before it listens (1226 before 1302). The judge treats the key file as the readiness signal, so the Rust boot writes it only once the port is bound, and a boot that fails earlier (a held home, a busy port) writes none. `boot_order.rs` pins this.
- **Step 17 runs inside `Serve`, before the loopback listener accepts.** It needs the gateway state (the router, the token store), which is built after the bind, so it cannot be a step of `prepare`; `Port::InServe` marks it and `boot_order.rs` does not expect it in the trace. `serve_with_remote` binds the remote and proxy listeners, builds the wall with the REAL bound port, then starts accepting. The loopback bind stays fatal (it fails in `prepare`); a remote or proxy refusal or bind failure only logs a warning and the daemon stays loopback-only.
- **The accept loop runs last.** TS listens at 1302 and starts its watchers afterwards (1563 on); Rust binds early and starts accepting when the watchers are running. A client that connects in between is queued by the OS, not refused, and is answered once serving starts. So **no boot step before `Serve` may wait on an inbound call** (a hook, a health probe, a client reply): in TS the listener already answers, here it would deadlock.
- **`ReadEnv` is a step of its own.** The TS reads its environment lazily, at module load and at each use.
- **An empty `HOME` or `USERPROFILE` is treated as unset.** Node's `os.homedir()` returns the empty string and `join("", ".loom")` is a relative `.loom`. Rust falls back to the OS's own answer (`std::env::home_dir`), which is what Node does when the variable is absent. When both `LOOM_HOME` and every home source are missing, the boot refuses.
- **Windows environment names are case-insensitive**, as Node's `process.env` is there (`loom_home` sets `LOOM_HOME`). If a raw `CreateProcessW` caller passes two names that differ only in case, the one later in the block wins; this is not verified against Node, and a normal shell cannot produce it. A `LOOM_*` value that is not valid Unicode is a boot error, never a fallback to the default.

## Infinity

`Number("Infinity")` is `Infinity` in JavaScript, and `Number(x) || d` keeps it. The shared parser (`loom_contract::number::parse_js_number`) accepts it, and each read keeps its TS result:

- kept as TS: every `Number(x) || d` knob that is a count or a byte size stays `Infinity`; `LOOM_PORT`, `LOOM_SUPERVISOR_ITERATION` (not an integer), `LOOM_TRUST_LOCK_MS`, `LOOM_GATE_TIMING_READ_CAP_BYTES`, `LOOM_PROMPT_MISMATCH_RESOLVE_WINDOW_MS`, `LOOM_TRANSIENT_FS_RETRY_LIMIT`, `LOOM_ROOT_CREATION_CAPTURE_RETRY_ATTEMPTS` and `LOOM_ROOT_REAP_ENUMERATION_CONCURRENCY` fall back to their defaults for `Infinity`, as TS does; `LOOM_UPGRADE_BUSY_WAIT_MS=Infinity` is `min(Infinity, 60000) = 60000` (`service.ts:2380`).
- **named deviation: an infinite timer-delay `*_MS` value is read as `MAX_TIMER_MS` (2147483647).** TS hands it to a Node timer, which clamps it to 1 ms. That is never what an operator who wrote `Infinity` meant, and a Rust `Duration` from an infinite float panics. The sites are every `*_MS` knob in `knobs.rs` except the ten below, `LOOM_BACKUP_INTERVAL_MS`, `LOOM_MEMORY_DEDUP_WATCH_INTERVAL_MS`, `LOOM_VAULT_PUSH_CHECK_INTERVAL_MS`, `LOOM_CODEX_BOOT_READY_TIMEOUT_MS` and `LOOM_RECYCLE_SUCCESSOR_SETTLE_TIMEOUT_MS` (whose derived default, codex boot timeout plus 10000, is clamped the same way).
- kept as TS even though the name ends in `_MS` (`KEEPS_INFINITY` in `env.rs`): `LOOM_ROOT_CREATION_MATCH_TOLERANCE_MS`, `LOOM_POSIX_CREATION_TIME_MATCH_TOLERANCE_MS`, `LOOM_ROOT_CREATION_CAPTURE_SLACK_MS`, `LOOM_POSIX_ROOT_CREATION_CAPTURE_SLACK_MS`, `LOOM_ROOT_REAP_CREATION_TIME_SLACK_MS`, `LOOM_RAW_OWNER_SUBMIT_TTL_MS`, `LOOM_FIRST_TURN_STALE_MS`, `LOOM_GIVE_UP_RECOVERY_ALARM_WINDOW_MS`, `LOOM_GIVE_UP_HOLD_SCALE_BYTES_PER_MS` and `LOOM_KICKOFF_CONFIRM_WINDOW_SCALE_BYTES_PER_MS`. TS uses them as a tolerance, slack, age, window or rate, so `Infinity` means unbounded (and a rate of `ceil(excess / Infinity) = 0`); the consumer must compute that, not build a `Duration` from it. The first eight are classed by their use in the TS, not each audited; a consumer card that finds one is really a timer moves it out of the list.
- `-Infinity` is kept as TS for every variable (a negative value passes `||`); a timer consumer treats it as the shortest delay.
- The config layer (`EnvLayer`) drops a non-finite value, as TS does.

## What a consumer must still do

- `LOOM_WEB_DIST` and `LOOM_REPO_ROOT`: TS applies `path.resolve`; resolve them against the cwd where they are used.
- `LOOM_CODESCAPE_BIN`: `paths.ts` trims it and `integrations/detect.ts` uses it raw; the codescape card picks one.
- `LOOM_ROOT_CREATION_CAPTURE_RETRY_ATTEMPTS`: TS logs once when it clamped the value; the logger needs the raw text, which `Env` does not keep.
- `Env.inherited` is the full inherited environment, so a spawn builds a child environment from it and never reads the process environment.

## Not ported, and not stubbed

Dropped features are recorded here and have no step (rulebook row 31):

- the poll ticker (`index.ts:1589`, C05 poll jobs);
- `declareDaemonProcess` (153): a TS in-process flag that guards TS-only test seams.

Event triggers (`1593`, O22) are port-later and join with `StartWatchers`.

## The environment is not written, and is read once

The TS daemon never changes its own environment. A search of `packages/daemon/src` and `packages/shared/src` for a write to `process.env` (`process.env.X =`, `process.env[k] =`, `delete process.env`, `Object.assign(process.env`) finds none. Every `env.X =` or `delete env[k]` there writes a local child-environment object (`pty/host.ts`, `capabilities/registry.ts`, `keys/credentialSessionEnv.ts`, `git/bounded.ts`) that is handed to a spawned child. So reading once at start loses nothing the TS relied on, and `clippy.toml` bans `set_var` and `remove_var` outright, with `var`, `var_os`, `vars`, `vars_os`, `home_dir` and `temp_dir`.

The TS does read some variables **live**, on each call: `isLoomDev()`, `isSupervised()`, `isPackagedInstall()`, `resolveWebDistDir()`, `loomRepoRoot()`, `transientFsRetryLimit()`, `trustLockMs()`, `readCapBytes()` and the `paths.ts` flag helpers. Their stated reason is a test that flips a flag inside one process. A Rust test builds its own `Env` with `Env::from_lookup`, so none of them needs a live read.

## TS decision records reviewed

| Record | Verdict |
|---|---|
| sha:a3f9f08b worktrees dir is a sibling of the home | KEEP: `sibling_of` uses `Path::parent` and `file_name`, never string concatenation; `boot_order.rs` checks the sibling is created |
| 5eace211 project work root is a sibling, overridable only by env | KEEP both: the sibling default, and `LOOM_PROJECT_WORK_ROOT` stays an `Env` value, never a config key. The gate-op env rule belongs to the orchestration card (P8-7) |
| 0ee30648 runtime assert that a test sets `LOOM_HOME` before importing `dist/` | OBSOLETE: nothing in Rust reads the environment at import; a test builds its own `Env` |
| 0a03059e the real prod DB refuses by default | UPDATE: no env-var opt-in ever (kept, nothing can set one); the mechanism (`declareDaemonProcess`) is OBSOLETE, and so is `assertProdDbOpenAllowed` of the dac52d7d record, a different guard that the Rust `Store::boot(home)` replaces by taking its home explicitly. The refusal of the owner's real home from an agent session is card 18ee9e32, not this one |
| f1366911 boot-safe shutdown stub installed once, before any await | KEEP, later (P8-2): see step 4 |
| 572dd777 boot time and supervisor iteration in the crash nudge | KEEP, later (P8-11): `Env.supervisor_iteration` is read now |
| 2f146782 prior-crash-log flag read before the handlers rotate the log | KEEP, later (P8-11): `Env.prior_crashlog` is read now |
