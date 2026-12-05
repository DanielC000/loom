// B1 REST round 7, the per-file compare and resolve surface of a bundled skill (TS test skills-file-diff): a reference file's store copy and base are planted in the judge's LOOM_HOME (the bundled asset itself is the daemon's own and is never touched).
import fs from "node:fs";
import path from "node:path";
import { own } from "../lib/runner.mjs";

const REF = { worker: "references/dev-server-verification.md", orchestrate: "references/live-verification.md" };

export default [
  own("rest-skill-file-diff-and-file-resolve-keep-a-diverged-reference-file-or-take-the-shipped-one-and-refuse-stale-hashes-and-untracked-paths", "the update-diff of a bundled skill lists SKILL.md first and each reference file with only its path and two flags; a reference file edited beside an older base reads customized with an update available and file-diff serves its three versions with a shipped hash; taking mine leaves the file byte-identical, sets that file's base to the shipped text and leaves SKILL.md's store copy untouched, writes no backup and clears the update flag while it stays customized; taking shipped overwrites only that file, backs the edit up and reads in sync; a wrong hash is a 409 that names the current hash and changes nothing for either take; SKILL.md, an in-sync file, a missing path, a bad take and a missing hash are refused, traversal and untracked and ./-spelled paths are 404s", ["GET /api/skills/:name/update-diff", "GET /api/skills/:name/file-diff", "POST /api/skills/:name/file-resolve", "GET /api/skills"], async (c) => {
    const p = (...parts) => path.join(c.daemon.loomHome, ...parts);
    const rel = (r) => r.split("/");
    const storeOf = (n, r) => p("skills", n, ...rel(r));
    const baseOf = (n, r) => p("skill-base", n, ...rel(r));
    const backupOf = (n, r) => p("skill-base", ".pre-ff-backups", n, ...rel(r));
    const write = (f, text) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
    const files = async (n) => (await c.api.get(`/api/skills/${n}/update-diff`)).json.files;
    const entry = async (n, r) => (await files(n)).find((f) => f.path === r);
    const listed = async (n) => (await c.api.get("/api/skills")).json.find((s) => s.name === n);
    const diff = (n, r) => c.api.get(`/api/skills/${n}/file-diff?path=${encodeURIComponent(r)}`);
    const resolve = (n, r, take, shippedHash) => c.api.post(`/api/skills/${n}/file-resolve`, { path: r, take, ...(shippedHash === undefined ? {} : { shippedHash }) });
    const plant = async (n, mine, base) => {
      const r = REF[n];
      const shipped = (await diff(n, r)).json.shipped;
      write(storeOf(n, r), mine);
      write(baseOf(n, r), base);
      return shipped;
    };

    const W = "worker", O = "orchestrate";
    for (const n of [W, O]) c.eq(`(setup) ${n} is bundled with its reference file tracked and pristine`, [(await entry(n, REF[n]))?.customized, (await entry(n, REF[n]))?.updateAvailable], [false, false]);

    const shippedW = await plant(W, "USER EDITED.\n", "ORIGINAL.\n");
    const sum = (await c.api.get(`/api/skills/${W}/update-diff`)).json;
    c.eq("(a) SKILL.md is listed first and reads pristine", [sum.files[0].path, sum.files[0].customized, sum.files[0].updateAvailable], ["SKILL.md", false, false]);
    c.eq("(a) the edited reference file reports both flags", await entry(W, REF[W]), { path: REF[W], customized: true, updateAvailable: true });
    c.eq("(a) every per-file entry carries only path, customized and updateAvailable", sum.files.map((f) => Object.keys(f).sort().join(",")), sum.files.map(() => "customized,path,updateAvailable"));
    const d = await diff(W, REF[W]);
    c.eq("(b) file-diff serves the base, the edited copy and the shipped text and a hash", [d.status, d.json.base, d.json.mine, d.json.shipped === shippedW, typeof d.json.shippedHash, d.json.shippedHash.length > 0], [200, "ORIGINAL.\n", "USER EDITED.\n", true, "string", true]);
    c.eq("(b) SKILL.md is readable through file-diff too", [(await diff(W, "SKILL.md")).status, typeof (await diff(W, "SKILL.md")).json.shipped], [200, "string"]);

    const refused = ["../../../../etc/passwd", "..\\..\\secrets.txt", "/etc/passwd", "references/not-a-real-file.md", `./${REF[W]}`];
    c.eq("(c) traversal, a backslash traversal, an absolute path, an untracked file and a ./-prefixed spelling are each a 404", (await Promise.all(refused.map((r) => diff(W, r)))).map((r) => [r.status, r.json]), refused.map(() => [404, { error: "not a tracked file of this skill" }]));
    c.eq("(c) no path is a 400 and an invalid skill name is a 400", [(await c.api.get(`/api/skills/${W}/file-diff`)), (await c.api.get("/api/skills/not-a-valid-name!!/file-diff?path=x"))].map((r) => [r.status, r.json]), [[400, { error: "path required" }], [400, { error: "invalid skill name" }]]);

    const hashW = d.json.shippedHash;
    const bad = [await resolve(W, REF[W], "whatever", hashW), await resolve(W, REF[W], "mine"), await resolve(W, "", "mine", hashW)];
    c.eq("(d) an unknown take, a missing hash and a missing path are each a 400 with their message", bad.map((r) => [r.status, r.json]), [[400, { error: 'take must be "mine" or "shipped"' }], [400, { error: "shippedHash required (re-open the diff to get one)" }], [400, { error: "path required" }]]);
    const stale = await resolve(W, REF[W], "shipped", "deadbeefdeadbeef");
    const staleMine = await resolve(W, REF[W], "mine", "deadbeefdeadbeef");
    c.eq("(d) a wrong hash is a 409 for either take and hands back the current hash", [stale.status, stale.json.shippedHash, staleMine.status, staleMine.json.shippedHash], [409, hashW, 409, hashW]);
    c.eq("(d) the refusals changed neither the copy nor the base", [fs.readFileSync(storeOf(W, REF[W]), "utf8"), fs.readFileSync(baseOf(W, REF[W]), "utf8")], ["USER EDITED.\n", "ORIGINAL.\n"]);
    const md = await resolve(W, "SKILL.md", "shipped", (await diff(W, "SKILL.md")).json.shippedHash);
    c.eq("(d) SKILL.md is refused by the per-file resolve with a 400", [md.status, md.json], [400, { error: "SKILL.md resolves through adopt / reset, not per-file resolve" }]);

    c.eq("(e) before it, the skill's own update flag is lit by the diverged file", (await listed(W)).updateAvailable, true);
    const keep = await resolve(W, REF[W], "mine", hashW);
    c.eq("(e) take mine answers 200 naming the take", [keep.status, keep.json.ok, keep.json.take], [200, true, "mine"]);
    c.eq("(e) the copy is byte-identical, the base is the shipped text and no backup was written", [fs.readFileSync(storeOf(W, REF[W]), "utf8"), fs.readFileSync(baseOf(W, REF[W]), "utf8") === shippedW, fs.existsSync(backupOf(W, REF[W]))], ["USER EDITED.\n", true, false]);
    c.eq("(e) the file keeps customized and its update flag clears, as does the skill's own", [await entry(W, REF[W]), (await listed(W)).updateAvailable], [{ path: REF[W], customized: true, updateAvailable: false }, false]);

    const shippedO = await plant(O, "MY EDIT.\n", "ORIGINAL.\n");
    const hashO = (await diff(O, REF[O])).json.shippedHash;
    const mdBefore = fs.readFileSync(storeOf(O, "SKILL.md"), "utf8");
    const take = await resolve(O, REF[O], "shipped", hashO);
    c.eq("(f) take shipped answers 200 naming the take", [take.status, take.json.ok, take.json.take], [200, true, "shipped"]);
    c.eq("(f) the file is now the shipped text and its edit is recoverable from the backup", [fs.readFileSync(storeOf(O, REF[O]), "utf8") === shippedO, fs.readFileSync(backupOf(O, REF[O]), "utf8")], [true, "MY EDIT.\n"]);
    c.eq("(f) the file reads in sync and SKILL.md was not touched", [await entry(O, REF[O]), (await entry(O, "SKILL.md"))], [{ path: REF[O], customized: false, updateAvailable: false }, { path: "SKILL.md", customized: false, updateAvailable: false }]);
    c.eq("(f) SKILL.md's store copy is byte-identical to before the resolve", fs.readFileSync(storeOf(O, "SKILL.md"), "utf8") === mdBefore, true);
    const inSync = await resolve(O, REF[O], "mine", (await diff(O, REF[O])).json.shippedHash);
    c.eq("(f) resolving a file already in sync is a 409 with its message and writes nothing", [inSync.status, inSync.json, fs.readFileSync(storeOf(O, REF[O]), "utf8") === shippedO], [409, { error: "this file is already in sync — nothing to resolve" }, true]);
    const all = await c.api.get("/api/skills");
    c.eq("(g) the list read answers 200 with skills and none carries a per-file payload", [all.status, Array.isArray(all.json) && all.json.length > 0, all.json.every((s) => !("files" in s))], [200, true, true]);
  }),
];
