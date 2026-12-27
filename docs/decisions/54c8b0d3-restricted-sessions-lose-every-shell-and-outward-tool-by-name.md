# 54c8b0d3 — a restricted session loses the shell, agent and outward tools we know, by name, whatever its role

`restrictedTools` removes a fixed list (`RESTRICTED_NATIVE_TOOLS`, `pty/host.ts`) through `--disallowedTools`. The list named `Bash` but not the other ways to run a command, start agents or publish. It now names them, and takes the scheduling, cross-session and human-reach role constants in whole.

## Do not

- Do not rely on the CLI removing one tool because another is denied. Name it.
- Do not leave one of these to the role lists. A restricted manager, platform or role-less session (a webhook's included) gets what its role does not take unless this list takes it.
- Do not type the role constants' names into the list a second time; spread the constants, so a name added there is covered.
- Do not give these names to a session without `restrictedTools`. The owner's own Companion keeps Bash by the owner's decision (card `ccd0d05f`). `test/restricted-native-tools.mjs` row (2) protects that, with every MCP mount off and on: the mounts take their own branch of `disallowedToolsForSpawn`.
- Do not read `NATIVE_TOOLS_NOT_RESTRICTED` as a list of harmless tools, or as complete. **Nobody is told of a new tool.** A release looks at the CLI's list (`docs/releasing.md`).

`HUMAN_PROMPT_TOOLS` and `TASK_TRACKING_TOOLS` stay by role: they reach nobody outside. `EndConversation` stays: it is the model's own way out of abuse and only the model calls it.

## How the names were searched

Tracked files (`git ls-files`, code, docs, JSON, text): every line that names two or more known tools was read for further names; this turned up `ArtifactComments`, `ArtifactData`, `DesignSync` and `SendFeedback` in `61b3a150`, and `SendFeedback` in the captured list in `test/disallow-harness-scheduling-tools-real-spawn.mjs`. A word search for older CLI names (`BashOutput`, `KillShell`, `SlashCommand`, `NotebookRead`, `TodoRead`, `LS` and the like) found none used as a tool name. Also read: a worker session's own tool list and agent descriptions (`ArtifactCheck`), and the CLI's tools reference. A name that stands alone on its line in some file, and nowhere in those sources, would be missed.

## Why no notice at run time, and no allowlist

- A matcher-all tool hook would cost one process per tool call in a session that talks to a person, and would see a tool only after it was used.
- `--tools` (keep only named tools) is not documented for interactive use, unknown names, `Skill`, `ToolSearch`, deferred tools or subagents. Not shown to break nothing, so not used.

## What rests on documentation and was not tried

No engine was started for this card.

- The CLI's tools reference says that on Windows with Git Bash, denying Bash also turns PowerShell off, and that a bare Bash deny removes Monitor. So the old list probably gave no shell on a default setup. A scoped `PowerShell(...)` rule in an inherited settings file, `CLAUDE_CODE_USE_POWERSHELL_TOOL=1`, or an older CLI would have.
- That a deny by bare name removes `PowerShell`, `Monitor`, `REPL`, `Artifact` and the rest as it does any tool.
- That the CLI ignores a name it does not have (`MultiEdit` has been on the list without trouble).

No row drives the real `createPty` with the flag on. The rows check the built list and `buildSpawnArgs`; that `createPty` hands the flag to `disallowedToolsForSpawn` is read from the code.

## Not covered

- A run, and a forced plain start, do not apply `restrictedTools` at all (card `f6152255`). The Profiles help text says so; that card takes the sentence out again.
- A restricted role-less session started by a person loses `SendMessage`, but still **receives** from other sessions: the inbound refusal follows `crossSessionLockdown`, which does not look at the flag.
- A chat message that starts with `!` (card `4050bdf1`).
- Hooks and plugin monitors run commands without the model.
- `Read`/`Glob`/`Grep` reach any file the deny rules leave, and a companion can send text out through its chat tool. This is not containment.
- Codex has no lever for single tools; a profile with `restrictedTools` is refused there.
- Inline shell in skills stays switched off by role only (card `015fdb23`).

## Sibling

Card `8bac2cd7` adds `SHELL_GUARD_TOOLS` (`pty/claude-settings.ts`). Whoever lands second adds the check that every one of its names is on the restricted list.
