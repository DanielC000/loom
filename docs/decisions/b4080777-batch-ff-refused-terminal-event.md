# b4080777 — a refused batch ff's terminal event is `merge_landing_aborted`, never `merge_rejected`

## Narrative

Follow-up to `1ac74580`, which fires `merge_landing_started` once per landed batch candidate right before
`fastForwardCanonicalMain`. That card's "Known residual" section named the gap this card closes: when the
fast-forward is refused, every candidate in `landed` was left at `merge_landing_started`, nothing
following. If that worker later becomes a stale generation, `resolveStaleGenerationOwnLanding` attempts
attribution and — when it can't verify a landing — raises a false `[loom:merge-orphaned] … may need to be
redone` nudge. Not a regression (the pre-`1ac74580` code escalated the same row too, via a cruder check),
but a genuine gap.

## Why not just reuse `merge_rejected`

The obvious fix — append a `merge_rejected` event per landed candidate on every refusal — was rejected
after auditing what that kind drives beyond a lifecycle-terminal marker. `merge_rejected` is a member of
`EVENT_TRIGGER_EVENT_KINDS` (a user outbound webhook), `attention-push.ts`'s `classify()` → `"merge-gate"`
(a companion push alert), and `lib/fleet.ts`'s `buildLatestMergeMap` (the fleet "latest merge" UI); also
`auditReplay.tsx`'s RED tone, `ORCH_ACTIVITY_KINDS`, `DURABLE_AUDIT_EVENT_KINDS` — but NOT
`GATE_HISTORY_KINDS`/`REPORT_RESOLVED_EVENT_KINDS`. `merge_landing_aborted` keeps the harmless bookkeeping
but is EXCLUDED from the webhook/alert/fleet-flip, with its own amber `auditReplay.tsx` treatment (never
red). `classifyOutcome` reads `outcome.value` in memory, never a DB kind, so is unaffected either way.

This matters most for `forfeited`/the generic ff-failure shape: both reach the generic `if (!result.ok)`
handler, which calls `runFallback` WITHOUT `noStart` — it genuinely starts a real solo fallback that may
well succeed, so firing a `merge_rejected`-keyed webhook/alert/fleet-flip there would be actively
misleading. A per-event skip-flag on `merge_rejected` was rejected as broader-blast-radius instead.

## The `landingStarted` field, not an inference off `batchHeadSha`

`RunBatchedMergeResult.landingStarted` is `true` on every return AFTER `onBeforeFastForward?.(landed)`
runs. `batchHeadSha !== undefined` would have worked as a proxy today too, but was rejected: inferring a
load-bearing fact from another field's happenstance presence is what `quarantined`/`branchDiverted` avoid.

## `mayHaveLanded` — the fast-forward may have landed

Per `1ac74580`'s own residual note, `unverified` means the `--ff-only` call did not throw (the landing
most likely DID happen), only the post-ff re-read failed — writing `merge_landing_aborted` there would be
a false claim. `attributeStaleGenerationOwnLanding` (card `e5458ccd`) covers it: a trailer-based
content-match scan of mainline for a `Loom-Worker-Branch` trailer, which `landBranchCommitsIndividually`
stamps on every batch candidate commit.

`FastForwardResult`/`RunBatchedMergeResult` carry an explicit `mayHaveLanded?: boolean` for every way out
where it cannot be told that NONE of the batch is on the mainline: an unconfirmed kill, an unread HEAD, a
checkout on another branch, a HEAD that is neither the base nor the target, and every exit after a call that
ended with 0 but could not be confirmed. `mergeBatchTracked`'s centralized abort write gates on
`result.mayHaveLanded`, never the narrower `result.unverified` alone.

The expected branch is the caller's `expectedBaseBranch`, else the branch read at the start of the
fast-forward; it is handed back as `mainline`. With neither (a detached start) the commit alone decides:
exactly the base reads as not landed. All of this applies only after the fast-forward call has run and
failed. A forfeit and every refusal before the call stay "not landed". Of those, the forfeit and the plain
failures start the solo landings; the typed refusals (another branch checked out, an open git operation, an
index lock, a trust refusal, a standing quarantine) start nothing.

## Do not

- Do not write `merge_rejected` for a refused batch fast-forward — see above.
- Do not write `merge_landing_aborted` for a `mayHaveLanded:true` outcome (`unverified`, an ff-level
  unconfirmed-kill `quarantined`, or a post-ff sha-mismatched `branchDiverted`) — the ff may have landed.
- After a failed fast-forward, say "not landed" ONLY for a HEAD that was read, stands on the expected
  branch and is exactly the base (card ba4a3a35). Do not look at what another HEAD holds: a hook may have
  rewritten the batch and the base with it. It IS `mayHaveLanded`.
- Do not set `mayHaveLanded` on a checkout that already stood on another branch BEFORE the fast-forward
  (the pre-ff pin): that is a confirmed non-landing.
- After a FAILED fast-forward, a checkout found on another branch than the expected one, or unread, is `mayHaveLanded` whatever HEAD reads, the base included (card ba4a3a35): nothing is cleaned there and nothing is started.
- A fast-forward that ended with 0 with HEAD at the target on ANOTHER branch IS `mayHaveLanded` (card
  ba4a3a35, narrowing this record): a post-merge hook that creates and checks out a branch there leaves the
  mainline at the target, so which branch moved is unknown. It stays `branchDiverted`: nothing is started,
  and its notice and per-candidate text still say to restore the checkout before any confirm.
- Do not infer "did `onBeforeFastForward` fire" from `batchHeadSha`'s presence — use the explicit
  `RunBatchedMergeResult.landingStarted` field.
- Do not stamp a `branch` field on `merge_landing_aborted`'s `detail` — same rule as `merge_landing_started`.
- Do not add `merge_landing_aborted` to `EVENT_TRIGGER_EVENT_KINDS`, the companion `classify()`, or
  `buildLatestMergeMap` — all three deliberately exclude it.
- Do not move the centralized write after the per-outcome branches — fires once, ahead of all of them.

Tests: `merge-landing-aborted-batch-refusal.mjs` — (A) forfeited (latest-wins), (B) branchDiverted
(pre-ff), (C)/(E) ff-quarantined (confirmed vs. unconfirmed kill), (D) unverified, (F) post-ff
sha-mismatched branchDiverted, all through REAL `mergeBatchTracked`; (D)/(E)/(F) re-task + reconcile to
prove attribution resolves without escalating. `worktree-recycle-alias-protection.mjs` (fixture Z).
