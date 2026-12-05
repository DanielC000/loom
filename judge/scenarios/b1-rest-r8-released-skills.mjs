// B1 REST round 8, the released-skill routes of a project (TS test skills-released-rest): a project's shared doctrine copy is claimed by a first manager session, hand-edited on disk, and released by the next session's spawn, then the list, diff, file diff and readopt routes are driven against it, beside a repo whose edit is git-tracked, a repo whose tracked state cannot be read and a project whose .claude is a junction out of its working directory. The in-process mutant proof of the TS test is replaced by the judge's own mutants.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { tempDir } from "../lib/daemon.mjs";
import { own } from "../lib/runner.mjs";

const NAME = "orchestrate";
const ZERO = "0".repeat(64);
const git = (dir, ...a) => execFileSync("git", ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", "-c", "commit.gpgsign=false", ...a], { cwd: dir, stdio: "ignore" });
const tree = (dir, rel = "") => fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? tree(dir, `${rel}${e.name}/`) : [`${rel}${e.name}`]));

export default [
  own("rest-released-skills-list-diff-and-readopt-a-hand-edited-doctrine-copy-and-refuse-a-stale-fingerprint-a-tracked-or-unverifiable-copy-and-a-junction-escape", "a manager session claims a project's doctrine copy, a hand edit releases it at the next session and the list names it with its reason, a timestamp and an untracked state, the diff names the changed file and keeps every other file equal to the store, the file diff serves the disk and store text and refuses traversal, a readopt with a wrong, a missing or no fingerprint is refused with the disk untouched, the right fingerprint restores the store copy and unlists it and a second one is a 404, a later hand edit releases it again, a git-tracked edit reads tracked and is refused with a 409, a repo whose git state cannot be read reads unknown and is refused with a 409, and a .claude junction out of the working directory lists nothing, diffs as a 404 and is refused without touching the target", ["GET /api/projects/:id/skills/released", "GET /api/projects/:id/skills/:name/released-diff", "POST /api/projects/:id/skills/:name/readopt"], async (c) => {
    const storeDir = path.join(c.daemon.loomHome, "skills", NAME);
    const storeText = fs.readFileSync(path.join(storeDir, "SKILL.md"), "utf8");
    const base = (p) => `/api/projects/${p.id}/skills`;
    const release = async (p, text, file = path.join(p.repoPath, ".claude", "skills", NAME, "SKILL.md")) => {
      const first = await c.session((await c.agent(p.id)).id, "manager");
      const claimed = fs.readFileSync(file, "utf8");
      fs.writeFileSync(file, text);
      const before = Date.now();
      const second = await c.session((await c.agent(p.id)).id, "manager");
      return { first, second, claimed, before, after: Date.now(), file };
    };

    const vault = tempDir("jr-vault-");
    c._cleanup.push(vault);
    const vo = await c.api.post("/api/projects", { name: c.uniq("vo"), vaultPath: vault });
    c.eq("(1) a vault-only project lists nothing released and has no released diff", [vo.status, vo.json.vaultOnly, (await c.api.get(`${base(vo.json)}/released`)).json, (await c.api.get(`${base(vo.json)}/${NAME}/released-diff`)).status], [201, true, { released: [] }, 404]);
    const unknown = await c.api.get("/api/projects/not-a-project/skills/released");
    c.eq("(1) an unknown project is a 404 with its message on the list, the diff and the readopt", [unknown.status, unknown.json, (await c.api.get(`/api/projects/not-a-project/skills/${NAME}/released-diff`)).json, (await c.api.post(`/api/projects/not-a-project/skills/${NAME}/readopt`, { fingerprint: ZERO })).json], [404, { error: "project not found" }, { error: "project not found" }, { error: "project not found" }]);

    const p = await c.project();
    const empty = await c.api.get(`${base(p)}/released`);
    c.eq("(2) before any session the project lists nothing released", [empty.status, empty.json], [200, { released: [] }]);
    const r = await release(p, "HAND EDIT\n");
    c.eq("(2) the first session claimed the store copy into the project and the edit changed it", [r.claimed, fs.readFileSync(r.file, "utf8")], [storeText, "HAND EDIT\n"]);

    const list = await c.api.get(`${base(p)}/released`);
    const entry = list.json.released?.[0];
    c.eq("(3) the list names exactly the edited skill with its reason, a first-seen time inside the second spawn and the untracked state", [list.status, list.json.released?.length, entry && Object.keys(entry), entry?.name, entry?.reason, entry?.tracked, typeof entry?.firstSeenAt === "number" && entry.firstSeenAt >= r.before - 1000 && entry.firstSeenAt <= r.after + 1000], [200, 1, ["name", "reason", "firstSeenAt", "tracked"], NAME, "modified", "untracked", true]);

    const diff = (await c.api.get(`${base(p)}/${NAME}/released-diff`)).json;
    const storeFiles = tree(storeDir).sort();
    c.eq("(4) the diff carries the reason, the first-seen time, a 64-hex fingerprint and the untracked state, as the list does", [Object.keys(diff), diff.reason, diff.firstSeenAt, diff.tracked, diff.currentFingerprint.length, /^[0-9a-f]+$/.test(diff.currentFingerprint)], [["name", "reason", "firstSeenAt", "currentFingerprint", "tracked", "files"], "modified", entry.firstSeenAt, "untracked", 64, true]);
    c.eq("(4) the diff lists SKILL.md first as the only differing file and each other store file as equal", [diff.files[0], diff.files.slice(1).every((f) => f.differs === false), diff.files.map((f) => f.path).sort(), diff.files.filter((f) => f.differs).length], [{ path: "SKILL.md", differs: true }, true, storeFiles, 1]);

    const file = await c.api.get(`${base(p)}/${NAME}/released-diff?path=SKILL.md`);
    c.eq("(5) the file diff serves the path, the text on disk and the store text", [file.status, file.json], [200, { path: "SKILL.md", onDisk: "HAND EDIT\n", store: storeText }]);
    const refs = storeFiles.find((f) => f !== "SKILL.md");
    const other = await c.api.get(`${base(p)}/${NAME}/released-diff?path=${encodeURIComponent(refs)}`);
    c.eq("(5) a reference file's disk and store text are equal", [other.status, other.json.onDisk === other.json.store, other.json.path], [200, true, refs]);
    const refused = ["../../../../etc/passwd", "references/not-a-real-file.md"];
    c.eq("(5) a traversal path and an untracked file are each a 404 with the not-tracked message", (await Promise.all(refused.map((x) => c.api.get(`${base(p)}/${NAME}/released-diff?path=${encodeURIComponent(x)}`)))).map((x) => [x.status, x.json]), refused.map(() => [404, { error: "not a tracked file of this released skill" }]));
    c.eq("(5) an invalid name is a 400 and a skill that is not released is a 404, each with its message", [(await c.api.get(`${base(p)}/not-a-valid-name!!/released-diff`)), (await c.api.get(`${base(p)}/worker/released-diff`))].map((x) => [x.status, x.json]), [[400, { error: "invalid skill name" }], [404, { error: "this skill is not currently released at this project" }]]);

    const stale = await c.api.post(`${base(p)}/${NAME}/readopt`, { fingerprint: ZERO });
    c.eq("(6) a wrong fingerprint is a 409 that names the change and leaves the disk untouched", [stale.status, stale.json, fs.readFileSync(r.file, "utf8")], [409, { error: "the on-disk copy has changed since you reviewed it — re-open the diff and try again" }, "HAND EDIT\n"]);
    const missing = [await c.api.post(`${base(p)}/${NAME}/readopt`, {}), await c.api.post(`${base(p)}/${NAME}/readopt`, { fingerprint: "" }), await c.api.post(`${base(p)}/not-a-valid-name!!/readopt`, { fingerprint: ZERO })];
    c.eq("(6) no fingerprint, an empty one and an invalid name are each a 400 with their message", missing.map((x) => [x.status, x.json]), [[400, { error: "fingerprint required (re-open the diff to get one)" }], [400, { error: "fingerprint required (re-open the diff to get one)" }], [400, { error: "invalid skill name" }]]);
    c.eq("(6) the refusals changed nothing", fs.readFileSync(r.file, "utf8"), "HAND EDIT\n");

    const ok = await c.api.post(`${base(p)}/${NAME}/readopt`, { fingerprint: diff.currentFingerprint });
    c.eq("(7) the right fingerprint answers 200 and the disk now holds the store copy", [ok.status, ok.json, fs.readFileSync(r.file, "utf8")], [200, { ok: true }, storeText]);
    c.eq("(7) the skill is no longer listed", (await c.api.get(`${base(p)}/released`)).json, { released: [] });
    const again = await c.api.post(`${base(p)}/${NAME}/readopt`, { fingerprint: diff.currentFingerprint });
    c.eq("(7) a second readopt is a 404 saying the skill is not released", [again.status, again.json], [404, { error: `'${NAME}' is not currently released from Loom management at this project` }]);
    fs.writeFileSync(r.file, "SECOND HAND EDIT\n");
    await c.session((await c.agent(p.id)).id, "manager");
    const rel2 = (await c.api.get(`${base(p)}/released`)).json.released;
    c.eq("(7) a hand edit after the readopt is released again by the next session (the readopt's own placement record is not separated by this: m3023 and m3026 survive)", [rel2.map((x) => [x.name, x.reason]), fs.readFileSync(r.file, "utf8")], [[[NAME, "modified"]], "SECOND HAND EDIT\n"]);

    const tp = await c.project();
    await release(tp, "HAND EDIT TRACKED\n");
    const tf = path.join(tp.repoPath, ".claude", "skills", NAME, "SKILL.md");
    c.eq("(8) before the tracked edit the project reads untracked", (await c.api.get(`${base(tp)}/released`)).json.released.map((x) => [x.name, x.tracked]), [[NAME, "untracked"]]);
    git(tp.repoPath, "add", "-f", tf);
    git(tp.repoPath, "commit", "-q", "-m", "track the hand edit");
    const td = (await c.api.get(`${base(tp)}/${NAME}/released-diff`)).json;
    const tr = await c.api.post(`${base(tp)}/${NAME}/readopt`, { fingerprint: td.currentFingerprint });
    c.eq("(8) a git-tracked edit reads tracked and the readopt is a 409 that names it, the disk untouched", [td.tracked, tr.status, tr.json, fs.readFileSync(tf, "utf8")], ["tracked", 409, { error: `'${NAME}' at this project has at least one git-tracked file under it — refusing to overwrite repo-owned content` }, "HAND EDIT TRACKED\n"]);

    const up = await c.project();
    const uf = path.join(up.repoPath, ".claude", "skills", NAME, "SKILL.md");
    await c.session((await c.agent(up.id)).id, "manager");
    fs.writeFileSync(uf, "HAND EDIT UNVERIFIABLE\n");
    fs.rmSync(path.join(up.repoPath, ".git"), { recursive: true, force: true });
    fs.writeFileSync(path.join(up.repoPath, ".git"), `gitdir: ${path.join(up.repoPath, "nonexistent-gitdir")}\n`);
    await c.session((await c.agent(up.id)).id, "manager");
    const ud = (await c.api.get(`${base(up)}/${NAME}/released-diff`)).json;
    const ur = await c.api.post(`${base(up)}/${NAME}/readopt`, { fingerprint: ud.currentFingerprint });
    c.eq("(9) a repo whose git state cannot be read reads unknown and the readopt is a 409 that says so, the disk untouched", [ud.tracked, ur.status, ur.json, fs.readFileSync(uf, "utf8")], ["unknown", 409, { error: `'${NAME}' at this project: could not verify whether the copy is git-tracked — re-open the diff and try again once that can be checked` }, "HAND EDIT UNVERIFIABLE\n"]);

    const jp = await c.project();
    const jroot = tempDir("jr-junction-");
    c._cleanup.push(jroot);
    const els = path.join(jroot, "elsewhere", "skills");
    fs.mkdirSync(path.join(els, NAME), { recursive: true });
    fs.writeFileSync(path.join(els, NAME, "SKILL.md"), "SEEDED AT THE ESCAPED TARGET");
    const sidecar = path.join(els, ".loom-skills-fingerprints.json");
    const seeded = JSON.stringify({ __released: { [NAME]: { reason: "modified", firstSeenAt: Date.now() } } });
    fs.writeFileSync(sidecar, seeded);
    fs.symlinkSync(path.join(jroot, "elsewhere"), path.join(jp.repoPath, ".claude"), process.platform === "win32" ? "junction" : "dir");
    const jl = await c.api.get(`${base(jp)}/released`);
    const jd = await c.api.get(`${base(jp)}/${NAME}/released-diff`);
    const jr = await c.api.post(`${base(jp)}/${NAME}/readopt`, { fingerprint: ZERO });
    c.eq("(10) a .claude junction out of the working directory lists nothing, diffs as a 404 and is refused with a 500 naming the escape", [jl.status, jl.json, jd.status, jd.json, jr.status, jr.json], [200, { released: [] }, 404, { error: "this skill is not currently released at this project" }, 500, { error: "this project's skills directory could not be safely resolved (a symlink/junction escapes its working directory) — refusing" }]);
    c.eq("(10) the seeded copy and release record at the target are byte-identical after every attempt", [fs.readFileSync(path.join(els, NAME, "SKILL.md"), "utf8"), fs.readFileSync(sidecar, "utf8")], ["SEEDED AT THE ESCAPED TARGET", seeded]);
  }),
];
