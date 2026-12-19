// fs-git B1 round 28: the per-repo index lock a solo squash merge shares with the git writers (TS test merge-writer-index-lock; merge-repo-mutex was tried and not built, see runs/fsgit-r28/README.md).
// The TS tests call mergeBranch and GitWriter in process. The judge holds the merge's own `git commit` inside a pre-commit hook that waits for a release file, then calls the REST writers while it is held.
// The hook is a plant (a repository hook is the owner's own configuration, not a Loom route). The hold is released by the scenario, never by a clock, and the writers' answers are read against that release.
import fs from "node:fs";
import path from "node:path";
import { S } from "../lib/runner.mjs";
import { waitFor } from "../lib/client.mjs";
import { confirm, doneWorker, fixture, git } from "../lib/fsgit.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const WINDOW_MS = 3000;
const dbg = (label, v) => { if (process.env.JUDGE_DEBUG) console.log(label, JSON.stringify(v).slice(0, 1500)); };
const HOOK = `#!/bin/sh
d=.git
if [ -f "$d/hang-fired" ]; then exit 0; fi
touch "$d/hang-fired"
n=0
while [ ! -f "$d/hook-release" ] && [ "$n" -lt 600 ]; do sleep 0.1; n=$((n+1)); done
exit 0
`;
/** A pre-commit hook in the canonical repo whose FIRST run waits for `release()`: `fired()` is true once that run began. */
function holdHook(repo) {
  const hook = path.join(repo, ".git", "hooks", "pre-commit");
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, HOOK, { mode: 0o755 });
  const mark = (n) => path.join(repo, ".git", n);
  return { fired: () => fs.existsSync(mark("hang-fired")), release:() => fs.writeFileSync(mark("hook-release"), "") };
}
/** `p` is a started request: `answered()` says whether it already answered, `done` is its eventual result. */
const watch = (p) => { const w = { answered: false, value: undefined }; w.done = p.then((v) => { w.answered = true; w.value = v; return v; }); return w; };
const trailerCommits = (repo, branch) => git(repo, "log", "--format=%H", `--grep=^Loom-Worker-Branch: ${branch}$`).split("\n").filter(Boolean);
const filesOf = (repo, sha) => git(repo, "show", "--format=", "--name-only", sha).split("\n").filter(Boolean).sort();

/** A worker's solo merge held inside its commit hook, with `fire(f)` called once the hold began; returns what each side answered and whether the writer answered before the release. */
async function mergeHeldWith(c, fire) {
  const f = await fixture(c);
  const w = await doneWorker(c, f.mgr, { "feat.txt": "work\n" });
  const hook = holdHook(f.repo);
  const merge = watch(confirm(f.mgr, w));
  await waitFor(() => hook.fired(), { what: "the merge's commit to enter the held pre-commit hook", timeoutMs: 60000 });
  const writer = watch(fire(f));
  await Promise.race([writer.done, sleep(WINDOW_MS)]);
  const writerAnsweredBeforeRelease = writer.answered;
  hook.release();
  const [m, wr] = await Promise.all([merge.done, writer.done]);
  return { f, w, m, wr, writerAnsweredBeforeRelease };
}

export default [
  S("git-writer-commit-during-a-merge-queues-behind-it-and-finds-nothing-staged-to-steal", "a REST git commit sent while a solo merge's own commit is held in a pre-commit hook answers only after the merge landed, with nothing to commit, and no stray commit lands", ["worker_merge_confirm", "POST /api/projects/:id/git/commit"], async (c) => {
    const { f, w, m, wr, writerAnsweredBeforeRelease } = await mergeHeldWith(c, (fx) => c.api.post(`/api/projects/${fx.p.id}/git/commit`, { message: "stray edit landing mid-merge" }));
    dbg("merge", m); dbg("writer", wr);
    const sha = m.merged ? git(f.repo, "rev-parse", "HEAD") : null;
    c.eq("the writer's commit did not answer while the merge's commit was held", writerAnsweredBeforeRelease, false);
    c.eq("the merge landed", m.merged, true);
    c.eq("the writer's answer is a refusal that there was nothing to commit", [wr.status, wr.json?.ok, wr.json?.error], [200, false, "nothing to commit (working tree clean)"]);
    c.eq("main's tip is the merge's own commit: the branch's trailer, the branch's file, no stray subject anywhere in history", [sha !== null && trailerCommits(f.repo, w.branch).includes(sha), sha === null ? null : filesOf(f.repo, sha), git(f.repo, "log", "--format=%s").split("\n").includes("stray edit landing mid-merge")], [true, ["feat.txt"], false]);
  }),
  S("git-writer-create-branch-during-a-merge-queues-behind-it-and-the-landing-stays-on-the-mainline-branch", "a REST create-branch sent while a solo merge's own commit is held in a pre-commit hook answers only after the merge landed, and the merge's commit is on the mainline branch", ["worker_merge_confirm", "POST /api/projects/:id/git/branch"], async (c) => {
    let mainline = null;
    const { f, w, m, wr, writerAnsweredBeforeRelease } = await mergeHeldWith(c, (fx) => { mainline = git(fx.repo, "rev-parse", "--abbrev-ref", "HEAD"); return c.api.post(`/api/projects/${fx.p.id}/git/branch`, { name: "stray-branch-created-mid-merge" }); });
    dbg("merge", m); dbg("writer", wr);
    const landed = m.merged ? git(f.repo, "log", "-1", "--format=%H", mainline) : null;
    c.eq("the branch creation did not answer while the merge's commit was held", writerAnsweredBeforeRelease, false);
    c.eq("the merge landed", m.merged, true);
    c.eq("the mainline branch's own tip carries the worker branch's trailer and the worker's file", [landed !== null && trailerCommits(f.repo, w.branch).includes(landed), landed === null ? null : filesOf(f.repo, landed)], [true, ["feat.txt"]]);
    c.eq("the stray branch was created after the landing, so it starts at the merge's commit", [wr.status, wr.json?.ok, git(f.repo, "rev-parse", "stray-branch-created-mid-merge") === landed], [200, true, true]);
  }),
];
