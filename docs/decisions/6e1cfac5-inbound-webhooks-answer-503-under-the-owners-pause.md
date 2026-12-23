# 6e1cfac5 — an inbound webhook is refused with 503 while the owner's pause stands

## The gap

The webhook ingress read no pause for targets that are not workers: under a global pause or a kill-all a signed delivery still started an agent, resumed a manager or gave a live session a turn. For a stopped worker the refusal (b4256302) came after the 200, so the delivery was lost. Both reproduced through the real route.

## Decision

- **503 with `Retry-After`**, after the signature and the duplicate check, before the rate cap, the replay cooldown and the dedupe row. A refused delivery spends nothing, so the same one sent later starts once.
- **Refused:** under a global pause (a kill-all latches it), every wake and spawn, live sessions included, as triggers and polls hold everything. Without one, only a stopped worker target that a per-manager pause covers or that a pause still holds (b4256302), for as long as the hold stands.
- **Not refused,** even during a pause, where a sender is not asked to retry: nothing automatic would ever deliver to the target. These get the answer they get without one:
  - a wake whose target is deleted, and a spawn whose agent is gone;
  - a stopped worker (no live pty) that is retired, recycled (has a successor, or `recycle_successor_retired`), held but on no held list (replaced by a respawn, or its card is done), has no valid engine session id, or has no transcript.
- **The stored resumability `dead` is not read** (19db49ed): it is sticky, and may date from a moment when the transcript root or the worktree was away. The engine id and a live transcript look decide. So a worker whose transcript is there but whose worktree is really gone is answered 503 while the hold stands; accepted, since nothing is lost.
- **A live target is never exempt:** under a global pause or a kill-all it is always refused, whatever its marks say.
- **The transcript look** reads the durable marks and the transcript only, never the worktree. A look that fails counts as "can come back": the harness's main root (claude `projects`, codex `sessions`) unreadable or missing, since a drive that is away reads as missing; or the codex archive unreadable. Only the archive may be missing. A single unreadable file inside a readable root still reads as absent.
- **The look is made only when a hold applies.** It can scan every project folder on the event loop, so an ordinary delivery must not pay for it.
- **One question,** `SessionService.webhookDeliveryHold`, sharing the stopped-worker check with `resolveWakeDeliveryTarget`. The two differ on purpose: the wake refuses by `isWorkerPauseStartBlocked`, the webhook asks in addition whether trying again is worth it.
- **Unauthenticated callers** learn nothing: the pause is not read until the signature is verified. The 503 body names no session, agent, project or reason.
- **A hold that arrives after the 200** (a manager or worker spawn awaits its last reads): `beforeStart` (2fb82187) throws, the claim is undone by one statement matching its `received_at`, and the request counts as refused. The sender already has its 200, so only a manual redelivery brings it back.
- **A delivery accepted before the pause** stays accepted: the start was made, and its nudge may land later.
- **The owner sees it** on the endpoint's row: requests refused while paused or held, retries included, and when the last one came. The count restarts with the next pause.
- **Stored delivery and replay after the lift was rejected:** caller-controlled text at rest, a flood at the lift, stale content.

## Senders

GitHub does not redeliver by itself; the owner redelivers from the last 3 days. Stripe retries for up to three days. Standard Webhooks recommends retries over several days.

## Named limits

- `Retry-After` is 60 s because three schemes accept a signed timestamp for 300 s only. A sender that repeats the same signed request after a longer pause gets 401; one that signs again, or GitHub (no timestamp), does not.
- A delivery refused after its 200 has spent its replay cooldown: the same one within 60 s gets 429.
- A bulk redelivery after a lift runs into the per-endpoint rate cap and is dropped with a 200, as before this change.
- A per-manager pause still lets a delivery through to a live session or a manager.
- A worker that was live at a kill-all is retired by it, so its delivery is answered 200 and does nothing, although an explicit `worker_resume` can bring it back later.
- A held worker whose card is done is answered 200, although `worker_resume` can bring it back.
- While a pause or hold stands, a delivery to a stopped worker without a transcript scans the project folders on the event loop before the rate cap: about 70 to 80 ms per request with 2,400 folders, and the sender must hold the endpoint's secret. With no hold the cost is as before this change (about 2 ms).
- Whether a retry is worth asking for is judged for workers only. A stopped recycled manager, a plain session without a transcript and one the owner started by hand answer 503 while a global pause stands.

Outbound alert webhooks only post to the owner's URL and start nothing; they are not paused.

## Do not

- Do not read the pause before the signature is verified.
- Do not refuse after the dedupe row, the rate cap or the cooldown are spent.
- Do not answer 503 for a target nothing automatic would ever deliver to.
- Do not look for a transcript before knowing a hold applies.
- Do not exempt a live target from a global pause.
- Do not look at the worktree to decide whether a target can come back.
- Do not undo a held claim with the unconditional delete.
- Do not raise `Retry-After` to the timestamp tolerance or above.
- Do not add a second copy of the pause logic to the ingress.

Test: `packages/daemon/test/webhook-pause.mjs`.
