// The owner's own "Restricted tools" choice for a Companion: what a re-pin applies, and the two notices.
// No runtime imports, so `db.ts` can use it without a cycle.
import type { RestrictedChoice } from "@loom/shared";

/** app_meta marker: existing Companion rows have been read into a stored choice. */
export const RESTRICTED_CHOICE_SEEDED_KEY = "companion_restricted_choice_seeded";

/**
 * What a re-pin writes: the owner's choice when there is one, else the profile's flag. 'ask' holds OFF,
 * which is what that row ran with when the question was raised.
 *
 * @decision 2f59c92e — never let the profile's value override a stored 'on' or 'off' here.
 */
export function effectiveRestrictedTools(choice: RestrictedChoice | null, profileRestricted: boolean): boolean {
  if (choice === "on") return true;
  if (choice === "off" || choice === "ask") return false;
  return profileRestricted;
}

const WHERE = "on the Companion page, under Manage, Trust, \"Restrict tools\"";

/** `profileOn` is the profile's flag NOW: a notice filed late must not claim what no longer holds. */
export function restrictionAskNotice(name: string, profileOn: boolean): { title: string; body: string } {
  return {
    title: `"${name}": choose whether it runs with restricted tools`,
    body: profileOn
      ? `"${name}" runs with unrestricted tools, but its profile says restricted. Nothing has changed: it stays unrestricted until you answer. Answer ${WHERE}.`
      : `"${name}" runs with unrestricted tools. Whether it should is still open since Loom was updated, when its profile said restricted. It stays unrestricted until you answer, unless its profile switches restriction on again. Answer ${WHERE}.`,
  };
}

/** An open question that found the row restricted: an earlier version of Loom switched it on meanwhile. */
export function restrictionAnsweredNotice(name: string, followsProfile: boolean): { title: string; body: string } {
  const how = followsProfile ? "It follows its profile, which says restricted." : `It is kept as your own "on".`;
  return {
    title: `"${name}": it stays restricted`,
    // Never "you were asked": the question may never have had a notice.
    body: `It was still open whether "${name}" runs with restricted tools. Since then they were switched on for it while an earlier version of Loom ran, so it stays restricted and the question is closed. ${how} To change this, switch "Restricted tools" off ${WHERE}.`,
  };
}

/** A codex Companion moved to claude and restricted by that start, which may have been a start by hand. */
export function restrictionForcedNotice(name: string, chosenOn: boolean): { title: string; body: string } {
  const why = chosenOn ? "as you chose" : "because its profile says restricted";
  return {
    title: `"${name}": it now runs with restricted tools`,
    body: `"${name}" ran on codex, which can't remove single tools. It has now been started on claude, with "Restricted tools" switched on for it ${why}. To change this, switch "Restricted tools" off ${WHERE}; that applies from its next start.`,
  };
}

const utcMinute = (iso: string): string => `${iso.slice(0, 16).replace("T", " ")} UTC`;

export interface RestrictionLapse {
  /** What lapsed: the owner's own 'off', or the question still open. */
  was: "off" | "ask";
  /** When the owner set that 'off'. */
  setAt: string | null;
  lapsedAt: string;
  /** The profile that now gives the Companion the flag, and who made the change. */
  profileName: string;
  by: string | undefined;
}

export function restrictionLapsedNotice(name: string, live: boolean, codex: boolean, l: RestrictionLapse): { title: string; body: string } {
  const what = l.was === "off"
    ? `The "off" you set for "${name}"${l.setAt ? ` on ${utcMinute(l.setAt)}` : ""} was cleared`
    : `The open question about "${name}" was dropped`;
  // The lapse writes no codex row; its next start reads the profile then, so a flag gone off again frees it.
  const when = codex
    ? "It runs on codex, which can't remove single tools, so nothing changes for now. At its next start it comes up on claude, restricted, as long as the profile still says so."
    : live
      ? "The running session keeps its current tools; the restriction applies from its next start."
      : "The restriction applies from its next start.";
  // The page shows a codex row's box as off already, so it can't send "off" until the row runs on claude.
  const how = codex
    ? `Once it runs on claude you can switch "Restricted tools" off ${WHERE}; that applies from the start after.`
    : `To keep it unrestricted, switch "Restricted tools" off ${WHERE}.`;
  return {
    title: codex ? `"${name}": its profile now says restricted tools` : `"${name}": its profile switched restricted tools on`,
    body: `${what} on ${utcMinute(l.lapsedAt)}: the profile "${l.profileName}" now switches "Restricted tools" on for it (changed by ${l.by ?? "an unknown writer"}). It follows the profile now. ${when} ${how}`,
  };
}
