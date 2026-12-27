# 2f59c92e: the owner's "Restricted tools" switch survives a re-pin

A Companion's recycle, its live upgrade and the auto-upgrade on every wiring start (each daemon start among them) re-pin its session row from the profile. The owner's switch wrote the row only, so it was lost, in both directions.

## The rule

- The owner's choice is stored beside the row: `sessions.restricted_choice` (`on`, `off`, `ask`; NULL = follow the profile) and `restricted_choice_at`. Only the human route and the one-time seed set it; a lapse and an open question found restricted clear or end it, and a fork copies it.
- A re-pin applies `on` and `off` over the profile's flag, and holds `ask` off (`effectiveRestrictedTools`, `resolveRepinSurface`). The route also writes the row at once, in the same statement.
- "Use the profile's setting" (PUT `null`) drops the choice.
- An `off`, and an `ask` still open, lapse to "follow the profile" when the flag the Companion's profile gives it goes from off to on (profile edit, adopt, reset, or rebind; `updateProfile` and `updateAgent`). The row is restricted at once, except on codex, where it keeps its value. A session with a Companion config gets one inbox notice saying what was cleared, when, by which profile and editor, and how to switch it off again; the page stores no mark of it. `on` does not lapse, and an `ask` without such a change stays off and keeps asking.
- A profile lookup that throws refuses the re-pin. It is never read as "unrestricted".
- The seed (once per database) keeps a row's restriction as the owner's `on` where the profile is unflagged or missing, and asks (`ask`, with a notice) about a row that is unrestricted over a flagged one. A session with no Companion config gets that notice when it is given one.
- A codex row is not asked: it cannot be restricted while it runs on codex. It does not stay there: a codex Companion is moved to claude at its next start, and no re-pin follows that start. So that start restricts it when the row is restricted OR the effective value (choice, else profile) is. It is an OR here and not at a re-pin because this one start must never free a restricted row. A raised restriction is written with the harness flip, with one inbox notice; a failed write stops the new process and leaves the row on codex. A live upgrade of a codex row re-pins first and so follows the profile.
- A question's own notice is dismissed in the transaction that ends the question (an answer, a lapse, the repair below). At every open, one left over is dismissed, and an open question that never had a notice gets one.
- The page's two answer buttons say that they answer; with no question open the route answers 409 and writes nothing. A caller that does not say so is not checked.
- On every open, a stored `on` restricts its row again (except on codex), because an older daemon ignores the columns.
- On every open, an `ask` beside a restricted row ends and the row stays restricted: with the profile flagged, no choice (follow it); with the profile unflagged, deleted or missing, `on`. One notice. This version never writes that pair, so an older daemon's re-pin or switch did, and holding `ask` off would lift a restriction in force.

## Why not the other two

- "The stricter of row and profile wins" makes the row a ratchet: a profile turned off frees nothing and an owner's off never holds.
- "The switch writes the profile": profiles are shared between Companions and agents can write them.

## Do not

- Do not let an MCP tool set the choice.
- Do not compare change times to decide a lapse: a profile has no per-field change time. It is decided at the write.
- Do not end an unanswered `ask` over an unrestricted row by itself: only the owner's answer or a later off-to-on change of the flag does.
- Do not hold an `ask` off over a restricted row, and do not lift the restriction when ending it.
- Do not use the effective value alone at the move from codex to claude: a row still restricted when the move starts must stay restricted (a live upgrade has re-pinned it by then).

## Not covered

- A session with a shell and the daemon's key file can still call the route (card `8bac2cd7`; see also the owner's open Request on who may read the key file), and what it sets now lasts.
- The other pinned grants of a codex row (browser, documents, capabilities, skills, connections, vault write) are not re-pinned at its first claude start either, so a revoked connection or vault write on such a row holds until the next re-pin.
- With no choice, deleting a restricted profile still un-restricts the Companion at its next re-pin (card `f1338ba2`).
- An older daemon neither lapses an `off` nor records its own switch: after returning to this version a stored `on` or `off` applies again. An open `ask` whose row it restricted is ended as above.

Tests: `packages/daemon/test/companion-restricted-choice.mjs`.
