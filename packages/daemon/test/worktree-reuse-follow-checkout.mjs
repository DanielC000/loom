// Card 9ce5afc2 (N1, N2): a reused worktree whose HEAD is away from the branch, and one whose branch committed a
// folder where main has a file. Real git through createWorktree's reuse path. Every row is judged by three things:
// no draft lost, nothing gone from the branch or from HEAD, and following the texts reaches an end.
import "./_guard.mjs";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";

useOwnLoomHome("lm-flc-");
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();
const f = await import("./_forward-fixture.mjs");
const t = await import("./_follow-start-text.mjs");
const { check, git, tryGit, put, read, commit, ignore, setup, head, hasMain, advanceMain } = f;
const { run, follow, promptFor, keepDir, kept, sections, isSafeOnly, mergeAsSaid } = t;

const DRAFT = "DRAFT\n";
const start = async (s) => { const r = await f.reuse(s); return { r, prompt: promptFor(s, r) }; };
const said = (prompt) => prompt.split("KICKOFF")[0];
const CHECKOUT = /`git -c submodule\.recurse=false checkout '(loom\/[^']+)' --`/;
const names = (prompt) => Object.values(sections(prompt)).flat();
const onBranch = (s) => tryGit(s.wt, "symbolic-ref -q HEAD") === `refs/heads/${s.branch}`;
/** Some branch holds `sha`, or HEAD still does. */
const held = (s, sha) => git(s.repo, `branch --contains ${sha}`) !== "" || head(s.wt) === sha;
const branchHas = (s, file, body) => run(s.wt, "show", `refs/heads/${s.branch}:${file}`).stdout === body;
const detach = (s, at = "") => git(s.wt, `checkout -q --detach ${at}`);
const RESOLVE = /merge\.directoryRenames=false merge/;

/**
 * Start again and do what is said until a start says nothing more to do (HEAD on the branch and holding main), or
 * `rounds` starts went by. `manager` is the manager's step, run when its text asks for one.
 */
async function toTheEnd(s, keep, rounds = 6, manager = () => {}) {
  const prompts = [];
  for (let i = 0; i < rounds; i++) {
    const { r, prompt } = await start(s);
    prompts.push(said(prompt));
    if (onBranch(s) && hasMain(s) && !isSafeOnly(prompt)) return { ended: true, prompts };
    const checkout = CHECKOUT.exec(said(prompt));
    if (checkout && /First copy each/.test(said(prompt))) {
      for (const line of said(prompt).split("\n").filter((l) => l.startsWith('- "'))) {
        const name = JSON.parse(/^- ("(?:[^"\\]|\\.)*")/.exec(line)[1]), to =path.join(keep, "copies", name);
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.copyFileSync(path.join(s.wt, name), to);
      }
    }
    if (checkout) run(s.wt, "-c", "submodule.recurse=false", "checkout", checkout[1], "--");
    else follow(s, prompt, keep);
    manager(s, r.unprotected?.forManager ?? "", i);
    if (run(s.wt, "diff", "--name-only", "--diff-filter=U").stdout.trim()) return { ended: true, conflict: true, prompts };
  }
  return { ended: false, prompts };
}

// A committed file where main has a folder, with an operation open: no merge preview says the file moves aside.
{
  const s = await setup();
  commit(s.wt, "d", "own file\n");
  git(s.wt, "checkout -qb side HEAD~1"); commit(s.wt, "a.txt", "picked\n"); git(s.wt, `checkout -q ${s.branch}`);
  commit(s.wt, "a.txt", "own a\n"); commit(s.repo, "d/f", "main\n");
  run(s.wt, "cherry-pick", "side");
  const { prompt } = await start(s);
  check("(a committed parent, open operation) the committed file is not listed to move", tryGit(s.wt, "rev-parse -q --verify CHERRY_PICK_HEAD") !== null && !names(prompt).includes("d"));
}

