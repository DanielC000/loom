# 62c2bac9: `mcp-tool-defs.mjs` closes its `Db` before the temp-dir cleanup

On Windows the script threw `EBUSY` at its final `fs.rmSync(home)`: the `Db` it opened (better-sqlite3 holds `loom.db` open) was never closed. The three recorded JSON files were written before the throw, so the script exited 1 and left an `lmd-*` dir behind. The `fail()` exit (code 2) had the same leak.

Fix (`judge/tools/mcp-tool-defs.mjs`): one `cleanup()` = `db.close()` then `fs.rmSync(home)`, called on the normal end and from `fail()`.

Handles the script can hold, read from the script and the daemon source it drives:
- `Db` (`new Db()`, one SQLite file handle on `<home>/loom.db`): the only one that was leaked; now closed.
- The three MCP `Client`s (one per `listTools` call): closed in `listTools` (`client.close()`), which also closes the linked in-memory server side.
- `OrchestrationMcpRouter` and `SetupMcpRouter`: `grep` of `db.ts`, `mcp/orchestration.ts`, `mcp/setup.ts` for `createWriteStream|openSync|setInterval|watch(` finds nothing, so they hold no file, timer or watcher. Not verified beyond that grep.

Logs (all through `judge/tools/gated-run.mjs`, RAM gate on the first line of each):
- `red-before.txt`: unfixed script, `node judge/tools/mcp-tool-defs.mjs`. Shows `EBUSY ... unlink '...\lmd-dBLgOi\loom.db'`, `script exit=1`, and `lmd-dBLgOi` listed as left behind. The recorded JSON files came out byte-identical (git status clean for `crates/`). That leftover dir was removed by exact path afterwards (the only `lmd-*` dir this card created).
- `green-after.txt`: same command with the fix: `script exit=0`, no `lmd-*` left. `git status` after the run shows only `judge/tools/mcp-tool-defs.mjs` modified and `judge/runs/62c2bac9/` untracked: the re-recorded `crates/loom-mcp/assets/tools-*.json` diff is empty.
- `map-b1-check.txt`, `build-matrix-check.txt`, `check-row-notes.txt`, `scenario-step-check.txt`, `check-port-steps.txt`, `modes-selftest.txt`, `check-label-length.txt`, `scrub-selftest.txt`: each EXIT=0.
- `eol-guard.txt`: `working-tree-eol-guard.mjs` run BEFORE the commit. It failed only on the 11 untracked logs of this directory (bare LF, expected CRLF); no tracked file was flagged.
- `eol-guard-final.txt`: the same guard after committing and restoring the logs through git's checkout filter (`git rm --cached` + `git checkout HEAD --`, not `--fix`). It still FAILS, on one file only: itself (it was untracked while the guard wrote it). After committing and restoring it the same way, a bare re-run of the guard (no log) exited 0 with a clean `git status`.

Not run: cargo (none on this host), the full judge, `run_gate`.
