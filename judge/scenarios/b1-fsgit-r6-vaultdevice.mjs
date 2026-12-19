// fs-git B1 round 6: the vault write routes never git-init or commit a vault folder whose stored path is spelled as a network or device form (a UNC admin share, a DOS device path, the NT native prefix).
// Planted state: project creation refuses these spellings, so the judge rewrites the stored vault path of its own project row (the legacy-db row-edit method) and drives the human vault routes.
// Windows only: the spellings need a drive letter.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { tempDir } from "../lib/daemon.mjs";
import { editLive } from "../lib/legacy-db.mjs";
import { own } from "../lib/runner.mjs";

const dbg = (label, v) => { if (process.env.JUDGE_DEBUG) console.log(label, JSON.stringify(v).slice(0, 1500)); };
const gitIn = (dir, ...a) => execFileSync("git", ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", "-c", "commit.gpgsign=false", ...a], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const tracked = (dir) => { try { return gitIn(dir, "ls-files").split("\n").filter(Boolean); } catch { return []; } };

export default [
  own("vault-write-never-git-inits-or-commits-a-vault-folder-spelled-as-a-network-or-device-form-and-still-commits-the-ordinary-spelling", "with a project's stored vault path rewritten to a UNC admin-share, DOS device or NT native spelling of a real folder, a vault file overwrite, create and delete commit nothing and never create a repository in that folder, and the same folder spelled ordinarily is then initialised and committed by the next write", ["PUT /api/projects/:id/vault/file", "POST /api/projects/:id/vault/file", "DELETE /api/projects/:id/vault/file"], async (c) => {
    if (process.platform !== "win32") { c.skip("the network and device spellings of a vault path", "they need a drive letter, so this scenario runs on Windows only"); return; }
    const root = tempDir("ljd-");
    c._cleanup.push(root);
    const vault = path.join(root, "vault");
    fs.mkdirSync(vault, { recursive: true });
    const m = vault.match(/^([A-Za-z]):(.*)$/);
    c.check("(setup) the vault folder is drive-letter rooted", !!m, vault);
    if (!m) return;
    const [, drive, rest] = m;
    const created = await c.api.post("/api/projects", { name: c.uniq("vdev"), vaultPath: vault });
    c.status("(setup) a vault-only project is created on the ordinary spelling", created, 201);
    const url = `/api/projects/${created.json.id}/vault/file`;
    c.eq("(setup) creating the project made no repository in the folder", fs.existsSync(path.join(vault, ".git")), false);
    const setVault = (p) => editLive(c, (db) => c.eq("(setup) the project row's vault path was rewritten", db.prepare("UPDATE projects SET vault_path = ? WHERE id = ?").run(p, created.json.id).changes, 1));
    const forms = [["UNC admin share", `\\\\localhost\\${drive}$${rest}`], ["DOS device", `\\\\.\\${drive}:${rest}`], ["NT native prefix", `\\??\\${drive}:${rest}`]];
    for (const [label, spelled] of forms) {
      setVault(spelled);
      const note = `notes/${label.replaceAll(" ", "-")}.md`;
      const w = await c.api.post(url, { path: note, content: "should never be committed\n" });
      dbg(label, [w.status, w.json]);
      const d = await c.api.del(`${url}?path=${encodeURIComponent(note)}`);
      dbg(`${label} delete`, [d.status, d.json]);
      if (label === "NT native prefix") {
        c.eq(`(${label}) the file write itself fails before any commit, a create and a delete are errors, and no repository is created in the folder`, [w.status, w.json, d.status, d.json, fs.existsSync(path.join(vault, ".git"))], [500, { error: "write failed" }, 404, { error: "file not found" }, false]);
      } else {
        const u = await c.api.put(url, { path: note.replace(".md", "-put.md"), content: "should never be committed\n" });
        dbg(`${label} put`, [u.status, u.json]);
        c.eq(`(${label}) an overwrite through the route commits nothing and creates no repository in the folder`, [u.status, u.json?.ok, u.json?.committed, fs.existsSync(path.join(vault, ".git"))], [200, true, false, false]);
        c.eq(`(${label}) a create through the route commits nothing and creates no repository in the folder`, [w.status, w.json?.ok, w.json?.committed, fs.existsSync(path.join(vault, ".git"))], [200, true, false, false]);
        c.eq(`(${label}) a delete through the route commits nothing and creates no repository in the folder`, [d.status, d.json?.ok, d.json?.committed, fs.existsSync(path.join(vault, ".git"))], [200, true, false, false]);
      }
    }
    setVault(vault);
    const w = await c.api.post(url, { path: "notes/hello.md", content: "# hello\n" });
    dbg("ordinary", w.json);
    c.eq("(control) the same folder spelled ordinarily is initialised and the new note is committed", [w.json?.ok, w.json?.committed, fs.existsSync(path.join(vault, ".git")), tracked(vault).includes("notes/hello.md")], [true, true, true, true]);
  }),
];
