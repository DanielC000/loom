/**
 * Before yarn or pnpm installs, ask it where its settings would make it write, and refuse when that leads out of
 * the worktree. The manager's own answer covers every file and variable it reads, which no copy of its config
 * reader does. npm needs no question: `provision-npm-env.ts` restates what would move it.
 */
import fsp from "node:fs/promises";
import path from "node:path";
import type { PackageManager } from "./provision-root.js";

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
}

/** Runs `command` as an install is run, within `timeoutMs`. */
export type Ask = (command: string, timeoutMs: number) => Promise<AskResult>;

/** The settings each manager is asked for: each names a folder it writes to, and yarn's mirror one it also
 *  deletes from. */
const ASKED: Record<"pnpm" | "yarn", readonly string[]> = {
  pnpm: ["modules-dir", "virtual-store-dir"],
  yarn: ["yarn-offline-mirror"],
};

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
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e]/.test(last)) return { kind: "control characters" };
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

/** Does `value`, as `manager` reads it in `worktreePath`, stay inside it? `false` when that cannot be told. */
export async function staysInWorktree(
  value: string, manager: PackageManager, worktreePath: string, env: NodeJS.ProcessEnv,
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
  const [root, real] = await Promise.all([realAsFarAsItGoes(path.resolve(worktreePath)), realAsFarAsItGoes(target)]);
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
  const late = (command: string): string =>
    `\`${command}\` did not answer within the ${budgetMs}ms all these questions share`;

  /** The child's answer, or why there is none. */
  const run = async (command: string): Promise<{ stdout: string } | { why: string }> => {
    const left = deadline - Date.now();
    if (left <= 0) return { why: late(command) };
    const res = await ask(command, left);
    if (res.ok) return { stdout: res.stdout ?? "" };
    const still = res.unconfirmed ? "; its process tree could not be confirmed dead" : "";
    if (res.timedOut) return { why: `${late(command)}${still}` };
    return {
      why: `\`${command}\` failed (exit ${res.code ?? "unknown"}), so where ${manager} would write is unknown; `
        + "its output is withheld, since it can hold tokens",
    };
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
    const { value } = answer;
    if (value === "") continue;
    let timer: NodeJS.Timeout | undefined;
    const bound = new Promise<typeof LATE>((resolve) => {
      timer = setTimeout(() => resolve(LATE), Math.max(0, deadline - Date.now()));
    });
    const stays = await Promise.race([staysInWorktree(value, manager, worktreePath, env), bound]);
    clearTimeout(timer);
    if (stays === LATE) return `the folder ${manager}'s \`${key}\` names could not be checked within ${budgetMs}ms`;
    if (!stays) {
      return `${manager}'s \`${key}\` leads outside the worktree (see \`${command}\`); `
        + "remove or change that setting to let Loom install here";
    }
  }
  return null;
}
