# a3ec84ff: the lever that sets Remote Control per session

Measured on claude CLI 2.1.356 (Windows).

## Do not

- Do not write anything for "inherit". Write `remoteControlAtStartup: true` or `false` into the `--settings` file only for an explicit on or off.
- Do not promise that "on" turns Remote Control on. A `remoteControlAtStartup: false` in the repo's `.claude/settings.json` or `settings.local.json` vetoes a `--settings` `true`, and eligibility (sign-in, org policy, feature flags) applies on top.
- Do not verify the effective state with the `get_settings` control request. Its `effective` value reported `true` in the repo-`false` + `--settings`-`true` case, where the interactive REPL made no bridge attempt.
- Do not rely on a mid-session settings edit to change a live session. The value is applied at startup; respawn or resume instead.

## Result

`--settings` `remoteControlAtStartup` beats the user-level value in both directions.

| user | `--settings` | repo-scoped | bridge start attempted |
|---|---|---|---|
| true | false | none | no |
| false | true | none | yes |
| true | none | none | yes |
| false | none | none | no |
| unset | none | none | no |
| unset | true | none | yes |
| unset | false | none | no |
| false | true | `true` (project) | yes |
| true | false | `true` (project) | no |
| true | true | `false` (project) | no |
| false | true | `false` (local) | no |
| true | none | `false` (project or local) | no |
| false | none | `true` (project or local) | no |

So repo-scoped settings can only turn it off. This is not the normal settings merge order.

The CLI counts the `--settings` file as its own `flagSettings` source, not as project or local scope, so its `true` is honoured.

Other levers:

- A legacy `remoteControlAtStartup: true` in the global `.claude.json` counts when no settings file sets the key. A `false` in user settings or `--settings` overrides it.
- `disableRemoteControl: true` in `--settings` is honoured: `get_settings` reports the policy lock reason and `--remote-control` is ignored with that message. It is a hard off that also blocks manual enabling. With user `true` the REPL still reached its eligibility check, so it was not observed refusing an otherwise eligible connection.
- A search of the binary for `CLAUDE_CODE_*REMOTE_CONTROL*` names found no off switch.
- `--remote-control` (on only) was not measurable: with no real sign-in it is ignored at the eligibility check.

Resume: `--continue` applied the new `--settings` value in both directions (false to true, true to false).

## Method and limits

Scratch `CLAUDE_CONFIG_DIR` with fake credentials, a scratch cwd outside any git repo, and every outbound request refused by a local dead-end proxy, so nothing connected and no tokens were spent. The signal is the `[bridge:repl]` line in `--debug-file`: with the setting on, the REPL tries to start the bridge and logs `Skipping: bridge not enabled`; with it off there is no such line.

Not measured: what an unset user value resolves to with a real sign-in (no account or server-side default could load here); a real signed-in connection; a resumed session whose transcript already holds a connected bridge session (the CLI has reattach paths); `--resume <id>` and fork (only `--continue` was run); Linux and macOS.
