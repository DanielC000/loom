// fs-git B1 round 4: when the human vault write route commits what it wrote and when it refuses to.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { tempDir } from "../lib/daemon.mjs";
import { waitFor } from "../lib/client.mjs";
import { S, own } from "../lib/runner.mjs";

const dbg = (label, v) => { if (process.env.JUDGE_DEBUG) console.log(label, JSON.stringify(v).slice(0, 1500)); };
const gitIn = (dir, ...a) => execFileSync("git", ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", "-c", "commit.gpgsign=false", ...a], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const tracked = (dir) => { try { return gitIn(dir, "ls-files").split("\n").filter(Boolean); } catch { return []; } };
const count = (dir) => Number(gitIn(dir, "rev-list", "--count", "HEAD"));

export default [
  S("vault-write-never-commits-into-a-code-repo-it-is-nested-in-and-still-commits-a-vault-only-project", "a project whose vault is a folder of its own code repo is refused at creation and commits nothing into that repo, a vault-only project commits its note, and a write while a git index lock is present is not committed but the next write after the lock is gone commits both files", ["POST /api/projects/:id/vault/file"], async (c) => {
    const code = c.makeRepo();
    fs.mkdirSync(path.join(code, "notes"), { recursive: true });
    const projectsBefore = (await c.api.get("/api/projects")).json.length;
    const refused = await c.api.post("/api/projects", { name: c.uniq("nested"), repoPath: code, vaultPath: path.join(code, "notes") });
    dbg("nested", refused.json);
    c.eq("(1) a project whose vault is a folder of its own code repo is refused at creation, saying the vault auto-committer would commit into the code repo", [refused.status, /would commit into the code repo/.test(refused.json?.error ?? "")], [400, true]);
    c.eq("(1) no project was created and nothing was committed into the code repo", [(await c.api.get("/api/projects")).json.length, count(code)], [projectsBefore, 1]);

    const mono = c.makeRepo();
    fs.mkdirSync(path.join(mono, "pkg"), { recursive: true });
    fs.mkdirSync(path.join(mono, "notes"), { recursive: true });
    fs.writeFileSync(path.join(mono, "pkg", "a.ts"), "export const a = 1;\n");
    gitIn(mono, "add", "-A");
    gitIn(mono, "commit", "-q", "-m", "chore(judge): package files");
    const monoProject = await c.project(c.uniq("mono"), { repoPath: path.join(mono, "pkg"), vaultPath: path.join(mono, "notes") });
    const monoHeads = count(mono);
    const wm = await c.api.post(`/api/projects/${monoProject.id}/vault/file`, { path: "note.md", content: "# in a monorepo\n" });
    dbg("mono", wm.json);
    c.eq("(1b) a monorepo project (code in pkg, vault in a sibling notes folder of the same repo): the write lands and the commit is refused as code-repo-collision", [wm.json?.ok, wm.json?.committed, wm.json?.committedBlockedReason, fs.existsSync(path.join(mono, "notes", "note.md"))], [true, false, "code-repo-collision", true]);
    c.eq("(1b) nothing was committed into the monorepo", [count(mono), tracked(mono).includes("notes/note.md")], [monoHeads, false]);

    const init = await c.api.post("/api/setup/project-init", { name: c.uniq("vaultonly"), kind: "vault" });
    c.status("(2) a vault-only project is created", init, 201);
    const vaultOnly = init.json.vaultPath;
    const url = `/api/projects/${init.json.id}/vault/file`;
    const w2 = await c.api.post(url, { path: "note.md", content: "# vault only\n" });
    dbg("vaultonly", w2.json);
    c.eq("(2) a vault-only project commits its own note, with no collision refusal", [w2.json?.ok, w2.json?.committed, w2.json?.committedBlockedReason, tracked(vaultOnly).includes("note.md")], [true, true, undefined, true]);

    const lock = path.join(vaultOnly, ".git", "index.lock");
    const hasRepo = fs.existsSync(path.dirname(lock));
    c.eq("(lock) setup: the vault-only project's own repository exists to hold a lock", hasRepo, true);
    if (hasRepo) {
      fs.writeFileSync(lock, "");
      const heads = count(vaultOnly);
      const w3 = await c.api.post(url, { path: "locked.md", content: "# while locked\n" });
      dbg("locked", w3.json);
      c.eq("(lock) a write while a git index lock is present writes the file but commits nothing", [w3.json?.ok, w3.json?.committed, fs.existsSync(path.join(vaultOnly, "locked.md")), count(vaultOnly), tracked(vaultOnly).includes("locked.md")], [true, false, true, heads, false]);
      fs.rmSync(lock, { force: true });
      const w4 = await c.api.post(url, { path: "unlocked.md", content: "# after the lock\n" });
      dbg("unlocked", w4.json);
      c.eq("(lock) once the lock is gone the next write commits both the earlier and the new file", [w4.json?.committed, tracked(vaultOnly).includes("locked.md"), tracked(vaultOnly).includes("unlocked.md")], [true, true, true]);
    }
  }),

  own("vault-auto-committer-files-one-stale-lock-event-naming-the-project-when-an-old-index-lock-blocks-its-commit", "the vault auto-committer of a project, started at boot, files a vault_index_lock_stale event naming the project, the repository and the lock path when its commit is blocked by an index lock older than the staleness threshold, files none before the lock exists, and files no second event for the same lock on a later retry", ["daemon boot (vault auto-committer)", "GET /api/orchestration/events"], async (c) => {
    const vault = path.join(tempDir("ljv-"), "vault");
    c._cleanup.push(path.dirname(vault));
    fs.mkdirSync(vault, { recursive: true });
    const created = await c.api.post("/api/projects", { name: c.uniq("stalelock"), vaultPath: vault });
    c.status("(S setup) a vault-only project on a folder outside the daemon home is created", created, 201);
    const init = { json: created.json };
    const w = await c.api.post(`/api/projects/${init.json.id}/vault/file`, { path: "note.md", content: "# first\n" });
    c.eq("(S setup) the first write initialises and commits the vault", w.json?.committed, true);
    await c.daemon.restart();
    const kinds = "/api/orchestration/events?kinds=vault_index_lock_stale";
    const lock = path.join(vault, ".git", "index.lock");
    const ofProject = async () => ((await c.api.get(kinds)).json ?? []).filter((e) => e.detail?.projectId === init.json.id);
    c.eq("(S) no stale-lock event exists before the lock does", (await ofProject()).length, 0);
    // exclusive create: a lock the restarted daemon's own git still holds is never overwritten (and then removed by that git on its way out)
    for (let attempt = 0; ; attempt++) {
      try { fs.writeFileSync(lock, "", { flag: "wx" }); break; }
      catch (e) { if (e.code !== "EEXIST" || attempt >= 60) throw e; await new Promise((r) => setTimeout(r, 500)); }
    }
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.utimesSync(lock, old, old);
    let polls = 0;
    // A file written before the watcher's initial scan finished is read as pre-existing, so a fresh one is written every 10 s until the event lands (a write per poll would keep deferring the debounced commit).
    const found = await waitFor(async () => { if (polls++ % 10 === 0) fs.writeFileSync(path.join(vault, `auto${polls}.md`), "# written behind the daemon's back\n"); return (await ofProject())[0]; }, { timeoutMs: 60000, intervalMs: 1000, what: "the stale-lock event" }).catch(() => undefined);
    dbg("stale", found);
    c.check("(S setup) the planted lock is still there", fs.existsSync(lock));
    fs.writeFileSync(path.join(vault, "auto-later.md"), "# one more retry\n");
    await new Promise((r) => setTimeout(r, 12000)); // two debounce windows (5 s each): a negative is only decided after another commit attempt has run
    c.check("(S setup) the planted lock is still there after the later retry", fs.existsSync(lock));
    c.eq("(S) exactly one stale-lock event for the project exists after a later retry too", (await ofProject()).length, 1);
    c.eq("(S) the event names the project, the repository and the lock", [found?.kind, found?.detail?.projectId, found?.detail?.lockPath?.replaceAll("\\", "/").endsWith("/.git/index.lock"), found?.detail?.repoPath !== undefined && path.resolve(found.detail.repoPath) === path.resolve(vault)], ["vault_index_lock_stale", init.json.id, true, true]);
    c.eq("(S) the lock is reported as older than an hour and nothing was committed while it stood", [found?.detail?.ageMs > 60 * 60 * 1000, tracked(vault).filter((f) => f.startsWith("auto")).length], [true, 0]);
    fs.rmSync(lock, { force: true });
  }),

  S("vault-write-never-initialises-a-repo-inside-a-repo-it-does-not-own", "a vault write whose vault is a folder of some other git repository, or a folder made to look like a bare repository inside one, writes the file but commits nothing and creates no repository of its own, while a vault in no repository at all is initialised and committed", ["POST /api/projects/:id/vault/file"], async (c) => {
    const outer = c.makeRepo();
    const outerHeads = () => count(outer);
    const mk = async (dir) => {
      fs.mkdirSync(dir, { recursive: true });
      return c.project(c.uniq("vaultin"), { repoPath: c.makeRepo(), vaultPath: dir });
    };
    const sub = path.join(outer, "plain-sub");
    const p1 = await mk(sub);
    const w1 = await c.api.post(`/api/projects/${p1.id}/vault/file`, { path: "note.md", content: "# in a bigger repo\n" });
    dbg("sub", w1.json);
    c.eq("(5) a vault that is a plain folder of another repository: the write lands and nothing is committed", [w1.json?.ok, w1.json?.committed, fs.existsSync(path.join(sub, "note.md")), outerHeads(), tracked(outer).includes("plain-sub/note.md")], [true, false, true, 1, false]);
    c.eq("(5) no repository was created inside it", fs.existsSync(path.join(sub, ".git")), false);

    const fake = path.join(outer, "bare-looking");
    fs.mkdirSync(path.join(fake, "objects"), { recursive: true });
    fs.mkdirSync(path.join(fake, "refs"), { recursive: true });
    fs.writeFileSync(path.join(fake, "HEAD"), "ref: refs/heads/main\n");
    fs.writeFileSync(path.join(fake, "objects", "a.md"), "x\n");
    fs.writeFileSync(path.join(fake, "refs", "a.md"), "x\n");
    const p2 = await mk(fake);
    const w2 = await c.api.post(`/api/projects/${p2.id}/vault/file`, { path: "note.md", content: "# looks bare\n" });
    dbg("bare", w2.json);
    c.eq("(1) a vault made to look like a bare repository inside a real repository: the write lands, nothing is committed and no nested repository is created", [w2.json?.ok, w2.json?.committed, fs.existsSync(path.join(fake, "note.md")), fs.existsSync(path.join(fake, ".git")), outerHeads()], [true, false, true, false, 1]);

    const alone = path.join(tempDir("ljv-"), "vault");
    c._cleanup.push(path.dirname(alone));
    const p3 = await mk(alone);
    const w3 = await c.api.post(`/api/projects/${p3.id}/vault/file`, { path: "note.md", content: "# standalone\n" });
    dbg("alone", w3.json);
    c.eq("(2) control: a vault in no repository is initialised and its note committed", [w3.json?.ok, w3.json?.committed, fs.existsSync(path.join(alone, ".git")), tracked(alone).includes("note.md")], [true, true, true, true]);
  }),
];
