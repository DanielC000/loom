// Shared helpers of the fs-git merge-quarantine boot scenarios: latch files the judge PLANTS in the daemon's own home while it is stopped, read back after the daemon boots over them.
// Planted state, not a product route: the files are what an older daemon left behind. The daemon's answer is read over GET /internal/merge-quarantine/list and the latch directory.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { git } from "./fsgit.mjs";

export const dbg = (label, v) => { if (process.env.JUDGE_DEBUG) console.log(label, JSON.stringify(v).slice(0, 2500)); };
export const qdir = (c) => path.join(c.daemon.loomHome, "merge-quarantines");
export const hashOf = (key) => createHash("sha256").update(key).digest("hex").slice(0, 24);
export const keyOf = (dir) => { const r = fs.realpathSync.native(dir); return process.platform === "win32" ? r.toLowerCase() : r; };
export const list = async (c) => (await c.api.get("/internal/merge-quarantine/list", { headers: { authorization: `Bearer ${c.daemon.token}` } })).json;
/** The names of a directory in the order the file system hands them out; fs.readdirSync sorts them, so it cannot show what a daemon reading the directory directly sees. */
export const rawDirOrder = (dir) => { const d = fs.opendirSync(dir); try { const names = []; for (let e = d.readSync(); e; e = d.readSync()) names.push(e.name); return names; } finally { d.closeSync(); } };
export const latchFiles = (c) => (fs.existsSync(qdir(c)) ? fs.readdirSync(qdir(c)).sort() : []);
export const readLatch = (c, name) => { try { return JSON.parse(fs.readFileSync(path.join(qdir(c), name), "utf8")); } catch { return undefined; } };
export const itemSummary = (i) => ({ repoPath: i.repoPath, branch: i.branch, reason: i.reason, registered: i.registered, placeholder: i.placeholder });

export const clearPath = async (c, repoPath) => (await c.api.post("/internal/merge-quarantine/clear-by-path", { repoPath })).json;
export const clearId = (c, id) => c.api.post("/internal/merge-quarantine/clear-by-path", { id });
export const itemOf = (l, repoPath) => l.items.find((i) => i.repoPath === repoPath);

/** The answer to a clear of a path nothing is stored under. */
export const freeText = (repo) => `no active or pending quarantine is stored under the exact repoPath '${repo}' — see GET /internal/merge-quarantine/list (every /internal route needs the header \`Authorization: Bearer <contents of <LOOM_HOME>/gateway-loopback.key>\`) for the exact recorded repoPath/id to clear by`;

/** The answer to a clear of a path another repository's latch holds; the id form is offered only for a latch whose origin is known. */
export const blockedText = (owner, id, idRoute = true) => `repoPath is quarantined by ANOTHER repo's own, separate quarantine (repoPath '${owner}', latch id '${id}') that this clear never addressed — use POST /internal/merge-quarantine/clear-by-path with {"repoPath":${JSON.stringify(owner)}}${idRoute ? ` or {"id":"${id}"}` : ""} to clear it directly.`;

/** The refusal of a bare-id clear of a latch of unknown provenance, built from the repository path and the recorded key paths it names. */
export const unknownProvenanceRefusal = (id, repo, keyPaths) => {
  const confirm = keyPaths.length > 0
    ? `confirm no git/hook process is still running under ${JSON.stringify([repo])} AND under ${keyPaths.map((p) => `'${p}'`).join(", ")} (the repo(s) this entry's own recorded key(s) name) before clearing`
    : `this entry's own recorded key(s) are not themselves paths (or are not recorded at all), so there is no further repo to name here beyond the listed path(s); confirm no git/hook process is still running under ${JSON.stringify([repo])} before clearing`;
  return `latch id '${id}' is ambiguous: it is currently armed by '${repo}', but this union's own provenance is incomplete — it may fold together more than one repo's raise from before provenance tracking existed, and this daemon cannot rule that out — a bare id cannot tell which identity you mean to clear, and a refusal naming this id reads IDENTICALLY whichever one you're actually trying to resolve. Nothing was cleared. clear by repoPath instead: POST /internal/merge-quarantine/clear-by-path with one of ${JSON.stringify([repo])} — this lifts the WHOLE entry there, including every contributor's own folded-in token and the listed path's own outstanding unconfirmed-kill quarantine, so first confirm no process is still running under ANY of the listed paths before clearing. This entry may also fold together raises from more than one repo from before provenance tracking existed, and clearing lifts all of them — ${confirm}.`;
};

/** Stops the daemon keeping its home, writes the given latch files (objects as JSON, strings verbatim), runs `between` while it is down, and boots it again over them. */
export async function plantAndBoot(c, files, { between } = {}) {
  await c.daemon.stop({ keep: true });
  fs.mkdirSync(qdir(c), { recursive: true });
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(qdir(c), name), typeof content === "string" ? content : JSON.stringify(content, null, 2) + "\n");
  between?.();
  await c.daemon.start();
}

/** A committed git repository at `dir`, which is created if it does not exist. */
export function newRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q");
  fs.writeFileSync(path.join(dir, "f.txt"), "f\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "chore(judge): init");
}

/** A repo with a folder `sub` that has no .git of its own, and a project bound to that folder. */
export async function subdirProject(c, sub = "teamA") {
  const repo = c.makeRepo();
  const dir = path.join(repo, sub);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "note.txt"), `${sub}\n`);
  const p = await c.project(undefined, { repoPath: dir });
  return { repo, dir, p };
}
