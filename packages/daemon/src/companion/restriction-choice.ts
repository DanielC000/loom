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
    body: `You were asked whether "${name}" runs with restricted tools. Since then they were switched on for it while an earlier version of Loom ran, so it stays restricted and the question is closed. ${how} To change this, switch "Restricted tools" off ${WHERE}.`,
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
  // A codex Companion's next start is on claude, with the row as it is and no engine id yet, so no re-pin.
  const when = codex
    ? "It runs on codex, which can't remove single tools, so nothing changes for now. At its next start it comes up on claude, still unrestricted. It follows the profile at the latest from the daemon start after that, or once it is recycled."
    : live
      ? "The running session keeps its current tools; the restriction applies from its next start."
      : "The restriction applies from its next start.";
  return {
    title: codex ? `"${name}": its profile now says restricted tools` : `"${name}": its profile switched restricted tools on`,
    body: `${what} on ${utcMinute(l.lapsedAt)}: the profile "${l.profileName}" now switches "Restricted tools" on for it (changed by ${l.by ?? "an unknown writer"}). It follows the profile now. ${when} To keep it unrestricted, switch "Restricted tools" off ${WHERE}.`,
  };
}
