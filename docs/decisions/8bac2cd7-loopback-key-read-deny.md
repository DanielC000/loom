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

## What it does

- **Read deny** (`pty/loom-home-deny.ts`, `withLoopbackKeyReadDenyForSpawn`): `Read(<home>/gateway-loopback.key*)` for the configured `LOOM_HOME` and its resolved real path, in every absolute form. Roles: `protectsLoopbackKey`, today `LOOM_DRIVEN_ROLES`. No new way for a spawn to be refused: the write deny already runs the same glob-safety check on `LOOM_HOME` for every claude spawn.
- **Shell guard** (`assets/bash-loom-home-guard.mjs`, same predicate, full `da1a4a1b` list): matched on `SHELL_GUARD_TOOLS` (`pty/claude-settings.ts`: Bash, PowerShell, Monitor; a new engine tool that runs a shell command is added there). The hooks documentation says a `Bash` PreToolUse matcher also runs on Monitor commands; Monitor is listed anyway. It is handed both spellings of `LOOM_HOME` (configured and resolved), and reads these forms: PowerShell backtick escapes, `${env:NAME}`, `LOOM_DAEMON_HOME`, `LOOM_SCRATCH_DIR` (three levels under the home), a UNC admin share on this machine (`localhost`, `127.0.0.1`, own host name), and `$HOME` plus a separate `.loom/<name>` argument set off by a space, `(`, `=` or a redirect.
- **`../` rule:** `../<name>` for `loom.db`, `secret.key`, `gateway-loopback.key` and `.env`, in a command that names any folder below the home, is refused however far it climbs, as far as the guard can read the climb (see "What stays open"). The price is a false refusal (`node x.mjs > <scratch>/o.log; ls ../.env`); the refusal names two ways out: two separate commands, or the file by its full path.
- **Two collapses:** the rules run over the lexical collapse of `.`/`..` twice, once as written before and once never cancelling a segment that holds a `$` or ends in `..` (`$V/../../../<name>` keeps its climb). Either one refuses.
- **`loom open`**, with and without `--print-url`, refuses from an agent session on a real home, with the predicate and the human-only opt-in of stop/restart. A claude session the owner starts carries the agent markers, so `! loom open` inside one is refused, as `! loom stop` is. The way out, named in the refusal: their own terminal, or a "+ Shell" terminal in the web page (it inherits the daemon's env, which carries no marker). The opt-in variable `LOOM_ALLOW_REAL_HOME_IN_SESSION=1` is named in `loom --help`, not in the refusal an agent reads.
- The merge-quarantine hint that names the header now says a human runs it.

## Why there is no `../` exception

A rule that let harmless `../` commands through was narrowed three times, and each form let a read of the key through that the plain rule refuses:

- Shell already below the home from an earlier call: `ls <scratch>; cat ../../../<key name>` changes no directory and climbs from there.
- A count of the climb, or a collapse that keeps `$` segments alone: `$V/..` counts short, and `cd ~; cat $X/../.loom/<key name>` no longer matches the split form.
- A list of commands that change directory: `env --chdir=`, `tar --directory`, `find -execdir`, `Start-Process -wd`, `[IO.Directory]::SetCurrentDirectory` were not on it.

## What stays open

- A path built at runtime, a wildcard (`~/.loom/gate*`), a recursive search of `LOOM_HOME` or copying or packing it whole (`cp -r ~/.loom x`, `tar czf x.tgz ~/.loom`), `cd` in one call and a relative read in the next.
- A climb that follows a `)` or a backtick word: `cd <scratch>; cat $(pwd)/../../../<name>`, `"$($PWD.Path)\..\..\..\<name>"`, ``cd <home>/tmp; cat `pwd`/../<name>``. The guard takes what follows the `)` for a path from the root, and lets the `..` cancel the backtick word.
- A guarded name written without its full path, with another character than a separator right before or after it: `sqlite3 "file:../../../loom.db?mode=ro"`, `cd <home>; curl -d @<name>`, `& {gc ..\..\..\<name>}`, `gc ..\..\..\<name>,x`, a Bash backtick right after the name.
- A longer name behind neither the full path nor the split `.loom/` form: `cd <home>; cp loom.db-wal x`, `cat ../../../loom.db-wal`, `cd <home>; cat .env.local`. Only those two forms refuse any suffix.
- The folders `backups` and `tmp/settings` reached by a relative path: `cd <home>; ls backups`, `cd <scratch>; cat ../../settings/<file>`, `cp ../../../backups/<file> x`. The bare-name rule and the `../` rule know the four file names only.
- The split form with something else in front of `.loom/`: `cd ~; cat $PWD/.loom/<name>`, `curl -d @.loom/<name>`, `gc -Path:.loom\<name>`, `cd /c/Users; cat <user>/.loom/<name>`.
- Another letter case on macOS (`~/.LOOM/<name>`): the guard compares case on every system but Windows, and a default macOS disk does not.
- Windows short names (`GATEWA~1.KEY`, `LOOM~1`), `cmd`'s escape character (`gate^way-loopback.key`), and WSL paths (`wsl cat /mnt/c/Users/<user>/.loom/<name>`).
- A `LOOM_HOME` configured as a UNC path to this machine (`\\localhost\c$\…`), when the command spells that path out; `$LOOM_HOME/<name>` is still refused. This is a loss against before: main refuses the spelled-out path.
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
