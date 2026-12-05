import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card d9af6986 — repro: after a no-adopt reset (W purged, per-branch trust kept), a repo REBIND must still wipe
// the old repo's per-branch trust records. resetMainlineBaselinesForRepoChange wipes them only AFTER an early
// `continue` taken when neither W nor the boot-alert marker exists.
// Run: 1) pnpm build, 2) node test/rebind-wipes-trust-without-watermark.mjs
import { useOwnLoomHome, mkdtempManaged } from "./_tmp-fixture.mjs";
useOwnLoomHome("loom-rebind-trust-");

import { loadPcbDistModules, makeFixtureKit, git } from "./_project-checkout-branch-fixture.mjs";

const mods = await loadPcbDistModules();
const { Db } = mods;
const db = new Db();
const { makeFixture } = makeFixtureKit(db, mods);

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };
const has = (v) => v !== null && v !== undefined;

try {
  // (CONTROL) W present at rebind -> trust wiped (proves the trust read/wipe instrument can see a wipe)
  {
    const fx = makeFixture("trust-ctl");
    git(fx.repo, "branch", "feat");
    fx.trustBranch("feat");
    db.setMeta(`mainline-watermark:${fx.projId}:primary`, JSON.stringify({ branch: fx.main, sha: fx.canonHead() }));
    check("(CONTROL) setup: trust exists before rebind", has(fx.trust("feat")));
    db.updateProject(fx.projId, { repoPath: mkdtempManaged("loom-rebind-trust-other-ctl-") });
    check("(CONTROL) W present: rebind wipes the old repo's trust", !has(fx.trust("feat")));
    const cev = fx.mwEvents().filter((e) => e.detail.source === "rebind");
    check("(CONTROL) exactly one rebind event, and it is NOT trustOnly (the full-path event)", cev.length === 1 && cev[0].detail.trustOnly === undefined);
  }
  // (BUG) detached-head reset (no adopt): W purged, trust kept; then rebind
  {
    const fx = makeFixture("trust-bug");
    git(fx.repo, "branch", "feat");
    fx.trustBranch("feat");
    db.resetMainlineWatermark(fx.projId, "primary"); // no adopt = pure purge
    check("(BUG) setup: W absent and no alert marker", db.getMeta(`mainline-watermark:${fx.projId}:primary`) === undefined && db.getMeta(fx.alertKey) === undefined);
    check("(BUG) setup: trust survived the no-adopt reset", has(fx.trust("feat")));
    db.updateProject(fx.projId, { repoPath: mkdtempManaged("loom-rebind-trust-other-bug-") });
    check("(BUG) rebind with no W/marker wipes the old repo's trust", !has(fx.trust("feat")));
    const ev = fx.mwEvents().filter((e) => e.detail.source === "rebind");
    check("(BUG-EVENT) exactly one source:\"rebind\" event, low severity, trustOnly:true", ev.length === 1 && ev[0].detail.severity === "low" && ev[0].detail.trustOnly === true && ev[0].detail.reset === true);
    check("(BUG-EVENT) no boot-alert marker set (no nudge)", db.getMeta(fx.alertKey) === undefined);
    check("(BUG-EVENT) the event IS the round-25 episode boundary (lastMainlineEpisodeBoundaryTs === its ts)", ev.length === 1 && db.lastMainlineEpisodeBoundaryTs(fx.projId, "primary") === ev[0].ts);
  }
  // (DIVERT-ONLY) / (DEFER-ONLY): each hoisted key is wiped on its own, with no W, marker or trust present
  for (const [label, prefix] of [["DIVERT-ONLY", "mainline-divert-episode:"], ["DEFER-ONLY", "mainline-defer-streak:"]]) {
    const fx = makeFixture(`trust-${label.toLowerCase()}`);
    const key = `${prefix}${fx.projId}:primary`;
    db.setMeta(key, label === "DEFER-ONLY" ? "2" : new Date().toISOString());
    check(`(${label}) setup: key set, no W/marker/trust`, db.getMeta(key) !== undefined && db.getMeta(`mainline-watermark:${fx.projId}:primary`) === undefined && db.getMeta(fx.alertKey) === undefined);
    db.updateProject(fx.projId, { repoPath: mkdtempManaged(`loom-rebind-trust-other-${label}-`) });
    check(`(${label}) rebind wipes the key`, db.getMeta(key) === undefined);
    check(`(${label}) no event filed (no trust row was deleted), no marker`, fx.mwEvents().filter((e) => e.detail.source === "rebind").length === 0 && db.getMeta(fx.alertKey) === undefined);
  }
  // (NOOP) a rebind with nothing to wipe stays silent
  {
    const fx = makeFixture("trust-noop");
    db.updateProject(fx.projId, { repoPath: mkdtempManaged("loom-rebind-trust-other-noop-") });
    check("(NOOP) nothing to wipe -> no rebind event", fx.mwEvents().filter((e) => e.detail.source === "rebind").length === 0);
  }
} finally {
  db.close();
}
console.log(failures === 0 ? "\n✅ ALL PASS" : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
