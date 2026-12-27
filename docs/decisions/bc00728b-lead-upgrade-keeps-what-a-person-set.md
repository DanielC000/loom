# bc00728b: the Platform Lead upgrade keeps what a person set

`migrateSetupHomeToLead` judged the home "pristine" by the Setup profile's name and the agent's prompt, then rebound the agent. Every other setting of that profile stopped applying, "Restricted tools" among them, and nobody was told.

## The rule

The home is upgraded only when all hold: the prompt is shipped text, the profile is named "Setup Assistant", every functional field of that profile holds its shipped value, and the agent has no connections, capabilities or API access of its own and no stored Remote Control "on" ("off" widens nothing). A shipped value includes every other stored form readers take as the same "nothing" (an empty string, `[]`, a column added later with its default). Anything else takes the customized path: the offer card, the Lead marker, the one-time marker. The field lists, each ignored field with its reason, are in `setup/lead-upgrade.ts`; `satisfies` makes a new `Profile` or `Agent` field undecidable by omission.

- The functional fields of the shipped Setup profile have never changed since it first shipped; only its description has. So a different value was chosen by somebody, and no version history is needed.
- The stored columns are judged, not the parsed objects. A bad connections or mail JSON, or a flag that is neither 0 nor 1, reads as "none" or "off" there.
- The offer card says why, and what rebinding by hand changes, the tool restriction first.

## Installs upgraded before this

`fileLeadRestrictionNoticeOnce` files one inbox `notice` (not a board card: somebody who never opens the Platform home's board has to hear it) when the "Setup Assistant" profile restricts tools, the agent is on an unrestricted profile of role `platform` (whatever it is called), the offer card was never filed, and the agent has a `setup`-role session older than the upgrade's marker (a fresh install, seeded as the Lead, has none). It changes nothing. The notice hangs on the latest such session, has a fixed id, and that id is left out of the agent's notice rate limit.

The notice names two ways out. Binding the agent back to "Setup Assistant" leaves it on the Lead's prompt, so the notice ends with Setup's own: it is about a thousand characters, and the app shows it nowhere else. It does not say Loom moved the agent, because an owner may have bound the Lead by hand before the upgrade's first boot.

The install is judged once: the key is written whether or not a notice is filed, but only after the judgement could be made. No home, no upgrade marker, no resolvable agent or a read that throws leaves it for a later boot.

## Do not

- Do not judge "a person changed it" from `base_snapshot`: rows older than it were given the then-shipped text, so an old description reads as edited.
- Do not judge the parsed `Profile` or `Agent`: an unreadable value would pass as shipped.
- Do not ask the notice's question again at a later boot. A restriction ticked on the then unused Setup profile would read as one the upgrade dropped.
- Do not rebind or restrict an already upgraded install: the owner decides.

## What stays open

- A restricted "Setup Assistant" profile that was renamed or deleted after the upgrade gets no notice, even with a restricted earlier session: the boot has seeded a new unrestricted one by then, profiles carry no creation time, and that cannot be told from an owner who switched the restriction off on the unused profile.
- A home whose offer card stands and whose owner has rebound the agent by hand gets no notice, and a card filed before this change does not name the loss.
- When the restriction was switched on cannot be known. With the earlier sessions deleted, no notice is filed; deleting the session a filed notice hangs on removes the notice with it.
- A "Platform-lead" profile the owner edited is what the agent inherits, unchecked.
- The Rust port has the same upgrade without this rule.

Tests: `packages/daemon/test/setup-lead-upgrade-settings.mjs`.
