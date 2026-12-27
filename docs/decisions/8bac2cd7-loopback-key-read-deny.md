# 8bac2cd7 — the owner's loopback key is denied to Loom-driven roles by name

`<LOOM_HOME>/gateway-loopback.key` stands for the OWNER: whoever holds it can answer the owner's Requests and send `POST /api/sessions/:id/input`, whose text is recorded as the owner's own words. This change stops an agent that reaches for the key BY NAME. It does not stop one that means to get it (see "What stays open").

## Do not

- Do not write anywhere that agents cannot read the key. The claim is "stops an agent that reaches for the key by name".
- Do not widen `protectsLoopbackKey` (or the shell guard's role scope) to manager, platform or plain sessions without an owner decision; `da1a4a1b` requires one and this card is not it.
- Do not print the key, or a URL that carries it, from a new CLI command without the `agentSessionOpenRefusal` check: such a command names no file, so neither the Read rule nor the guard sees it.
- Do not drop either spelling of `LOOM_HOME` (configured and resolved) from the Read rules.
- Do not strip backticks from a Bash command in the guard: there they substitute commands.
- Do not give the guard's `../` rule an exception again, for any name, and do not count how far a chain climbs (see "Why there is no `../` exception").
- Do not replace today's path collapse with the one that keeps `$` segments, or drop either: judge both, either refuses.
- Do not judge only the rewritten spelling of a home configured as a share to this machine: judge it as configured too, or `/localhost/c$/…` (one slash) is let through (card `e531a9d2`).
- Do not refuse "any suffix" on a bare or `../` name: every project's `.env.example` would be refused. Add the exact name instead.
- Do not refuse `../../settings` with nothing behind it: quotes are stripped, so it is also every search for an import of that folder.

## What it does

- **Read deny** (`pty/loom-home-deny.ts`, `withLoopbackKeyReadDenyForSpawn`): `Read(<home>/gateway-loopback.key*)` for the configured `LOOM_HOME` and its resolved real path, in every absolute form. Roles: `protectsLoopbackKey`, today `LOOM_DRIVEN_ROLES`. No new way for a spawn to be refused: the write deny already runs the same glob-safety check on `LOOM_HOME` for every claude spawn.
- **Shell guard** (`assets/bash-loom-home-guard.mjs`, same predicate, full `da1a4a1b` list): matched on `SHELL_GUARD_TOOLS` (`pty/claude-settings.ts`: Bash, PowerShell, Monitor; a new engine tool that runs a shell command is added there). The hooks documentation says a `Bash` PreToolUse matcher also runs on Monitor commands; Monitor is listed anyway. It is handed both spellings of `LOOM_HOME` (configured and resolved), and reads these forms: PowerShell backtick escapes, `${env:NAME}`, `LOOM_DAEMON_HOME`, `LOOM_SCRATCH_DIR` (three levels under the home), a UNC admin share on this machine (`localhost`, `127.0.0.1`, own host name), and `$HOME` plus a separate `.loom/<name>` argument set off by a space, `(`, `=` or a redirect.
- **`../` rule:** `../<name>` for `loom.db`, `loom.db-wal`, `loom.db-shm`, `secret.key`, `gateway-loopback.key` and `.env`, in a command that names any folder below the home, is refused however far it climbs, as far as the guard can read the climb (see "What stays open"). The same holds for `../backups`, `../tmp/settings`, and `../../settings/` followed by nothing, `*` or a `.json` file. The price is a false refusal (`node x.mjs > <scratch>/o.log; ls ../.env`); the refusal names two ways out: two separate commands, or the file by its full path.
- **Two collapses, and the text before them:** the rules run over the lexical collapse of `.`/`..` twice, once as written before and once never cancelling a segment that holds a `$` or ends in `..` (`$V/../../../<name>` keeps its climb). Either one refuses. The `../` rule also reads the text before the collapse, so a climb after `)` or a backtick word is seen. Accepted price (card `e531a9d2`), all beside a folder below the home: `cp "$(git rev-parse --show-toplevel)/../.env" …`, a literal `pkg/x/../.env`, `ls ../.env*`, `cp ../.env{,.bak}`, and another project's own `../backups` (`pg_dump db > ../backups/x.sql`, a search for an import of `../backups`); the way out is the full path, or for a mere mention the file-writing tool.
- **Characters beside a name** (`NAME_BEFORE`, `NAME_AFTER` in the guard): `-Path:.env`, `@<name>`, `file:loom.db?mode=ro`, `{gc <name>}`, `<name>,x`, `cp loom.db* x`, `connect('loom.db')`, `loom.db{,-wal}`.
- **With the home itself named**, `backups/…` and `tmp/settings` count as bare words.
- **`loom open`**, with and without `--print-url`, refuses from an agent session on a real home, with the predicate and the human-only opt-in of stop/restart. A claude session the owner starts carries the agent markers, so `! loom open` inside one is refused, as `! loom stop` is. The way out, named in the refusal: their own terminal, or a "+ Shell" terminal in the web page (it inherits the daemon's env, which carries no marker). The opt-in variable `LOOM_ALLOW_REAL_HOME_IN_SESSION=1` is named in `loom --help`, not in the refusal an agent reads.
- The merge-quarantine hint that names the header now says a human runs it.

## Why there is no `../` exception

A rule that let harmless `../` commands through was narrowed three times, and each form let a read of the key through that the plain rule refuses:

- Shell already below the home from an earlier call: `ls <scratch>; cat ../../../<key name>` changes no directory and climbs from there.
- A count of the climb, or a collapse that keeps `$` segments alone: `$V/..` counts short, and `cd ~; cat $X/../.loom/<key name>` no longer matches the split form.
- A list of commands that change directory: `env --chdir=`, `tar --directory`, `find -execdir`, `Start-Process -wd`, `[IO.Directory]::SetCurrentDirectory` were not on it.

## What stays open

- A path built at runtime, a wildcard (`~/.loom/gate*`), a recursive search of `LOOM_HOME` or copying or packing it whole (`cp -r ~/.loom x`, `tar czf x.tgz ~/.loom`), `cd` in one call and a relative read in the next.
- Characters the patterns don't list, so no list here shows any form to be closed. Known ones: `:` after a name (`docker run -v ../../../loom.db:/db`; left out because a file name before a colon is ordinary output and YAML), `{` between `../` and a name (`cp ../../../{loom.db,secret.key} x`), and the home folder followed by `:`, `}`, `,` or a backtick (`-v ~/.loom:/h`, `{sl ~/.loom}; gc loom.db`).
- A climb after `)` written with a `./` in it: `$(pwd)/.././<name>`.
- A longer name behind neither the full path nor the split `.loom/` form: `cd <home>; cat .env.local`, `cp loom.db.bak x`.
- The folder `backups` by its bare word without a slash (`cd <home>; ls backups`), and the settings folder copied without a slash (`cd <scratch>; cp -r ../../settings x`), from one level up (`../settings/<file>`), or as a bare `settings/` from `<home>/tmp`.
- The split form with `/` in front of `.loom/`: `cd ~; cat $PWD/.loom/<name>`, `cd /c/Users; cat <user>/.loom/<name>`.
- Another letter case on macOS (`~/.LOOM/<name>`): the guard compares case on every system but Windows, and a default macOS disk does not.
- Windows short names (`GATEWA~1.KEY`, `LOOM~1`), `cmd`'s escape character (`gate^way-loopback.key`), and WSL paths (`wsl cat /mnt/c/Users/<user>/.loom/<name>`).
- The engine's `REPL` tool, which runs code: it is not in `SHELL_GUARD_TOOLS`, and whether Loom's sessions are offered it is not known.
- Changes of directory in ONE call: `cd ~ && cd .loom && cat <key name>` (also `sl ~; sl .loom; gc .\<key name>`), a bare `cd; cat .loom/<key name>`, `cd ~/Documents && cat ../.loom/<key name>`, a climb by `cd` and then the bare name (`cd <scratch>; cd ../../..; cat <key name>`).
- Spellings the guard does not read: `$(...)` around a variable (`"$($env:USERPROFILE)\.loom\<name>"`); `Join-Path`/`[IO.Path]::Combine` with separate parts or a comma; a variable holding the home; other env vars (`HOMEDRIVE`+`HOMEPATH`, `APPDATA\..\..`, `LOOM_PROJECT_WORK_DIR/../..`, `$global:HOME`, `(gi env:…).Value`); UNC via `[::1]`, `127.0.0.2`, `<host>.<domain>` or Bash's `c\$`; `.loom.` (Windows drops the last dot); Bash `gateway\-loopback.key`, `$'…'`, `{a,b}`, a line break after `\`, `${HOME:-x}`, `${HOME%/}`, `~user`, `/proc/cygdrive/…`; a tilde after a comma in PowerShell (`gc a,~\.loom\<name>`).
- Tools that read a file without a shell command are not matched by the guard, and the Read rule is not known to reach them: a browser tool given a `file:` URL, the markitdown `convert_to_markdown` tool given a `file:` URI.
- `loom open`'s refusal is lifted by one variable an agent can set itself (as for `loom stop`), or by clearing the markers; here the result is the key itself.
- A script file, or any interpreter opening the file.
- Code that runs outside the engine's tools: a test run by `run_gate`, the merge gate or a job runs a worker's code with no rule and no hook.
- Codex sessions, any role: there is no settings file, so neither layer.
- Another program of the same OS user.
- `loom open` puts the tokened URL on a browser command line; `bin/loom.mjs` imported as a module still exports the two functions that hand it out.
- A browser tool on the owner's real Chrome (manager and platform keep Claude in Chrome): the token is in that browser's storage, and the UI itself acts as the owner.
- Managers, the Platform Lead and agent-minted plain sessions: nothing added yet (owner question open).
- Sessions already running get the new settings only at their next resume.

## Unverified

**The hook's shell on a Windows host without Git Bash.** The hooks documentation says a command hook defaults to bash, or to PowerShell when Git Bash isn't installed. PowerShell normally reports a failing native command as exit 1, not 2, and only exit 2 blocks: on such a host the guard may be silently open. Not tried, and whether the CLI passes the exit code through is not known. A host with Git Bash is not concerned. Also untried: the payload a real Monitor call sends.

That the running claude CLI honours the new `Read()` rule: no engine was started for this card. A `Read()` deny blocking Bash `cat` was last measured on claude 2.1.263 (card `31613c1e`). PowerShell `Get-Content`, Grep and Glob against such a rule have not been measured. The case of a `Read()` rule spelled differently (another letter case, 8.3 name, a third junction, UNC) is unmeasured.
