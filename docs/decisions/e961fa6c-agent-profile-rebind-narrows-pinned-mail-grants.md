# e961fa6c — rebinding an agent to another profile narrows its sessions' pinned mail grants

Found by the 20eee6b2 phase-2b security review; it already affected dd0f334b's read grant before the send grant existed.

## The gap

`Db.narrowSessionMailAccessForProfile` selects sessions by `agents.profile_id = <edited profile>`. Once an agent is
rebound, its sessions no longer match the OLD profile, so a later edit of that profile never reaches their pinned
`mail_access` row; and nothing narrowed them to the NEW profile at the moment of the rebind. A session could keep the
old profile's folders and send grant indefinitely (resume re-reads the pinned row).

## The mechanism

`Db.updateAgent` is the only writer that CHANGES an existing agent's `agents.profile_id` (`insertAgent` also writes the
column, harmlessly: a brand-new agent has no sessions to narrow). When the patch carries `profileId` (including an explicit
`null`), it runs the UPDATE and `narrowSessionMailAccessForAgent(agentId)` in ONE transaction, then notifies the changed
sessions after the commit. Every rebind path reaches it: the human REST agent edit, the Platform Lead's
`agent_assign_profile` and `agent_update`, the setup surface's two equivalents, the manager's `agent_assign_profile`
(`SessionService.assignAgentProfile`) and the boot migration of the Platform home onto the Lead profile.

Each pinned row becomes `pinned ∩ NEW profile`, the same shared helper (`narrowPinnedMailRows`) the profile-edit path
uses, so folders and the send grant (`narrowSendGrant`: connection, mode, recipients, caps) narrow together. A null
profile or a dangling profile id resolves to no profile, so the grant is cleared. A wider new profile never widens a
pin. All sessions of the agent are narrowed, live or not.

The loom-mail router reads the pinned row on every call (`index.ts`: `(sid) => db.getSession(sid)?.mailAccess`), and the
send service is handed that value per call, so the narrowed row is what a live session's tools see; nothing is cached.

## Cap counting (stated here because the card asks for it)

- The per-session send cap and the per-session draft/refusal ceilings are counted by SESSION ID. A recycle or fork is a
  new session id and starts a fresh count. The per-connection constant (`MAIL_CONNECTION_MAX_PER_HOUR`) is the only
  bound that holds across a lineage; the per-profile cap bounds the profile's sessions, not a lineage.
- The per-profile cap is keyed on the agent's CURRENT profile (`getSessionProfileId`), so after a rebind the counter is
  the NEW profile's, and an unbound agent has no per-profile counter at all. The pinned grant itself is already
  narrowed to what the new profile allows, and an unbound agent's grant is cleared, so no send is possible without one.
- The boot migration (`setup/seed.ts`) rebinds a pristine, never-customised Platform home; such a home has no
  grant-holding session because `mailAccess` is human-set on a Profile and the bundled profiles carry none. It goes
  through the same chokepoint anyway.

## Do not

- Do not change an existing agent's `agents.profile_id` anywhere except `Db.updateAgent`, and do not call
  `narrowSessionMailAccessForAgent` from the callers instead of the chokepoint (it is `private` so the type system
  holds this): a caller added later would forget it.
- Do not replace the intersection with a copy of the new profile's grant: that turns a rebind into a live widening.
- Do not split the profile_id write from the narrowing into separate transactions, and do not notify before the commit.
- Do not restrict the narrowing to live sessions: a resumed session reads the pinned row.
