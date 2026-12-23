# 64cba82c: Remote Control is set per project and per agent, and pinned on the session

## Do not

- Do not write anything for `inherit`. `remoteControlAtStartup` goes into the `--settings` file only for an explicit on or off, so an inherit spawn's file stays byte-identical.
- Do not describe "on" as guaranteed. It is a request: a repo-scoped `false` vetoes it, and sign-in, org policy and feature flags apply on top (measured in `a3ec84ff`).
- Do not give any agent MCP tool a way to set or clear either level. Remote Control mirrors a session to claude.ai, so both are human-only (REST and Settings).
- Do not let a clone drop `off`, or carry `on`. See "Cloning an agent".
- Do not re-resolve on resume or fork. A running session keeps the value it started with, `null` included.
- Do not carry the pin into a recycle successor. See "Recycle".
- Do not read `.claude.json` to report the user's own value, and do not return anything from `settings.json` but the one boolean.

## The setting

Project config `remoteControl` and agent `remoteControl`, each `inherit` (default), `on` or `off`. The agent wins unless it is `inherit`, then the project, then nothing is written and the owner's own Claude settings decide (owner decision, Request `912fb794`).

## Cloning an agent

`cloneAgentCore` carries `off` to the clone and drops `on` to `inherit`. Losing `off` would turn mirroring back on wherever the user default is on. `on` is not carried because agents can clone (the Platform Lead's `agent_clone` and `agent_clone_batch`), and an agent must not be able to spread an outward mirror to another project. The rule is the same for the human companion-provisioning clone. `createAgentCore` types the value as `"off"` only, and `agent_create` never passes it.

## Where it is resolved and read

`Db.insertSession` resolves it for every new session (`sessions.remote_control`, NULL = write nothing). Only fork passes its source's value. `PtyHost.createPty` reads the row through `getSessionRemoteControl`, so every spawn path writes the same value. A change therefore applies to new sessions only.

## Recycle

A recycle successor is a new session, so it re-resolves the current agent and project setting (`recycleWorker`, `recycleManager` and `recyclePlatformLead` insert with the pin unset; `recycleCompanion` reuses its row, so it calls `repinSessionRemoteControl` before it spawns). This is a privacy setting and must reach long-lived manager, Lead and companion lineages: an owner's "off" takes effect at their next recycle. A manager recycle already re-resolves its harness the same way (product ruling on this card).

Rows from before this card are NULL and stay inherit. A codex session has the pin but nothing to write: `createCodexPty` has no such setting.

## The lever

`a3ec84ff` measured that `--settings` `remoteControlAtStartup` beats the user-level value in both directions. The "off beats a user-level on" proof is that record's bridge-attempt signal, taken with fake credentials; it is cited, not repeated here. A real signed-in confirmation is still owed after deploy. `test/remote-control-setting.mjs` proves only that the written file carries the key.

## The read for the UI

`GET /api/projects/:id/remote-control` (human-only loopback) returns the project value, the agents that override it, and `userSetting`: `on`/`off` when the user-level `settings.json` has a boolean, else `unknown`. `unknown` includes an absent key, because a legacy flag in `.claude.json` (which sits beside credentials and is not read) could still turn it on. That read follows a symlinked `settings.json` (a dotfiles setup); it stays bounded and returns only the boolean. The user value is display only and does not cover repo or managed settings.
