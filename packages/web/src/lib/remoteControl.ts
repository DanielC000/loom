// The Remote Control decision chain, as pure functions (card 3345bc27): which level decides, and the words
// for it. Kept free of React so test/remote-control.mjs can import it under bare node.
//
// @decision 64cba82c — "on" is a REQUEST, so it reads "On requested", never plain "On", wherever a RESULT is
// stated; and an `unknown` user value reads "your Claude default", never as Off.
import type { ProjectRemoteControlView, RemoteControlSetting } from "@loom/shared";

export type ChainLevel = "agent" | "project" | "user";
export type UserSetting = ProjectRemoteControlView["userSetting"];
/** How this agent's sessions relate to Codex, which has no Remote Control. */
export type CodexReach = "none" | "default" | "pinned";

export const SETTING_WORD: Record<RemoteControlSetting, string> = { inherit: "Inherit", on: "On", off: "Off" };
export const USER_WORD: Record<UserSetting, string> = { on: "On", off: "Off", unknown: "Your Claude default" };

export interface ChainValues {
  /** Omitted on the project page, where no single agent is in view. */
  agent?: RemoteControlSetting;
  /** `undefined` on either = not read yet (or unreadable), so nothing may be claimed about it. */
  project: RemoteControlSetting | undefined;
  user: UserSetting | undefined;
}
export interface ChainOutcome {
  level: ChainLevel;
  value: UserSetting;
  /** The result line's words. */
  text: string;
}

const result = (v: "on" | "off") => (v === "on" ? "On requested" : "Off");

/** The first level that is set decides. `null` = a level that has to be known first is not. */
export function resolveChain({ agent, project, user }: ChainValues): ChainOutcome | null {
  if (agent === "on" || agent === "off") {
    const projectSets = project === "on" || project === "off";
    const below = projectSets ? project : project === "inherit" ? user : undefined;
    const name = projectSets ? "the project" : "your Claude settings";
    const why = below === undefined ? "this agent"
      : below === agent ? `this agent, same as ${name}` : `this agent overrides ${name}`;
    return { level: "agent", value: agent, text: `${result(agent)} (${why})` };
  }
  if (project === undefined) return null;
  if (project !== "inherit") {
    return { level: "project", value: project, text: agent === undefined
      ? `${result(project)} (this project)` : `Inherit: ${result(project)} (from this project)` };
  }
  if (user === undefined) return null;
  return { level: "user", value: user, text: user === "unknown"
    ? "Inherit: your Claude default" : `Inherit: ${result(user)} (from your Claude settings)` };
}

/**
 * `pinned`: the profile itself names codex. `default`: only the project/platform default does, which a spawn
 * may still skip for an agent codex can't serve, so the UI must not state it as certain.
 */
export function codexReach(
  profile: { harness?: "claude" | "codex" | null } | undefined, defaultHarness: "claude" | "codex" | undefined,
): CodexReach {
  if (profile?.harness) return profile.harness === "codex" ? "pinned" : "none";
  return defaultHarness === "codex" ? "default" : "none";
}
