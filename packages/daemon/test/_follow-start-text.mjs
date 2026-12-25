// Shared by the worktree-reuse-follow-*.mjs tests (card 9ce5afc2): read the kickoff a respawn composes and DO what it
// says, with real git. Dynamic-import it after useOwnLoomHome().
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { mkdtempManaged } from "./_tmp-fixture.mjs";

const f = await import("./_forward-fixture.mjs");
const { composeWorkerStartupPrompt } = await import("../dist/sessions/worker-prompt.js");
const { PROJECTS_WORK_ROOT } = await import("../dist/paths.js");

export const run = (dir, ...args) => spawnSync("git", args, { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_EDITOR: "true", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });

/** The kickoff a respawn would compose from createWorktree's result `r`. */
export const promptFor = (s, r) => composeWorkerStartupPrompt(undefined, "KICKOFF", s.wt, undefined, r.reusedDirtyWorktree, r.staleBase, undefined, undefined, r.discardedOnRecut, undefined, r.inProgress, r.recutBlocked, r.unprotected, r.recutCopies);

const DO_NOT = "Do not merge, reset, restore, abort or finish anything";
/** Is the kickoff one that only allows the safe steps? */
export const isSafeOnly = (p) => p.includes(DO_NOT);

/** The `- "name"` lines below each heading of a safe step list. */
export function sections(prompt) {
  const out = { link: [], move: [], rmdir: [], assume: [], skip: [], leave: [] };
  let at = null;
  for (const line of prompt.split("\n")) {
    if (/^REMOVE THE LINK/.test(line)) at = "link";
    else if (/^MOVE /.test(line)) at = "move";
    else if (/^REMOVE with `rmdir`/.test(line)) at = "rmdir";
    else if (/^COPY .*--no-assume-unchanged/.test(line)) at = "assume";
    else if (/^COPY .*--no-skip-worktree/.test(line)) at = "skip";
    else if (/^LEAVE /.test(line)) at = "leave";
    else if (at && line.startsWith('- "')) out[at].push(JSON.parse(/^- ("(?:[^"\\]|\\.)*")/.exec(line)[1])); // a link's line goes on with its target
    else if (!line.startsWith("- ") && !line.startsWith("MORE ")) at = null;
  }
  return out;
}

const literal = (prompt) => (prompt.includes("--literal-pathspecs") ? ["--literal-pathspecs"] : []);

/** Move `name` under `keep`, at the same relative path. */
function moveOut(wt, keep, name) {
  const to = path.join(keep, name);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  if (fs.existsSync(to)) throw new Error(`the follower would overwrite ${to}`);
  fs.renameSync(path.join(wt, name), to);
}

function followSafe(s, prompt, keep) {
  const x = sections(prompt);
  for (const name of x.link) { const at = path.join(s.wt, name); try { fs.unlinkSync(at); } catch { fs.rmdirSync(at); } }
  for (const name of x.move) if (fs.existsSync(path.join(s.wt, name))) moveOut(s.wt, keep, name);
  for (const name of [...x.rmdir].sort((a, b) => b.length - a.length)) fs.rmdirSync(path.join(s.wt, name));
  for (const [list, flag] of [[x.assume, "--no-assume-unchanged"], [x.skip, "--no-skip-worktree"]]) {
    for (const name of list) {
      const to = path.join(keep, "copies", name);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(path.join(s.wt, name), to);
      run(s.wt, ...literal(prompt), "update-index", flag, "--", name);
    }
  }
}

/** The backtick-quoted names in a piece of the older texts. */
const quoted = (text) => [...text.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]).filter((n) => !/^git |^loom\/|^[0-9a-f]{40}$|^\.git$|^rmdir|^worker_report|^-/.test(n) && !n.startsWith("<"));

/** Merge main as the text says: by the command it names, or (an older text) by the branch's name. */
export function mergeAsSaid(s, prompt) {
  const named = /`git -c merge\.directoryRenames=false merge ([0-9a-f]{40,64})`/.exec(prompt);
  return named ? run(s.wt, "-c", "merge.directoryRenames=false", "merge", "--no-edit", named[1]) : run(s.wt, "merge", "--no-edit", "main");
}

/** What a reader does with a text that does not hold them to the safe steps: exactly what it tells them. */
function followCommands(s, prompt, keep) {
  const blockAt = prompt.search(/\*\*Loom did not merge it for you\*\*|\*\*⚠ Loom did not reset this worktree\*\*/);
  const block = blockAt < 0 ? "" : prompt.slice(blockAt, prompt.indexOf("Do that BEFORE merging.", blockAt) + 1 || undefined).split("Files changed on the mainline")[0];
  const why = block.split(". ")[0];
  const names = quoted(block).filter((n) => fs.existsSync(path.join(s.wt, n)));
  const lit = literal(prompt);
  if (/MOVE each one/.test(block)) for (const n of quoted(why)) if (fs.existsSync(path.join(s.wt, n))) moveOut(s.wt, keep, n);
  const mark = /--no-skip-worktree/.test(block) && /skip-worktree and are on disk/.test(block) ? "--no-skip-worktree" : /--no-assume-unchanged/.test(block) ? "--no-assume-unchanged" : null;
  if (mark) {
    // Every name, on disk or not: clearing a mark and discarding by name is asked for each.
    for (const n of quoted(why)) {
      const to = path.join(keep, "copies", n);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      if (fs.existsSync(path.join(s.wt, n)) && fs.lstatSync(path.join(s.wt, n)).isFile()) fs.copyFileSync(path.join(s.wt, n), to);
      run(s.wt, ...lit, "update-index", mark, "--", n);
      run(s.wt, ...lit, "restore", "--", n);
    }
  }
  if (/uncommitted changes/.test(why)) {
    for (const n of names) if (run(s.wt, ...lit, "add", "--", n).status === 0) run(s.wt, ...lit, "commit", "-qm", "mine", "--", n);
  }
  if (/Merge (it|\(or rebase\) the mainline forward) BEFORE editing/.test(prompt)) mergeAsSaid(s, prompt);
}

/** Follow one kickoff. */
export function follow(s, prompt, keep) {
  if (isSafeOnly(prompt)) followSafe(s, prompt, keep);
  else followCommands(s, prompt, keep);
}

/** A folder outside every worktree for what the reader moves away. */
export const keepDir = () => mkdtempManaged("lm-keep-");

/** Where Loom's own re-cuts of this card saved `name`. */
export function loomCopies(s, name) {
  const dir = path.join(PROJECTS_WORK_ROOT, "pFWD", "recut-copies", path.basename(s.wt));
  try { return fs.readdirSync(dir).map((copy) => path.join(dir, copy, "files", name)); } catch { return []; }
}

/** Is a file with these bytes still at `name`: in the worktree, where the reader put it, or in a copy of Loom's? */
export const kept = (s, keep, name, body) =>
  [path.join(s.wt, name), path.join(keep, name), path.join(keep, "copies", name), ...loomCopies(s, name)].some((p) => { try { return fs.readFileSync(p, "utf8") === body; } catch { return false; } });

/** Start the card again and follow what it says, until a start asks for no safe steps any more (at most `rounds`). */
export async function followUntilClear(s, keep, rounds = 4) {
  const prompts = [];
  for (let i = 0; i < rounds; i++) {
    const r = await f.reuse(s);
    const prompt = promptFor(s, r);
    prompts.push(prompt);
    follow(s, prompt, keep);
    if (!isSafeOnly(prompt)) break;
  }
  return prompts;
}
