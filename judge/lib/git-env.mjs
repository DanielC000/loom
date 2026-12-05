// The one place the judge decides which ambient git env a host may NOT leak into a verdict.
// Stripped: anything that redirects which repo git acts on, who it commits as, which program it execs for auth/transport/editing/paging,
// or how it prompts. The TS daemon sets GIT_TERMINAL_PROMPT/GCM_INTERACTIVE/LC_ALL/LANG itself on its network paths and pins GIT_DIR/GIT_WORK_TREE
// itself on its local reads, so stripping the ambient copies masks nothing it relies on. Mirrors the TS strip lists (git/bounded.ts GIT_ENV_STRIP_KEYS,
// GIT_ENV_REPO_LOCATION_KEYS) plus the config, identity and test-hook keys. Left alone: HOME/XDG_CONFIG_HOME, PATH and GIT_EXEC_PATH, and the SYSTEM gitconfig
// (so autocrlf matches the gate host). The GLOBAL gitconfig is pinned empty for the judge's own helpers (scrubProcessGitEnv), as the daemon child's sandbox HOME already does.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const HOSTILE_GIT_ENV = new RegExp(
  "^(" + [
    "GIT_TEST_.*", "GIT_CONFIG_NOSYSTEM", "GIT_NO_REPLACE_OBJECTS", "GIT_REPLACE_REF_BASE", "GIT_GRAFT_FILE", "GIT_ATTR_SOURCE", "EDITOR", "VISUAL", "PAGER",
    "GIT_ASKPASS", "SSH_ASKPASS", "GIT_SSH", "GIT_SSH_COMMAND", "GIT_SSH_VARIANT", "GIT_PROXY_COMMAND", "GIT_TERMINAL_PROMPT", "GCM_INTERACTIVE",
    "GIT_CONFIG", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_KEY_\\d+", "GIT_CONFIG_VALUE_\\d+",
    "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE",
    "GIT_CEILING_DIRECTORIES", "GIT_DISCOVERY_ACROSS_FILESYSTEM", "GIT_TEMPLATE_DIR",
    "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_AUTHOR_DATE", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "GIT_COMMITTER_DATE", "EMAIL",
    "GIT_EDITOR", "GIT_SEQUENCE_EDITOR", "GIT_PAGER", "GIT_EXTERNAL_DIFF", "GIT_MERGE_AUTOEDIT",
  ].join("|") + ")$",
);

export const isHostileGitEnvKey = (k) => HOSTILE_GIT_ENV.test(k) || (process.platform === "win32" && HOSTILE_GIT_ENV.test(k.toUpperCase()));

/** A copy of `env` without the hostile git keys. */
export function scrubGitEnv(env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) if (!isHostileGitEnvKey(k)) out[k] = v;
  return out;
}

const EMPTY_GLOBAL_CONFIG = path.join(os.tmpdir(), "lj-empty-gitconfig");

/** Scrub this process's own env in place and point the global gitconfig at an empty judge-owned file, so every child (shard, mutant run) and every `execFileSync("git")` helper inherits the clean one. The daemon child's env builder strips GIT_CONFIG_GLOBAL again. */
export function scrubProcessGitEnv() {
  for (const k of Object.keys(process.env)) if (isHostileGitEnvKey(k)) delete process.env[k];
  fs.closeSync(fs.openSync(EMPTY_GLOBAL_CONFIG, "a"));
  process.env.GIT_CONFIG_GLOBAL = EMPTY_GLOBAL_CONFIG;
}
