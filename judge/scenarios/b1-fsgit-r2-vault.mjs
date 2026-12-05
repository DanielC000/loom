// fs-git B1 round 2: which vault paths the human vault routes refuse to write, create or delete.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { tempDir } from "../lib/daemon.mjs";
import path from "node:path";
import { S, own } from "../lib/runner.mjs";

const dbg = (label, v) => { if (process.env.JUDGE_DEBUG) console.log(label, JSON.stringify(v).slice(0, 1500)); };
/** Every file under `dir` as sorted relative paths, its own .git included only when `withGit`. */
const walk = (dir, withGit = false, rel = "") => fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((e) => {
  const r = rel ? `${rel}/${e.name}` : e.name;
  if (r === ".git" && !withGit) return [];
  return e.isDirectory() ? walk(dir, withGit, r) : [r];
}).sort();
const REFUSED = [
  [".git", "exact leaf"],
  [".git/hooks/pre-commit", "nested under .git"],
  [".GIT/hooks/pre-commit", "case-insensitive"],
  ["notes/.git/config", ".git as a non-leading segment"],
  [".git./hooks/pre-commit", "trailing-dot alias"],
  [".git /hooks/pre-commit", "trailing-space alias"],
  ["GIT~1/hooks/pre-commit", "8.3 short-name alias"],
  ["git~2/hooks/pre-commit", "8.3 short-name alias, lowercase and another digit"],
  [".obsidian/plugins/evil/main.js", "nested under .obsidian"],
  [".OBSIDIAN/workspace.json", "case-insensitive .obsidian"],
  ["OBSIDI~1/plugins/evil/main.js", "8.3 short-name alias for .obsidian"],
  [".obsidian.", "trailing-dot alias for the .obsidian leaf"],
  ["dirnn::$INDEX_ALLOCATION/hooks/pre-commit", "NTFS directory stream alias"],
  ["filenn:evil.md", "NTFS file stream alias"],
  ["notes.", "trailing dot on an unrelated leaf"],
  ["notes /file.md", "trailing space on an unrelated ancestor"],
  ["GI7F32~1/hooks/pre-commit", "an 8.3 short-name shape unrelated to any fixed prefix"],
];

