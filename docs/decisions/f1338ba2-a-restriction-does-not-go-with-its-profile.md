# f1338ba2: a restriction does not go with its profile

Deleting a profile left its agents naming a row that was gone, and "no profile" means unrestricted. So every later new start was unrestricted (keyed runs with outside text included), and a re-pin lifted the restriction from a session that had it. A grant may go with its profile; a restriction must not.

## The rule

- `Db.deleteProfile`, the one delete, refuses (`RestrictedProfileInUseError`) a profile with "Restricted tools" on that any agent names, agents of archived projects included. It reads only the flag's column; a read that throws aborts the delete. The check and the delete are one transaction with no await between them.
- What the owner sees: a 409 (the page's alert), and the same text from the Lead's and a manager's `profile_delete`. It names up to five agents, counts the rest, and gives the ways out. On those two tools the caca806c grant predicate is checked first: for an agent that carries its own grant it answers instead, with no names.
- Switched on, or an agent bound, after the owner loaded the page: the delete is refused with that message. Switched off meanwhile: it deletes.
- A profile that is gone anyway (deleted before this rule, or by an older Loom): at a re-pin, and at the Companion route's "use the profile's setting", the ROW's value stands in for the profile's flag (`Db.isAgentProfileMissing`: the id is set and no row has it). The owner's "on" and "off" still win. A lookup that throws refuses, as before.
- The web labels such an agent "profile deleted", without saying it was restricted: Loom cannot know.

## Why this is not against caca806c

caca806c keeps the human routes out of ITS two predicates, which guard an agent's own credential grants against widening by something a human did knowingly. This is a third rule with another reason: nobody was told at the delete that agents lose a protection, and both ways out are one step away. The human stays exempt from the grant predicates.

## Nobody is locked out

- The "Restricted tools" checkbox is in the same editor as Delete, so wherever the page offers a delete it offers that way out. Companion rigs are hidden from the profile list and have no delete there.
- A bundled profile: switch the flag off and delete (it is re-seeded at the next start under a new id), or use "Reset to bundled", which needs no delete.
- An archived project can always be restored; deleting the project removes its agents and frees the profile.
- The setup surface has no profile delete. The retired-operator boot step deletes only an unbound rig.

## Do not

- Do not delete from `profiles` around `Db.deleteProfile`, and do not add a force flag: both ways out are explicit and audited.
- Do not key "profile is gone" on a null profile id. Null is the owner's rebind to nothing, and a re-pin follows it.
- Do not restrict an agent that already dangles by itself: the deleted profile's flag cannot be known.
- Do not say an agent "was restricted" where only the missing profile is known.

## What stays open

- A NEW session, a keyed run included, of an agent that dangles already starts unrestricted.
- A new worker of such an agent no longer counts as restricted in `defaultHarnessForSpawn`, so a codex default may apply to it. That is worse than unrestricted on claude: no later re-pin can restrict a codex row.
- A codex row that is restricted and whose profile is gone: a re-pin or live upgrade is now REFUSED with the codex reason, where before it went through and lifted the restriction. The automatic upgrade on enable logs a warning and the Companion stays as it runs.
- The one-time `migrateSetupHomeToLead` could drop a restriction ticked on the Setup profile. Since `bc00728b` it upgrades only an untouched Setup home, and an install that lost its restriction before gets one inbox notice. That record names the gaps of the notice.
- A manager, worker or Lead row held restricted by a deleted profile has no switch: bind the agent to another profile and re-pin, or start a new session.
- Human, Setup and Lead can still rebind an agent to nothing or to an unrestricted profile, or turn the flag off, and then delete. Each is its own audited act.
- An older Loom deletes without refusing, and its re-pin lifts.

Tests: `packages/daemon/test/restricted-profile-delete.mjs`.
