// Hermetic unit test for the merge-quarantine panel's pure derivations in src/lib/mergeQuarantine.ts
// (card 77986602): tags from list fields only, the display-only project join, orphan grouping, the clear
// headline from booleans (never the prose), and the response rows printing reason text VERBATIM.
//
// Run standalone: node --experimental-strip-types packages/web/test/merge-quarantine.mjs
import assert from "node:assert/strict";
import {
  PLACEHOLDER_BRANCH_UNREADABLE, clearHeadline, confirmCopy, enteredAgo, foldRepoPath, groupByOrphanFile,
  orphanReferenceCount, pointerText, projectForRepoPath, quarantineTags, responseRows,
} from "../src/lib/mergeQuarantine.ts";

let pass = 0;
const check = (name, fn) => { fn(); pass++; console.log(`ok   ${name}`); };

const item = (o = {}) => ({
  id: "4be1c09a77d2e05f1a6c3b28", ids: ["4be1c09a77d2e05f1a6c3b28"], repoPath: "C:\\code\\api", branch: "loom/4be1",
  reason: "r", opId: null, enteredAt: 0, orphanLatchFiles: [], placeholder: false, registered: true, ...o,
});

check("tags: an ordinary raise reads as an unconfirmed kill", () => {
  assert.deepEqual(quarantineTags(item()).map((t) => t.label), ["Kill not confirmed"]);
});
check("tags: unreadable / boot placeholder / orphan / unregistered come from list fields only", () => {
  assert.deepEqual(quarantineTags(item({ placeholder: true, branch: PLACEHOLDER_BRANCH_UNREADABLE, orphanLatchFiles: ["a.json"] })).map((t) => t.label), ["Unreadable latch", "Orphan latch file"]);
  assert.deepEqual(quarantineTags(item({ placeholder: true, branch: "(unknown — boot could not resolve which repo/branch this protects)" })).map((t) => t.label), ["Boot placeholder"]);
  assert.deepEqual(quarantineTags(item({ registered: false })).map((t) => t.label), ["Kill not confirmed", "Not in any project"]);
});

check("fold: separators, trailing slash and Windows case fold; POSIX keeps case", () => {
  assert.equal(foldRepoPath("C:\\Code\\Api\\"), "c:/code/api");
  assert.equal(foldRepoPath("\\\\NAS\\share\\x"), "//nas/share/x");
  assert.equal(foldRepoPath("/home/Me/repo/"), "/home/Me/repo");
  assert.equal(foldRepoPath("C:\\"), "c:/");
});
check("join: primary and registry repos, else null", () => {
  const projects = [
    { id: "p1", name: "Atlas", repoPath: "C:\\code\\api", repos: [{ key: "docs", path: "C:\\code\\docs" }] },
    { id: "p2", name: "Billing", repoPath: "/srv/billing", repos: [] },
  ];
  assert.deepEqual(projectForRepoPath(projects, "c:/CODE/api"), { projectId: "p1", projectName: "Atlas", repoKey: "primary" });
  assert.deepEqual(projectForRepoPath(projects, "C:\\code\\docs"), { projectId: "p1", projectName: "Atlas", repoKey: "docs" });
  assert.equal(projectForRepoPath(projects, "/srv/Billing"), null, "POSIX paths stay case-sensitive");
  assert.equal(projectForRepoPath(projects, "D:\\scratch"), null);
});

check("grouping: rows sharing an orphan file group under it; counts use the whole list", () => {
  const a = item({ repoPath: "a", orphanLatchFiles: ["o.json"] });
  const b = item({ repoPath: "b", orphanLatchFiles: ["o.json"] });
  const c = item({ repoPath: "c" });
  const { groups, lone } = groupByOrphanFile([a, c, b]);
  assert.deepEqual(groups.map((g) => [g.file, g.items.map((i) => i.repoPath)]), [["o.json", ["a", "b"]]]);
  assert.deepEqual(lone.map((i) => i.repoPath), ["c"]);
  assert.equal(orphanReferenceCount([a, b, c], "o.json"), 2);
});

const resp = (o = {}) => ({ ok: true, wasQuarantined: true, repoPath: "a", liftedRepoPaths: [], releasedStillBlockedRepoPaths: [], stillBlockedCoOccupants: [], ...o });
check("headline: from booleans/arrays only, never from the reason prose", () => {
  assert.equal(clearHeadline(resp({ liftedRepoPaths: ["a"], reason: "still quarantined (words only)" }), "a").label, "Lifted");
  assert.equal(clearHeadline(resp({ stillQuarantined: true, liftedRepoPaths: ["a"] }), "a").label, "Still quarantined");
  assert.equal(clearHeadline(resp({ wasQuarantined: false }), "a").label, "Was not quarantined");
  assert.equal(clearHeadline(resp({ reason: "lifted" }), "a").label, "Not lifted");
});
check("response rows: reason + warning verbatim, lifted always, other lists only when non-empty", () => {
  const reason = "this identity's own quarantine record is lifted, but — verbatim\n  with spacing";
  const rows = responseRows(resp({
    reason, alsoReleasedWarning: "W", liftedRepoPaths: [],
    stillBlockedCoOccupants: [{ repoPath: "b", route: { repoPath: "b" } }], latchKept: true, referencingRepoPaths: ["b"],
  }));
  assert.deepEqual(rows.map((r) => r.key), ["reason", "alsoReleasedWarning", "liftedRepoPaths", "stillBlockedCoOccupants", "referencingRepoPaths"]);
  assert.equal(rows[0].text, reason, "byte-for-byte");
  assert.deepEqual(rows[2].lines, []);
  assert.deepEqual(rows[3].lines, ["b"]);
});

check("confirm copy: placeholder vs raise wording, orphan line only with other claimants", () => {
  assert.equal(confirmCopy(item(), 0).body.length, 2);
  assert.match(confirmCopy(item({ placeholder: true }), 0).body[1], /couldn't read or resolve/);
  assert.match(confirmCopy(item(), 1).body[2], /1 other repo still references it\./);
  assert.match(confirmCopy(item(), 3).body[2], /3 other repos still reference it\./);
});

check("enteredAgo and pointerText", () => {
  assert.equal(enteredAgo(0, 30_000), "just now");
  assert.equal(enteredAgo(0, 5 * 60_000), "5m ago");
  assert.equal(enteredAgo(0, (3 * 60 + 22) * 60_000), "3h 22m ago");
  assert.equal(enteredAgo(0, 50 * 3_600_000), "2d ago");
  assert.equal(pointerText(0), null);
  assert.match(pointerText(1), /^1 repo in this project is quarantined\./);
  assert.match(pointerText(2), /^2 repos in this project are quarantined\./);
});

console.log(`\n${pass} checks passed`);
