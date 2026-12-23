/**
 * Before yarn or pnpm installs, ask it where its settings would make it write, and refuse when that leads out of
 * the worktree. The manager's own answer covers every file and variable it reads, which no copy of its config
 * reader does. npm needs no question: `provision-npm-env.ts` restates what would move it.
 */
import fsp from "node:fs/promises";
import path from "node:path";
import { gatedReader, PlanStopped, type Read } from "./provision-reads.js";
import { PROVISION_PLAN_TIMEOUT_MS, type PackageManager } from "./provision-root.js";
import { readWorkspaceFile, WORKSPACE_FILE, workspaceSetting } from "./provision-workspace-yaml.js";

// @decision 4b4d0194 — ask with the install's own command shape, environment and runner (add no variable to the
// question), refuse whatever is not one plain answer, and never put an answer or the child's output in a reason or
// a log.

/** The one shape of every command a manager is run with here. `isolationArg` goes BEFORE the manager's command:
 *  after it, pnpm hands it to a script. */
export function managerCommand(manager: PackageManager, isolationArg: string | undefined, rest: string): string {
  return `${manager} ${isolationArg ? `${isolationArg} ` : ""}${rest}`;
}

export interface AskResult {
  ok: boolean;
  stdout?: string;
  code?: number | null;
  timedOut?: boolean;
  /** The timed-out tree could not be confirmed dead. */
  unconfirmed?: boolean;
  /** More came on stdout than `stdout` keeps, so its start is gone. */
  cut?: boolean;
}

/** Runs `command` as an install is run, within `timeoutMs`. */
export type Ask = (command: string, timeoutMs: number) => Promise<AskResult>;

/** The settings each manager is asked for: each names a folder it writes to, and yarn's mirror one it also
 *  deletes from. */
const ASKED: Record<"pnpm" | "yarn", readonly string[]> = {
  pnpm: ["modules-dir", "virtual-store-dir", "lockfile-dir"],
  yarn: ["yarn-offline-mirror"],
};
/** Judged in pnpm's workspace file only, and not asked: it does there what `lockfile-dir` does. */
const FILE_ONLY = ["workspace-dir"] as const;
/** All the read gate may say of a read made to judge an answer: its folder can be the answer. */
const ANSWERED_LABEL = "a folder read for a package manager's setting";

/** pnpm expands `~/`; yarn takes it literally and answers with an absolute path. */
const HOME_PREFIX = /^~(?=$|[\\/])/;
/** What a user changes when a manager answers in JSON. yarn takes this switch only from a `.yarnrc`. */
const JSON_SETTING: Record<"pnpm" | "yarn", string> = {
  pnpm: "remove `json=true` from your .npmrc, or unset `npm_config_json` and `pnpm_config_json`",
  yarn: "remove `--json` or `--config.json` from the .yarnrc files",
};
/** An answer longer than this cannot be told from a truncated one. */
const MAX_ANSWER_CHARS = 2000;

