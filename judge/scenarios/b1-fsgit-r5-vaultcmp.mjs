// fs-git B1 round 5: the vault commit's "is this folder the repository root" comparison reads canonical paths, so a vault spelled another way still commits.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { tempDir } from "../lib/daemon.mjs";
import { S } from "../lib/runner.mjs";

const dbg = (label, v) => { if (process.env.JUDGE_DEBUG) console.log(label, JSON.stringify(v).slice(0, 1500)); };
const gitIn = (dir, ...a) => execFileSync("git", ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", "-c", "commit.gpgsign=false", ...a], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const tracked = (dir) => gitIn(dir, "ls-files").split("\n").filter(Boolean);

export default [
  S("vault-write-commits-when-the-vault-folder-is-spelled-another-way-and-still-backs-off-for-a-real-subfolder", "a vault write commits its note when the vault folder, itself the root of its repository, is spelled with the extended-length prefix, in a different letter case, or through a junction, and writes without committing when the vault is a plain subfolder of a bigger repository", ["POST /api/projects", "POST /api/projects/:id/vault/file"], async (c) => {
    if (process.platform !== "win32") { c.skip("vault spellings", "extended-length prefixes, junctions and case-insensitive paths exist only on Windows"); return; }
    const base = fs.realpathSync(tempDir("ljc-"));
    c._cleanup.push(base);
    const vault = path.join(base, "VaultRoot");
    fs.mkdirSync(vault);
    gitIn(vault, "init", "-q");
    gitIn(vault, "commit", "--allow-empty", "-q", "-m", "chore(judge): init");
    const junction = path.join(base, "vault-junction");
    fs.symlinkSync(vault, junction, "junction");
    const spellings = [["ordinary", vault], ["extended-length", `\\\\?\\${vault}`], ["lower-case", vault.toLowerCase()], ["junction", junction]];
    for (const [label, spelled] of spellings) {
      const p = await c.project(c.uniq("spell"), { repoPath: c.makeRepo(), vaultPath: spelled });
      const w = await c.api.post(`/api/projects/${p.id}/vault/file`, { path: `note-${label}.md`, content: `# ${label}\n` });
      dbg(label, w.json);
      c.eq(`(${label}) the note is written and committed, with no refusal reason`, [w.json?.ok, w.json?.committed, w.json?.committedBlockedReason, tracked(vault).includes(`note-${label}.md`)], [true, true, undefined, true]);
    }

    const outer = path.join(base, "Outer");
    fs.mkdirSync(path.join(outer, "notes"), { recursive: true });
    gitIn(outer, "init", "-q");
    gitIn(outer, "commit", "--allow-empty", "-q", "-m", "chore(judge): init");
    const heads = Number(gitIn(outer, "rev-list", "--count", "HEAD"));
    const sub = await c.project(c.uniq("subfolder"), { repoPath: c.makeRepo(), vaultPath: path.join(outer, "notes") });
    const ws = await c.api.post(`/api/projects/${sub.id}/vault/file`, { path: "note.md", content: "# in a bigger repository\n" });
    dbg("subfolder", ws.json);
    c.eq("(subfolder) a plain subfolder of a bigger repository: the note is written, nothing is committed", [ws.json?.ok, ws.json?.committed, fs.existsSync(path.join(outer, "notes", "note.md")), Number(gitIn(outer, "rev-list", "--count", "HEAD")), tracked(outer).includes("notes/note.md")], [true, false, true, heads, false]);
  }),
];
