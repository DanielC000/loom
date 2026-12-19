// fs-git B1 round 3: what the human vault routes do with links and hard links inside a vault (TS tests vault-writer-symlink-escape,
// vault-writer-hardlink-delete-symlink). The links are planted by the scenario, in the vault and in a directory outside it.
import fs from "node:fs";
import path from "node:path";
import { tempDir } from "../lib/daemon.mjs";
import { S } from "../lib/runner.mjs";

const TRAVERSAL = { error: "path escapes the vault root" };
const HARD_LINK = { error: "overwrite target is a hard link to another file — refused" };
const lstatOrNull = (p) => { try { return fs.lstatSync(p); } catch { return null; } };

/** A project whose vault is a fresh repository, and a directory outside it. */
async function setup(c) {
  const vault = c.makeRepo();
  const outside = tempDir("ljo-");
  c._cleanup.push(outside);
  const p = await c.project(c.uniq("vlink"), { repoPath: c.makeRepo(), vaultPath: vault });
  const url = `/api/projects/${p.id}/vault/file`;
  return { vault, outside, url, put: (rel, content) => c.api.put(url, { path: rel, content }), post: (rel, content) => c.api.post(url, { path: rel, content }), del: (rel) => c.api.del(`${url}?path=${encodeURIComponent(rel)}`) };
}
/** A link to `target` at `link`: a file symlink where the host allows one, a junction (Windows) or a symlink standing in for it where not; false when the host allows none. */
const dirLink = (target, link) => fs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
function fileLink(target, link) {
  try { fs.symlinkSync(target, link, "file"); return true; } catch { return false; }
}

