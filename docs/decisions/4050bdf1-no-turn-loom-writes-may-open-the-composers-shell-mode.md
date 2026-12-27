# 4050bdf1 — no turn Loom writes may open the composer's shell mode

Claude Code's documentation (interactive-mode): "Pasting text that starts with `!` into an empty prompt enters shell mode automatically", and shell mode "Doesn't require Claude to interpret or approve the command". Loom handed chat messages over unchanged, so no tool list, classifier or `restrictedTools` stood between a chat message and the host. Established by reading; never tried against a real session, and it must not be.

The guard (`security/command-prefix.ts`) sits in `submit()` behind the control-byte strip and in `submitCodex()` behind the ASCII fold. It puts `[not run as a command, sent as text] ` in front of the untouched original. Leading white space, `\p{C}`, `\p{M}`, default-ignorables and U+2800 are skipped, and the NFKC form of the next code point is tested, which is wider than the CLI's rule on purpose.

## Do not

- Do not move the guard to a producer or to `enqueueStdin`: the kickoff and the rate-limit replay call `submit()` directly.
- Do not set `commandStart` anywhere but the web composer route (`POST /api/sessions/:id/input`). `pty-submit-command-prefix.mjs` reads the source for this.
- Do not loosen the exemption to "any member marked" or "head marked": every member must be marked and the written text must start with the head's own `!` text. Otherwise foreign text rides into the owner's command (the legacy `coalesceAgentMessages` mode joins senders).
- Do not turn the prefix into a `[loom:` tag; nothing may classify it as a Loom frame.

## What reads `text` around the guard

Above it in `submit()`: the control-byte strip only. Before `submit()`: `takeHeldFyiFor` (tests only for a leading `/`), the coalescing length bounds (short by the prefix length), and the queue entries, which keep the literal text (`giveUpOrigin`, first-prompt events carry ids only). `spawn()` seeds `lastPrompt` with the unprefixed kickoff until the first `submit()` overwrites it; a replay of that value goes through `submit()` again.

Below it, all seeing the written bytes: `giveUpOriginWrittenText`, `lastPrompt`, `recentWrittenTurns`, `recentWrittenLineCounts`, the paste tripwire, `composerDirtyLen`, the `[submit-write]` log. `ownerText`, the chat history row and the attestation keep the literal message.

Accepted: `hasAmbiguousMatch` compares the raw dispatch text, as it already does for the control-byte strip.

## Other writes to a terminal

| Write | Why it puts no foreign `!` into an empty prompt |
|---|---|
| Paste chunks (`writeChunked` in `submit()`), bracket markers, empty paste pair | the guarded body, or no body |
| `ENTER`, Enter retries, `retryCodexEnter`, codex delayed `\r` | submits what the composer already holds |
| Codex chunks (`writeChunkedCodex`) | the guarded body |
| Clear-prefix and draft-discard backspaces, arrows, Ctrl-E, Ctrl-U | no text |
| Trust dialog `1`, `\r`; resume-gate arrows and Enter; Shift+Tab; Esc; Ctrl-C; Ctrl-L | fixed bytes |
| `writeStdin`, `writeStdinCodex` (`/ws/term`) | a human's own keystrokes on loopback; dropped for a companion session and for remote peers |

One theoretical gap: if a modal hold engaged between the bracket-start and the first chunk and were released before the next one, the body would lose its head. The release is a human request inside a gap of milliseconds. Not closed here.

## Open

- The web composer still passes `!` through (also from a remote gateway-token holder): the owner's decision is pending.
- Codex: whether its composer has such a mode is **unverified** (the documentation fetch was denied). It is guarded anyway.
- The startup prompts of managers and assistants were not traced to their first byte; the guard sits behind them.
- A leading `/` and an `@path` are not handled here.
- Replays that do not carry the queue entry (restart, recycle carry-over) lose the mark, so an owner's queued `!cmd` then arrives as text.
