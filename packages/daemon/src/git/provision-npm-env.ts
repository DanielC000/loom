/**
 * Which `npm_config_*`, `pnpm_config_*` and yarn protection variables an install or a build is given. The first
 * two are the settings of an `.npmrc` by another route: {@link MOVES_THE_INSTALL} is withheld because it moves
 * where a manager writes, and every other name passes.
 *
 * A name is compared without its prefix, in any case and with every `-` and `_` removed, since the managers
 * accept several spellings.
 */
// @decision 4b4d0194 — withhold only the names that move a write or delete out of the worktree: the environment
// is the owner's, and dropping their other settings breaks or changes installs.

/** Each moves a write or a delete out of the worktree. */
const MOVES_THE_INSTALL = [
  "global", "location", "modules_dir", "virtual_store_dir", "yarn_offline_mirror", "yarn_offline_mirror_pruning",
  "workspace_dir", "dir", "lockfile_dir",
];

const canonical = (name: string): string => name.toLowerCase().replace(/[-_]/g, "");
const MOVES = new Set(MOVES_THE_INSTALL.map(canonical));

const PREFIX = /^p?npm_config_/i;

/** yarn variables that switch a protection on (yarn 1, then Berry), with the values that switch it on: passed
 *  so, although no rc file may set them. */
const YARN_PROTECTIONS = new Map<string, readonly string[]>([
  ["ignore_scripts", ["true", "1"]],
  ["enable_scripts", ["false", "0"]],
  ["enable_immutable_installs", ["true", "1"]],
  ["enable_hardened_mode", ["true", "1"]],
  ["checksum_behavior", ["throw"]],
  ["enable_network", ["false", "0"]],
].map(([name, values]) => [canonical(name as string), values as string[]]));

/** Does `YARN_<rest>=<value>` switch a protection ON? */
export function isYarnProtection(rest: string, value: string): boolean {
  return YARN_PROTECTIONS.get(canonical(rest))?.includes(value.toLowerCase()) ?? false;
}

/** May the variable `key` reach an install? Every name that is not a manager's setting may. */
export function isPassedToInstall(key: string): boolean {
  const prefix = PREFIX.exec(key);
  return !prefix || !MOVES.has(canonical(key.slice(prefix[0].length)));
}

/**
 * npm's `global` and `location` as the child is given them. A variable beats the project, user and global
 * files, so restating the defaults keeps npm in the worktree without reading any of them.
 */
export const RESTATED_DEFAULTS = { npm_config_global: "false", npm_config_location: "user" } as const;
