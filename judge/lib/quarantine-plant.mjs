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
export const clearProject = async (c, projectId) => (await c.api.post("/internal/merge-quarantine/clear", { projectId })).json;
export const clearId =(c, id) => c.api.post("/internal/merge-quarantine/clear-by-path", { id });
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

export const read = (c, name) => { try { return fs.readFileSync(path.join(qdir(c), name), "utf8"); } catch { return null; } };
/** The [placeholder, registered] pair of every list item of the path `w`: an empty array when it is not listed. */
export const cleared = (l, w) => l.items.filter((i) => i.repoPath === w).map((i) => [i.placeholder, i.registered]);
export const sharedLatchKeptReason = (...others) => `this identity's own quarantine record is lifted, but it shares a corrupt/unreadable latch file that is still needed by ${others.length} other pending claimant(s) (${others.join(", ")}) — the file stays on disk, so this identity MAY RE-DIVERT from that shared latch on the next restart, along with those claimants, until the shared latch is cleared by its own 24-hex id (POST /internal/merge-quarantine/clear-by-path with {id}), which lifts this identity and the named claimants together (see stillBlockedCoOccupants).`;

/** The reason of a clear that lifts its own identity and keeps an unmatched corrupt latch file for the other claimants `refs`. */
export const keptOnlyReason = (refs) => `this identity's own quarantine is lifted and will NOT itself re-divert, but a latch file it referenced is still needed by ${refs.length} other claimant(s) that still structurally depend on it (${refs.join(", ")}) — it stays on disk, and every one of THOSE claimants still depending on it WILL RE-DIVERT on the next restart until EVERY one of them has been cleared too (note: a named claimant here can be OVER-reported due to a known, separately-tracked stale-sourceFile gap — it may already be resolved). If they share this exact degraded key, you can lift all of them durably right now by clearing the shared latch by its own 24-hex id instead (POST /internal/merge-quarantine/clear-by-path with {id}); otherwise, clear each one by its own repoPath or id (see stillBlockedCoOccupants).`;

/** The reason of a clear that lifts its own identity and keeps a corrupt latch file matching no registered repository (a pass-2 orphan) for the other claimants `refs`: the cleared identity MAY re-divert (primary cb1d8ed7c, card c56b4f39). */
export const pass2OrphanKeptReason = (refs) => `this identity's own quarantine record is lifted, but a corrupt/unreadable latch file matching no registered repo is still on disk and is still referenced by ${refs.length} other claimant(s) (${refs.join(", ")}) — the file stays on disk, and on the next restart boot fails EVERY registered repo closed on it, so this identity MAY RE-DIVERT too, along with those claimants. Clear each named claimant by its own repoPath or route id (see stillBlockedCoOccupants); once none of them references it any more, that clear deletes the orphan file and a restart arms nothing from it.`;

const TORN_TAIL = "fail-closed rather than risk discarding a real quarantine, but not armed under any walked-up key";
/** The torn latch file shapes a missing folder can be listed for: [kind, file name from the hash, whole boot reason from the file name and the folder]. */
export const TORN_SHAPES = [
  ["json", (hash) => `${hash}.json`, (file, w) => `boot found a CORRUPT/unparsable quarantine latch (${file}) matching this repo's hash, while ${w} did not currently resolve — ${TORN_TAIL}`],
  ["tmp", (hash) => `${hash}.json.tmp-4242-ab12`, (file, w) => `boot found a CORRUPT/unparsable torn-write quarantine latch (${file}) matching this repo's hash, while ${w} did not currently resolve — ${TORN_TAIL}`],
  ["safety-tmp", (hash) => `${hash}.json.tmp-safety-4242-ab12cd34`, (file, w) => `boot found a CORRUPT/unreadable SAFETY-TMP residue (${file}) matching this repo's hash, while ${w} did not currently resolve — ${TORN_TAIL}`],
];
/** [listed reason, wanted reason] of each of the two folders of `t`. */
export const reasonPairs = (l, t, reasonOf) => t.ws.map((w) => [l.items.find((i) => i.repoPath === w)?.reason, reasonOf(t.file, w)]);

/** Y is a repository (not registered), Y/a, Y/b (and Y/c) are `count` registered folders removed while the daemon is down, Z is an unrelated registered repository; the torn latch files named by `filesOf(hash of Y's key)` are planted. `t.file` is the first of `t.files`. */
export async function setupMissingFolders(c, count, order, filesOf = (hash) => [`${hash}.json`]) {
  const y = c.makeRepo();
  const ws = ["a", "b", "c"].slice(0, count).map((n) => path.join(y, n));
  const t = { y, z: c.makeRepo(), ws };
  ws.forEach((w, i) => { t[`w${i + 1}`] = w; });
  for (const w of ws) { fs.mkdirSync(w, { recursive: true }); fs.writeFileSync(path.join(w, "note.txt"), "w\n"); }
  const hash = hashOf(keyOf(y));
  const files = filesOf(hash);
  const projects = {};
  for (const name of order) projects[name] = await c.project(undefined, { repoPath: t[name] });
  await plantAndBoot(c, Object.fromEntries(files.map((f) => [f, "{"])), { between: () => { for (const w of ws) fs.rmSync(w, { recursive: true, force: true }); } });
  return { ...t, projects, hash, file: files[0], files };
}

/** Two missing folders and one torn latch file named by `fileOf(hash of Y's key)`. */
export const setupTwoMissingFolders = (c, order, fileOf = (hash) => `${hash}.json`) => setupMissingFolders(c, 2, order, (hash) => [fileOf(hash)]);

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
