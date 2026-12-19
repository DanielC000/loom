# d1d876f7 — relayed text is stripped of ESC/C0/C1 before it is neutralised

Extends `0e5d61e1-neutralise-agent-text-relayed-under-a-loom-frame.md` and `de614802-neutralise-companion-untrusted-text.md`.

## The bypass

`neutraliseLoomFrames` does not bridge C0/C1 characters, so `[\x1bloom:x]` is not a frame to it and comes out unescaped. The submit-time strip (`stripEscapeAndControlChars`, `pty/host.ts`) runs AFTER every relay composer and rejoins it into a live `[loom:x]`. Only `resolveCurrentPlanBlock` stripped first. `\` + ESC + `[loom:` is the parity variant: unstripped, the backslash run is miscounted.

## Decision

`neutraliseLoomFrames` (`sessions/current-plan.ts`) is the single relay entry and now strips first (`security/control-chars.ts`, the same function the submit chokepoint uses), then runs the matcher. The matcher itself is a private function, so no caller can reach it without the strip; `resolveCurrentPlanBlock` keeps its own strip, cap, neutralise order and calls the public entry (its text is already stripped, the strip is idempotent, so the bytes are identical); the private matcher has no direct caller. All 39 call expressions across 15 files outside `current-plan.ts` are covered without edits.

Attestation (`companion/attestation.ts`): accepts the owner's literal bytes OR the neutralised form. The neutralised form is now also control-stripped, which is the text the model actually sees, so a faithful quote of it matches. The accepted set only grows toward what the model saw; a candidate carrying control characters still matches the literal form. Pinned in `relay-frame-strip-first.mjs` (A).

`companion/attention-push.ts` collapsed line breaks AFTER neutralising; NEL/VT/FF are now stripped by the neutraliser, which glued words together, so the collapse runs first.

## Do not

- Do not call, export or reintroduce the unstripped matcher for relayed text.
- Do not strip AFTER neutralising: the strip would rejoin a frame the neutraliser could not see.
- Do not turn a control character into a space after neutralising; do it before.

## Residuals

- A relay site that never calls `neutraliseLoomFrames` is still unprotected; this card does not enumerate sinks that skip it.
- The strip leaves `\t \n \r` and DEL handling to the existing rules.
- Rust port (`53ac8b8c`) already strips first: its record should call that an intentional stricter divergence until this lands, then parity.

Tests: `packages/daemon/test/relay-frame-strip-first.mjs` (RED on main via `negative-control --ref main`, 22 behavioural assertions).
