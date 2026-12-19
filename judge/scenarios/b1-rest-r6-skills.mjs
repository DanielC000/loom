// B1 REST round 6, adopting a shipped skill update (TS test skills-adopt-fastforward): the bundled skills' own store copy and base snapshot are planted in the judge's LOOM_HOME, and the merge preview, adopt and reset routes are read against the shipped text the update-diff route returns.
import fs from "node:fs";
import path from "node:path";
import { own } from "../lib/runner.mjs";

const norm = (s) => s.replace(/\r\n?/g, "\n").split("\n").map((l) => l.replace(/[ \t]+$/, "")).join("\n").replace(/\n+$/, "");

export default [
  own("rest-skill-adopt-fast-forwards-a-never-edited-copy-keeps-a-real-edit-and-reset-recovers-a-copy-behind-both", "for a bundled skill whose store copy differs from its base only cosmetically the merge preview is clean and equals the shipped text and adopt writes it verbatim, advances the base and clears both flags; a real edit near the top is kept beside a shipped addition at the end; a copy behind a base that already equals the shipped text reads customized with no update, is refused by merge-preview and adopt, shows its divergence in update-diff and is recovered by reset; an unknown skill is a 404 on update-diff and reset", ["GET /api/skills", "GET /api/skills/:name/update-diff", "GET /api/skills/:name/merge-preview", "POST /api/skills/:name/adopt", "POST /api/skills/:name/reset", "PUT /api/skills/:name"], async (c) => {
    const FF = "loom-task-start", KEEP = "loom-pickup", STUCK = "loom-session-end";
    const baseFile = (name) => path.join(c.daemon.loomHome, "skill-base", `${name}.md`);
    const entry = async (name) => {
      const e = (await c.api.get("/api/skills")).json.find((s) => s.name === name);
      return e && { bundled: e.bundled, customized: e.customized, updateAvailable: e.updateAvailable };
    };
    const shippedOf = async (name) => (await c.api.get(`/api/skills/${name}/update-diff`)).json.shipped;
    const lines = (text) => text.split("\n");
    const lastBody = (ls) => { let i = ls.length - 1; while (!ls[i].trim()) i--; return i; };
    const firstBody = (ls) => { let i = ls.indexOf("---", 1) + 1; while (!ls[i].trim()) i++; return i; };
    const without = (text, ...idx) => lines(text).filter((_, i) => !idx.includes(i)).join("\n");
    const plant = async (name, mine, base) => {
      c.status(`(setup) ${name}'s store copy is written`, await c.api.put(`/api/skills/${name}`, { content: mine }), 200);
      fs.writeFileSync(baseFile(name), base);
    };
    for (const n of [FF, KEEP, STUCK]) c.eq(`(setup) ${n} is bundled and starts pristine`, await entry(n), { bundled: true, customized: false, updateAvailable: false });
    const PRISTINE = { bundled: true, customized: false, updateAvailable: false };

    const shipped = await shippedOf(FF);
    const ls = lines(shipped);
    const baseLf = without(shipped, firstBody(ls) + 2, lastBody(ls));
    const mineSkew = baseLf.replace(/\n/g, "\r\n").replace(/\r\n$/, "").replace(lines(baseLf)[firstBody(lines(baseLf))], `${lines(baseLf)[firstBody(lines(baseLf))]}  `);
    await plant(FF, mineSkew, baseLf);
    c.eq("(1) a cosmetically skewed copy of an older base reads not customized with an update available", await entry(FF), { bundled: true, customized: false, updateAvailable: true });
    const preview = await c.api.get(`/api/skills/${FF}/merge-preview`);
    c.eq("(1) the merge preview is a clean fast-forward that equals the shipped text", [preview.status, preview.json?.clean, preview.json?.merged === shipped, preview.json?.conflicts], [200, true, true, undefined]);
    const adopted = await c.api.post(`/api/skills/${FF}/adopt`, {});
    c.eq("(1) adopt answers the skill with the shipped text, losing none of its additions", [adopted.status, adopted.json?.name, norm(adopted.json?.content ?? "") === norm(shipped)], [200, FF, true]);
    c.eq("(1) the store copy and the base are now the shipped text and both flags are clear", [(await c.api.get(`/api/skills/${FF}`)).json?.content === shipped, fs.readFileSync(baseFile(FF), "utf8") === shipped, await entry(FF)], [true, true, PRISTINE]);
    const again = await c.api.post(`/api/skills/${FF}/adopt`, {});
    c.eq("(1) adopting again is refused with no update available", [again.status, again.json], [409, { error: "no update available" }]);

    const shippedK = await shippedOf(KEEP);
    const lk = lines(shippedK);
    const baseK = without(shippedK, lastBody(lk));
    const editAt = firstBody(lk);
    const mineK = lines(baseK).map((l, i) => (i === editAt ? `${l} EDITED BY THE USER` : l)).join("\n");
    const wantK = lk.map((l, i) => (i === editAt ? `${l} EDITED BY THE USER` : l)).join("\n");
    await plant(KEEP, mineK, baseK);
    c.eq("(2) a real edit beside an older base reads customized with an update available", await entry(KEEP), { bundled: true, customized: true, updateAvailable: true });
    const previewK = await c.api.get(`/api/skills/${KEEP}/merge-preview`);
    c.eq("(2) the merge keeps the edit and the shipped addition and nothing else", [previewK.status, previewK.json?.clean, previewK.json?.merged === wantK], [200, true, true]);
    const adoptedK = await c.api.post(`/api/skills/${KEEP}/adopt`, {});
    c.eq("(2) adopt writes that merge, advances the base and keeps the copy customized with no update left", [adoptedK.status, adoptedK.json?.content === wantK, fs.readFileSync(baseFile(KEEP), "utf8") === shippedK, await entry(KEEP)], [200, true, true, { bundled: true, customized: true, updateAvailable: false }]);

    const shippedS = await shippedOf(STUCK);
    const ln = lines(shippedS);
    const oldMine = without(shippedS, lastBody(ln));
    await plant(STUCK, oldMine, shippedS);
    c.eq("(3) a copy behind a base that equals the shipped text reads customized with no update", await entry(STUCK), { bundled: true, customized: true, updateAvailable: false });
    const refused = [await c.api.get(`/api/skills/${STUCK}/merge-preview`), await c.api.post(`/api/skills/${STUCK}/adopt`, {})];
    c.eq("(3) merge-preview and adopt are both refused for it with a 409 and the no-update message", refused.map((r) => [r.status, r.json]), [[409, { error: "no update available" }], [409, { error: "no update available" }]]);
    const diff = await c.api.get(`/api/skills/${STUCK}/update-diff`);
    c.eq("(3) update-diff still answers 200 with the shipped text and the old base equal to it", [diff.status, diff.json?.shipped === shippedS, diff.json?.base === shippedS], [200, true, true]);
    const reset = await c.api.post(`/api/skills/${STUCK}/reset`, {});
    c.eq("(3) reset answers the skill with exactly the shipped text and clears the divergence", [reset.status, reset.json?.name, reset.json?.content === shippedS, await entry(STUCK)], [200, STUCK, true, PRISTINE]);

    c.eq("(4) an unknown skill is a 404 on update-diff and on reset", [(await c.api.get("/api/skills/no-such-skill/update-diff")), (await c.api.post("/api/skills/no-such-skill/reset", {}))].map((r) => [r.status, r.json]), [[404, { error: "no bundled version for this skill" }], [404, { error: "no bundled version for this skill" }]]);
  }),
];
