// The human-only write surfaces over a project's vault and repo: vault file writes (committed to the vault's own git), and branch/commit/push.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { S } from "../lib/runner.mjs";

const git = (dir, ...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" });
const enc = encodeURIComponent;

export default [
  S("vault-write-tree-raw-and-guards", "vault files are created, overwritten, read, served raw under a sandbox policy and deleted, each write commits to the vault's git, and escapes and gaps are refused", ["GET /api/projects/:id/vault", "GET /api/projects/:id/vault/file", "PUT /api/projects/:id/vault/file", "POST /api/projects/:id/vault/file", "DELETE /api/projects/:id/vault/file", "GET /api/projects/:id/vault/raw"], async (c) => {
    const vault = c.makeRepo();
    const p = await c.project(c.uniq("vp"), { repoPath: c.makeRepo(), vaultPath: vault });
    const b = `/api/projects/${p.id}`;
    const novault = await c.project(c.uniq("nv"));
    c.eq("a project with no vault has no tree", [(await c.api.get(`/api/projects/${novault.id}/vault`)).status, (await c.api.get(`/api/projects/${novault.id}/vault`)).json], [400, { error: "project has no vault" }]);
    c.status("a write to a project with no vault", await c.api.put(`/api/projects/${novault.id}/vault/file`, { path: "a.md", content: "x" }), 400);
    c.status("the tree of an unknown project", await c.api.get("/api/projects/zzz/vault"), 404);

    c.eq("the tree lists the vault's existing file", (await c.api.get(`${b}/vault`)).json, [{ path: "README.md", type: "file" }]);
    c.eq("PUT needs a path and string content", [(await c.api.put(`${b}/vault/file`, { path: "a.md" })).status, (await c.api.put(`${b}/vault/file`, { path: "a.md" })).json], [400, { error: "path and content required" }]);
    c.eq("POST needs a path", (await c.api.post(`${b}/vault/file`, {})).json, { error: "path required" });

    const created = await c.api.post(`${b}/vault/file`, { path: "d/a.md", content: "v1" });
    c.status("create in a new directory", created, 200);
    c.eq("it answers ok, the path, and that the vault committed it", created.json, { ok: true, path: "d/a.md", committed: true });
    c.eq("creating it again conflicts", (await c.api.post(`${b}/vault/file`, { path: "d/a.md", content: "v1" })).json, { error: "file already exists" });
    c.status("overwrite", await c.api.put(`${b}/vault/file`, { path: "d/a.md", content: "v2" }), 200);
    c.eq("the file reads back what was written", (await c.api.get(`${b}/vault/file?path=${enc("d/a.md")}`)).json, { path: "d/a.md", content: "v2" });
    c.eq("a write to a directory path is refused", (await c.api.put(`${b}/vault/file`, { path: "d", content: "x" })).json, { error: "path is a directory" });
    c.eq("a traversal is refused on write", (await c.api.put(`${b}/vault/file`, { path: "../x.md", content: "x" })).json, { error: "path escapes the vault root" });
    c.status("a traversal read is a 404", await c.api.get(`${b}/vault/file?path=${enc("../x")}`), 404);
    c.status("a missing file read", await c.api.get(`${b}/vault/file?path=nope.md`), 404);
    c.eq("the tree shows the directory and the new files", (await c.api.get(`${b}/vault`)).json.map((e) => `${e.type}:${e.path}`).sort(), ["dir:d", "file:README.md", "file:d/a.md"]);

    fs.writeFileSync(path.join(vault, "pic.png"), "png-bytes");
    fs.writeFileSync(path.join(vault, "page.html"), "<b>x</b>");
    const raw = await c.api.get(`${b}/vault/raw?path=${enc("d/a.md")}`);
    c.eq("a markdown file is served as text under a sandbox policy", [raw.status, raw.text, raw.headers.get("content-type"), raw.headers.get("content-security-policy"), raw.headers.get("x-content-type-options")], [200, "v2", "text/plain; charset=utf-8", "sandbox; default-src 'none'", "nosniff"]);
    c.eq("an image keeps its type", (await c.api.get(`${b}/vault/raw?path=pic.png`)).headers.get("content-type"), "image/png");
    const html = await c.api.get(`${b}/vault/raw?path=page.html`);
    c.eq("an html file is never served as html", html.headers.get("content-type"), "application/octet-stream");
    const head = await c.api.req("HEAD", `${b}/vault/raw?path=${enc("d/a.md")}`);
    c.eq("HEAD answers headers without a body", [head.status, head.text, head.headers.get("content-length")], [200, "", "2"]);
    c.eq("raw needs a path", (await c.api.get(`${b}/vault/raw`)).json, { error: "path required" });
    c.status("raw of a missing file", await c.api.get(`${b}/vault/raw?path=zz`), 404);

    c.eq("delete needs a path", (await c.api.del(`${b}/vault/file`)).json, { error: "path required" });
    c.eq("delete", (await c.api.del(`${b}/vault/file?path=${enc("d/a.md")}`)).json, { ok: true, path: "d/a.md", committed: true });
    c.eq("deleting it again is a 404", (await c.api.del(`${b}/vault/file?path=${enc("d/a.md")}`)).json, { error: "file not found" });
    const log = git(vault, "log", "--format=%s").trim().split("\n");
    c.eq("every successful write is one commit in the vault, newest first", log.slice(0, 4), ["loom: delete d/a.md (via UI)", "loom: write d/a.md (via UI)", "loom: create d/a.md (via UI)", "init"]);
  }),

  S("git-writes-branch-checkout-commit-push", "the human git writes create and switch branches, commit the working tree and push to a remote, and report a refusal as ok:false rather than an HTTP error", ["POST /api/projects/:id/git/checkout", "POST /api/projects/:id/git/branch", "POST /api/projects/:id/git/commit", "POST /api/projects/:id/git/push", "GET /api/projects/:id/git/branches"], async (c) => {
    const repo = c.makeRepo();
    git(repo, "config", "user.email", "judge@loom.test");
    git(repo, "config", "user.name", "judge");
    const p = await c.project(c.uniq("gw"), { repoPath: repo });
    const b = `/api/projects/${p.id}/git`;
    const start = (await c.api.get(`${b}/branches`)).json.current;
    const sha = git(repo, "rev-parse", "HEAD").trim();

    c.status("every write on an unknown project", await c.api.post("/api/projects/zzz/git/push", {}), 404);
    c.eq("checkout needs a branch", (await c.api.post(`${b}/checkout`, {})).json, { error: "branch required" });
    c.eq("branch needs a name", (await c.api.post(`${b}/branch`, {})).json, { error: "name required" });
    c.eq("commit needs a message", (await c.api.post(`${b}/commit`, {})).json, { error: "message required" });

    c.eq("create a branch", (await c.api.post(`${b}/branch`, { name: "feat/x" })).json, { ok: true, branch: "feat/x" });
    const dup = await c.api.post(`${b}/branch`, { name: "feat/x" });
    c.eq("creating it again is refused in the body, not as an HTTP error", [dup.status, dup.json.ok, /already exists/i.test(dup.json.error)], [200, false, true]);
    const unsafe = await c.api.post(`${b}/branch`, { name: "-bad" });
    c.eq("a name that looks like an option is refused", [unsafe.status, unsafe.json.ok, /starts with "-"/.test(unsafe.json.error)], [200, false, true]);
    c.eq("creating a branch also switches to it", [(await c.api.get(`${b}/branches`)).json.all.includes("feat/x"), (await c.api.get(`${b}/branches`)).json.current], [true, "feat/x"]);

    c.eq("checkout back to the first branch reports the commit it is on", (await c.api.post(`${b}/checkout`, { branch: start })).json, { ok: true, branch: start, sha });
    c.eq("it is now the current branch", (await c.api.get(`${b}/branches`)).json.current, start);
    c.eq("checkout of the created branch", (await c.api.post(`${b}/checkout`, { branch: "feat/x" })).json, { ok: true, branch: "feat/x", sha });
    c.eq("checkout only switches to an existing branch", (await c.api.post(`${b}/checkout`, { branch: "nope" })).json, { ok: false, error: '"nope" is not an existing local branch — checkout only switches to an EXISTING branch' });

    c.eq("commit with a clean tree", (await c.api.post(`${b}/commit`, { message: "feat(x): nothing" })).json, { ok: false, error: "nothing to commit (working tree clean)" });
    fs.writeFileSync(path.join(repo, "n.txt"), "n\n");
    const committed = await c.api.post(`${b}/commit`, { message: "feat(x): add n" });
    c.status("commit of a dirty tree", committed, 200);
    c.check("it reports ok", committed.json.ok === true, committed.text);
    c.eq("the commit is on the branch with the message and the file", [git(repo, "log", "-1", "--format=%s").trim(), git(repo, "show", "--name-only", "--format=", "HEAD").trim()], ["feat(x): add n", "n.txt"]);
    c.eq("the working tree is clean afterwards", git(repo, "status", "--porcelain").trim(), "");

    const noRemote = await c.api.post(`${b}/push`, {});
    c.eq("push with no remote is refused in the body", [noRemote.status, noRemote.json.ok, /origin/.test(noRemote.json.error)], [200, false, true]);
    const remote = c.makeRepo();
    fs.rmSync(remote, { recursive: true, force: true });
    git(path.dirname(remote), "init", "-q", "--bare", remote);
    git(repo, "remote", "add", "origin", remote);
    const pushed = await c.api.post(`${b}/push`, {});
    c.status("push to a bare remote", pushed, 200);
    c.check("it reports ok", pushed.json.ok === true, pushed.text);
    c.eq("the remote now has the branch at the committed sha", git(remote, "rev-parse", "feat/x").trim(), git(repo, "rev-parse", "HEAD").trim());
  }),
];
