// fs-git B1 round 26: the solo landing's own commits, driven through worker_merge_confirm on real workers: the union of main into the worktree before the gate (TS test merge-union-gate), the author and committer of the squash and of the union merge commit under every identity shape (merge-solo-squash-identity-fallback, merge-main-into-worktree-identity-fallback), the trailer stamp (merge-precommit-trailer-stamp) and the message file (merge-squash-commit-tempfile).
// Planted state, not a product route: main is advanced with git calls on the canonical checkout, and the daemon's own environment carries the identity variables of each identity scenario.
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { S } from "../lib/runner.mjs";
import { confirm, doneWorker, events, fixture, forWorker, git, gitOk, landByHand, read, setCfg } from "../lib/fsgit.mjs";

const dbg = (label, v) => { if (process.env.JUDGE_DEBUG) console.log(label, JSON.stringify(v).slice(0, 1500)); };
const FALLBACK = "Loom <loom@localhost>";
const LENIENT = "process.exit(0);\n";
const STRICT = "const fs=require('fs'); process.exit(fs.existsSync('new-requirement.txt') ? 0 : 1);\n";
const columnOf = async (c, w) => (await c.api.get(`/api/tasks/${w.task.id}`)).json.columnKey;
const idents = (cwd) => [git(cwd, "log", "-1", "--format=%an <%ae>"), git(cwd, "log", "-1", "--format=%cn <%ce>")];
const commitOnMain = (repo, file, text, subject) => { fs.writeFileSync(path.join(repo, file), text); git(repo, "add", "-A"); git(repo, "commit", "-q", "-m", subject); };
const pathSetDigest = (repo, sha) => crypto.createHash("sha256").update(git(repo, "-c", "core.quotePath=false", "diff", "--name-only", "--no-renames", `${sha}^..${sha}`).split("\n").filter(Boolean).sort().join("\n")).digest("hex");
const gateFixture = async (c, files) => {
  const f = await fixture(c, files);
  await setCfg(c, f.p, { gateCommand: "node check.cjs" });
  return f;
};
const norm = (s) => s.replaceAll("\r\n", "\n");

const identityScenario = (id, title, env, prepare, expected) => S(id, title, ["worker_merge_confirm"], async (c) => {
  const f = await fixture(c, undefined, { gate: false });
  prepare(f.repo);
  const w = await doneWorker(c, f.mgr, { "feature.txt": "worker content\n" });
  const r = await confirm(f.mgr, w);
  dbg(id, r);
  c.eq("the confirm merges", r.merged, true);
  c.eq("the landing commit's author and committer", idents(f.repo), expected);
}, { own: true, env });

