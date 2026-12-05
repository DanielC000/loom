// fs-git B1 round 2: what project_checkout_branch refuses when a branch name collides with an existing one by case or by directory.
import { S } from "../lib/runner.mjs";
import fs from "node:fs";
import { tempDir } from "../lib/daemon.mjs";
import path from "node:path";
import { confirm, doneWorker, fixture, git, trustedFixture } from "../lib/fsgit.mjs";

const dbg = (label, v) => { if (process.env.JUDGE_DEBUG) console.log(label, JSON.stringify(v).slice(0, 1500)); };
const heads = (repo) => git(repo, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n").filter(Boolean).sort();

export default [
  S("manager-checkout-refuses-a-branch-name-that-collides-by-case-or-directory", "project_checkout_branch refuses to create or switch to a name that differs from an existing branch only by case (packed or loose) and a new name whose directory spelling collides with an existing branch, naming the real branch, without moving HEAD or creating a ref, while the exact spelling and a non-colliding sibling still work", ["project_checkout_branch", "mainline watermark trust"], async (c) => {
    const t = await trustedFixture(c);

    // (A, B) a packed "feat"
    await t.made("feat");
    const featSha = git(t.repo, "rev-parse", "feat");
    git(t.repo, "pack-refs", "--all");
    const refsBefore = heads(t.repo);
    const a = await t.call({ branch: "FEAT", create: true });
    dbg("A", a);
    c.eq("(A) create:true FEAT over a packed feat is refused", a.ok, false);
    c.check("(A) the refusal names the real existing branch feat", /"feat"/.test(a.error ?? ""), a.error);
    c.eq("(A) feat's sha, the branch list and HEAD are unchanged", [git(t.repo, "rev-parse", "feat"), heads(t.repo), t.head()], [featSha, refsBefore, t.main]);
    const b = await t.call({ branch: "FEAT" });
    dbg("B", b);
    c.eq("(B) switching to FEAT over a packed feat is refused and HEAD stays", [b.ok, t.head()], [false, t.main]);
    c.check("(B) the refusal names the real existing branch feat", /"feat"/.test(b.error ?? ""), b.error);

    // (C) a loose "loose"
    await t.made("loose");
    const cc = await t.call({ branch: "LOOSE" });
    dbg("C", cc);
    c.eq("(C) switching to LOOSE over a loose loose is refused and HEAD stays", [cc.ok, t.head()], [false, t.main]);
    c.check("(C) the refusal names the real branch loose, not a missing-baseline misdiagnosis", /"loose"/.test(cc.error ?? "") && !/no trusted baseline/.test(cc.error ?? ""), cc.error);
    const cok = await t.call({ branch: "loose" });
    c.eq("(C) control: the exact spelling switches", [cok.ok, t.head()], [true, "loose"]);
    c.eq("(C) back on main", (await t.call({ branch: t.main })).ok, true);

    // (D1) a packed "dd/x": the new name differs in the directory and the leaf
    await t.made("dd/x");
    git(t.repo, "pack-refs", "--all");
    const d1 = await t.call({ branch: "DD/X", create: true });
    dbg("D1", d1);
    c.eq("(D1) create:true DD/X over a packed dd/x is refused and HEAD stays", [d1.ok, t.head()], [false, t.main]);
    c.check("(D1) the refusal names the colliding branch dd/x", /"dd\/x"/.test(d1.error ?? ""), d1.error);

    // (D2) a loose "dir/y": only the new name's directory collides
    await t.made("dir/y");
    const d2 = await t.call({ branch: "DIR/x", create: true });
    dbg("D2", d2);
    c.eq("(D2) create:true DIR/x next to a loose dir/y is refused and HEAD stays", [d2.ok, t.head()], [false, t.main]);
    c.check("(D2) the refusal names the colliding directory through dir/y", /"dir"/.test(d2.error ?? "") && /"dir\/y"/.test(d2.error ?? ""), d2.error);
    const d2ok = await t.call({ branch: "dir/z", create: true });
    c.eq("(D2) control: a non-colliding sibling dir/z in the exact-case directory is created and checked out", [d2ok.ok, d2ok.created, t.head()], [true, true, "dir/z"]);
    c.eq("(D2) no refused spelling left a ref behind", heads(t.repo).filter((h) => h !== h.toLowerCase()), []);

    // after the refusals the real spelling still has its own trust
    c.eq("(never-two-spellings) back on main", (await t.call({ branch: t.main })).ok, true);
    const again = await t.call({ branch: "feat" });
    c.eq("(never-two-spellings) feat still switches after FEAT was refused twice", [again.ok, t.head()], [true, "feat"]);
  }),

  S("manager-checkout-remote-tracking-shadow-matches-the-exact-name-only", "project_checkout_branch treats a switch to zzz as a remote-tracking shadow only when refs/remotes/origin/zzz exists, and refs/remotes/origin/hotfix/zzz is an ordinary missing-branch refusal", ["project_checkout_branch", "mainline watermark trust"], async (c) => {
    const f = await fixture(c);
    git(f.repo, "remote", "add", "origin", "https://example.invalid/repo.git");
    const head = git(f.repo, "rev-parse", "HEAD");
    const call = async (args) => (await f.mgr.orch.call("project_checkout_branch", args)).data;
    git(f.repo, "update-ref", "refs/remotes/origin/hotfix/zzz", head);
    const neg = await call({ branch: "zzz" });
    dbg("neg", neg);
    c.eq("(negative) a deeper remote-tracking ref does not make zzz a shadow: it is refused", neg.ok, false);
    c.check("(negative) the refusal is the ordinary missing-branch one, not the shadow one", /no local branch "zzz" exists/.test(neg.error ?? "") && !/remote-tracking ref/.test(neg.error ?? ""), neg.error);
    git(f.repo, "update-ref", "refs/remotes/origin/zzz", head);
    const pos = await call({ branch: "zzz" });
    dbg("pos", pos);
    c.eq("(positive) with refs/remotes/origin/zzz present the switch is refused", pos.ok, false);
    c.check("(positive) the refusal names the remote-tracking ref", /remote-tracking ref/.test(pos.error ?? ""), pos.error);
    c.eq("(positive) HEAD did not move and no local zzz was created", [git(f.repo, "rev-parse", "HEAD"), git(f.repo, "branch", "--list", "zzz")], [head, ""]);
  }),
  S("manager-checkout-refuses-a-remote-named-prefix-and-is-not-fooled-by-ambiguous-ref-names", "project_checkout_branch refuses to create a name starting with a configured remote (case-insensitively, and for a multi-segment remote name), and a same-named tag or a refs/remotes/<name>/HEAD ref beside branch feat neither makes a switch to feat fail nor lets FEAT be created", ["project_checkout_branch", "mainline watermark trust"], async (c) => {
    const t = await trustedFixture(c);
    git(t.repo, "remote", "add", "origin", "https://example.invalid/repo.git");
    git(t.repo, "config", "remote.a/b.url", "https://example.invalid/repo.git");
    git(t.repo, "config", "remote.a/b.fetch", "+refs/heads/*:refs/remotes/a/b/*");
    const refused = [];
    for (const [name, why] of [["Origin/main", "case-insensitive against remote origin"], ["a/b/c", "multi-segment remote a/b"], ["origin/main", "plain remote prefix"]]) {
      const r = await t.call({ branch: name, create: true });
      dbg(name, r);
      if (!(r.ok === false && /configured remote/.test(r.error ?? ""))) refused.push(`${name} (${why}): ${JSON.stringify(r).slice(0, 200)}`);
    }
    c.eq("(remote prefix) every remote-named create is refused with the configured-remote reason", refused, []);
    c.eq("(remote prefix) none left a branch behind, and HEAD stayed", [heads(t.repo).filter((h) => /^(origin|a)\//i.test(h)), t.head()], [[], t.main]);

    // a same-named tag beside packed feat: git's own short names for refs/heads/feat become ambiguous
    await t.made("feat");
    const featSha = git(t.repo, "rev-parse", "feat");
    git(t.repo, "pack-refs", "--all");
    git(t.repo, "tag", "feat");
    c.check("(tag) setup: git's own short name for refs/heads/feat is now ambiguous", git(t.repo, "for-each-ref", "--format=%(refname:short)", "refs/heads/feat") !== "feat");
    const tc = await t.call({ branch: "FEAT", create: true });
    dbg("tc", tc);
    c.eq("(tag) create:true FEAT over the tag-shadowed feat is refused, HEAD and feat's sha unchanged", [tc.ok, t.head(), git(t.repo, "rev-parse", "refs/heads/feat")], [false, t.main, featSha]);
    c.check("(tag) the refusal names the real branch feat", /"feat"/.test(tc.error ?? ""), tc.error);
    c.eq("(tag) no refs/heads spelling other than lowercase exists", heads(t.repo).filter((h) => h !== h.toLowerCase()), []);
    const ts = await t.call({ branch: "feat" });
    c.eq("(tag) switching to the exact name feat still succeeds despite the tag", [ts.ok, t.head()], [true, "feat"]);
    c.eq("(tag) back on main", (await t.call({ branch: t.main })).ok, true);

    // a refs/remotes/<name>/HEAD ref is the second source of the same short-name ambiguity
    await t.made("hd");
    const hdSha = git(t.repo, "rev-parse", "refs/heads/hd");
    git(t.repo, "update-ref", "refs/remotes/hd/HEAD", git(t.repo, "rev-parse", "HEAD"));
    c.check("(remote HEAD) setup: git's own short name for refs/heads/hd is now ambiguous", git(t.repo, "for-each-ref", "--format=%(refname:short)", "refs/heads/hd") !== "hd");
    const hs = await t.call({ branch: "hd" });
    c.eq("(remote HEAD) switching to hd succeeds despite refs/remotes/hd/HEAD", [hs.ok, t.head()], [true, "hd"]);
    c.eq("(remote HEAD) back on main", (await t.call({ branch: t.main })).ok, true);
    const hc = await t.call({ branch: "HD", create: true });
    c.eq("(remote HEAD) create:true HD over hd is refused, HEAD stays and hd's sha is unchanged", [hc.ok, t.head(), git(t.repo, "rev-parse", "refs/heads/hd")], [false, t.main, hdSha]);
    c.check("(remote HEAD) the refusal names the real branch hd", /"hd"/.test(hc.error ?? ""), hc.error);
    c.eq("(remote HEAD) no uppercase spelling was created", heads(t.repo).filter((h) => h !== h.toLowerCase()), []);
  }),

  S("manager-checkout-refuses-while-a-worker-branch-is-unmerged-even-when-its-name-is-shadowed", "project_checkout_branch refuses to switch while a worker's branch is unmerged, naming that worker and pointing at worker_merge_confirm, also when a same-named tag or a refs/remotes/<name>/HEAD ref hides the branch from git's short names, and the same call succeeds once the worker has landed", ["project_checkout_branch", "worker_merge_confirm"], async (c) => {
    const t = await trustedFixture(c);
    await t.made("atlas");
    const w = await doneWorker(c, t.mgr, { "unmerged.txt": "work\n" });
    const refused = async (label) => {
      const r = await t.call({ branch: "atlas" });
      dbg(label, r);
      c.eq(`(${label}) the switch is refused, hard, and canonical stays on main`, [r.ok, r.refused, t.head()], [false, true, t.main]);
      c.eq(`(${label}) the refusal lists the unmerged worker`, (r.unmergedWorkers ?? []).some((u) => u.workerSessionId === w.id && u.branch === w.branch), true);
      return r;
    };
    const plain = await refused("UNMRG");
    c.check("(UNMRG) the remedy names worker_merge_confirm and claims no recycle-and-discard mechanism", /worker_merge_confirm/.test(plain.error ?? "") && !/recycle-and-discard/.test(plain.error ?? ""), plain.error);

    git(t.repo, "tag", w.branch);
    c.check("(UNMRG-TAG) setup: git's own short name for the worker branch is ambiguous", git(t.repo, "for-each-ref", "--format=%(refname:short)", `refs/heads/${w.branch}`) !== w.branch);
    await refused("UNMRG-TAG");
    git(t.repo, "tag", "-d", w.branch);

    git(t.repo, "update-ref", `refs/remotes/${w.branch}/HEAD`, git(t.repo, "rev-parse", "HEAD"));
    c.check("(UNMRG-REMOTEHEAD) setup: git's own short name for the worker branch is ambiguous", git(t.repo, "for-each-ref", "--format=%(refname:short)", `refs/heads/${w.branch}`) !== w.branch);
    await refused("UNMRG-REMOTEHEAD");

    c.eq("(UNMRG) setup: the worker lands with the remote HEAD ref still in place", (await confirm(t.mgr, w)).merged, true);
    const after = await t.call({ branch: "atlas" });
    c.eq("(UNMRG) once merged, the same call succeeds despite the remote HEAD ref", [after.ok, t.head()], [true, "atlas"]);
  }),

  S("manager-checkout-refuses-a-branch-with-no-trust-record-until-the-owner-adopts-it", "project_checkout_branch refuses an existing branch that Loom never trusted, naming create:true and the owner's reset route and leaving canonical alone, and once the human reset route has adopted that branch from a manual checkout the switch to it succeeds", ["project_checkout_branch", "POST /api/projects/:id/mainline-watermark/reset"], async (c) => {
    const t = await trustedFixture(c);
    git(t.repo, "branch", "stray");
    const r1 = await t.call({ branch: "stray" });
    dbg("trust", r1);
    c.eq("(TRUST) an existing branch with no trust record is refused and canonical stays on main", [r1.ok, r1.refused, t.head()], [false, true, t.main]);
    c.check("(TRUST) the refusal says there is no trusted baseline and names both remedies", /no trusted baseline/.test(r1.error ?? "") && /create:true/.test(r1.error ?? "") && /mainline-watermark\/reset/.test(r1.error ?? ""), r1.error);
    // the owner's remedy: check the branch out by hand, then adopt it through the human route
    git(t.repo, "checkout", "-q", "stray");
    const reset = await c.api.post(`/api/projects/${t.p.id}/mainline-watermark/reset`, {});
    c.eq("(RESET) the human reset route reports a reset and names the head it adopted", [reset.status, reset.json], [200, { reset: true, adopted: { branch: "stray", sha: git(t.repo, "rev-parse", "HEAD") } }]);
    git(t.repo, "checkout", "-q", t.main);
    const r2 = await t.call({ branch: "stray" });
    dbg("reset", r2);
    c.eq("(RESET) switching to the adopted branch now succeeds", [r2.ok, r2.branch, r2.sha, t.head()], [true, "stray", git(t.repo, "rev-parse", "stray"), "stray"]);
  }),

  S("manager-checkout-refuses-everything-after-main-moves-outside-loom-and-files-one-alert-per-episode", "after a commit is made on main outside Loom, project_checkout_branch refuses both the same branch and another trusted one, leaves canonical on main, files a single HIGH mainline_moved_outside_loom alert across repeated refusals, and accepts the retry once the owner's reset has adopted main's new tip", ["project_checkout_branch", "GET /api/orchestration/events", "POST /api/projects/:id/mainline-watermark/reset"], async (c) => {
    const t = await trustedFixture(c);
    await t.made("clean-target");
    const tipBefore = git(t.repo, "rev-parse", "HEAD");
    const alerts = async () => (await c.api.get("/api/orchestration/events?kinds=mainline_moved_outside_loom")).json.filter((e) => e.detail?.projectId === t.p.id && e.detail?.severity === "high");
    c.eq("(LNDR) setup: no alert exists yet", (await alerts()).length, 0);
    // a commit made outside Loom on the trusted main branch
    fs.writeFileSync(path.join(t.repo, "outside.txt"), "made by hand\n");
    git(t.repo, "add", "outside.txt"); git(t.repo, "commit", "-q", "-m", "chore: a hand commit on main");
    const rawTip = git(t.repo, "rev-parse", "HEAD");
    c.eq("(LNDR) setup: main really moved off the trusted tip", rawTip !== tipBefore, true);
    const r1 = await t.call({ branch: t.main });
    dbg("lndr1", r1);
    c.eq("(LNDR-1) a same-branch call after a hand commit is refused and canonical stays", [r1.ok, r1.refused, t.head()], [false, true, t.main]);
    const ev1 = await alerts();
    c.eq("(LNDR-1) one HIGH alert was filed, from the trusted tip to the hand commit", [ev1.length, ev1[0]?.detail?.severity, ev1[0]?.detail?.from, ev1[0]?.detail?.to], [1, "high", tipBefore, rawTip]);
    const r2 = await t.call({ branch: "clean-target" });
    c.check("(LNDR-2) switching to another trusted branch is refused too, while the alert is unresolved", r2.ok === false && r2.refused === true && /unresolved mainline alert/.test(r2.error ?? ""), r2.error);
    c.eq("(LNDR-2) canonical never left main", t.head(), t.main);
    const r1again = await t.call({ branch: t.main });
    c.eq("(DEDUPE) the identical call repeated is refused again", [r1again.ok, r1again.refused], [false, true]);
    c.eq("(DEDUPE) the repeated refusals filed no second alert", (await alerts()).length, 1);

    const reset = await c.api.post(`/api/projects/${t.p.id}/mainline-watermark/reset`, {});
    c.eq("(DEDUPE-RESET) the human reset reports reset and names main's new tip as the adopted head", [reset.status, reset.json], [200, { reset: true, adopted: { branch: t.main, sha: git(t.repo, "rev-parse", "HEAD") } }]);
    const r3 = await t.call({ branch: "clean-target" });
    dbg("lndr3", r3);
    c.eq("(DEDUPE-RESET) the reset adopts main's new tip, so the retry is accepted", [r3.ok, t.head()], [true, "clean-target"]);
  }),

  S("manager-checkout-after-a-reset-made-while-main-is-detached-refuses-the-same-tip-again-and-files-a-fresh-alert", "when the owner's reset runs while canonical is on a detached HEAD it adopts nothing, so after a hand commit on main and a reset the same switch to main is refused again with a message that the alert was just filed, and a second HIGH alert with the same from and to is on file", ["project_checkout_branch", "GET /api/orchestration/events", "POST /api/projects/:id/mainline-watermark/reset"], async (c) => {
    const t = await trustedFixture(c);
    const tipBefore = git(t.repo, "rev-parse", "HEAD");
    const alerts = async () => (await c.api.get("/api/orchestration/events?kinds=mainline_moved_outside_loom")).json.filter((e) => e.detail?.projectId === t.p.id && e.detail?.severity === "high" && e.detail?.source === "manager-checkout-precheck");
    fs.writeFileSync(path.join(t.repo, "outside.txt"), "made by hand\n");
    git(t.repo, "add", "outside.txt"); git(t.repo, "commit", "-q", "-m", "chore: a hand commit on main");
    const rawTip = git(t.repo, "rev-parse", "HEAD");
    const r1 = await t.call({ branch: t.main });
    c.eq("(EP1) the first switch is refused and one HIGH alert is on file", [r1.ok, r1.refused, (await alerts()).length], [false, true, 1]);
    git(t.repo, "checkout", "-q", "--detach");
    const reset = await c.api.post(`/api/projects/${t.p.id}/mainline-watermark/reset`, {});
    dbg("reset", reset);
    c.eq("(EP2) the reset from a detached HEAD reports a reset", [reset.status, reset.json], [200, { reset: true }]);
    git(t.repo, "checkout", "-q", t.main);
    const r2 = await t.call({ branch: t.main });
    dbg("ep3", r2);
    c.eq("(EP3) the same switch is refused again: the reset adopted nothing", [r2.ok, r2.refused, t.head()], [false, true, t.main]);
    c.check("(EP3) the refusal says the alert was just filed, not that it already exists", /was just filed/.test(r2.error ?? ""), r2.error);
    const ev = await alerts();
    const allHigh = (await c.api.get("/api/orchestration/events?kinds=mainline_moved_outside_loom")).json.filter((e) => e.detail?.projectId === t.p.id && e.detail?.severity === "high").reverse();
    dbg("allHigh", allHigh.map((e) => [e.ts, e.detail.source, e.detail.from?.slice(0, 8), e.detail.to?.slice(0, 8), e.detail.discardedAlert]));
    c.eq("(EP5) the full ordered HIGH event list is precheck, human-reset carrying the discarded alert, precheck", allHigh.map((e) => [e.detail.source, e.detail.discardedAlert?.from, e.detail.discardedAlert?.to]), [["manager-checkout-precheck", undefined, undefined], ["human-reset", tipBefore, rawTip], ["manager-checkout-precheck", undefined, undefined]]);
    c.eq("(EP4) a second HIGH alert is on file with the same from and to as the first", [ev.length, ev[1]?.detail?.from === ev[0]?.detail?.from, ev[1]?.detail?.to === ev[0]?.detail?.to, ev[0]?.detail?.from, ev[0]?.detail?.to], [2, true, true, tipBefore, rawTip]);
  }),

  ...["even", "odd"].map((half) => S(`manager-checkout-refuses-a-trusted-branch-whose-tip-moved-by-any-route-and-names-the-mismatch-${half}`, "(the " + half + "-numbered routes of ten) after a trusted branch's tip is moved outside Loom by delete and recreate, branch -f onto a descendant or an unrelated commit, a forged porcelain-looking update-ref message, a commit made through a parked worktree or a commit carrying a forged Loom trailer, project_checkout_branch refuses the switch and files a HIGH alert whose evidence names untrusted-tip-mismatch, also when canonical was already checked out on the moved branch, while an untouched trusted branch switches", ["project_checkout_branch", "GET /api/orchestration/events"], async (c) => {
    const tip = (t, name) => git(t.repo, "rev-parse", `refs/heads/${name}`);
    const foreign = (t, parent, msg = "") => git(t.repo, "commit-tree", git(t.repo, "write-tree"), ...(parent ? ["-p", parent] : []), "-m", msg);
    const forgedTrailer = "chore: a forged landing\n\nLoom-Worker-Branch: loom/forged-by-hand";
    const cases = [
      ["delete-and-recreate", (t, n, trusted) => { git(t.repo, "update-ref", "-d", `refs/heads/${n}`); git(t.repo, "update-ref", `refs/heads/${n}`, foreign(t, trusted)); }],
      ["branch -f onto a descendant", (t, n, trusted) => git(t.repo, "branch", "-f", n, foreign(t, trusted))],
      ["branch -D and recreate", (t, n, trusted) => { const f = foreign(t, trusted); git(t.repo, "branch", "-D", n); git(t.repo, "branch", n, f); }],
      ["forged porcelain-looking update-ref message", (t, n, trusted) => git(t.repo, "update-ref", "-m", "commit: forged porcelain message", `refs/heads/${n}`, foreign(t, trusted))],
      ["a commit through a parked worktree", (t, n) => { const dir = path.join(tempDir("ljw-"), "wt"); c._cleanup.push(path.dirname(dir)); git(t.repo, "worktree", "add", "-q", dir, n); git(dir, "commit", "-q", "--allow-empty", "-m", "chore: parked worktree commit"); git(t.repo, "worktree", "remove", "--force", dir); }],
      ["branch -f onto a non-descendant", (t, n) => git(t.repo, "branch", "-f", n, foreign(t, null))],
      ["a forged Loom-Worker-Branch trailer via branch -f", (t, n, trusted) => git(t.repo, "branch", "-f", n, foreign(t, trusted, forgedTrailer))],
      ["a forged trailer via a forged update-ref message", (t, n, trusted) => git(t.repo, "update-ref", "-m", "commit: forged", `refs/heads/${n}`, foreign(t, trusted, forgedTrailer))],
      ["a forged trailer with canonical already checked out on the branch", (t, n, trusted) => { git(t.repo, "branch", "-f", n, foreign(t, trusted, forgedTrailer)); git(t.repo, "checkout", "-q", n); }],
      ["an ordinary commit with canonical already checked out on the branch", (t, n, trusted) => { git(t.repo, "branch", "-f", n, foreign(t, trusted, "chore: an ordinary commit")); git(t.repo, "checkout", "-q", n); }],
    ];
    const wrong = [];
    for (const [label, tamper] of cases.filter((_, i) => (i % 2 === 0) === (half === "even"))) {
      const t = await trustedFixture(c);
      await t.made("target");
      const trusted = tip(t, "target");
      tamper(t, "target", trusted);
      const moved = tip(t, "target");
      const alerts = async () => (await c.api.get("/api/orchestration/events?kinds=mainline_moved_outside_loom")).json.filter((e) => e.detail?.projectId === t.p.id && e.detail?.severity === "high" && e.detail?.branch === "target");
      const r = await t.call({ branch: "target" });
      dbg(label, r);
      const ev = await alerts();
      const problems = [];
      if (moved === trusted) problems.push("the tamper did not move the tip");
      if (!(r.ok === false && r.refused === true)) problems.push(`not refused: ${JSON.stringify(r).slice(0, 160)}`);
      if (!ev.some((e) => (e.detail.evidence ?? []).includes("untrusted-tip-mismatch") && e.detail.to === moved)) problems.push(`no untrusted-tip-mismatch alert naming the moved tip (${ev.length} alerts)`);
      if (tip(t, "target") !== moved) problems.push("the refusal changed the branch tip");
      if (problems.length) wrong.push(`${label}: ${problems.join("; ")}`);
    }
    c.eq("every route that moves a trusted branch's tip is refused with an untrusted-tip-mismatch alert for the moved tip", wrong, []);

    if (half === "even") {
      const ctl = await trustedFixture(c);
      await ctl.made("target");
      const ok = await ctl.call({ branch: "target" });
      c.eq("control: an untouched trusted branch switches, at exactly its trusted tip", [ok.ok, ok.sha === tip(ctl, "target")], [true, true]);
    }
  })),
];
