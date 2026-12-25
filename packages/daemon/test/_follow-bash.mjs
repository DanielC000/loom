// Shared by the worktree-reuse-follow-{names,commands}.mjs tests (card a9af877c): run a start text's command in Git
// Bash exactly as written, and follow its MOVE and COPY sentences literally. Dynamic-import after useOwnLoomHome().
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { mkdtempManaged } from "./_tmp-fixture.mjs";

// Never the `bash` of PATH: on Windows that can be WSL's.
export const BASH = process.platform === "win32"
  ? path.resolve(spawnSync("git", ["--exec-path"], { encoding: "utf8" }).stdout.trim(), "..", "..", "..", "bin", "bash.exe")
  : "bash";
export const scripts = mkdtempManaged("lm-sh-");
let n = 0;
/** Run `line` in bash exactly as written, from a script file so no argument quoting stands in between. */
export function bash(cwd, line, env = {}) {
  const script = path.join(scripts, `s${++n}.sh`);
  fs.writeFileSync(script, `${line}\n`);
  const all = { ...process.env, LANG: "C.UTF-8", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", ...env };
  delete all.MSYS_NO_PATHCONV; delete all.MSYS2_ARG_CONV_EXCL; // only what the line itself sets counts
  return spawnSync(BASH, [script.replace(/\\/g, "/")], { cwd, encoding: "utf8", env: all });
}

/** Every file below `dir` but git's own, as relative path → bytes; a link is its target, never followed. */
export function snapshot(dir, rel = "", out = new Map()) {
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    if (e.name === ".git") continue;
    const p = rel ? `${rel}/${e.name}` : e.name;
    if (e.isSymbolicLink()) out.set(p, "link");
    else if (e.isDirectory()) { out.set(`${p}/`, "dir"); snapshot(dir, p, out); }
    else out.set(p, fs.readFileSync(path.join(dir, p)).toString("base64"));
  }
  return out;
}
/** What differs between two snapshots. */
export const changed = (a, b) => [...new Set([...a.keys(), ...b.keys()])].filter((k) => a.get(k) !== b.get(k)).sort();

/** A name in single quotes, written the way the texts say: a single quote inside it as `'\''`. */
export const quoted = (name) => `'${name.replaceAll("'", "'\\''")}'`;

const TEMPLATE = /`("\$LOOM_PROJECT_WORK_DIR"\/<new folder>\/'<relative folder>'\/)`/;

/**
 * Move (`mv`) or copy (`cp`) `name` as the text's own sentence says, filling only its two placeholders, into the new
 * folder `new` below `keep`. Fails when the text does not carry what a step needs. `typed` is the name as typed.
 */
export function followHow(wt, text, verb, name, keep, typed = quoted(name)) {
  const word = verb === "mv" ? "MOVE" : "COPY";
  const sentence = text.split("\n").find((l) => l.includes(`To ${word} a name`)) ?? "";
  const template = TEMPLATE.exec(sentence)?.[1];
  const told = template && sentence.includes("in Git Bash") && sentence.includes("`mkdir -p -- DEST`") &&
    sentence.includes(`\`${verb} -n -- '<relative path>' DEST\``) && sentence.includes("DEST = ") &&
    (verb === "mv" ? /original is gone/.test(sentence) : sentence.includes("`cmp -- '<relative path>' DEST'<name>'`")) &&
    (!name.includes("'") || text.includes("`'\\''`"));
  if (!told) return { status: 99, stderr: `the text has no whole ${word} sentence` };
  const folder = path.posix.dirname(name);
  const dest = template.replace("<new folder>", "new").replace("<relative folder>", () => quoted(folder === "." ? "" : folder).slice(1, -1));
  // A copy is checked as the sentence says, also when `cp -n` skipped: the status is then the check's.
  const then = verb === "mv" ? `mv -n -- ${typed} ${dest}` : `{ cp -n -- ${typed} ${dest}; cmp -- ${typed} ${dest}${quoted(path.posix.basename(name))}; }`;
  return bash(wt, `mkdir -p -- ${dest} && ${then}`, { LOOM_PROJECT_WORK_DIR: keep });
}

/** The name as a list line gives it to type: the code span after "in a command". */
export const typedOn = (text, name) => {
  const line = text.split("\n").find((l) => l.startsWith(`- ${JSON.stringify(name)}`)) ?? "";
  return /in a command (`+) ?(.*?) ?\1$/.exec(line)?.[2];
};

/** The ready command on a list line. */
export const readyOn = (text, name) => {
  const line = text.split("\n").find((l) => l.startsWith(`- ${JSON.stringify(name)}`)) ?? "";
  return /: run (`+) ?(.*?) ?\1$/.exec(line)?.[2];
};
