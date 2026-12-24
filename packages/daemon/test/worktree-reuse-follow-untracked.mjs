// Card a9af877c: a draft the branch took out of git (`git rm --cached`) stands where main, which deleted that path,
// puts something else. Loom stops for another reason; whoever follows its texts keeps the draft, byte for byte.
import "./_guard.mjs";
import fs from "node:fs";
import path from "node:path";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";

useOwnLoomHome("lm-flu-");
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();
const f = await import("./_forward-fixture.mjs");
const t = await import("./_follow-start-text.mjs");
const { check, git, put, commit, ignore, setup } = f;

const merged = (s) => t.run(s.wt, "merge-base", "--is-ancestor", "main", "HEAD").status === 0;

for (const shape of ["folder", "file"]) {
  const draft = shape === "folder" ? "d/draft" : "p";
  for (const why of ["dirty", "conflict", "staged"]) {
    const label = `${shape}, ${why}`;
    const s = await setup({ ahead: why === "staged", seed: (repo) => { commit(repo, draft, "seeded\n"); commit(repo, "c.txt", "base\n"); } });
    ignore(s, draft);
    git(s.wt, `rm -q --cached ${draft}`);
    if (why !== "staged") git(s.wt, "commit -qm untrack");
    put(s.wt, draft, "DRAFT\n");
    if (why === "dirty") put(s.wt, "c.txt", "own\n");
    if (why === "conflict") commit(s.wt, "c.txt", "own\n");
    git(s.repo, `rm -q ${draft}`); git(s.repo, "commit -qm drop");
    commit(s.repo, shape === "folder" ? "d" : "p/x", "main\n");
    if (why === "conflict") commit(s.repo, "c.txt", "main c\n");

    const keep = t.keepDir();
    let prompts = await t.followUntilClear(s, keep);
    // A wholly loose folder is listed as one.
    check(`(${label}) the first text names the draft, or its folder, to move`, t.sections(prompts[0]).move.some((m) => draft === m || draft.startsWith(`${m}/`)));
    // What is staged is committed, as the text of such a worktree asks; only then can the merge go ahead.
    if (why === "staged" && t.run(s.wt, "diff", "--cached", "--quiet").status !== 0) {
      t.run(s.wt, "commit", "-qm", "staged");
      prompts = await t.followUntilClear(s, keep);
    }
    if (!merged(s)) t.mergeAsSaid(s, prompts.at(-1));
    check(`(${label}) the draft is kept`, t.kept(s, keep, draft, "DRAFT\n"));
  }
}
{ // a file the index holds, unedited, that main deletes is not anybody's to move
  const s = await setup({ seed: (repo) => { commit(repo, "d/kept", "seeded\n"); commit(repo, "c.txt", "base\n"); } });
  put(s.wt, "c.txt", "own\n");
  git(s.repo, "rm -q d/kept"); git(s.repo, "commit -qm drop"); commit(s.repo, "d", "main\n");
  const prompt = t.promptFor(s, await f.reuse(s));
  check("(tracked, unedited) not listed", !/- "d\/kept"/.test(prompt) && fs.existsSync(path.join(s.wt, "d", "kept")));
}
process.exit(f.failureCount() > 0 ? 1 : 0);
