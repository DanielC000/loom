import { resolveHarnessConfig, type Agent, type Profile } from "@loom/shared";
import { neutraliseOneLineText, sliceByCodePoints } from "../sessions/neutralise-frames.js";

/**
 * What a person changed on the home operator's rig, and the words about it, for the one-time Platform Lead
 * upgrade (setup/seed.ts).
 *
 * @decision bc00728b — never upgrade a home over a changed setting, and judge the STORED columns, not the
 * parsed objects: an unreadable value reads there as "off" or "none" and would pass as shipped.
 */

/** The notice for an install upgraded over the restriction. One fixed id, left out of the agent's notice limit. */
export const LEAD_RESTRICTION_NOTICE_ID = "platform-lead-restriction-notice";

/**
 * `column` holds what was stored. `shipped` lists every form an untouched row may hold for "nothing set": the
 * value Loom writes, and each other form its readers take as the same. Anything else is a change.
 */
type FieldRule =
  | { column: string; shipped: readonly (string | number | null)[]; label: string }
  | { ignored: string };

/** The harness a row that names none runs on; storing it by name changes nothing. */
const BUILT_IN_HARNESS = resolveHarnessConfig(undefined, undefined).default;

const PROFILE_RULES = {
  // The restriction is first: it is listed first wherever these are named.
  restrictedTools: { column: "restricted_tools", shipped: [0], label: "\"Restricted tools\"" },
  role: { column: "role", shipped: ["setup"], label: "the role" },
  allowDelta: { column: "allow_delta", shipped: ["[]", ""], label: "the extra allowed tools" },
  // An empty list delivers every skill, as NULL does.
  skills: { column: "skills", shipped: [null, "[]"], label: "the chosen skills" },
  model: { column: "model", shipped: [null, ""], label: "the model" },
  harness: { column: "harness", shipped: [null, "", BUILT_IN_HARNESS], label: "the harness" },
  codexProvider: { column: "codex_provider", shipped: [null, ""], label: "the codex model provider" },
  browserTesting: { column: "browser_testing", shipped: [0], label: "browser testing" },
  documentConversion: { column: "document_conversion", shipped: [0], label: "document conversion" },
  mailAccess: { column: "mail_access", shipped: [null, "", "{\"folders\":[]}"], label: "mail access" },
  vaultWrite: { column: "vault_write", shipped: [0], label: "vault writing" },
  noCommit: { column: "no_commit", shipped: [0], label: "\"no commit\"" },
  name: { ignored: "the caller matches the profile by its name" },
  description: { ignored: "display only, and the shipped text has changed between versions" },
  icon: { ignored: "display only" },
} as const satisfies Record<keyof Omit<Profile, "id">, FieldRule>;

/** The agent's own settings stay with it through a rebind, so a Lead would hold them. */
const AGENT_RULES = {
  connections: { column: "connections", shipped: ["[]", ""], label: "connections" },
  capabilities: { column: "capabilities", shipped: ["[]", ""], label: "capabilities" },
  endpoint: { column: "endpoint", shipped: [0], label: "API access" },
  // Only a stored "on" reaches further. "off" widens nothing and stays with the agent through a rebind.
  remoteControl: { column: "remote_control", shipped: [null, "", "inherit", "off"], label: "Remote Control" },
  ioSchema: { ignored: "has no effect unless API access is on" },
  startupPrompt: { ignored: "the caller compares it with every shipped text" },
  profileId: { ignored: "the caller reads the profile it names" },
  name: { ignored: "only used to find the agent" },
  projectId: { ignored: "the home itself" },
  position: { ignored: "list order" },
} as const satisfies Record<keyof Omit<Agent, "id">, FieldRule>;

export type StoredRow = Readonly<Record<string, unknown>>;

function changed(rules: Record<string, FieldRule>, row: StoredRow): string[] {
  return Object.values(rules).flatMap((r) =>
    "ignored" in r || r.shipped.includes(row[r.column] as string | number | null) ? [] : [r.label]);
}

/** Labels of the profile settings that differ from the shipped Setup rig, the restriction first. */
export function changedProfileSettings(row: StoredRow): string[] {
  return changed(PROFILE_RULES, row);
}

