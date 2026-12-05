// B1 MCP round 15: worker_merge's review is bounded when a git call it makes hangs: a hung stat or patch call fails the review within the daemon's git bound, a hung name-status call only drops the file statuses (TS test merge-review-diffstat, BOUNDED a/c/d/e).
import { shimOwn } from "../lib/runner.mjs";
import { gitShimAvailable } from "../lib/git-shim.mjs";
import { doneWorker, fixture } from "../lib/fsgit.mjs";

const timed = async (fn) => { const t0 = Date.now(); const r = await fn(); return [r, Date.now() - t0]; };

export default [
  shimOwn("mcp-worker-merge-review-is-bounded-when-a-git-call-it-makes-hangs", "worker_merge on a one-file branch whose numstat or patch git call hangs answers an error after the daemon's git bound instead of hanging, and with only the name-status call hanging answers the review with its stat row and no file status", ["worker_merge"], async (c) => {
    if (!gitShimAvailable()) { c.skip("hanging a git call", "no C# compiler (csc.exe) to build the git stand-in on this host"); return; }
    const f = await fixture(c, { "README.md": "# v1\n" });
    const w = await doneWorker(c, f.mgr, { "one.txt": "one\n" }, "feat(judge): hung git");
    const shim = c.daemon.gitShim;
    const review = async (rule, args) => {
      const before = shim.calls().length;
      shim.arm({ ...rule, mode: "sleep", once: true });
      try {
        const t0 = Date.now();
        const r = await f.mgr.orch.call("worker_merge", { workerSessionId: w.id, ...args });
        return [r.data, Date.now() - t0, shim.calls().length - before, [r.status, r.isError]];
      } finally { shim.disarm(); }
    };
    const BOUND = "exceeded 15000ms (hung git child?)";

    const baseRes = await f.mgr.orch.call("worker_merge", { workerSessionId: w.id });
    const base = baseRes.data;
    c.eq("(setup) the unhindered review has the one row, and its row carries the file status A", [[baseRes.status, baseRes.isError], base.filesChanged, base.files.map((x) => [x.file, x.status])], [[200, false], 1, [["one.txt", "A"]]]);

    const [stat, statMs, statCalls, statEnv] = await review({ sub: "diff", has: ["--numstat"] }, {});
    c.eq("(e) a hung numstat call is intercepted exactly once and the review answers the numstat bound error whole, in the success envelope, not a stat", [statEnv, statCalls, stat.error, stat.files], [[200, false], 1, `git diff --numstat -z (diffBranch summary) ${BOUND}`, undefined]);
    c.check("(e) the error comes after the git bound, not at once nor never", statMs >= 14000 && statMs < 90000, `${statMs} ms; ${JSON.stringify(stat).slice(0, 200)}`);

    const [patch, patchMs, patchCalls, patchEnv] = await review({ sub: "diff", has: ["core.quotepath=false"] }, { fullDiff: true });
    c.eq("(c) a hung patch call is intercepted once and the fullDiff review answers the patch bound error whole, with no stat", [patchEnv, patchCalls, patch.error, patch.files, patch.patch], [[200, false], 1, `git diff (diffBranch patch) ${BOUND}`, undefined, undefined]);
    c.check("(c) the error comes after the git bound", patchMs >= 14000 && patchMs < 90000, `${patchMs} ms`);

    const [status, statusMs, statusCalls, statusEnv] = await review({ sub: "diff", has: ["--name-status"] }, {});
    c.eq("(d) one name-status call hangs (the second is not intercepted) and the review stays whole: the stat row with its counts, no file status", [statusEnv, statusCalls, status.error, status.filesChanged, status.files?.map((x) => [x.file, x.insertions, x.deletions, x.status])], [[200, false], 1, undefined, 1, [["one.txt", 1, 0, undefined]]]);
    c.check("(d) it answers after the git bound", statusMs >= 14000 && statusMs < 90000, `${statusMs} ms`);
  }),
];
