import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 811d9928 — does a repo REBIND (repoPath away and back) start a new episode for the manager
// `project_checkout_branch` refusal dedupe? Scenario: refusal -> rebind away -> rebind back -> the SAME
// refusal again; records whether a fresh HIGH event + boot-alert marker is filed the second time.
//   - (REBIND-SHADOW)   remote-tracking-shadow refusal (no trust record involved; from = null-sha sentinel)
//   - (REBIND-MISMATCH) CONTRIVED (not a natural path): untrusted-tip-mismatch refusal, with trust re-established
//                       directly so the exact (from,to) pair matches the pre-rebind event
//   - (REBIND-LANDING-FREEZE) sibling dedupe: a null-trust forge-race event after a rebind (private method called directly)
//   - (CONTROL-NO-REBIND) same repeat refusal with NO rebind IS deduped (proves the dedupe is what's measured)
// Run: 1) pnpm build, 2) node test/project-checkout-branch-rebind-episode.mjs
import fs from "node:fs";
import path from "node:path";
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";
useOwnLoomHome("loom-pcb-rebind-");

import { loadPcbDistModules, makeFixtureKit, git, commitAll, GIT_ID } from "./_project-checkout-branch-fixture.mjs";

const mods = await loadPcbDistModules();
const { Db } = mods;
const db = new Db();
const { makeFixture } = makeFixtureKit(db, mods);

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const precheck = (fx) => fx.mwEvents().filter((e) => e.detail.source === "manager-checkout-precheck");
const other = (label) => mkdtempManaged(`loom-pcb-rebind-other-${label}-`);
const rebindAwayAndBack = (fx, label) => { db.updateProject(fx.projId, { repoPath: other(label) }); db.updateProject(fx.projId, { repoPath: fx.repo }); };

try {
  // ===================== (REBIND-SHADOW)
  {
    const fx = makeFixture("rebind-shadow");
    git(fx.repo, "remote", "add", "origin", "https://example.invalid/repo.git");
    git(fx.repo, "update-ref", "refs/remotes/origin/zzz", fx.canonHead());
    const r1 = await fx.call("project_checkout_branch", { branch: "zzz" });
    check("(REBIND-SHADOW) first refusal filed a HIGH precheck event", r1.ok === false && /was just filed/.test(r1.error) && precheck(fx).length === 1);
    check("(REBIND-SHADOW) first refusal set the boot-alert marker", db.getMeta(fx.alertKey) !== undefined);
    rebindAwayAndBack(fx, "shadow");
    check("(REBIND-SHADOW) setup control: the rebind really ran (a source:\"rebind\" event exists) and cleared the marker", fx.mwEvents().some((e) => e.detail.source === "rebind") && db.getMeta(fx.alertKey) === undefined);
    const r2 = await fx.call("project_checkout_branch", { branch: "zzz" });
    check("(REBIND-SHADOW) repeat refusal AFTER rebind says \"just filed\" (new episode), not \"already exists for this episode\"", r2.ok === false && /was just filed/.test(r2.error));
    check("(REBIND-SHADOW) a SECOND precheck event was filed", precheck(fx).length === 2);
    check("(REBIND-SHADOW) the boot-alert marker was re-set", db.getMeta(fx.alertKey) !== undefined);
  }

  // ===================== (REBIND-MISMATCH) — CONTRIVED, not a natural path: a rebind wipes every per-branch
  // trust record, so a real repeat refusal after one hits the unlogged "no trusted baseline" branch. The trust
  // record is re-established DIRECTLY here (setMainlineBranchTrust) only so the (from,to) pair matches the old event.
  {
    const fx = makeFixture("rebind-mismatch");
    git(fx.repo, "branch", "feat");
    fx.trustBranch("feat");
    const trusted = git(fx.repo, "rev-parse", "feat");
    git(fx.repo, "checkout", "-q", "feat");
    fs.writeFileSync(path.join(fx.repo, "x.txt"), "x\n"); commitAll(fx.repo, "outside commit", GIT_ID);
    git(fx.repo, "checkout", "-q", fx.main);
    const r1 = await fx.call("project_checkout_branch", { branch: "feat" });
    check("(REBIND-MISMATCH) first refusal filed a HIGH precheck event", r1.ok === false && /was just filed/.test(r1.error) && precheck(fx).length === 1);
    rebindAwayAndBack(fx, "mismatch");
    check("(REBIND-MISMATCH) setup control: rebind wiped feat's trust record", fx.trust("feat") === null || fx.trust("feat") === undefined);
    db.setMainlineBranchTrust(fx.projId, "primary", "feat", trusted); // re-establish the SAME (from) so the (from,to) pair matches the old event
    const r2 = await fx.call("project_checkout_branch", { branch: "feat" });
    check("(REBIND-MISMATCH) repeat refusal AFTER rebind says \"just filed\"", r2.ok === false && /was just filed/.test(r2.error));
    check("(REBIND-MISMATCH) a SECOND precheck event was filed", precheck(fx).length === 2);
  }

  // ===================== (REBIND-LANDING-FREEZE) sibling dedupe: fileNullTrustForgeRaceEvent keys on (branch, from:"")
  // with no sha, and a rebind wipes trust to null — exactly the state that event describes — so the first landing
  // after a rebind can race again. Private methods called directly (JS ignores `private`).
  {
    const fx = makeFixture("rebind-freeze");
    const seed = await fx.addWorker("seed");
    await fx.sessions.confirmWorkerMergeTracked(fx.mgrId, seed.workerId); // a real landing establishes W (so a rebind has something to reset)
    const a = { projectId: fx.projId, repoKey: "primary", branch: fx.main, managerSessionId: fx.mgrId, taskId: null };
    const freezes = () => fx.mwEvents().filter((e) => e.detail.source === "landing-trust-freeze");
    fx.sessions.fileNullTrustForgeRaceEvent(a, "a".repeat(40));
    fx.sessions.fileNullTrustForgeRaceEvent(a, "a".repeat(40));
    check("(REBIND-LANDING-FREEZE) control: a repeat with no rebind is deduped (1 event)", freezes().length === 1);
    rebindAwayAndBack(fx, "freeze");
    check("(REBIND-LANDING-FREEZE) setup control: the rebind filed its source:\"rebind\" event (W existed from the seed landing)", fx.mwEvents().some((e) => e.detail.source === "rebind"));
    fx.sessions.fileNullTrustForgeRaceEvent(a, "b".repeat(40));
    check("(REBIND-LANDING-FREEZE) a forge race after a rebind files a NEW event", freezes().length === 2);
  }

  // ===================== (CONTROL-NO-REBIND)
  {
    const fx = makeFixture("rebind-control");
    git(fx.repo, "remote", "add", "origin", "https://example.invalid/repo.git");
    git(fx.repo, "update-ref", "refs/remotes/origin/zzz", fx.canonHead());
    await fx.call("project_checkout_branch", { branch: "zzz" });
    // The live boot-alert marker would refuse the repeat BEFORE the dedupe is reached; drop just the marker (the
    // concurrent-call shape m4 exists for) so the dedupe itself is what's measured, with no rebind event involved.
    db.deleteMeta(fx.alertKey);
    const r2 = await fx.call("project_checkout_branch", { branch: "zzz" });
    check("(CONTROL-NO-REBIND) with no rebind the repeat IS deduped (\"already exists\"), one event only", r2.ok === false && /already exists for this episode/.test(r2.error) && precheck(fx).length === 1);
  }
} finally {
  db.close();
}

console.log(failures === 0 ? "\n✅ ALL PASS — a rebind is an episode boundary for the manager checkout refusal dedupe." : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