/** Labels of the agent's own settings that a person set. */
export function changedAgentSettings(row: StoredRow): string[] {
  return changed(AGENT_RULES, row);
}

/** A name a person wrote, as it may appear in a card: one line, no live Loom frame, bounded. */
export function cardName(name: string): string {
  return sliceByCodePoints(neutraliseOneLineText(name), 80);
}

export interface LeadUpgradeOffer {
  agentName: string;
  promptChanged: boolean;
  /** The bound profile's name, or null with no (or a deleted) profile. */
  profileName: string | null;
  onSetupProfile: boolean;
  profileSettings: readonly string[];
  agentSettings: readonly string[];
  toolsRestricted: boolean;
  leadToolsRestricted: boolean;
  leadProfileName: string;
}

/** Why the agent was not upgraded, then what rebinding it by hand would change. */
export function offerCardExplanation(o: LeadUpgradeOffer): string {
  const agent = `"${cardName(o.agentName)}"`;
  const lead = `"${o.leadProfileName}"`;
  const reasons = [
    ...(o.promptChanged ? [`the startup prompt of your ${agent} agent has been customized`] : []),
    ...(o.onSetupProfile ? [] : [`your ${agent} agent is not on the "Setup Assistant" profile`]),
    ...(o.onSetupProfile && o.profileSettings.length > 0 ? [`these settings of its profile were changed: ${o.profileSettings.join(", ")}`] : []),
    ...(o.agentSettings.length > 0 ? [`your ${agent} agent has its own settings: ${o.agentSettings.join(", ")}`] : []),
  ];
  const parts = [`It was not upgraded automatically, because ${reasons.join("; and ")}. Nothing was changed.`];
  const dropped = o.profileSettings.filter((label) => label !== PROFILE_RULES.restrictedTools.label);
  const losses: string[] = [];
  if (o.toolsRestricted) {
    losses.push(o.leadToolsRestricted
      ? `- "Restricted tools" stays on, because ${lead} has it on too.`
      : `- THE TOOL RESTRICTION. "Restricted tools" is on for this agent now and off on ${lead}: the shell, file-writing and web tools come back.`);
  }
  if (dropped.length > 0) {
    const from = o.profileName === null ? "your profile" : `"${cardName(o.profileName)}"`;
    losses.push(`- What ${from} sets for ${dropped.join(", ")}: ${lead}'s own settings apply instead.`);
  }
  if (losses.length > 0) parts.push(`Before you opt in, know what rebinding to ${lead} changes:\n${losses.join("\n")}`);
  if (o.agentSettings.length > 0) parts.push(`The agent's own ${o.agentSettings.join(", ")} stay with it, so the Platform Lead would have them.`);
  return parts.join("\n\n");
}

/**
 * The notice for an install that was upgraded while the Setup profile restricted tools. `setupPrompt` closes it:
 * binding the agent back leaves it on the Lead's prompt, and the app shows the Setup one nowhere else.
 */
export function restrictionNoticeBody(n: { agentName: string; upgradedAt: string; ranRestricted: boolean; leadProfileName: string; setupPrompt: string }): string {
  const agent = `"${cardName(n.agentName)}"`;
  const lead = `"${cardName(n.leadProfileName)}"`;
  return [
    `Your "Setup Assistant" profile has "Restricted tools" switched on. Loom's one-time Platform Lead upgrade ran on this install on ${n.upgradedAt.slice(0, 10)}. Whether it moved your ${agent} agent or you had already done so, that agent is now on the ${lead} profile, which does not have it on: new sessions of this agent get shell, file-writing and web tools.`
      + (n.ranRestricted ? " An earlier session of this agent ran restricted." : ""),
    `Nothing has been changed now, and running sessions stay as they are. To restrict the agent, switch "Restricted tools" on for ${lead}. This applies to every agent on that profile, and a restricted Lead cannot write files, its resume notes included.`,
    `The other way is to bind the agent back to "Setup Assistant" on the Agents page. Its startup prompt then has to be Setup's again too: if the agent now carries the Lead's prompt, replace it with the one at the end of this notice.`,
    "If you meant the restriction to end here, dismiss this notice. It is filed once.",
    `Setup's startup prompt:\n\n${n.setupPrompt}`,
  ].join("\n\n");
}