/** What yarn 1 puts before a line (line clear, cursor column, colour) and after it when colour is forced. */
const CODES_BEFORE = /^(?:\u001b\[(?:2K|1G|[\d;]*m))+/;
const COLOUR_AFTER = /(?:\u001b\[[\d;]*m)+$/;
const ABSOLUTE = /^(?:[\\/]|[a-z]:[\\/]|~[\\/])/i;
const CLIMBS = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
const QUOTED = "a quoted or JSON answer";

/** The value printed, `""` for unset; or, when there is not one plain answer, what kind of thing came. */
type Answer = { value: string } | { kind: string };

/**
 * Reads what `config get` printed. The answer is the last non-empty line, since notices may come before it; a
 * relative path with a space cannot be told from a notice.
 */
function readAnswer(stdout: string): Answer {
  const lines = stdout.split(/\r?\n/)
    .map((line) => line.replace(CODES_BEFORE, "").replace(COLOUR_AFTER, "").trimEnd())
    .filter((line) => line !== "");
  const last = lines.pop();
  if (last === undefined) return { value: "" };
  // a value with a line break prints as several lines, and only the first says where it starts
  if (lines.some((line) => ABSOLUTE.test(line) || CLIMBS.test(line))) return { kind: "several lines holding a path" };
  if (last === "undefined") return { value: "" };
  // a box is how a notice is drawn, wherever its text lands
  if ([...lines, last].some((line) => /[\u2500-\u257f]/.test(line))) return { kind: "a boxed notice" };
  if (last.length > MAX_ANSWER_CHARS) return { kind: "an overlong line" };
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(last)) return { kind: "control characters" };
  // no absolute path starts like this; a name may hold or end with these, so only a relative one is held to its end
  if (/^["'{[]/.test(last)) return { kind: QUOTED };
  if (ABSOLUTE.test(last)) return { value: last };
  if (/["'}\]]$/.test(last)) return { kind: QUOTED };
  return /\s/.test(last) ? { kind: "words that are not one path" } : { value: last };
}

/** {@link readAnswer}'s value, or `null`. */
export function plainAnswer(stdout: string): string | null {
  const answer = readAnswer(stdout);
  return "value" in answer ? answer.value : null;
}

const LATE = Symbol("late");

/** `file` with links resolved, as far as it exists; `null` when that cannot be found out. */
async function realAsFarAsItGoes(file: string): Promise<string | null> {
  const rest: string[] = [];
  for (let at = file; ; at = path.dirname(at)) {
    try {
      await fsp.lstat(at);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if ((code !== "ENOENT" && code !== "ENOTDIR") || path.dirname(at) === at) return null;
      rest.unshift(path.basename(at));
      continue;
    }
    // something is there: a link that cannot be followed leads who knows where
    return fsp.realpath(at).then((real) => path.join(real, ...rest), () => null);
  }
}

/** Does `value`, as `manager` reads it in `worktreePath`, stay inside it? `false` when that cannot be told.
 *  Its disk reads go through `read`. */
export async function staysInWorktree(
  value: string, manager: PackageManager, worktreePath: string, env: NodeJS.ProcessEnv,
  read: Read = (_folder, op) => op(),
): Promise<boolean> {
  const win = process.platform === "win32";
  // drive-relative: it means the drive's current folder, which nothing here knows
  if (win && /^[a-z]:(?![\\/])/i.test(value)) return false;
  const home = Object.entries(env)
    .find(([key]) => (win ? key.toUpperCase() === "USERPROFILE" : key === "HOME"))?.[1];
  let written = value;
  if (manager === "pnpm" && HOME_PREFIX.test(value)) {
    if (!home) return false;
    written = path.join(home, value.slice(1));
  }
  const target = path.resolve(worktreePath, win ? written.replace(/^\\\\\?\\(?=[a-z]:)/i, "") : written);
  // one after the other: a stalled folder must hold one of the gate's places, not two
  const root = await read(worktreePath, () => realAsFarAsItGoes(path.resolve(worktreePath)));
  const real = await read(target, () => realAsFarAsItGoes(target));
  if (root === null || real === null) return false;
  const fold = (file: string): string => (win ? file.toLowerCase() : file);
  const from = path.relative(fold(root), fold(real));
  return from !== ".." && !from.startsWith(`..${path.sep}`) && !path.isAbsolute(from);
}

/**
 * Why `manager` must not install in `worktreePath`, or `null`. All its questions share `budgetMs`: a pnpm that
 * `package.json` names another version of fetches it first, as the install would. `ask` null asks nothing.
 */
export async function askedSettingsReason(
  manager: PackageManager, isolationArg: string | undefined, worktreePath: string, env: NodeJS.ProcessEnv,
  ask: Ask | null, budgetMs: number,
): Promise<string | null> {
  if (manager === "npm" || !ask) return null;
  // eslint-disable-next-line no-console
  console.log(`[worktree:provision:ASK] ${manager} for ${worktreePath}: reading its settings before the install, `
    + `waiting up to ${budgetMs}ms (it may first fetch the version package.json names)`);
  const deadline = Date.now() + budgetMs;
  const usedUp = `the ${budgetMs}ms all these questions share were used up`;
  const late = (command: string): string =>
    `\`${command}\` did not answer within the ${budgetMs}ms all these questions share`;

  /** The child's answer, or why there is none. */
  const run = async (command: string): Promise<{ stdout: string } | { why: string }> => {
    const left = deadline - Date.now();
    if (left <= 0) return { why: `\`${command}\` was not asked: ${usedUp}` };
    const res = await ask(command, left);
    if (res.ok && res.cut) {
      return {
        why: `\`${command}\` printed an answer too long to be kept, so where ${manager} would write is unknown; `
          + "its output is withheld, since it can hold tokens"
          + (manager === "pnpm" ? "; output printed by a .pnpmfile.cjs can cause this" : ""),
      };
    }
    if (res.ok) return { stdout: res.stdout ?? "" };
    const still = res.unconfirmed ? "; its process tree could not be confirmed dead" : "";
    if (res.timedOut) return { why: `${late(command)}${still}` };
    return {
      why: `\`${command}\` failed (exit ${res.code ?? "unknown"}), so where ${manager} would write is unknown; `
        + "its output is withheld, since it can hold tokens",
    };
  };

  /**
   * `look` through the planner's own gate, within what is left of the budget; else why `what` was not looked at.
   * A read waits for a place, so healthy installs side by side are not refused.
   *
   * @decision 4b4d0194 — never show the gate's own message here: the folder it names can be the answer.
   */
  const gated = async <T>(
    what: string, look: (read: Read) => Promise<T>, label?: string,
  ): Promise<{ seen: T } | { why: string }> => {
    const left = deadline - Date.now();
    if (left <= 0) return { why: `${what} was not checked: ${usedUp}` };
    let over = false;
    const read = gatedReader(PROVISION_PLAN_TIMEOUT_MS, () => over, () => {}, label);
    let timer: NodeJS.Timeout | undefined;
    const bound = new Promise<typeof LATE>((resolve) => { timer = setTimeout(() => resolve(LATE), left); });
    try {
      const seen = await Promise.race([look(read), bound]);
      if (seen !== LATE) return { seen };
      return { why: `${what} could not be checked within the ${budgetMs}ms all these questions share` };
    } catch (err) {
      if (!(err instanceof PlanStopped)) throw err;
      return { why: `${what} was not checked: a read of it, or of another folder, has stalled` };
    } finally {
      over = true;
      clearTimeout(timer);
    }
  };

  /** Why the folder `value` names is refused, or `null`; `where` says where the setting is to be found. */
  const judged = async (key: string, value: string, where: string): Promise<string | null> => {
    const got = await gated(`the folder ${manager}'s \`${key}\` names`,
      (read) => staysInWorktree(value, manager, worktreePath, env, read), ANSWERED_LABEL);
    if ("why" in got) return got.why;
    return got.seen ? null
      : `${manager}'s \`${key}\` leads outside the worktree (see ${where}); remove or change that setting to let Loom install here`;
  };

  // @decision 4b4d0194 — judge pnpm's workspace file whatever the question answered: an affected pnpm answers
  // another source's value, or nothing, and installs by the file.
  let workspace: string | undefined;
  const workspaceReason = async (key: string): Promise<string | null> => {
    if (workspace === undefined) {
      const got = await gated(`the worktree's ${WORKSPACE_FILE}`, (read) => readWorkspaceFile(worktreePath, read));
      if ("why" in got) return got.why;
      if (got.seen === null) return `the worktree's ${WORKSPACE_FILE} cannot be read, so what it sets is unknown`;
      workspace = got.seen;
    }
    const setting = workspaceSetting(workspace, key);
    if (setting.state === "unclear") {
      return `${manager} may not report \`${key}\`, and it could not be read from ${WORKSPACE_FILE}; `
        + "write it there once, as one plain `key: value` line, and remove every other mention of the word, "
        + "or remove every mention of it";
    }
    return setting.state === "value" ? judged(key, setting.value, WORKSPACE_FILE) : null;
  };

  if (manager === "yarn") {
    const command = managerCommand(manager, isolationArg, "--version");
    const got = await run(command);
    if ("why" in got) return got.why;
    const version = /^(\d+)\.\d+\.\d+(?:[-+]\S*)?$/.exec(plainAnswer(got.stdout) ?? "");
    if (!version) return `\`${command}\` did not print a version, so how yarn reads its settings is unknown`;
    // Berry reads no `.npmrc`, and its own settings file is judged by name (`provision-yarnrc.ts`)
    if (Number(version[1]) >= 2) return null;
  }

  // an isolated pnpm takes nothing from a workspace file above, and the worktree then has none of its own
  const readsWorkspaceFile = manager === "pnpm" && !isolationArg;
  for (const key of ASKED[manager]) {
    const command = managerCommand(manager, isolationArg, `config get ${key}`);
    const got = await run(command);
    if ("why" in got) return got.why;
    const answer = readAnswer(got.stdout);
    if (!("value" in answer)) {
      return `\`${command}\` did not print one plain path (it printed ${answer.kind}), so where ${manager} would write `
        + "is unknown"
        + (answer.kind === QUOTED ? `; a \`json\` setting does this: ${JSON_SETTING[manager]} to let Loom install here` : "");
    }
    const why = (answer.value === "" ? null : await judged(key, answer.value, `\`${command}\``))
      ?? (readsWorkspaceFile ? await workspaceReason(key) : null);
    if (why) return why;
  }
  if (readsWorkspaceFile) {
    for (const key of FILE_ONLY) {
      const why = await workspaceReason(key);
      if (why) return why;
    }
  }
  return null;
}
