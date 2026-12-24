// Card 6e50f704 — git older than 2.38 cannot preview a merge. Loom still brings main in, with every path main
// changed checked on disk and no ignored file ever overwritten. The old git is a shim that reports 2.34.1 and
// rejects `merge-tree --write-tree`; everything else runs on the real git.
import "./_guard.mjs";
import { useOwnLoomHome } from "./_tmp-fixture.mjs";

useOwnLoomHome("lm-fwo-");
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();
const f = await import("./_forward-fixture.mjs");
const { check, git, tryGit, put, read, commit, ignore, hook, head, advanceMain, setup, register, service, confirm, mergeMainIntoWorktree } = f;
const { canonicalGit } = await import("../dist/git/bounded.js");

const calls = [];
let version = "git version 2.34.1";
const gitFactoryFor = (repo) => (p, ms) => {
  const real = canonicalGit(p, ms, undefined, undefined, undefined, repo);
  return {
    raw: async (args) => {
      calls.push(args.join(" "));
      if (args[0] === "version") return `${version}\n`;
      if (version.includes("2.34") && args.includes("merge-tree") && args.includes("--write-tree")) throw new Error("error: unknown option `write-tree'");
      return real.raw(args);
    },
  };
};
const forward = (s, deps = {}) => mergeMainIntoWorktree(s.repo, s.wt, { gitFactory: gitFactoryFor(s.repo), ...deps }, undefined, s.branch);
const mergeCalls = () => calls.filter((c) => / merge /.test(` ${c} `) && c.includes("--commit"));

{
  const s = await setup(); advanceMain(s); calls.length = 0;
  const r = await forward(s);
  check("(behind main) merged", r.ok === true && r.merged === true && read(s.wt, "b.txt") === "MAIN-b\n");
  check("(behind main) no preview was asked for", !calls.some((c) => c.includes("merge-tree")));
  check("(behind main) the merge runs with directory renames off", mergeCalls().length === 1 && mergeCalls()[0].includes("merge.directoryRenames=false"));
}
// Through the merge confirm, the path that today's main lands on such a host.
{
  const s = await setup(); advanceMain(s);
  const sessions = service({ unionMergeGitFactory: gitFactoryFor(s.repo) });
  const r = await confirm(sessions, register(s, { gateCommand: "node -e 0" }));
  check("(confirm) lands", r.merged === true && read(s.repo, "b.txt") === "MAIN-b\n");
}
for (const ignoredFiles of ["overwrite", "refuse"]) {
  const s = await setup();
  ignore(s, "local.env"); put(s.wt, "local.env", "SECRET\n"); commit(s.repo, "local.env", "from-main\n");
  const before = head(s.wt);
  const r = await forward(s, { ignoredFiles });
  check(`(ignored file, ${ignoredFiles}) never overwritten`, r.ok === false && r.blocked?.cause === "in-the-way" && read(s.wt, "local.env") === "SECRET\n" && head(s.wt) === before);
}
{
  const s = await setup(); commit(s.wt, "b.txt", "WORKER\n"); advanceMain(s);
  const before = head(s.wt);
  const r = await forward(s);
  check("(conflict) reported as a conflict, the worktree left as it was",
    r.ok === false && r.conflict === true && head(s.wt) === before && git(s.wt, "status --porcelain") === "" && read(s.wt, "b.txt") === "WORKER\n");
}
{
  const s = await setup(); advanceMain(s);
  hook(s, "pre-merge-commit", "echo HOOK > hooked.txt\ngit add hooked.txt\nexit 1");
  const r = await forward(s);
  check("(hook adds a file) not aborted, so the file is kept", r.ok === false && r.blocked?.cause === "half-merged" && read(s.wt, "hooked.txt") === "HOOK\n");
}
{
  const s = await setup(); advanceMain(s);
  hook(s, "pre-merge-commit", "exit 1");
  const r = await forward(s);
  check("(hook only fails) aborted, nothing left behind", r.ok === false && tryGit(s.wt, "rev-parse -q --verify MERGE_HEAD") === undefined && git(s.wt, "status --porcelain") === "");
}
// A file main adds is main's, not one the merge did not bring: the abort still runs.
{
  const s = await setup(); advanceMain(s, "added.txt", "MAIN\n");
  hook(s, "pre-merge-commit", "exit 1");
  const r = await forward(s);
  check(`(hook fails, main adds a file) aborted, nothing left behind: ${r.blocked?.cause}`, r.ok === false && tryGit(s.wt, "rev-parse -q --verify MERGE_HEAD") === undefined && git(s.wt, "status --porcelain") === "" && read(s.wt, "added.txt") === null);
}
{
  const s = await setup(); advanceMain(s);
  await forward(s, { ignoredFiles: "refuse" });
  commit(s.repo, "a.txt", "MAIN-a\n"); version = "git version 2.47.0"; calls.length = 0;
  const r = await forward(s);
  check("(upgraded without a restart) the preview is used again", r.ok === true && calls.some((c) => c.includes("merge-tree --write-tree")));
}

f.finish();
