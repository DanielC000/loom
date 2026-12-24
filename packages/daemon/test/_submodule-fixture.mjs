// Shared fixture for the worktree-forward-submodule-*.mjs tests (card 6e50f704): real submodules, checked out in a
// worker's worktree. Dynamic-import it after useOwnLoomHome().
import path from "node:path";
import { mkdtempManaged } from "./_tmp-fixture.mjs";

const f = await import("./_forward-fixture.mjs");
const { git, tryGit, commit, head, initRepo, addWorker } = f;

export const slash = (p) => p.replace(/\\/g, "/");
export const ALLOW = "-c protocol.file.allow=always";
export const who = (dir) => { git(dir, "config user.name fwd"); git(dir, "config user.email fwd@loom"); };
// `autocrlf` is set only before anything is checked out: set afterwards, a checked-out file reads as edited.
export const identity = (dir) => { who(dir); git(dir, "config core.autocrlf false"); };
/** A submodule source repository with one commit. */
export function sourceRepo() {
  const source = mkdtempManaged("lm-fwsas-");
  git(source, "init -qb main"); identity(source);
  commit(source, "s.txt", "one\n");
  return source;
}

/** A worker worktree with real submodules checked out, one per entry of `names`. */
export async function withSubmodules(names = ["sm"], opts) {
  const sources = {};
  const repo = initRepo((r) => {
    for (const name of names) {
      const source = sources[name] = sourceRepo();
      git(r, `-c core.autocrlf=false ${ALLOW} submodule add -q "${slash(source)}" ${name}`);
      who(path.join(r, name));
    }
    git(r, "commit -qm submodules");
  });
  const s = await addWorker(repo, opts);
  git(s.wt, `-c core.autocrlf=false ${ALLOW} submodule update --init -q`);
  for (const name of names) who(path.join(s.wt, name));
  return { ...s, sources, sm: path.join(s.wt, names[0]) };
}
let bumps = 0;
/** main moves the submodule `name` one commit on; returns the commit main now records. */
export function bumpOnMain(s, name = "sm") {
  commit(s.sources[name], "main.txt", `bump ${++bumps}\n`);
  git(path.join(s.repo, name), "pull -q");
  git(s.repo, `add ${name}`); git(s.repo, "commit -qm bump");
  return head(path.join(s.repo, name));
}
export const recordedOnMain = (s, name = "sm") => git(s.repo, `rev-parse HEAD:${name}`);
export const contains = (dir, ancestor, tip) => tryGit(dir, `merge-base ${ancestor} ${tip}`) === ancestor;

export const GATE = { gateCommand: "node -e 0" };
export const forward = (s, deps = {}) => f.mergeMainIntoWorktree(s.repo, s.wt, deps, undefined, s.branch);
export const report = async (sessions, ids) => sessions.workerReport(ids.worker, { status: "done", summary: "did it" });
export const blocked = async (sessions, ids) => sessions.workerReport(ids.worker, { status: "blocked", summary: "submodule paths", needs: "a decision" });
/** A git command in a text, as opposed to the words about git. */
const COMMAND = /`git |\bgit (-C|add|commit|restore|submodule|merge|checkout|rm|mv|bundle|stash|reset|clean|update-index)\b/;
/** The stop text, with no command in it or before it. */
export const stopped = (text) => /Leave these paths exactly as they are: do not commit, remove, move, update or merge them\./.test(text ?? "")
  && /call worker_report with status blocked, naming/i.test(text) && !COMMAND.test(text);
export const plainAdvice = (text) => /Commit to your assigned branch first|Commit them or remove them|Commit or discard/.test(text);
