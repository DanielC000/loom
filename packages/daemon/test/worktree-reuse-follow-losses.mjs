// Card 9ce5afc2 — following Loom's start texts for a reused worktree, literally, loses nothing. Every case starts
// the card again through createWorktree, does what the kickoff says with real git, and compares bytes.
import "./_guard.mjs";
import fs from "node:fs";
import path from "node:path";
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";

useOwnLoomHome("lm-flw-");
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();
const f = await import("./_forward-fixture.mjs");
const t = await import("./_follow-start-text.mjs");
const { check, git, put, read, commit, ignore, setup, finish, seedSubmodule } = f;
const { run, followUntilClear, follow, promptFor, keepDir, kept, sections, isSafeOnly } = t;

const DRAFT = "DRAFT\n";
/** Follow until clear, then merge main by hand as the header of an ordinary stale start says. */
async function scenario(label, s, drafts, extra) {
  const keep = keepDir();
  const prompts = await followUntilClear(s, keep);
  const behind = run(s.wt, "merge-base", "--is-ancestor", "main", "HEAD").status !== 0;
  if (behind) t.mergeAsSaid(s, prompts.at(-1));
  const lost = Object.entries(drafts).filter(([name, body]) => !kept(s, keep, name, body)).map(([name]) => name);
  check(`(${label}) no draft is lost by following the texts`, lost.length === 0);
  if (lost.length > 0) console.log(`      lost: ${lost.slice(0, 5).join(", ")}${lost.length > 5 ? ` and ${lost.length - 5} more` : ""}`);
  check(`(${label}) the last start asks for no safe steps`, !isSafeOnly(prompts.at(-1)));
  await extra?.(prompts, keep);
}