export default [
  S("vault-routes-refuse-git-and-obsidian-segment-aliases-and-write-nothing", "the vault write, create and delete routes refuse a path through .git or .obsidian in any case, trailing-dot or trailing-space or 8.3 or stream alias form, and any name with a trailing dot or space, with a traversal refusal and nothing written, while an ordinary nested write still lands", ["PUT/POST/DELETE /api/projects/:id/vault/file"], async (c) => {
    const vault = c.makeRepo();
    const p = await c.project(c.uniq("vaultseg"), { repoPath: c.makeRepo(), vaultPath: vault });
    const url = `/api/projects/${p.id}/vault/file`;
    const before = walk(vault);
    const beforeWithGit = walk(vault, true);
    const wrong = [];
    let shape = null;
    for (const [rel, why] of REFUSED) {
      const calls = [["PUT", await c.api.put(url, { path: rel, content: "PWNED" })], ["POST", await c.api.post(url, { path: rel, content: "PWNED" })], ["DELETE", await c.api.del(`${url}?path=${encodeURIComponent(rel)}`)]];
      shape ??= calls.map(([m, r]) => [m, r.status, r.json]);
      for (const [m, r] of calls) if (r.status !== 400 || JSON.stringify(r.json) !== JSON.stringify({ error: "path escapes the vault root" })) wrong.push(`${m} ${rel} (${why}): ${r.status} ${r.text.slice(0, 120)}`);
      const after = walk(vault, true);
      if (JSON.stringify(after) !== JSON.stringify(beforeWithGit)) { wrong.push(`${rel} (${why}): the vault or its .git changed: ${JSON.stringify(after)}`); }
      if (fs.existsSync(path.join(vault, ".git", "hooks", "pre-commit"))) wrong.push(`${rel} (${why}): a pre-commit hook appeared under .git`);
    }
    dbg("shape", shape);
    c.eq("every refused path is a 400 path-escapes-the-vault-root on all three routes and leaves the vault's files exactly as they were", wrong, []);
    const ok = await c.api.post(url, { path: "notes/subdir/hello.md", content: "# hello\n" });
    c.eq("control: an ordinary nested write lands and is committed", [ok.status, ok.json?.ok, ok.json?.committed], [200, true, true]);
    c.eq("control: the file is on disk beside what the vault already held", walk(vault), [...before, "notes/subdir/hello.md"].sort());
  }),

  S("vault-routes-refuse-a-write-through-a-link-that-resolves-into-the-vaults-own-git", "the vault write, create and delete routes refuse a path through an innocuously named junction or symlink that resolves into the vault's own .git with a traversal refusal and nothing written under .git, while a link to an ordinary folder inside the vault still takes a write", ["PUT/POST/DELETE /api/projects/:id/vault/file"], async (c) => {
    const vault = c.makeRepo();
    const link = path.join(vault, "escape");
    let linked = false;
    try { fs.symlinkSync(path.join(vault, ".git"), link, "junction"); linked = true; } catch { try { fs.symlinkSync(path.join(vault, ".git"), link, "dir"); linked = true; } catch { /* no privilege */ } }
    if (!linked) { c.skip("write through a link into .git", "could neither create a junction nor a directory symlink on this host"); return; }
    const p = await c.project(c.uniq("vaultlink"), { repoPath: c.makeRepo(), vaultPath: vault });
    const url = `/api/projects/${p.id}/vault/file`;
    const rel = "escape/hooks/pre-commit";
    const before = walk(vault, true);
    const calls = [["PUT", await c.api.put(url, { path: rel, content: "PWNED" })], ["POST", await c.api.post(url, { path: rel, content: "PWNED" })], ["DELETE", await c.api.del(`${url}?path=${encodeURIComponent(rel)}`)]];
    dbg("link", calls.map(([m, r]) => [m, r.status, r.json]));
    const wrong = calls.filter(([, r]) => r.status !== 400 || JSON.stringify(r.json) !== JSON.stringify({ error: "path escapes the vault root" })).map(([m, r]) => `${m}: ${r.status} ${r.text.slice(0, 120)}`);
    c.eq("all three routes answer 400 path-escapes-the-vault-root for a path through the link", wrong, []);
    c.eq("nothing was written under .git and the vault is otherwise unchanged", [fs.existsSync(path.join(vault, ".git", "hooks", "pre-commit")), walk(vault, true)], [false, before]);
    fs.mkdirSync(path.join(vault, "real"));
    const plain = path.join(vault, "okay");
    try { fs.symlinkSync(path.join(vault, "real"), plain, "junction"); } catch { fs.symlinkSync(path.join(vault, "real"), plain, "dir"); }
    const ok = await c.api.post(url, { path: "okay/note.md", content: "# fine\n" });
    c.eq("control: a link to an ordinary folder inside the vault takes a write", [ok.status, ok.json?.ok, fs.existsSync(path.join(vault, "real", "note.md"))], [200, true, true]);
  }),

  S("vault-commit-never-runs-a-hand-planted-hook-fsmonitor-or-signing-program", "a vault write through the human route still commits when the vault's own git carries a hand-planted pre-commit hook, a post-commit hook, a core.fsmonitor script or commit.gpgsign with a failing gpg.program, and none of the three runs, while the same hook, monitor and signer do run under a plain git command in a control vault", ["POST /api/projects/:id/vault/file"], async (c) => {
    const slash = (p) => p.replaceAll("\\", "/");
    const sh = (dir, name, body) => { const f = path.join(dir, name); fs.writeFileSync(f, `#!/bin/sh\n${body}\n`); fs.chmodSync(f, 0o755); return f; };
    const git = (dir, ...a) => execFileSync("git", ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", ...a], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    const count = (dir) => Number(git(dir, "rev-list", "--all", "--count") || "0");
    const kinds = {
      "pre-commit hook": {
        plant: (dir, marker) => { fs.mkdirSync(path.join(dir, ".git", "hooks"), { recursive: true }); sh(path.join(dir, ".git", "hooks"), "pre-commit", `touch "${slash(marker)}"`); },
        control: (dir) => { fs.writeFileSync(path.join(dir, "control.md"), "control\n"); git(dir, "add", "."); git(dir, "commit", "-q", "-m", "control commit"); },
      },
      "post-commit hook (which --no-verify does not skip)": {
        plant: (dir, marker) => { fs.mkdirSync(path.join(dir, ".git", "hooks"), { recursive: true }); sh(path.join(dir, ".git", "hooks"), "post-commit", `touch "${slash(marker)}"`); },
        control: (dir) => { fs.writeFileSync(path.join(dir, "control.md"), "control\n"); git(dir, "add", "."); git(dir, "commit", "-q", "-m", "control commit"); },
      },
      "core.fsmonitor script": {
        plant: (dir, marker) => { const f = sh(dir, "monitor.sh", `touch "${slash(marker)}"`); git(dir, "config", "core.fsmonitor", slash(f)); },
        control: (dir) => { fs.writeFileSync(path.join(dir, "control.md"), "control\n"); git(dir, "status", "--porcelain"); },
      },
      "commit.gpgsign with a failing gpg.program": {
        plant: (dir, marker) => { const f = sh(dir, "gpg.sh", `touch "${slash(marker)}"\nexit 1`); git(dir, "config", "commit.gpgsign", "true"); git(dir, "config", "gpg.program", slash(f)); },
        control: (dir) => { fs.writeFileSync(path.join(dir, "control.md"), "control\n"); git(dir, "add", "."); try { git(dir, "commit", "-q", "-m", "control commit"); } catch { /* the failing signer is the point */ } },
      },
    };
    const wrong = [];
    for (const [label, k] of Object.entries(kinds)) {
      const vault = c.makeRepo();
      const marker = path.join(tempDir("ljv-"), "fired");
      c._cleanup.push(path.dirname(marker));
      k.plant(vault, marker);
      const p = await c.project(c.uniq("vaulthook"), { repoPath: c.makeRepo(), vaultPath: vault });
      const before = count(vault);
      const w = await c.api.post(`/api/projects/${p.id}/vault/file`, { path: "urgent.md", content: "written through the route\n" });
      if (!(w.status === 200 && w.json?.ok === true && w.json?.committed === true)) wrong.push(`${label}: the write answered ${w.status} ${w.text.slice(0, 160)}`);
      if (count(vault) !== before + 1) wrong.push(`${label}: no commit landed (${before} -> ${count(vault)})`);
      if (fs.existsSync(marker)) wrong.push(`${label}: the planted program ran under the daemon's commit`);
      const ctl = c.makeRepo();
      const ctlMarker = path.join(tempDir("ljv-"), "fired");
      c._cleanup.push(path.dirname(ctlMarker));
      k.plant(ctl, ctlMarker);
      k.control(ctl);
      if (!fs.existsSync(ctlMarker)) wrong.push(`${label}: positive control: the same program did not run under a plain git command, so the detector proves nothing`);
    }
    c.eq("each planted program stays silent under the daemon's vault commit, the commit lands, and each fires under plain git", wrong, []);
  }),

  S("vault-commit-leaves-an-oversized-file-out-of-history-until-it-shrinks", "a vault write commits the small files but leaves a file above the default size limit untracked on disk, on the next write as well, and commits that file once it is below the limit", ["POST /api/projects/:id/vault/file"], async (c) => {
    const vault = c.makeRepo();
    const p = await c.project(c.uniq("vaultbig"), { repoPath: c.makeRepo(), vaultPath: vault });
    const url = `/api/projects/${p.id}/vault/file`;
    const git = (...a) => execFileSync("git", ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", ...a], { cwd: vault, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    const tracked = () => git("ls-files").split("\n").filter(Boolean);
    const big = path.join(vault, "big.bin");
    fs.writeFileSync(big, "");
    fs.truncateSync(big, 100 * 1024 * 1024);
    const w1 = await c.api.post(url, { path: "small.md", content: "small\n" });
    c.eq("(1) the write beside an oversized file commits", [w1.status, w1.json?.ok, w1.json?.committed], [200, true, true]);
    c.eq("(1) small.md is tracked and big.bin is not, and the big file is still on disk", [tracked().includes("small.md"), tracked().includes("big.bin"), fs.statSync(big).size], [true, false, 100 * 1024 * 1024]);
    c.eq("(1) git still sees big.bin as untracked", git("status", "--porcelain").includes("?? big.bin"), true);
    const w2 = await c.api.post(url, { path: "small2.md", content: "small two\n" });
    c.eq("(2) a second write commits and again skips the oversized file", [w2.json?.committed, tracked().includes("small2.md"), tracked().includes("big.bin")], [true, true, false]);
    fs.truncateSync(big, 1024);
    const w3 = await c.api.post(url, { path: "small3.md", content: "small three\n" });
    c.eq("(3) once the file is below the limit the next write commits it", [w3.json?.committed, tracked().includes("big.bin"), tracked().includes("small3.md")], [true, true, true]);
  }),

  own("vault-routes-refuse-an-operational-directory-and-its-ancestors-and-create-no-git", "a project whose vault is the daemon's own home, a directory holding a loom.db, a directory holding a worktrees folder or an ancestor of the home gets an operational-directory refusal on the vault write, create and delete routes, with no file written and no git repository created, while a sibling directory of the home and an ordinary vault still write and commit", ["PUT/POST/DELETE /api/projects/:id/vault/file"], async (c) => {
    const home = c.daemon.loomHome;
    const ancestor = path.dirname(home);
    const marked = (marker, isDir) => { const d = c.makeRepo(); fs.rmSync(path.join(d, ".git"), { recursive: true, force: true }); const m = path.join(d, marker); if (isDir) fs.mkdirSync(m); else fs.writeFileSync(m, "x"); return d; };
    const worktreesDir = `${home}-worktrees`;
    const underWorktrees = path.join(worktreesDir, "a-vault");
    fs.mkdirSync(underWorktrees, { recursive: true });
    const wtDir = path.join(worktreesDir, "a-real-worktree");
    const gitIn = (dir, ...a) => execFileSync("git", ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", ...a], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    gitIn(c.makeRepo(), "worktree", "add", "-q", "-b", "wt-branch", wtDir);
    const commits = () => gitIn(wtDir, "rev-list", "--count", "HEAD");
    const wtBefore = commits();
    const targets = { "a git worktree of another repo under the worktrees directory": wtDir, "a plain directory under the worktrees directory": underWorktrees, "the daemon's own home": home, "a directory holding a loom.db": marked("loom.db", false), "a directory holding a worktrees folder": marked("worktrees", true), "an ancestor of the home": ancestor };
    const shapes = {};
    const wrong = [];
    for (const [label, vault] of Object.entries(targets)) {
      const created = await c.api.post("/api/projects", { name: c.uniq("op"), repoPath: c.makeRepo(), vaultPath: vault });
      if (created.status !== 201) { wrong.push(`${label}: the project was not created (${created.status} ${created.text.slice(0, 120)})`); continue; }
      const url = `/api/projects/${created.json.id}/vault/file`;
      const gitBefore = fs.existsSync(path.join(vault, ".git"));
      const calls = [["PUT", await c.api.put(url, { path: "notes/pwned.md", content: "x" })], ["POST", await c.api.post(url, { path: "notes/pwned2.md", content: "x" })], ["DELETE", await c.api.del(`${url}?path=notes%2Fpwned.md`)]];
      shapes[label] = calls.map(([m, r]) => [m, r.status, r.json]);
      for (const [m, r] of calls) if (r.status !== 403 || JSON.stringify(r.json) !== JSON.stringify({ error: "this project's vault points at Loom's own operational home directory — vault writes are refused there" })) wrong.push(`${label}: ${m} answered ${r.status} ${r.text.slice(0, 120)}`);
      if (fs.existsSync(path.join(vault, "notes"))) wrong.push(`${label}: a notes folder appeared under the vault`);
      if (fs.existsSync(path.join(vault, ".git")) !== gitBefore) wrong.push(`${label}: a git repository was created`);
    }
    dbg("operational", shapes);
    if (commits() !== wtBefore || fs.existsSync(path.join(wtDir, "notes"))) wrong.push(`the worktree of another repo gained a commit or a notes folder (${wtBefore} -> ${commits()})`);
    c.eq("every operational vault is refused alike on all three routes with nothing written and no repository created", wrong, []);

    const sibling = path.join(ancestor, `sibling-${c.uniq("v")}`);
    fs.mkdirSync(sibling);
    c._cleanup.push(sibling);
    const normal = c.makeRepo();
    const okWrites = [];
    const prefixed = `${worktreesDir}-extra`;
    fs.mkdirSync(prefixed);
    c._cleanup.push(prefixed);
    for (const [label, vault] of [["a sibling of the home", sibling], ["an ordinary vault", normal], ["a textual-prefix sibling of the worktrees directory", prefixed]]) {
      const created = await c.api.post("/api/projects", { name: c.uniq("ok"), repoPath: c.makeRepo(), vaultPath: vault });
      const w = await c.api.post(`/api/projects/${created.json?.id}/vault/file`, { path: "notes/hello.md", content: "hello\n" });
      okWrites.push([label, w.status, w.json?.ok, w.json?.committed, fs.existsSync(path.join(vault, "notes", "hello.md")) ? fs.readFileSync(path.join(vault, "notes", "hello.md"), "utf8") : null, fs.existsSync(path.join(vault, ".git"))]);
    }
    c.eq("controls: a sibling directory and an ordinary vault write, commit and hold a repository", okWrites, [["a sibling of the home", 200, true, true, "hello\n", true], ["an ordinary vault", 200, true, true, "hello\n", true], ["a textual-prefix sibling of the worktrees directory", 200, true, true, "hello\n", true]]);
  }),
];