export default [
  S("merge-union-gate-refuses-a-branch-that-fails-the-gate-against-the-union-with-main-and-keeps-the-worktree", "a branch cut before main tightened the gate script is refused when the gate fails against the union of main into the worktree, with main unchanged, the worktree kept holding main's script, the card not done and a merge_rejected event", ["worker_merge_confirm"], async (c) => {
    const f = await gateFixture(c, { "README.md": "# mug\n", "check.cjs": LENIENT });
    const w = await doneWorker(c, f.mgr, { "feature-a.txt": "work for A\n" });
    commitOnMain(f.repo, "check.cjs", STRICT, "chore(judge): tighten check.cjs");
    const head = git(f.repo, "rev-parse", "HEAD");
    const r = await confirm(f.mgr, w);
    dbg("A", r);
    c.eq("(A) the confirm is refused", r.merged, false);
    c.check("(A) the reason names the build gate", /gate|build/i.test(r.reason ?? ""), r.reason);
    c.eq("(A) main did not move, the worktree is kept and the card is not done", [git(f.repo, "rev-parse", "HEAD"), fs.existsSync(w.worktreePath), (await columnOf(c, w)) !== "done"], [head, true, true]);
    c.eq("(A) the worktree holds main's strict check script: the union reached it before the gate", norm(read(path.join(w.worktreePath, "check.cjs"))), STRICT);
    c.eq("(A) a merge_rejected event names the worker", (await forWorker(c, f.mgr, "merge_rejected", w)).length, 1);
  }),

  S("merge-union-gate-lands-only-the-branchs-own-change-when-the-union-with-main-is-green", "a branch whose union with main's forward progress passes the gate lands, the landing commit holds only the branch's file, main's own advance is present, the worktree is removed and the card is done", ["worker_merge_confirm"], async (c) => {
    const f = await gateFixture(c, { "README.md": "# mug\n", "check.cjs": LENIENT });
    const w = await doneWorker(c, f.mgr, { "feature-b.txt": "work for B\n" });
    commitOnMain(f.repo, "main-advance.txt", "main moved forward\n", "chore(judge): main advance");
    const r = await confirm(f.mgr, w);
    dbg("B", r);
    c.eq("(B) the confirm merges", r.merged, true);
    c.eq("(B) main's own advance and the branch's file are both present", [fs.existsSync(path.join(f.repo, "main-advance.txt")), fs.existsSync(path.join(f.repo, "feature-b.txt"))], [true, true]);
    c.eq("(B) the landing commit changes the branch's file alone", git(f.repo, "show", "--name-only", "--format=", "HEAD").split("\n").filter(Boolean), ["feature-b.txt"]);
    c.eq("(B) the worktree is removed and the card is done", [fs.existsSync(w.worktreePath), await columnOf(c, w)], [false, "done"]);
  }),

  S("merge-union-gate-refuses-a-textual-conflict-with-main-before-any-squash-and-leaves-the-worktree-clean", "a branch and main that edited the same file are refused with a conflict reason, main unchanged, the worktree kept clean and not mid-merge, the card not done and a merge_rejected event", ["worker_merge_confirm"], async (c) => {
    const f = await gateFixture(c, { "README.md": "# mug\n", "check.cjs": LENIENT });
    const w = await doneWorker(c, f.mgr, { "README.md": "branch version\n" });
    commitOnMain(f.repo, "README.md", "main version\n", "chore(judge): main README");
    const head = git(f.repo, "rev-parse", "HEAD");
    const r = await confirm(f.mgr, w);
    dbg("C", r);
    c.eq("(C) the confirm is refused", r.merged, false);
    c.check("(C) the reason names the conflict", /conflict/i.test(r.reason ?? ""), r.reason);
    c.eq("(C) main did not move and still holds its own README", [git(f.repo, "rev-parse", "HEAD"), read(path.join(f.repo, "README.md"))], [head, "main version\n"]);
    c.eq("(C) the worktree is kept, has no MERGE_HEAD and a clean status", [fs.existsSync(w.worktreePath), gitOk(w.worktreePath, "rev-parse", "-q", "--verify", "MERGE_HEAD"), git(w.worktreePath, "status", "--porcelain")], [true, false, ""]);
    c.eq("(C) a merge_rejected event names the worker and the card is not done", [(await forWorker(c, f.mgr, "merge_rejected", w)).length, (await columnOf(c, w)) !== "done"], [1, true]);
  }),

  S("merge-union-gate-finishes-an-already-landed-branch-without-a-union-merge-or-a-gate", "a branch main already carries as a squash commit with its trailer, its worktree still present, finishes as ALREADY_MERGED: no new commit, no gate run, no rejection, the worktree removed and the card done", ["worker_merge_confirm"], async (c) => {
    const f = await fixture(c, { "README.md": "# mug\n", "check.cjs": LENIENT });
    const w = await doneWorker(c, f.mgr, { "feature-d.txt": "already landed work\n" });
    landByHand(f.repo, w.branch, "feat(judge): already landed");
    const head = git(f.repo, "rev-parse", "HEAD");
    const r = await confirm(f.mgr, w);
    dbg("D", r);
    c.eq("(D) the confirm merges as ALREADY_MERGED", [r.merged, r.emptyKind], [true, "ALREADY_MERGED"]);
    c.eq("(D) main did not move and the configured gate never ran", [git(f.repo, "rev-parse", "HEAD"), f.gate.ran()], [head, false]);
    c.eq("(D) the worktree is removed and the card is done", [fs.existsSync(w.worktreePath), await columnOf(c, w)], [false, "done"]);
    c.eq("(D) no merge_rejected event was recorded", (await events(c, f.mgr, "merge_rejected")).length, 0);
  }),

  identityScenario("merge-solo-squash-with-no-git-identity-lands-under-the-fallback-identity", "a solo squash on a host with no git identity anywhere lands with Loom's fallback identity as author and committer", {}, () => {}, [FALLBACK, FALLBACK]),
  identityScenario("merge-solo-squash-keeps-a-repository-identity", "a solo squash in a repository that has its own identity lands under it, never under the fallback", {}, (repo) => { git(repo, "config", "user.name", "configured-b"); git(repo, "config", "user.email", "configured-b@loom"); }, ["configured-b <configured-b@loom>", "configured-b <configured-b@loom>"]),
  identityScenario("merge-solo-squash-keeps-a-configured-name-with-an-email-from-the-environment", "a solo squash with the name in the repository config and the email only in the EMAIL variable lands under that name and that address, never under the fallback", { EMAIL: "env-c@loom" }, (repo) => git(repo, "config", "user.name", "configured-c"), ["configured-c <env-c@loom>", "configured-c <env-c@loom>"]),
  identityScenario("merge-solo-squash-keeps-an-identity-given-only-by-the-git-variables", "a solo squash with the identity only in the GIT_AUTHOR_* and GIT_COMMITTER_* variables lands under them", { GIT_AUTHOR_NAME: "env-author-d", GIT_AUTHOR_EMAIL: "env-author-d@loom", GIT_COMMITTER_NAME: "env-committer-d", GIT_COMMITTER_EMAIL: "env-committer-d@loom" }, () => {}, ["env-author-d <env-author-d@loom>", "env-committer-d <env-committer-d@loom>"]),
  identityScenario("merge-solo-squash-splits-author-and-committer-when-only-the-committer-is-unresolvable", "a solo squash whose author resolves from GIT_AUTHOR_NAME and EMAIL and whose committer name is empty lands with the author kept and the committer under the fallback", { GIT_AUTHOR_NAME: "Alice", EMAIL: "alice@real", GIT_COMMITTER_NAME: "" }, () => {}, ["Alice <alice@real>", FALLBACK]),

  ...[
    ["merge-main-into-the-worktree-with-no-git-identity-commits-under-the-fallback-identity", "the union merge commit of main into a worktree on a host with no git identity is made under Loom's fallback identity", {}, () => {}, [FALLBACK, FALLBACK]],
    ["merge-main-into-the-worktree-keeps-a-configured-name-with-an-email-from-the-environment", "the union merge commit with the name in the repository config and the email only in the EMAIL variable is made under that name and that address", { EMAIL: "env-mmiw@loom" }, (repo) => git(repo, "config", "user.name", "configured-mmiw"), ["configured-mmiw <env-mmiw@loom>", "configured-mmiw <env-mmiw@loom>"]],
  ].map(([id, title, env, prepare, expected]) => S(id, title, ["worker_merge_confirm"], async (c) => {
    const f = await fixture(c, undefined, { gate: false });
    prepare(f.repo);
    await setCfg(c, f.p, { gateCommand: `node -e "process.exit(1)"` });
    const w = await doneWorker(c, f.mgr, { "branch-file.txt": "branch work\n" });
    commitOnMain(f.repo, "main-file.txt", "main advance\n", "chore(judge): main advance");
    const branchTip = git(w.worktreePath, "rev-parse", "HEAD");
    const mainHead = git(f.repo, "rev-parse", "HEAD");
    const r = await confirm(f.mgr, w);
    dbg(id, r);
    c.eq("the failing gate refuses the confirm and keeps the worktree", [r.merged, fs.existsSync(w.worktreePath)], [false, true]);
    c.eq("the worktree's head is a merge commit whose parents are the branch tip and main's head", git(w.worktreePath, "rev-list", "--parents", "-1", "HEAD").split(" ").slice(1), [branchTip, mainHead]);
    c.eq("the merge commit's author and committer", idents(w.worktreePath), expected);
  }, { own: true, env })),

  S("merge-solo-landing-runs-the-commit-msg-hook-once-and-stamps-base-and-path-set-trailers", "a commit-msg hook fires exactly once for a solo landing, its trailer survives onto the one landed commit beside Loom-Worker-Base and Loom-Worker-PathSet, and the stamped path-set digest equals an independent digest of the landed change, for a plain landing and for one onto a path main renamed", ["worker_merge_confirm"], async (c) => {
    const f = await fixture(c, { "shared.txt": "line1\nline2\nline3\n" }, { gate: false });
    const hookPath = path.resolve(f.repo, git(f.repo, "rev-parse", "--git-path", "hooks"), "commit-msg");
    const counter = path.resolve(f.repo, git(f.repo, "rev-parse", "--git-path", "hook-fired-count")).replaceAll("\\", "/");
    const trailers = (sha) => { const body = git(f.repo, "log", "-1", "--format=%B", sha); return { body, stamped: body.match(/Loom-Worker-PathSet: (\S+)/)?.[1], base: body.match(/Loom-Worker-Base: (\S+)/)?.[1], run: body.match(/Signed-off-by-run: (\d+)/)?.[1] }; };

    const plain = await doneWorker(c, f.mgr, { "new-file.txt": "plain new content\n", "a-second.txt": "second\n" });
    fs.writeFileSync(hookPath, `#!/bin/sh\ncount=$(cat "${counter}" 2>/dev/null || echo 0)\nnext=$((count + 1))\necho $next > "${counter}"\necho "Signed-off-by-run: $next" >> "$1"\n`, { mode: 0o755 });
    const rp = await confirm(f.mgr, plain);
    dbg("plain", rp);
    c.eq("(plain) the confirm merges", rp.merged, true);
    c.eq("(plain) the hook fired exactly once", fs.existsSync(counter) ? read(counter).trim() : "0", "1");
    const t1 = trailers("HEAD");
    c.eq("(plain) the hook's first-run trailer survived and both Loom trailers are stamped", [t1.run, /^[0-9a-f]{40}$/.test(t1.base ?? ""), /^[0-9a-f]{64}$/.test(t1.stamped ?? "")], ["1", true, true]);
    c.eq("(plain) the stamped path-set digest equals the independent digest of the landed change", t1.stamped, pathSetDigest(f.repo, git(f.repo, "rev-parse", "HEAD")));

    fs.rmSync(hookPath);
    fs.rmSync(counter, { force: true });
    const renamed = await doneWorker(c, f.mgr, { "shared.txt": "line1-BRANCH-EDIT\nline2\nline3\n" });
    git(f.repo, "mv", "shared.txt", "renamed.txt");
    git(f.repo, "commit", "-q", "-m", "chore(judge): rename the shared file on main");
    const rr = await confirm(f.mgr, renamed);
    dbg("renamed", rr);
    c.eq("(rename) the confirm merges onto the renamed path", [rr.merged, read(path.join(f.repo, "renamed.txt"))], [true, "line1-BRANCH-EDIT\nline2\nline3\n"]);
    const t2 = trailers("HEAD");
    c.eq("(rename) the stamped path-set digest equals the independent digest of the landed change", t2.stamped, pathSetDigest(f.repo, git(f.repo, "rev-parse", "HEAD")));
  }),

  S("merge-solo-landing-takes-a-very-long-card-title-as-the-subject-and-ends-the-message-in-one-line-feed", "a solo landing of a card whose title is 140000 characters lands with that title verbatim as the subject, and the message of a landing ends in exactly one line feed under commit.cleanup verbatim and strip", ["worker_merge_confirm"], async (c) => {
    const f = await fixture(c, undefined, { gate: false });
    const long = `fix(judge): ${"x".repeat(140_000)}`;
    const w = await c.worker(f.mgr, { title: long });
    await c.idle(w.id);
    c.commitIn(w.worktreePath, "long.txt", "long\n", "feat(judge): long title worker");
    await (await w.mcp()).call("worker_report", { status: "done", summary: "s" });
    const r = await confirm(f.mgr, w);
    dbg("long", { merged: r.merged, reason: (r.reason ?? "").slice(0, 300) });
    c.eq("(1) the confirm merges", r.merged, true);
    c.eq("(1) the landing subject is the title verbatim", git(f.repo, "log", "-1", "--format=%s").length === long.length && git(f.repo, "log", "-1", "--format=%s") === long, true);
    for (const mode of ["verbatim", "strip"]) {
      git(f.repo, "config", "commit.cleanup", mode);
      const w2 = await doneWorker(c, f.mgr, { [`lf-${mode}.txt`]: "lf\n" });
      const r2 = await confirm(f.mgr, w2);
      c.eq(`(2 ${mode}) the confirm merges`, r2.merged, true);
      const raw = execFileSync("git", ["cat-file", "-p", "HEAD"], { cwd: f.repo, encoding: "utf8" });
      const message = raw.slice(raw.indexOf("\n\n") + 2);
      c.eq(`(2 ${mode}) the landed message ends in exactly one line feed`, [message.endsWith("\n"), message.endsWith("\n\n")], [true, false]);
    }
  }),
];