// B1: a dirty file hides the ignored draft main adds.
{
  const s = await setup();
  ignore(s, "notes.local"); put(s.wt, "a.txt", "good\n"); put(s.wt, "notes.local", DRAFT);
  commit(s.repo, "notes.local", "from main\n");
  await scenario("B1 dirty + ignored draft", s, { "notes.local": DRAFT, "a.txt": "good\n" });
}
// B1: a dirty file hides the edit git cannot see.
for (const mark of ["--assume-unchanged", "--skip-worktree"]) {
  const s = await setup();
  put(s.wt, "a.txt", "good\n"); git(s.wt, `update-index ${mark} b.txt`); put(s.wt, "b.txt", DRAFT);
  commit(s.repo, "b.txt", "from main\n");
  await scenario(`B1 dirty + hidden edit ${mark}`, s, { "b.txt": DRAFT, "a.txt": "good\n" });
}
// B1: an empty branch with a hidden edit and an ignored draft main adds.
{
  const s = await setup({ ahead: false });
  ignore(s, "notes.local"); git(s.wt, "update-index --skip-worktree b.txt"); put(s.wt, "b.txt", "x\n"); put(s.wt, "notes.local", DRAFT);
  commit(s.repo, "notes.local", "from main\n");
  await scenario("B1 empty branch", s, { "notes.local": DRAFT, "b.txt": "x\n" });
}
// B2: a conflict hides the draft.
{
  const s = await setup();
  commit(s.wt, "a.txt", "own a\n"); ignore(s, "notes.local"); put(s.wt, "notes.local", DRAFT);
  commit(s.repo, "a.txt", "main a\n"); commit(s.repo, "notes.local", "from main\n");
  await scenario("B2 conflict + ignored draft", s, { "notes.local": DRAFT });
}
// B2: a conflict hides a link where main adds a folder; a merge by hand would write outside the worktree.
{
  const s = await setup();
  const outside = mkdtempManaged("lm-out-"); put(outside, "f.txt", "OUTSIDE\n");
  commit(s.wt, "a.txt", "own a\n"); ignore(s, "linked"); fs.symlinkSync(outside, path.join(s.wt, "linked"), "junction");
  commit(s.repo, "a.txt", "main a\n"); commit(s.repo, "linked/f.txt", "from main\n");
  await scenario("B2 conflict + link", s, {}, () => check("(B2 link) nothing was written outside the worktree", read(outside, "f.txt") === "OUTSIDE\n"));
}
// B3: more paths than one list shows.
{
  const s = await setup();
  ignore(s, "*.local");
  const names = Array.from({ length: 35 }, (_, i) => `n${i + 10}.local`);
  for (const n of names) { put(s.wt, n, DRAFT); put(s.repo, n, "from main\n"); }
  git(s.repo, "add -f ."); git(s.repo, "commit -qm many");
  await scenario("B3 35 in the way", s, Object.fromEntries(names.map((n) => [n, DRAFT])), (prompts) => {
    check("(B3) a cut list says that more is not shown", /MORE /.test(prompts[0]));
  });
}
// B5: a marked submodule holds local commits and edits.
for (const mark of ["--assume-unchanged", "--skip-worktree"]) {
  for (const ahead of [false, true]) {
    const s = await setup({ ahead, seed: seedSubmodule });
    const sub = path.join(s.wt, "sub");
    git(s.wt, `clone -q "${path.join(s.repo, "sub").replace(/\\/g, "/")}" sub`);
    git(sub, "config user.name fwd"); git(sub, "config user.email fwd@loom"); git(sub, "config core.autocrlf false");
    commit(sub, "v.txt", "SUB COMMIT\n"); put(sub, "v.txt", DRAFT); const at = git(sub, "rev-parse HEAD");
    git(s.wt, `update-index ${mark} sub`); git(s.repo, "config submodule.recurse true");
    commit(s.repo, "moved.txt", "m\n");
    const keep = keepDir();
    const prompts = await followUntilClear(s, keep, 2);
    const label = `B5 ${mark} ahead=${ahead}`;
    // Loom may merge main itself and then has nothing to say; if it says anything, it is "leave it", with no command.
    const said = prompts[0].split("KICKOFF")[0];
    const merged = run(s.wt, "merge-base", "--is-ancestor", "main", "HEAD").status === 0 && !/Stale branch base|did not reset/.test(said);
    check(`(${label}) no file advice for the submodule`, (merged || sections(said).leave.includes("sub")) && !/`git [^`]*(restore|checkout|reset|submodule update)/.test(said));
    check(`(${label}) its commit and edit are kept`, git(sub, "rev-parse HEAD") === at && read(sub, "v.txt") === DRAFT);
  }
}
// Rule 7: a draft FILE stands where the folder of an absent, hidden file was.
{
  const s = await setup({ ahead: false, seed: (repo) => commit(repo, "d/f", "seed\n") });
  git(s.wt, "update-index --assume-unchanged d/f"); fs.rmSync(path.join(s.wt, "d"), { recursive: true }); put(s.wt, "d", DRAFT);
  commit(s.repo, "moved.txt", "m\n");
  await scenario("rule 7", s, { d: DRAFT });
}
// M1: "by name" for a name that is also a pattern.
{
  const s = await setup({ ahead: false, seed: (repo) => { commit(repo, "a[1].txt", "one\n"); commit(repo, "a1.txt", "two\n"); } });
  commit(s.wt, "w.txt", "w\n");
  put(s.wt, "a[1].txt", "junk\n"); put(s.wt, "a1.txt", DRAFT);
  const r = await f.reuse(s);
  const prompt = promptFor(s, r);
  run(s.wt, ...(prompt.includes("--literal-pathspecs") ? ["--literal-pathspecs"] : []), "restore", "--", "a[1].txt");
  check("(M1) undoing one file by name leaves the other", read(s.wt, "a1.txt") === DRAFT);
}
// M2: the list of leftover changes is cut between names, never inside one.
{
  const s = await setup();
  const names = Array.from({ length: 30 }, (_, i) => `${"x".repeat(90)}-${i + 10}.txt`);
  for (const n of names) put(s.wt, n, "new\n");
  const r = await f.reuse(s);
  const lines = r.reusedDirtyWorktree.statusSummary.split("\n");
  check("(M2) every listed line is a whole name", lines.length > 0 && lines.every((l) => names.includes(l)));
  check("(M2) the list is marked as cut", r.reusedDirtyWorktree.truncated === true && /MORE /.test(promptFor(s, r)));
}
// B7: a name with a line break (the file system here may not allow one).
{
  const s = await setup();
  ignore(s, "keep.txt"); put(s.wt, "keep.txt", DRAFT);
  let made = true;
  try { put(s.wt, "junk\nkeep.txt", "junk\n"); } catch { made = false; }
  if (!made || !fs.readdirSync(s.wt).includes("junk\nkeep.txt")) console.log("SKIP  (B7) this file system takes no line break in a name");
  else {
    const r = await f.reuse(s);
    check("(B7) one name, one line, the break visible", r.reusedDirtyWorktree.statusSummary === String.raw`"junk\nkeep.txt"`);
  }
}

await finish?.();
process.exit(f.failureCount() > 0 ? 1 : 0);
