// fs-git B1 round 41: the vault-pause lease of the human git write routes (TS test git-writer-pause-admission-timing).
// The TS test holds the canonical index lock with withCanonicalIndexLock in process and calls GitWriter.checkout, createBranch and commit while it is held. Here the call under test holds the lock itself: its own locked git call is HELD inside git (the git stand-in's release mode, whose calls.log record is the event anchor), and the lease file is read while it is held and after it finishes.
// NOT BUILT: the TS reads that the lease has NOT been taken while the call is still queued (L64-L67, L79-L82, L94-L97). The lease is written in the same turn that queues the call (writer.ts:521, :614, :702), no route or event shows a call queued, and the call's own earlier git call (the operational-home toplevel read, writer.ts:269) ends a turn before it: a read after any wait cannot tell a lease taken at call time from one taken at admission (judge/runs/fsgit-r41/README.md).
// PLANTED: the dirty file the commit family stages, and the branch the checkout family switches to (made with git).
import fs from "node:fs";
import path from "node:path";
import { shimOwn } from "../lib/runner.mjs";
import { waitFor } from "../lib/client.mjs";
import { gitShimAvailable } from "../lib/git-shim.mjs";
import { fixture, git } from "../lib/fsgit.mjs";

const leaseFile = (repo) => path.join(repo, ".git", "loom-vault-pause.json");
const holders = (repo) => (fs.existsSync(leaseFile(repo)) ? JSON.parse(fs.readFileSync(leaseFile(repo), "utf8")).leases.length : 0);

/** Runs `fire()` (a human git write route) with its locked git call `sub` held, reads the lease while it is held, releases it, and returns the answer and the state after. */
async function heldCall(c, f, rule, fire) {
  const shim = c.daemon.gitShim;
  const releaseFile = path.join(fs.mkdtempSync(path.join(shim.dir, "rel-")), "release.txt");
  c.onDone(async () => { fs.writeFileSync(releaseFile, "go\n"); });
  const count = (mode) => shim.calls().filter((x) => x.mode === mode).length;
  const [heldBefore, releasedBefore] = [count("release"), count("released")];
  const held = () => count("release") - heldBefore;
  const released = () => count("released") - releasedBefore;
  shim.arm({ ...rule, mode: "release", releaseFile, holdMs: 120000, once: true, cwdHas: f.repo.replaceAll("\\", "/") });
  const call = fire().then((r) => ({ r }), (e) => ({ e }));
  await waitFor(() => held() === 1, { what: `the locked git call ${rule.sub} held inside git`, timeoutMs: 60000 });
  const during = { held: held(), released: released(), holders: holders(f.repo) };
  fs.writeFileSync(releaseFile, "go\n");
  const answer = await call;
  return { during, answer, after: { released: released(), leaseFile: fs.existsSync(leaseFile(f.repo)) } };
}

export default [
  shimOwn("human-git-checkout-branch-and-commit-hold-one-vault-pause-lease-while-their-locked-git-call-runs-and-leave-none", "each human git write route (checkout, create branch, commit) holds exactly one vault-pause lease while its locked git call is held and no lease file once it answers", [], async (c) => {
    if (!gitShimAvailable()) { c.skip("holding a git call", "no C# compiler (csc.exe) to build the git stand-in on this host"); return; }
    const f = await fixture(c, undefined, { gate: false });
    const base = git(f.repo, "symbolic-ref", "--short", "HEAD");
    c.eq("setup: no lease file before any call", fs.existsSync(leaseFile(f.repo)), false);

    git(f.repo, "branch", "r41-other");
    const co = await heldCall(c, f, { sub: "checkout", has: ["r41-other"] }, () => c.api.post(`/api/projects/${f.p.id}/git/checkout`, { branch: "r41-other" }));
    c.eq("[checkout] while its locked git checkout is held: one call held, none released, exactly one lease holder", [co.during.held, co.during.released, co.during.holders], [1, 0, 1]);
    c.eq("[checkout] the route answers ok on the branch it switched to (TS L68)", [co.answer.r?.status, co.answer.r?.json?.ok, co.answer.r?.json?.branch, git(f.repo, "symbolic-ref", "--short", "HEAD")], [200, true, "r41-other", "r41-other"]);
    c.eq("[checkout] after it answers no lease file is left (TS L69)", co.after.leaseFile, false);
    git(f.repo, "checkout", "-q", base);

    const cb = await heldCall(c, f, { sub: "checkout", has: ["-b", "r41-feature"] }, () => c.api.post(`/api/projects/${f.p.id}/git/branch`, { name: "r41-feature" }));
    c.eq("[createBranch] while its locked git checkout -b is held: one call held, none released, exactly one lease holder", [cb.during.held, cb.during.released, cb.during.holders], [1, 0, 1]);
    c.eq("[createBranch] the route answers ok on the new branch, which is checked out (TS L83)", [cb.answer.r?.status, cb.answer.r?.json?.ok, cb.answer.r?.json?.branch, git(f.repo, "symbolic-ref", "--short", "HEAD")], [200, true, "r41-feature", "r41-feature"]);
    c.eq("[createBranch] after it answers no lease file is left (TS L84)", cb.after.leaseFile, false);

    fs.writeFileSync(path.join(f.repo, "r41-new.txt"), "added\n");
    git(f.repo, "config", "user.email", "judge@loom.test");
    git(f.repo, "config", "user.name", "judge");
    c.eq("setup (PLANTED): the commit family has an untracked file to stage and the repo has a configured identity (the route sets none)", [git(f.repo, "status", "--porcelain").includes("?? r41-new.txt"), git(f.repo, "config", "user.email")], [true, "judge@loom.test"]);
    const cm = await heldCall(c, f, { sub: "commit" }, () => c.api.post(`/api/projects/${f.p.id}/git/commit`, { message: "feat(judge): r41 admitted commit" }));
    c.eq("[commit] while its locked git commit is held: one call held, none released, exactly one lease holder", [cm.during.held, cm.during.released, cm.during.holders], [1, 0, 1]);
    c.eq("[commit] the route answers ok with a commit hash (TS L98)", [cm.answer.r?.status, cm.answer.r?.json?.ok, typeof cm.answer.r?.json?.hash, cm.answer.r?.json?.error], [200, true, "string", undefined]);
    c.eq("[commit] after it answers no lease file is left (TS L99)", cm.after.leaseFile, false);
    c.eq("[commit] the commit landed with the message and the file (TS L100)", [git(f.repo, "log", "-1", "--pretty=%s"), git(f.repo, "show", "--name-only", "--pretty=", "HEAD")], ["feat(judge): r41 admitted commit", "r41-new.txt"]);
  }),
];
