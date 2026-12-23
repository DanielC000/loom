import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readBoundedRegularFile } from "../fs-bounded-read.js";
import { scrub } from "./provision-mask.js";
import { PlanStopped, type Read } from "./provision-reads.js";

/**
 * What a `.npmrc` in a folder ABOVE a worktree does to yarn 1 that asking yarn does not show
 * (`provision-ask.ts`): it chooses the program for every script, or gives scripts variables. The user's own
 * file, in a home folder, is not looked at: what it chooses is theirs. Only key names are looked at: a value is
 * never parsed, kept or shown, since tokens live there.
 */
// @decision 4b4d0194 — never echo a line of the file. Which folders these files make yarn or pnpm write to is
// asked of the manager: do not add a setting that names a folder to this list instead.

const REFUSED_KEY = "script-shell";
const MAX_BYTES = 1024 * 1024;

/** A manager takes `script_shell` and `scriptshell` for the same key. */
const squeezed = (key: string): string => key.replace(/[-_]/g, "");

type Problem = { key: true } | { section: true } | { unreadable: true };

/** The first line of `text` that refuses yarn, read as `ini` reads it. */
function firstRefused(text: string): Problem | null {
  for (const line of text.split(/[\r\n]+/)) {
    // `trim` takes a byte-order mark too, as `ini`'s does
    const content = line.trim();
    if (content === "" || content.startsWith(";") || content.startsWith("#")) continue;
    // yarn takes a section's name as a setting, and `[env]` as variables for every script
    if (/^\[[^\]]*\]$/.test(content)) return { section: true };
    const equals = content.indexOf("=");
    let key = (equals < 0 ? content : content.slice(0, equals)).trim();
    // `ini` unquotes, unescapes and cuts comments out of a key: not repeated here
    if (/["'\\;#]/.test(key)) return { unreadable: true };
    if (key.length > 2 && key.endsWith("[]")) key = key.slice(0, -2);
    if (squeezed(key) === squeezed(REFUSED_KEY)) return { key: true };
  }
  return null;
}

function reason(file: string, problem: Problem): string {
  const where = `the file ${scrub(file)}`;
  if ("key" in problem) {
    return `${where} sets \`${REFUSED_KEY}\`, which chooses the program yarn runs scripts with; remove that line to let Loom install here`;
  }
  if ("section" in problem) return `${where} has a [section], which yarn reads as settings; remove it to let Loom install here`;
  return `${where} has a key with a quote, backslash, ';' or '#' in it; write it plainly to let Loom install here`;
}

async function rcProblem(file: string, gate: Read): Promise<string | null> {
  const folder = path.dirname(file);
  const cannot = `the file ${scrub(file)} cannot be read, so what it sets is unknown`;
  try {
    const stat = await gate(folder, () => fsp.stat(file));
    // a directory of this name sets nothing
    if (!stat.isFile()) return stat.isDirectory() ? null : cannot;
  } catch (err) {
    if (err instanceof PlanStopped) throw err;
    const code = (err as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? null : cannot;
  }
  // the managers follow a link, the bounded reader does not: resolve first
  const content = await gate(folder, async () => readBoundedRegularFile(await fsp.realpath(file), MAX_BYTES));
  if (!content.ok) return cannot;
  const problem = firstRefused(content.text);
  return problem ? reason(file, problem) : null;
}

/** Why yarn must not run below `above`, the folders over the worktree, or `null`. The home folder is the
 *  child's, and `os.homedir()` for one whose environment names none. */
export async function npmrcAboveRefusal(above: string[], env: NodeJS.ProcessEnv, gate: Read): Promise<string | null> {
  const win = process.platform === "win32";
  const fold = (file: string): string => (win ? file.toLowerCase() : file);
  const named = Object.entries(env).find(([key]) => (win ? key.toUpperCase() === "USERPROFILE" : key === "HOME"))?.[1];
  const homes = new Set<string>();
  for (const home of [named || os.homedir(), os.homedir()].map((dir) => path.resolve(dir))) {
    homes.add(fold(home));
    const real = await gate(home, () => fsp.realpath(home)).catch((err: unknown) => {
      if (err instanceof PlanStopped) throw err;
      return home;
    });
    homes.add(fold(real));
  }
  for (const dir of above) {
    if (homes.has(fold(dir))) continue;
    const why = await rcProblem(path.join(dir, ".npmrc"), gate);
    if (why) return why;
  }
  return null;
}
