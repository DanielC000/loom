// B1 REST round 11, the mainline-trust freeze prompt on the human commit route (TS test gateway-git-commit-mainline-trust-prompt): POST /api/projects/:id/git/commit, with the watermark stored by a real boot pass (first sight of each repo), no planted row.
import fs from "node:fs";
import path from "node:path";
import { git } from "../lib/fsgit.mjs";
import { addTail, bootPass, branchOf, head, metaOf, watermark, wKey } from "../lib/mainline.mjs";
import { own } from "../lib/runner.mjs";

const hasField = (json) => Object.prototype.hasOwnProperty.call(json ?? {}, "willFreezeMainlineTrust");

export default [
  own("rest-git-commit-prompts-a-trust-freeze-only-when-it-lands-on-the-branch-the-mainline-watermark-trusts", "the human commit route answers willFreezeMainlineTrust true when the commit landed on the branch the stored watermark names, leaves the field out when no watermark exists, when the watermark names another branch and when the commit failed on a clean tree, and never moves the watermark itself", ["POST /api/projects/:id/git/commit"], async (c) => {
    const project = async () => {
      const repo = c.makeRepo();
      for (const [k, v] of [["user.email", "judge@loom.test"], ["user.name", "judge"], ["commit.gpgsign", "false"]]) git(repo, "config", k, v);
      return c.project(undefined, { repoPath: repo });
    };
    const commit = async (p, message) => c.api.post(`/api/projects/${p.id}/git/commit`, { message });
    const dirty = (p, name) => fs.writeFileSync(path.join(p.repoPath, name), `${name}\n`);

    const p1 = await project(), p3 = await project(), p4 = await project();
    const base1 = head(p1.repoPath), branch1 = branchOf(p1.repoPath);
    const base3 = head(p3.repoPath), branch3 = branchOf(p3.repoPath);
    const base4 = head(p4.repoPath), branch4 = branchOf(p4.repoPath);
    for (const p of [p1, p3, p4]) await addTail(c, p.id);
    await bootPass(c, [p1.id, p3.id, p4.id], () => git(p3.repoPath, "checkout", "-q", "-b", "judge-other"));
    git(p3.repoPath, "checkout", "-q", branch3);
    c.eq("(S1 setup) the boot's first sight stored the watermark on the checked-out branch at the repo tip", watermark(c, p1.id), { branch: branch1, sha: base1 });
    c.eq("(S3 setup) the watermark names the other branch the repo was on at the boot, while the checked-out branch is the first one", [watermark(c, p3.id), branchOf(p3.repoPath)], [{ branch: "judge-other", sha: base3 }, branch3]);
    c.eq("(S4 setup) the boot's first sight stored the watermark on the checked-out branch", watermark(c, p4.id), { branch: branch4, sha: base4 });
    dirty(p1, "s1.txt");
    const r1 = await commit(p1, "feat(judge): s1 commit");
    c.eq("(S1) the commit is a 200 with ok true, the new tip as its hash and the freeze flag true", [r1.status, r1.json?.ok, r1.json?.hash === head(p1.repoPath), head(p1.repoPath) !== base1, r1.json?.willFreezeMainlineTrust], [200, true, true, true, true]);
    c.eq("(S1) the route did not write a trust record: the watermark is still the stored one and no per-branch trust row exists", [watermark(c, p1.id), metaOf(c, `mainline-branch-trust:${p1.id}:primary:${branch1}`)], [{ branch: branch1, sha: base1 }, null]);

    const p2 = await project();
    const base2 = head(p2.repoPath);
    c.eq("(S2 setup) no watermark exists for the project", metaOf(c, wKey(p2.id)), null);
    dirty(p2, "s2.txt");
    const r2 = await commit(p2, "feat(judge): s2 commit");
    c.eq("(S2) the commit lands (200, ok, its hash is the new tip) and carries no freeze field when there is no watermark", [r2.status, r2.json?.ok, r2.json?.hash === head(p2.repoPath), head(p2.repoPath) !== base2, hasField(r2.json)], [200, true, true, true, false]);

    dirty(p3, "s3.txt");
    const r3 = await commit(p3, "feat(judge): s3 commit");
    c.eq("(S3) the commit lands and carries no freeze field when the watermark names another branch than the checked-out one", [r3.status, r3.json?.ok, r3.json?.hash === head(p3.repoPath), head(p3.repoPath) !== base3, hasField(r3.json)], [200, true, true, true, false]);

    const r4 = await commit(p4, "feat(judge): nothing to commit");
    c.eq("(S4) a commit on a clean tree is refused with ok false and a message, no hash, and no freeze field although the watermark names the branch", [r4.status, r4.json?.ok, typeof r4.json?.error, r4.json?.hash, hasField(r4.json)], [200, false, "string", undefined, false]);
    c.eq("(S4) and the tip did not move", head(p4.repoPath), base4);
  }),
];