export default [
  S("vault-routes-refuse-a-write-through-a-final-component-link-or-a-linked-parent-that-leaves-the-vault", "the vault write route refuses with a traversal answer and writes nothing outside the vault when the file's own name is a dangling link, a link to an existing file outside, or when a parent directory is a link to an existing directory outside, the create route refuses the dangling one too, and an ordinary nested write, overwrite and create still land and round-trip", ["PUT /api/projects/:id/vault/file", "POST /api/projects/:id/vault/file"], async (c) => {
    const v = await setup(c);

    const danglingTarget = path.join(v.outside, "pwned-a.md");
    if (fileLink(danglingTarget, path.join(v.vault, "dangling-final.md"))) {
      const r = await v.put("dangling-final.md", "PWNED-A");
      c.eq("(A) a write to a dangling file symlink is a traversal refusal", [r.status, r.json], [400, TRAVERSAL]);
      c.eq("(A) nothing landed at the link's outside destination", fs.existsSync(danglingTarget), false);
    } else c.skip("(A) a dangling file symlink as the final component", "this host cannot create a file symlink without a privilege");

    const nowhere = path.join(v.outside, "nowhere-a2");
    const dangling = path.join(v.vault, "dangling-final-junction");
    fs.symlinkSync(nowhere, dangling, process.platform === "win32" ? "junction" : "file");
    c.eq("(A2) setup: the link is dangling, which exists-checks cannot see, and is a link to lstat", [fs.existsSync(dangling), lstatOrNull(dangling)?.isSymbolicLink()], [false, true]);
    const a2 = await v.put("dangling-final-junction", "PWNED-A2");
    c.eq("(A2) a write to the dangling link is a traversal refusal, not a filesystem error", [a2.status, a2.json], [400, TRAVERSAL]);
    const a2c = await v.post("dangling-final-junction", "PWNED-A2");
    c.eq("(A2) a create at the dangling link is refused too and nothing exists at its destination", [a2c.status === 200, fs.existsSync(nowhere)], [false, false]);

    const secret = path.join(v.outside, "secret-b.md");
    fs.writeFileSync(secret, "TOP SECRET B\n");
    if (fileLink(secret, path.join(v.vault, "live-final.md"))) {
      const r = await v.put("live-final.md", "PWNED-B");
      c.eq("(B) a write to a live file symlink is a traversal refusal", [r.status, r.json], [400, TRAVERSAL]);
      c.eq("(B) the outside file is untouched", fs.readFileSync(secret, "utf8"), "TOP SECRET B\n");
    } else c.skip("(B) a live file symlink as the final component", "this host cannot create a file symlink without a privilege");

    const outsideDir = path.join(v.outside, "outside-dir-c");
    fs.mkdirSync(outsideDir);
    dirLink(outsideDir, path.join(v.vault, "linked-parent-c"));
    const rc = await v.put("linked-parent-c/escaped.md", "PWNED-C");
    c.eq("(C) a write under a parent that is a link to an outside directory is a traversal refusal", [rc.status, rc.json], [400, TRAVERSAL]);
    c.eq("(C) nothing landed in the real outside directory", fs.readdirSync(outsideDir), []);

    const w1 = await v.put("normal/hello.md", "hello\n");
    const w2 = await v.put("normal/hello.md", "hello again\n");
    const w3 = await v.post("normal/fresh.md", "fresh\n");
    c.eq("(D) control: a nested create, an overwrite and a second create all succeed", [w1.status, w2.status, w3.status], [200, 200, 200]);
    c.eq("(D) control: the content round-trips", [fs.readFileSync(path.join(v.vault, "normal", "hello.md"), "utf8"), fs.readFileSync(path.join(v.vault, "normal", "fresh.md"), "utf8")], ["hello again\n", "fresh\n"]);
  }),

  S("vault-routes-refuse-an-overwrite-of-a-hard-linked-file-but-delete-unlinks-a-hard-link-or-a-link-without-following-it", "the vault write route refuses to overwrite a file that shares its inode with a file outside the vault and leaves both untouched while an ordinary overwrite works, the delete route removes a hard-linked vault path and only the vault's own entry, removes an in-vault alias link and a dangling link by unlinking them while the real file stays, a write through that alias is still refused, and a write under a parent that is a dangling directory link creates nothing outside", ["PUT /api/projects/:id/vault/file", "DELETE /api/projects/:id/vault/file"], async (c) => {
    const v = await setup(c);

    const hard = path.join(v.outside, "hard.md");
    fs.writeFileSync(hard, "ORIGINAL\n");
    const linkH = path.join(v.vault, "h.md");
    fs.linkSync(hard, linkH);
    c.eq("(1) setup: the vault path and the outside path share an inode", [fs.statSync(linkH).nlink, fs.statSync(hard).nlink], [2, 2]);
    const r1 = await v.put("h.md", "PWNED-H\n");
    c.eq("(1) overwriting the hard-linked file is a 409 refusal naming the hard link", [r1.status, r1.json], [409, HARD_LINK]);
    c.eq("(1) the outside file and the vault's side both still read the original", [fs.readFileSync(hard, "utf8"), fs.readFileSync(linkH, "utf8")], ["ORIGINAL\n", "ORIGINAL\n"]);
    fs.writeFileSync(path.join(v.vault, "ordinary.md"), "first\n");
    const rc = await v.put("ordinary.md", "second\n");
    c.eq("(1b) control: an ordinary overwrite works and the content changed", [rc.status, fs.readFileSync(path.join(v.vault, "ordinary.md"), "utf8")], [200, "second\n"]);
    const rd = await v.del("h.md");
    c.eq("(1c) deleting the hard-linked vault path succeeds and removes only the vault's entry", [rd.status, rd.json?.ok, fs.existsSync(linkH), fs.readFileSync(hard, "utf8")], [200, true, false, "ORIGINAL\n"]);

    const real = path.join(v.vault, "real.md");
    const alias = path.join(v.vault, "alias.md");
    fs.writeFileSync(real, "the real note\n");
    if (fileLink(real, alias)) {
      c.eq("(2) setup: alias.md is a link", lstatOrNull(alias)?.isSymbolicLink(), true);
      const r = await v.del("alias.md");
      c.eq("(2) deleting the in-vault alias link succeeds", [r.status, r.json?.ok], [200, true]);
      c.eq("(2) the link is gone and the real file it pointed at is untouched", [lstatOrNull(alias), fs.readFileSync(real, "utf8")], [null, "the real note\n"]);
      fs.symlinkSync(real, alias, "file");
      const w = await v.put("alias.md", "PWNED-THROUGH-ALIAS\n");
      c.eq("(2) a write through the re-created alias is still a traversal refusal", [w.status, w.json], [400, TRAVERSAL]);
      c.eq("(2) the real file was not modified by the refused write", fs.readFileSync(real, "utf8"), "the real note\n");
    } else c.skip("(2) delete of an in-vault alias file symlink", "this host cannot create a file symlink without a privilege");

    const gone = path.join(v.outside, "nowhere-2b.md");
    const dangling = path.join(v.vault, "dangling-delete.md");
    fs.symlinkSync(gone, dangling, process.platform === "win32" ? "junction" : "file");
    c.eq("(2b) setup: the link is dangling", [fs.existsSync(dangling), lstatOrNull(dangling)?.isSymbolicLink()], [false, true]);
    const r2b = await v.del("dangling-delete.md");
    c.eq("(2b) deleting a dangling link succeeds, neither not-found nor a traversal refusal", [r2b.status, r2b.json?.ok], [200, true]);
    c.eq("(2b) the link is gone and nothing was created at its destination", [lstatOrNull(dangling), fs.existsSync(gone)], [null, false]);

    const newdir = path.join(v.outside, "newdir-3");
    dirLink(newdir, path.join(v.vault, "i1"));
    c.eq("(3) setup: the directory link is dangling", fs.existsSync(path.join(v.vault, "i1")), false);
    const r3 = await v.put("i1/newfile.md", "PWNED-I1\n");
    c.check("(3) a write under the dangling directory link is not accepted", r3.status !== 200, `${r3.status} ${r3.text.slice(0, 120)}`);
    c.eq("(3) nothing was created at the link's destination and the outside directory gained no entry for it", [fs.existsSync(newdir), fs.readdirSync(v.outside).includes("newdir-3")], [false, false]);
  }),
];
