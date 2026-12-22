# 28d28ae5 — a widened mail send grant counts as an added grant (reach confirm + audit)

`GRANT_ADDED.mailAccess` (`packages/shared/src/profileGrants.ts`) used to compare mail FOLDER keys only, so every
change inside `mailAccess.send` (card `20eee6b2`) — the most dangerous mail widening — raised no pre-save grant-reach
confirm (`planGrantSave`, web) and no `profile_grant_reach` audit event (`recordProfileGrantReach`, daemon). Both
callers reach the predicate through the one chain `profileWideningsOf` → `addedProfileGrants` → `GRANT_ADDED`, so the
fix lives in that one predicate (`mailSendWidened`).

## What counts as added

A send grant appearing (either mode); mode `draft`→`send`; `anyRecipient` →`true`; a recipient that would newly be
allowed; a `connectionId` change; any of `maxPerHour` / `maxPerHourProfile` / `maxRecipientsPerMail` RAISED. Owner/manager
rulings: raised caps and a connection change both count (they raise what already-bound agents can do / change which
account sends). Narrowing never counts: grant removed, `send`→`draft`, `anyRecipient`→`false`, a recipient or cap dropped,
an identical re-save, reordering.

## Recipient comparison

Addresses and domains are compared with the server's OWN normalisation, now shared: `normalizeMailAddress` (domain
lower-cased, local part case-SIGNIFICANT) and `normalizeMailDomain` (lower-case) in `packages/shared/src/mailAddress.ts`.
The daemon's `connections/mailConfig.ts` re-exports them and `mail/sendGrant.ts` uses `normalizeMailDomain`, so there is one
copy. A local-part case change is therefore a NEW address (counts); a domain-only case change is not.

## Do not

- Do not hand-roll a second address/domain normaliser in the reach predicate — import the shared one.
- Do not treat a lowered cap, a send→draft flip or a removed recipient as a widening (it would make every narrowing prompt).
- Do not drop the connectionId or raised-cap cases to "reduce prompts": the confirm and the audit event are the only
  durable record of a send-surface widening.