// A submodule main moves, holding an ignored draft where the new commit has a file: no status shows it.
{
  const up = keepDir();
  git(up, "init -qb main"); git(up, "config user.name t"); git(up, "config user.email t@t"); git(up, "config core.autocrlf false");
  commit(up, "v.txt", "v\n");
  const s = await setup({ seed: (repo) => { run(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", up.replace(/\\/g, "/"), "sub"); git(repo, "commit -qm sub"); } });
  run(s.wt, "-c", "protocol.file.allow=always", "submodule", "update", "-q", "--init");
  const sub = path.join(s.wt, "sub"), mainSub = path.join(s.repo, "sub");
  commit(up, "notes.local", "up\n");
  run(mainSub, "pull", "-q"); run(sub, "-c", "protocol.file.allow=always", "fetch", "-q");
  git(s.repo, "add sub"); git(s.repo, "commit -qm bump");
  fs.appendFileSync(path.join(git(sub, "rev-parse --absolute-git-dir"), "info", "exclude"), "notes.local\n");
  put(sub, "notes.local", DRAFT); put(s.wt, "a.txt", "edit\n");
  const { prompt } = await start(s);
  check("(submodule) its unseen draft leaves it to the manager", sections(prompt).leave.includes("sub") && !RESOLVE.test(said(prompt)) && read(sub, "notes.local") === DRAFT);
}

// HEAD detached on a branch with no commit of its own, holding a commit of its own.
for (const moved of [true, false]) {
  const tag = `(detached, empty branch, main ${moved ? "moved" : "not moved"})`;
  const s = await setup({ ahead: false });
  detach(s); commit(s.wt, "only.txt", "ONLY\n");
  const only = head(s.wt);
  if (moved) advanceMain(s);
  const { r, prompt } = await start(s);
  check(`${tag} nothing is reset`, head(s.wt) === only && read(s.wt, "only.txt") === "ONLY\n");
  check(`${tag} no command is named`, isSafeOnly(prompt) && !CHECKOUT.test(said(prompt)) && !RESOLVE.test(said(prompt)) && names(prompt).length === 0);
  check(`${tag} the manager is told to give the commit a branch`, (r.unprotected?.forManager ?? "").includes(only) && /git branch/.test(r.unprotected?.forManager ?? ""));
  const end = await toTheEnd(s, keepDir(), 6, (x, text) => { if (/git branch/.test(text)) git(x.wt, "branch kept HEAD"); });
  check(`${tag} following it ends, the commit still held`, end.ended && held(s, only) && git(s.repo, "show kept:only.txt") === "ONLY");
}

// HEAD detached on an empty branch, with uncommitted work: a re-cut would discard it on the detached HEAD.
for (const moved of [true, false]) {
  const tag = `(detached, empty branch, a draft, main ${moved ? "moved" : "not moved"})`;
  const s = await setup({ ahead: false });
  detach(s); put(s.wt, "a.txt", DRAFT); put(s.wt, "new.txt", DRAFT); git(s.wt, "add new.txt");
  if (moved) advanceMain(s);
  const { r, prompt } = await start(s);
  check(`${tag} nothing is discarded`, read(s.wt, "a.txt") === DRAFT && read(s.wt, "new.txt") === DRAFT && !r.discardedOnRecut);
  check(`${tag} no commit by name is offered`, !/commit by name/.test(said(prompt)));
  const keep = keepDir();
  const end = await toTheEnd(s, keep);
  // The branch has no commit of its own, so its own start may re-cut it: the reader was told to copy first.
  check(`${tag} following it ends, no draft lost`, end.ended && onBranch(s) && kept(s, keep, "a.txt", DRAFT) && kept(s, keep, "new.txt", DRAFT));
}

// Detached, not behind, with leftovers: "commit by name" would commit onto the detached HEAD.
{
  const s = await setup();
  detach(s); put(s.wt, "a.txt", DRAFT);
  const { prompt } = await start(s);
  check("(detached, leftovers) no commit by name", !/commit by name/.test(said(prompt)));
  check("(detached, leftovers) only the checkout is named", CHECKOUT.exec(said(prompt))?.[1] === s.branch && !RESOLVE.test(said(prompt)));
  const end = await toTheEnd(s, keepDir());
  check("(detached, leftovers) ends on the branch, draft intact", end.ended && onBranch(s) && read(s.wt, "a.txt") === DRAFT);
}

// N2: an ignored draft at a path the branch tracks, which checking the branch out overwrites.
{
  const s = await setup();
  ignore(s, "notes.local"); commit(s.wt, "notes.local", "committed notes\n");
  detach(s, "HEAD~1"); put(s.wt, "notes.local", DRAFT);
  advanceMain(s);
  const { prompt } = await start(s);
  check("(N2 in the way) listed to move", sections(prompt).move.includes("notes.local"));
  check("(N2 in the way) no command is named", !CHECKOUT.test(said(prompt)) && !RESOLVE.test(said(prompt)));
  const keep = keepDir();
  follow(s, prompt, keep);
  const end = await toTheEnd(s, keep);
  check("(N2 in the way) ends: draft kept, the branch's file kept", end.ended && kept(s, keep, "notes.local", DRAFT) && branchHas(s, "notes.local", "committed notes\n"));
}

// N2: nothing in the way, behind main: the checkout alone, then the next start looks at the merge.
{
  const s = await setup();
  const tip = head(s.wt);
  detach(s, "HEAD~1");
  advanceMain(s);
  const { r, prompt } = await start(s);
  check("(N2 clear) only the checkout, by branch name", CHECKOUT.exec(said(prompt))?.[1] === s.branch && !RESOLVE.test(said(prompt)) && /status blocked/.test(said(prompt)));
  check("(N2 clear) the stale header names no merge either", r.unprotected?.safeOnly === true);
  run(s.wt, "-c", "submodule.recurse=false", "checkout", CHECKOUT.exec(said(prompt))?.[1] ?? s.branch, "--");
  const end = await toTheEnd(s, keepDir());
  check("(N2 clear) the next start ends it, the branch's commit kept", end.ended && git(s.wt, `merge-base ${tip} HEAD`) === tip);
}

// A HEAD that holds main while the branch does not: the merge's "already up to date" must not hide it.
{
  const s = await setup();
  advanceMain(s); detach(s, "main");
  const { r, prompt } = await start(s);
  check("(detached on main) not reported as forwarded", !!r.staleBase && CHECKOUT.test(said(prompt)));
}

// An uncommitted change at a path the checkout writes: git would refuse it for ever.
{
  const s = await setup();
  commit(s.wt, "a.txt", "branch a\n"); detach(s, "HEAD~1"); put(s.wt, "a.txt", DRAFT);
  const { r, prompt } = await start(s);
  check("(change in the way) no command is named, copy out", !CHECKOUT.test(said(prompt)) && /copy/i.test(said(prompt)) && said(prompt).includes('- "a.txt"'));
  check("(change in the way) the manager settles it", /by hand/.test(r.unprotected?.forManager ?? ""));
  check("(change in the way) draft intact", read(s.wt, "a.txt") === DRAFT);
}

// A look that cannot be made (an unborn branch has no HEAD to look from) names no command.
{
  const s = await setup();
  git(s.wt, "checkout -q --orphan fresh");
  const { r, prompt } = await start(s);
  check("(away, no look) nothing is named, both are told why", /could not look/.test(said(prompt)) && !CHECKOUT.test(said(prompt)) && !RESOLVE.test(said(prompt)) && /could not look/.test(r.unprotected?.forManager ?? ""));
}

// ---- N1: the branch committed a folder where main has a file.
const folderSetup = async () => {
  const s = await setup({ seed: (repo) => commit(repo, "u.txt", "u\n") });
  fs.rmSync(path.join(s.wt, "u.txt"));
  put(s.wt, "u.txt/x", "own\n"); put(s.wt, "u.txt/deep/y", "own y\n"); git(s.wt, "add -A"); git(s.wt, "commit -qm folder");
  commit(s.repo, "u.txt", "main u\n");
  return s;
};
const ownKept = (s) => branchHas(s, "u.txt/x", "own\n") && branchHas(s, "u.txt/deep/y", "own y\n");
for (const dirty of [false, true]) {
  const tag = `(N1, committed folder${dirty ? ", dirty elsewhere" : ""})`;
  const s = await folderSetup();
  if (dirty) put(s.wt, "a.txt", DRAFT);
  const { r, prompt } = await start(s);
  check(`${tag} the ordinary conflict text, nothing listed`, !isSafeOnly(prompt) && names(prompt).length === 0 && !r.unprotected);
  if (dirty) git(s.wt, "commit -qm mine -- a.txt");
  mergeAsSaid(s, prompt);
  check(`${tag} following it reaches the conflict, own files tracked`, tryGit(s.wt, "rev-parse -q --verify MERGE_HEAD") !== null && git(s.wt, "ls-files u.txt/x") === "u.txt/x" && ownKept(s));
}
{ // the other way round: the branch committed a file where main has a folder
  const s = await setup();
  commit(s.wt, "d", "own file\n"); commit(s.repo, "d/f", "main\n");
  const { prompt } = await start(s);
  check("(N1 mirrored) nothing listed, the ordinary conflict text", !isSafeOnly(prompt) && names(prompt).length === 0);
  mergeAsSaid(s, prompt);
  check("(N1 mirrored) following it reaches the conflict, the branch's file kept", tryGit(s.wt, "rev-parse -q --verify MERGE_HEAD") !== null && branchHas(s, "d", "own file\n"));
}
{ // a committed folder under git's own collision name is not somebody's draft
  const s = await setup({ seed: (repo) => commit(repo, "u.txt", "u\n") });
  commit(s.wt, "u.txt~HEAD/x", "own\n"); commit(s.repo, "u.txt", "main u\n");
  const { prompt } = await start(s);
  check("(~HEAD committed) nothing listed", names(prompt).length === 0);
}
{ // what no commit holds inside it is listed by its own path, and only that
  const s = await folderSetup();
  ignore(s, "*.local");
  put(s.wt, "u.txt/n.local", DRAFT); put(s.wt, "u.txt/deep/free.txt", DRAFT); put(s.wt, "u.txt/more/a.local", DRAFT); put(s.wt, "u.txt/more/b.local", DRAFT);
  const { prompt } = await start(s);
  const move = sections(prompt).move;
  check("(N1 mixed) each unheld path, a wholly unheld folder as one", JSON.stringify(move) === JSON.stringify(["u.txt/deep/free.txt", "u.txt/more", "u.txt/n.local"]));
  const keep = keepDir();
  follow(s, prompt, keep);
  const next = await start(s);
  check("(N1 mixed) then the ordinary text", !isSafeOnly(next.prompt) && names(next.prompt).length === 0);
  check("(N1 mixed) drafts kept, own files on the branch and on disk", ["u.txt/n.local", "u.txt/deep/free.txt", "u.txt/more/a.local", "u.txt/more/b.local"].every((p) => kept(s, keep, p, DRAFT)) && ownKept(s) && read(s.wt, "u.txt/x") === "own\n");
}
{ // staged and modified tracked content is uncommitted work, not something to move
  const s = await folderSetup();
  put(s.wt, "u.txt/x", "changed\n"); put(s.wt, "u.txt/staged", DRAFT); git(s.wt, "add u.txt/staged");
  const { prompt } = await start(s);
  check("(N1 changed) nothing listed to move", names(prompt).length === 0);
  check("(N1 changed) both are named as uncommitted", said(prompt).includes("u.txt/x") && said(prompt).includes("u.txt/staged"));
}
{ // a marked entry inside is listed by its own path, and clearing the mark ends it
  const s = await folderSetup();
  git(s.wt, "update-index --assume-unchanged u.txt/x"); git(s.wt, "update-index --skip-worktree u.txt/deep/y");
  put(s.wt, "u.txt/x", DRAFT);
  const { prompt } = await start(s);
  const x = sections(prompt);
  check("(N1 marked) by path, never the folder", JSON.stringify(x.assume) === '["u.txt/x"]' && JSON.stringify(x.skip) === '["u.txt/deep/y"]' && x.move.length === 0);
  const keep = keepDir();
  follow(s, prompt, keep);
  const next = await start(s);
  check("(N1 marked) then nothing listed, the edit kept", names(next.prompt).length === 0 && read(s.wt, "u.txt/x") === DRAFT && ownKept(s));
}
{ // a nested repository inside is named itself
  const s = await folderSetup();
  f.nestedRepo(s, "u.txt/vendor");
  const { prompt } = await start(s);
  check("(N1 nested) the repository, not the folder", JSON.stringify(names(prompt)) === '["u.txt/vendor"]');
}
{ // a junction inside is named itself and nothing behind it is touched
  const s = await folderSetup();
  const outside = keepDir(); put(outside, "o.txt", "OUT\n");
  ignore(s, "j"); fs.symlinkSync(outside, path.join(s.wt, "u.txt", "j"), "junction");
  const { prompt } = await start(s);
  check("(N1 link) the link only", JSON.stringify(sections(prompt).link) === '["u.txt/j"]' && sections(prompt).move.length === 0);
}

// ---- H1: HEAD on another local branch of this worktree.
for (const ahead of [false, true]) {
  const tag = `(H1 other branch with a commit, card branch ${ahead ? "ahead" : "empty"})`;
  const s = await setup({ ahead });
  git(s.wt, "checkout -qb side"); commit(s.wt, "work.txt", DRAFT); advanceMain(s);
  const tip = head(s.wt);
  const { r, prompt } = await start(s);
  const manager = r.unprotected?.forManager ?? "";
  check(`${tag} no command, the branch and its count named to both`, !CHECKOUT.test(said(prompt)) && !RESOLVE.test(said(prompt)) && /`side`/.test(said(prompt)) && /1 commit/.test(said(prompt)) && manager.includes("`side`") && /1 commit/.test(manager));
  check(`${tag} the next start says the same`, /`side`/.test(said((await start(s)).prompt)));
  const end = await toTheEnd(s, keepDir(), 6, (x, text) => { if (text.includes("git checkout --detach")) git(x.wt, "checkout -q --detach"); });
  check(`${tag} the manager's step ends it, the commit still on side`, end.ended && onBranch(s) && git(s.repo, "rev-parse side") === tip);
}
{
  const s = await setup();
  git(s.wt, "checkout -qb side"); advanceMain(s);
  const { r, prompt } = await start(s);
  check("(H1 other branch with nothing of its own) checkout named, the branch mentioned", CHECKOUT.test(said(prompt)) && /`side`/.test(said(prompt)) && (r.unprotected?.forManager ?? "").includes("`side`"));
}

// ---- C1: a checkout that writes none of the edits asks for no copy; the reset after it saves them and says where.
for (const kind of ["edited", "staged new", "deleted"]) {
  const tag = `(C1 ${kind})`;
  const s = await setup({ ahead: false });
  detach(s);
  if (kind === "edited") put(s.wt, "a.txt", DRAFT); else if (kind === "staged new") { put(s.wt, "n.txt", DRAFT); git(s.wt, "add n.txt"); } else fs.rmSync(path.join(s.wt, "a.txt"));
  advanceMain(s);
  const { r, prompt } = await start(s);
  check(`${tag} the worker is asked to copy nothing`, !/COPY/.test(said(prompt)) && said(prompt).includes(`checkout '${s.branch}' --`));
  const manager = r.unprotected?.forManager ?? "";
  check(`${tag} the manager hears that Loom saves it`, /Loom saves them first and names the folder/.test(manager));
  run(s.wt, "-c", "submodule.recurse=false", "checkout", s.branch, "--");
  const next = await start(s);
  const copy = next.r.discardedOnRecut?.copy;
  check(`${tag} the re-cut names its copy`, !!copy && said(next.prompt).includes(`Loom saved what this reset discarded in \`${copy}\``) && !/that lost work/.test(said(next.prompt)));
  const name = kind === "staged new" ? "n.txt" : "a.txt";
  const saved = copy && JSON.parse(fs.readFileSync(path.join(copy, "manifest.json"), "utf8")).paths.find((p) => p.path === name);
  check(`${tag} and the edit is in it`, kind === "deleted" ? saved?.kind === "deleted" : fs.readFileSync(path.join(copy, "files", name), "utf8") === DRAFT);
}

// ---- E1: detached exactly at the branch's tip, nothing changed.
{
  const s = await setup();
  detach(s);
  const end = await toTheEnd(s, keepDir());
  check("(E1 detached at the tip, clean) ends on the branch in two starts", end.ended && onBranch(s) && end.prompts.length === 2);
}

// ---- R1: the manager's text names the sha a new branch is put on.
{
  const s = await setup();
  detach(s); commit(s.wt, "only.txt", "ONLY\n");
  const only = head(s.wt);
  const { r } = await start(s);
  check("(R1) `git branch <new name> <sha>`", (r.unprotected?.forManager ?? "").includes(`git branch <new name> ${only}`));
}
{
  const s = await setup({ ahead: false });
  detach(s); for (let i = 0; i < 25; i++) commit(s.wt, `w${i}.txt`, "x\n");
  const { r, prompt } = await start(s);
  const full = /holds 25 commit\(s\)/, rest = / and 5 more/;
  check("(R1 many) more commits than are shown: the full number", [said(prompt), r.unprotected?.forManager ?? ""].every((text) => full.test(text) && rest.test(text)));
}

// ---- T1: the small texts.
{
  const s = await setup();
  const outside = keepDir(); put(outside, "o.txt", "OUT\n");
  commit(s.wt, "a.txt", "own a\n"); ignore(s, "linked"); fs.symlinkSync(outside, path.join(s.wt, "linked"), "junction");
  commit(s.repo, "a.txt", "main a\n"); commit(s.repo, "linked/f.txt", "from main\n");
  const { r, prompt } = await start(s);
  const manager = r.unprotected?.forManager ?? "";
  check("(T1) the manager's list: a space after Found, the link with its target", /Found: link: "linked" -> "/.test(manager));
  check("(T1) rm is for Git Bash only", /in Git Bash, not in PowerShell/.test(said(prompt)) && !/pwsh/.test(said(prompt)));
}

// ---- N1 with letter case: the index holds the path in another case than the disk or main has it.
if (process.platform === "win32" || process.platform === "darwin") {
  const rows = {
    "a file renamed on disk inside a committed folder": async () => {
      const s = await folderSetup(); fs.renameSync(path.join(s.wt, "u.txt", "x"), path.join(s.wt, "u.txt", "X")); return s;
    },
    "a committed folder against main's file": async () => {
      const s = await setup(); commit(s.wt, "Docs/a", "own\n"); commit(s.repo, "docs", "main docs\n"); return s;
    },
    "a committed file against main's file": async () => {
      const s = await setup(); commit(s.wt, "README", "own\n"); commit(s.repo, "Readme", "main\n"); return s;
    },
  };
  for (const [k, make] of Object.entries(rows)) {
    const s = await make();
    const { prompt } = await start(s);
    check(`(N1 case) ${k}: nothing listed to move`, names(prompt).length === 0);
  }
  const s = await folderSetup();
  git(s.wt, "update-index --assume-unchanged u.txt/x"); fs.renameSync(path.join(s.wt, "u.txt", "x"), path.join(s.wt, "u.txt", "X"));
  const { prompt } = await start(s);
  check("(N1 case) marked: by the name git knows, in its own list", JSON.stringify(sections(prompt).assume) === '["u.txt/x"]' && sections(prompt).move.length === 0);
  { // the repository does not fold, the file system still does
    const s = await setup(); git(s.repo, "config core.ignorecase false");
    commit(s.wt, "Docs/a", "own\n"); commit(s.repo, "docs", "main docs\n");
    check("(N1 case) core.ignorecase=false: nothing listed to move", names((await start(s)).prompt).length === 0);
  }
  { // a name outside ASCII
    const s = await setup(); commit(s.wt, "Ärger/a", "own\n"); commit(s.repo, "ärger", "main\n");
    const text = (await start(s)).prompt;
    check("(N1 case) a non-ASCII name: nothing listed to move", names(text).length === 0);
  }
}
if (process.platform === "win32") { // a case-sensitive folder: two spellings are two files, and the draft is one
  const s = await setup();
  // Only an empty folder can be switched, and fsutil exits 0 either way: two spellings being two files is the proof.
  const dir = path.join(s.wt, "cs");
  fs.mkdirSync(dir);
  spawnSync("fsutil.exe", ["file", "setCaseSensitiveInfo", dir, "enable"]);
  put(s.wt, "cs/probe", "1"); put(s.wt, "cs/PROBE", "2");
  const sensitive = fs.readdirSync(dir).length === 2;
  fs.rmSync(path.join(dir, "probe")); fs.rmSync(path.join(dir, "PROBE"), { force: true });
  if (!sensitive) console.log("SKIP (N1 case) case-sensitive folder: this machine may not make one");
  else {
    ignore(s, "cs/Readme");
    commit(s.wt, "cs/README", "own\n"); put(s.wt, "cs/Readme", DRAFT); commit(s.repo, "cs/Readme", "main\n");
    const move = sections((await start(s)).prompt).move;
    check("(N1 case) case-sensitive folder: the other spelling is a draft, listed", move.includes("cs/Readme") && !move.includes("cs/README"));
  }
}
process.exit(f.failureCount() > 0 ? 1 : 0);
