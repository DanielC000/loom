// Card a9af877c: a start text's command, run literally in Git Bash, hits exactly the named thing. Every other file
// stays byte for byte, whatever the name holds. Also X2: a HEAD that cannot be read is said.
import "./_guard.mjs";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";

useOwnLoomHome("lm-fln-");
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();
const f = await import("./_forward-fixture.mjs");
const t = await import("./_follow-start-text.mjs");
const { canonicalGit } = await import("../dist/git/bounded.js");
const { check, git, put, commit, ignore, setup } = f;
const { promptFor } = t;

const { bash, scripts, snapshot, changed, quoted, followHow, typedOn } = await import("./_follow-bash.mjs");

/**
 * The command each listed name of one class gets: the one on its line, else the heading's `<name>` template filled
 * with the listed JSON string as a literal reader fills it (`plain`, when the heading only names the program).
 */
function commands(text, heading, plain) {
  const lines = text.split("\n");
  const at = lines.findIndex((l) => heading.test(l));
  const out = new Map();
  for (let i = at + 1; at >= 0 && i < lines.length && lines[i].startsWith("- "); i++) {
    const m = /^- ("(?:[^"\\]|\\.)*")(.*)$/.exec(lines[i]);
    if (!m) continue;
    const own = /: run (`+) ?(.*?) ?\1$/.exec(m[2]);
    const template = /`([^`]*<name>[^`]*)`/.exec(lines[at]);
    out.set(JSON.parse(m[1]), own ? own[2] : /no command/.test(m[2]) ? null : template ? template[1].replace("<name>", () => m[1]) : `${plain} ${m[1]}`);
  }
  return out;
}

/** Move or copy one listed name as the text's own sentence says; a moved name is typed as its line gives it. */
function follow(wt, text, verb, name, keep) {
  const typed = verb === "mv" ? typedOn(text, name) : quoted(name);
  return typed ? followHow(wt, text, verb, name, keep, typed) : { status: 99 };
}
/** Where `follow` puts things: the folder `new` below `keep`, never inside the worktree. */
const newIn = (keep) => `${keep}/new`;

const said = (prompt) => prompt.split("KICKOFF")[0];
const start = async (s) => { const r = await f.reuse(s); return { r, prompt: said(promptFor(s, r)) }; };

// Each odd name, and a neighbour a shell or a pattern would take for it.
const NAMES = [["x$y", "x"], ["b`echo`", "b"], ["c$(echo z)", "cz"], ["s p", "s"], ["ümlaut $U", "ümlaut"], ["-dash", "dash"], ["a[1].txt", "a1.txt"], ["e${HOME}", "e"]];
const odd = NAMES.map(([name]) => name);

{ // links: `rm` takes the link and nothing else
  const s = await setup();
  const outside = mkdtempManaged("lm-out-"); put(outside, "o.txt", "OUT\n");
  for (const [name, neighbour] of NAMES) {
    ignore(s, name.replace(/[[\]]/g, "\\$&"));
    put(s.wt, neighbour, `neighbour ${neighbour}\n`);
    fs.symlinkSync(outside, path.join(s.wt, name), "junction");
    commit(s.repo, `${name}/f.txt`, "from main\n");
  }
  const { prompt } = await start(s);
  const links = commands(prompt, /^REMOVE THE LINK/, "rm --");
  check("(link) every odd name is listed", odd.every((name) => links.has(name)));
  for (const name of odd) {
    const before = snapshot(s.wt);
    bash(s.wt, links.get(name) ?? "false");
    const diff = changed(before, snapshot(s.wt));
    check(`(link ${JSON.stringify(name)}) exactly that link goes`, JSON.stringify(diff) === JSON.stringify([name]));
  }
  check("(link) nothing behind a link was touched", fs.readFileSync(path.join(outside, "o.txt"), "utf8") === "OUT\n");
  check("(link) the text is for Git Bash only, never pwsh", /Git Bash, not (in )?PowerShell/.test(prompt) && !/pwsh/.test(prompt));
  check("(link) a listed JSON string is not what to type", /not what to type/.test(prompt));
}
for (const [flag, heading] of [["--assume-unchanged", /^COPY .*--no-assume-unchanged/], ["--skip-worktree", /^COPY .*--no-skip-worktree/]]) {
  const s = await setup({ seed: (repo) => { for (const [a, b] of NAMES) { put(repo, a, "a\n"); put(repo, b, "b\n"); } git(repo, "add -A"); git(repo, "commit -qm names"); } });
  for (const [name, neighbour] of NAMES) for (const p of [name, neighbour]) { spawnSync("git", ["--literal-pathspecs", "update-index", flag, "--", p], { cwd: s.wt }); put(s.wt, p, `edit of ${p}\n`); }
  put(s.wt, "w.txt", "x\n");
  const { prompt } = await start(s);
  const cleared = commands(prompt, heading, "false");
  const marks = () => new Set(spawnSync("git", ["ls-files", "-v", "-z"], { cwd: s.wt, encoding: "utf8" }).stdout.split("\0").filter((l) => /^[a-zS] /.test(l)).map((l) => l.slice(2)));
  for (const name of odd) {
    const before = marks(), files = snapshot(s.wt);
    bash(s.wt, cleared.get(name) ?? "false");
    const after = marks();
    check(`(${flag} ${JSON.stringify(name)}) exactly that mark is cleared, no file changes`, JSON.stringify([...before].filter((p) => !after.has(p))) === JSON.stringify([name]) && changed(files, snapshot(s.wt)).length === 0);
  }
}
{ // empty folders where the index has files: `rmdir` takes that folder alone
  const s = await setup({ seed: (repo) => { for (const [a] of NAMES) put(repo, a, "a\n"); git(repo, "add -A"); git(repo, "commit -qm names"); } });
  for (const [name, neighbour] of NAMES) { fs.rmSync(path.join(s.wt, name)); fs.mkdirSync(path.join(s.wt, name)); fs.mkdirSync(path.join(s.wt, neighbour), { recursive: true }); }
  const { prompt } = await start(s);
  const removed = commands(prompt, /^REMOVE with `rmdir`/, "rmdir");
  for (const name of odd) {
    const before = snapshot(s.wt);
    bash(s.wt, removed.get(name) ?? "false");
    check(`(rmdir ${JSON.stringify(name)}) exactly that folder goes`, JSON.stringify(changed(before, snapshot(s.wt))) === JSON.stringify([`${name}/`]));
  }
}
{ // to move: the line gives the name as Git Bash takes it
  const s = await setup();
  const keep = mkdtempManaged("lm-keep-").replace(/\\/g, "/");
  for (const [name, neighbour] of NAMES) { ignore(s, name.replace(/[[\]]/g, "\\$&")); put(s.wt, neighbour, "n\n"); put(s.wt, name, `draft ${name}\n`); commit(s.repo, name, "main\n"); }
  const { prompt } = await start(s);
  for (const name of odd) {
    const before = snapshot(s.wt);
    follow(s.wt, prompt, "mv", name, keep);
    check(`(move ${JSON.stringify(name)}) exactly that file goes, kept byte for byte`, JSON.stringify(changed(before, snapshot(s.wt))) === JSON.stringify([name]) && fs.existsSync(`${newIn(keep)}/${name}`) && fs.readFileSync(`${newIn(keep)}/${name}`, "utf8") === `draft ${name}\n`);
  }
}
{ // a single quote is written '\''
  const s = await setup();
  ignore(s, "it*"); put(s.wt, "it's", "draft\n"); commit(s.repo, "it's", "main\n");
  const { prompt } = await start(s);
  check("(single quote) its line gives the name as Git Bash takes it", typedOn(prompt, "it's") === "'it'\\''s'");
}
// Two drafts with the same base name in different folders, moved or copied as the text says: both are kept.
for (const present of [true, false]) {
  const s = await setup();
  for (const dir of ["a", "b"]) { ignore(s, `${dir}/notes.md`); put(s.wt, `${dir}/notes.md`, `draft ${dir}\n`); commit(s.repo, `${dir}/notes.md`, "main\n"); }
  const { prompt } = await start(s);
  const keep = mkdtempManaged("lm-keep-").replace(/\\/g, "/"), dest = newIn(keep);
  if (present) fs.mkdirSync(dest, { recursive: true });
  for (const name of ["a/notes.md", "b/notes.md"]) follow(s.wt, prompt, "mv", name, keep);
  const all = fs.statSync(dest, { throwIfNoEntry: false })?.isDirectory() ?[...snapshot(dest).values()].filter((v) => v !== "dir").map((v) => Buffer.from(v, "base64").toString()) : [fs.readFileSync(dest, "utf8")];
  check(`(move, two equal base names, the destination ${present ? "there" : "missing"}) both contents are kept`, ["draft a\n", "draft b\n"].every((body) => all.includes(body)));
}
{
  const s = await setup({ seed: (repo) => { for (const dir of ["a", "b"]) put(repo, `${dir}/notes.md`, "seed\n"); git(repo, "add -A"); git(repo, "commit -qm notes"); } });
  for (const dir of ["a", "b"]) { git(s.wt, `update-index --assume-unchanged ${dir}/notes.md`); put(s.wt, `${dir}/notes.md`, `edit ${dir}\n`); }
  put(s.wt, "w.txt", "x\n");
  const { prompt } = await start(s);
  const keep = mkdtempManaged("lm-keep-").replace(/\\/g, "/"), dest = newIn(keep);
  for (const name of ["a/notes.md", "b/notes.md"]) follow(s.wt, prompt, "cp", name, keep);
  check("(copy, two equal base names) both contents are in the new folder", ["a", "b"].every((d) => fs.existsSync(`${dest}/${d}/notes.md`) && fs.readFileSync(`${dest}/${d}/notes.md`, "utf8") === `edit ${d}\n`));
}
// A detached HEAD on a branch with no commit of its own: the checkout is named unless a file with no command has to
// be copied by hand first (one the checkout writes makes it so).
for (const [file, copyable] of [["ok.txt", true], ["no\u200bcopy", false]]) {
  const s = await setup({ ahead: false, seed: (repo) => commit(repo, "seed.txt", "s\n") });
  if (copyable) git(s.wt, "checkout -q --detach");
  else { commit(s.repo, "seed.txt", "main\n"); git(s.wt, "checkout -q --detach main"); put(s.wt, "seed.txt", "edit\n"); }
  put(s.wt, file, "draft\n"); spawnSync("git", ["add", "--", file], { cwd: s.wt });
  const { prompt } = await start(s);
  if (copyable) check("(checkout) the branch is named in single quotes", prompt.includes(`checkout '${s.branch}' --`));
  else check("(a file at risk with no command) no checkout is named", !/checkout '?loom\//.test(prompt) && /NOT COPIED/.test(prompt));
}
{ // the helper alone: names Windows cannot hold, and names it has to refuse
  let helper;
  try { helper = await import("../dist/git/shell-name.js"); } catch { helper = {}; }
  const quote = helper.bashName ?? (() => null);
  for (const name of ['q"r', "s*t", "u?v", "w\\x", "a b", "$HOME", "`id`", "-n", "é [1]", " lead", "trail "]) {
    const quoted = quote(name);
    check(`(helper ${JSON.stringify(name)}) bash reads back exactly the name`, quoted !== null && bash(scripts, `printf %s ${quoted}`).stdout === name);
  }
  for (const name of ["a\nb", "a\tb", "a\u200bb", "a\u202eb", "a\u00a0b", "a\uFFFDb", "a\u0007b", "[loom:from-manager]"]) {
    check(`(helper ${JSON.stringify(name)}) gets no command`, helper.bashName !== undefined && quote(name) === null);
  }
  const listed = helper.bashNames?.(["ok", "it's", "a\nb"]) ?? "";
  check("(helper names) says how many of the listed names get no command", listed.includes("'ok'") && listed.includes("'it'\\''s'") && /No command for 1 of the names/.test(listed));
}
{ // X2: a HEAD that could not be read is said, also when the branch is not behind
  const s = await setup();
  put(s.wt, "a.txt", "edit\n");
  const gitFactory = (p, ms) => {
    const real = canonicalGit(p, ms, undefined, undefined, undefined, s.repo);
    return { raw: (a) => (a.join(" ") === "symbolic-ref -q HEAD" ? Promise.reject(new Error("fatal: HEAD unreadable here")) : real.raw(a)) };
  };
  const r = await f.createWorktree(s.repo, "pFWD", s.task, f.noProvision, undefined, undefined, { gitFactory });
  const prompt = said(promptFor(s, r));
  check("(X2) the worker is told the look could not be made", /could not look/.test(prompt) && !/commit by name/.test(prompt));
  check("(X2) and so is the manager", /could not look/.test(r.unprotected?.forManager ?? ""));
}
process.exit(f.failureCount() > 0 ? 1 : 0);
