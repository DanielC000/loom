/**
 * Settings that keep a git call on somebody else's repository from starting a program that repository names.
 * Pure values, so any git construction site may use them.
 *
 * @decision 81ed9147 — never use the network switches on a call that pushes or fetches for the owner.
 */
import { deleteEnvKeys } from "./bounded.js";

/** Client-side hook events. `core.hooksPath` does not stop a config-based hook (`hook.<name>.command`). */
const HOOK_EVENTS = [
  "applypatch-msg", "pre-applypatch", "post-applypatch", "pre-commit", "pre-merge-commit", "prepare-commit-msg", "commit-msg",
  "post-commit", "pre-rebase", "post-checkout", "post-merge", "post-rewrite", "pre-auto-gc", "post-index-change",
  "reference-transaction", "fsmonitor-watchman",
];

/** By event (git 2.55 and later): also covers a hook added after the names were listed. */
export const HOOK_EVENTS_OFF: string[] = HOOK_EVENTS.map((event) => `hook.${event}.enabled=false`);

/** By name (git 2.54 too). `null`: `-c` splits at the first `=`, so this name cannot be spelled. */
export function hookNameOff(name: string): string | null {
  return /[=\p{Cc}\uFFFD]/u.test(name) ? null : `hook.${name}.enabled=false`;
}

/** `-c` settings for a call that needs no network. The repository must not strip the two variables below
 *  from the processes git starts (Windows `core.unsetenvvars`). */
export const NO_NETWORK_CONFIG: string[] = ["core.unsetenvvars=PERL5LIB"];

/** `env` with lazy fetching off and every transport refused. Both stay though either stops a fetch on a new
 *  git: an older one does not know the first, and the second is what still holds then. */
export function withoutNetwork(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const out = { ...env };
  deleteEnvKeys(out, ["GIT_NO_LAZY_FETCH", "GIT_ALLOW_PROTOCOL"]);
  return { ...out, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "none" };
}
