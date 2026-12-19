// Seams for the mainline-watch scenarios: the watermark and boot-alert rows of the daemon's own DB, the alert events, and a boot whose mainline pass is observable.
import fs from "node:fs";
import path from "node:path";
import { waitFor } from "./client.mjs";
import { rawInputOf } from "./engine-events.mjs";
import { git } from "./fsgit.mjs";
import { downgradeAndBoot, openRead, rebootManager } from "./legacy-db.mjs";

export const wKey = (projectId, repoKey = "primary") => `mainline-watermark:${projectId}:${repoKey}`;
export const aKey = (projectId, repoKey = "primary") => `mainline-boot-alerted:${projectId}:${repoKey}`;

export const metaOf = (c, key) => { const db = openRead(c.daemon.loomHome); try { return db.prepare("SELECT value FROM app_meta WHERE key = ?").get(key)?.value ?? null; } finally { db.close(); } };
export const watermark = (c, projectId, repoKey) => { const v = metaOf(c, wKey(projectId, repoKey)); return v === null ? null : JSON.parse(v); };

/** PLANTED: writes a watermark row into a stopped daemon's DB. */
export const plantW = (db, projectId, branch, sha, repoKey = "primary") => db.prepare("INSERT OR REPLACE INTO app_meta (key, value, updated_at) VALUES (?, ?, ?)").run(wKey(projectId, repoKey), JSON.stringify({ branch, sha }), new Date().toISOString());
export const plantMeta = (db, key, value) => db.prepare("INSERT OR REPLACE INTO app_meta (key, value, updated_at) VALUES (?, ?, ?)").run(key, typeof value === "string" ? value : JSON.stringify(value), new Date().toISOString());
export const dropMeta = (db, key) => db.prepare("DELETE FROM app_meta WHERE key = ?").run(key);

/** The text of the notice a boot-filed first-sight defer marker delivers (reference git/mainline-watch.ts:136 mainlineMovedNudgeText, evidence first-sight-resolve-deferred, boot source). Scenarios search the manager's stdin for it as a substring (extra text after it still matches), so they also assert the absence of the generic framing. */
export const deferNoticeOf = (branch) => `[loom:mainline-moved] repo "primary" could not resolve its default mainline branch (refs/remotes/origin/HEAD) several times in a row while first-sight-seeding its mainline watermark on branch "${branch}" (evidence: first-sight-resolve-deferred). ` +
  "The watermark stays unseeded until this resolves; this is a notice about a stuck git read, never a mainline move and never grounds to suspect tampering. " +
  "ACTION for you (the manager): check this repo's git health (a corrupt .git, a missing or misconfigured origin remote, or exhausted disk/process resources on the host); run `git remote set-head origin -a` in the canonical repo if a stale/misconfigured origin/HEAD is the cause. Once resolution succeeds, the next landing or boot check seeds the watermark normally.";

export const alertsOf = async (c, projectId) => (await c.api.get("/api/orchestration/events?kinds=mainline_moved_outside_loom")).json.filter((e) => e.detail?.projectId === projectId);

/** A path as the judge compares it: resolved, no trailing separator, no symlinks, and lower-cased where the file system ignores case. */
export const normPath = (p) => { const r = fs.realpathSync.native(path.resolve(String(p))).replace(/[\/]+$/, ""); return process.platform === "win32" ? r.toLowerCase() : r; };

export const head = (repo) => git(repo, "rev-parse", "HEAD");
export const branchOf = (repo) => git(repo, "symbolic-ref", "--short", "HEAD");

/** A commit on `repo`'s checked-out branch, as a person would make it. */
export function humanCommit(repo, subject) {
  git(repo, "-c", "core.autocrlf=false", "commit", "-q", "--allow-empty", "-m", subject);
  return head(repo);
}

/** Moves the checked-out branch onto a fresh commit made on a side branch with a bare update-ref (no reflog message), the shape of a write outside Loom. */
export function rawMove(repo, side, file) {
  const main = branchOf(repo);
  git(repo, "checkout", "-q", "-b", side);
  git(repo, "commit", "-q", "--allow-empty", "-m", `feat(judge): raw ${file}`);
  const tip = head(repo);
  git(repo, "checkout", "-q", main);
  git(repo, "update-ref", `refs/heads/${main}`, tip);
  git(repo, "reset", "-q", "--hard");
  return tip;
}

export const TAIL = "zz-tail";

/** Registers a repo key after the project's others: the boot pass visits a project's primary repo and then its registry in array order, so this key is read last. */
export async function addTail(c, projectId) {
  const row = (await c.api.get("/api/projects")).json.find((x) => x.id === projectId);
  const tail = { key: TAIL, path: c.makeRepo() };
  c.status("(setup) the trailing registry key is added", await c.api.patch(`/api/projects/${projectId}`, { repos: [...row.repos.map(({ key, path }) => ({ key, path })), tail] }), 200);
  return tail;
}

/** The given repo keys ordered by when their watermark rows were inserted (rowid); only meaningful for rows that did not exist before the boot that stored them. */
export function storedOrder(c, projectId, keys) {
  const db = openRead(c.daemon.loomHome);
  try { return keys.map((k) => ({ k, id: db.prepare("SELECT rowid AS id FROM app_meta WHERE key = ?").get(wKey(projectId, k))?.id ?? null })).sort((a, b) => (a.id ?? Infinity) - (b.id ?? Infinity)).map((x) => x.k); } finally { db.close(); }
}

const passReached = (c, projectId) => waitFor(() => metaOf(c, wKey(projectId, TAIL)) !== null, { what: "the boot's mainline pass reaching the project's trailing repo key", timeoutMs: 40000 });

const holds = async (until) => {
  try { await waitFor(until, { what: "the state the boot's pass should have left", timeoutMs: 1500 }); return true; } catch { return false; }
};

/** The rows a mainline check writes (every watermark but the trailing key's, and the boot-alert markers) as exact bytes, for the projects in `ids`. */
const footprintOf = (db, ids) => JSON.stringify(ids.flatMap((id) => db.prepare("SELECT key, value FROM app_meta WHERE (key LIKE ? OR key LIKE ?) AND key != ? ORDER BY key").all(`mainline-watermark:${id}:%`, `mainline-boot-alerted:${id}:%`, wKey(id, TAIL))));
const eventsOf = async (c, ids) => { let n = 0; for (const id of ids) n += (await alertsOf(c, id)).length; return n; };

/**
 * Runs `boot(attempt, seal)` and waits until the boot's mainline pass has read the trailing key (`addTail`) of every project in `ids`; `seal(db)` is called on the stopped daemon's DB once the boot's edits are done.
 * That wait only proves the pass got that far: a check that fails open (a head or facts read that errors or runs past its deadline) leaves its key's watermark and marker untouched, files nothing and the pass goes on to the trailing key all the same.
 * With `until` (a function that is true once the pass has left the state the scenario goes on to assert) a boot that did not get there is repeated, at most `attempts` times, ONLY IF it left the footprint byte-identical to what it started from. The footprint is exactly: the `mainline-watermark:` rows of the project (the trailing key's excepted), its `mainline-boot-alerted:` markers and the count of its `mainline_moved_outside_loom` alerts. It does NOT cover the `mainline-divert-episode:`, `mainline-defer-streak:` and `mainline-branch-trust:` keys or any other event kind. Any other change of the footprint is returned at once for the scenario to assert on, so a wrong watermark or a wrong alert the product files on the first boot fails on that boot.
 * A future `until` scenario that asserts any other mainline key or event must widen the footprint, or a wrong first-boot write there could be retried away. Known possible FALSE RED (never a false green): a skipped boot whose manager resume delivers an older undelivered marker (which sets nudgedAt) changes the footprint and is not retried.
 * Limit, stated in the rows: a real product skip leaves that same footprint, so an intermittent skip of a check is retried and is not seen.
 */
async function runPass(boot, c, ids, { until = null, attempts = 3 } = {}) {
  for (let attempt = 0; ; attempt++) {
    let before = null;
    const eventsBefore = await eventsOf(c, ids);
    await boot(attempt, (db) => { before = footprintOf(db, ids); });
    for (const id of ids) {
      const reached = await passReached(c, id).then(() => true, () => false);
      c.eq("(setup) the boot's mainline pass reached the project's trailing repo key (the trailing key's own read, if cut off, leaves it unwritten)", reached, true);
      if (!reached) throw new Error(`the boot's mainline pass never reached the trailing repo key of project ${id}`);
    }
    if (!until || attempt + 1 >= attempts || await holds(until)) return attempt + 1;
    const db = openRead(c.daemon.loomHome);
    let after;
    try { after = footprintOf(db, ids); } finally { db.close(); }
    if (after !== before || await eventsOf(c, ids) !== eventsBefore) return attempt + 1;
  }
}

/**
 * Stops the daemon, lets `edit(db, attempt)` (and any git work in it) run, then boots it and waits until the boot's mainline pass has read the trailing key (`addTail`) of the project, or of every project of an array:
 * its watermark is dropped before the boot and re-stored only after the pass has read every key of the project before it, in the order the code fixes within one project.
 * `until` repeats a boot that left no trace (see runPass), so `edit` must then be safe to run again. Returns how many boots it took.
 */
export function bootPass(c, projectId, edit, opts) {
  const ids = [].concat(projectId);
  return runPass((attempt, seal) => downgradeAndBoot(c, (db) => { edit?.(db, attempt); for (const id of ids) dropMeta(db, wKey(id, TAIL)); seal(db); }), c, ids, opts);
}

/** `bootPass` for a scenario with a live manager: the manager's resumed engine is awaited and handed a fresh orchestration client, as `rebootManager` does. */
export function rebootPass(c, mgr, projectId, edit, opts) {
  return runPass((attempt, seal) => rebootManager(c, mgr, (db) => { edit?.(db, attempt); dropMeta(db, wKey(projectId, TAIL)); seal(db); }), c, [projectId], opts);
}

/** A project with a trailing registry key that anchors every boot read, with the first boot's silent first-sight watermarks already stored in the order the pass visits the keys. */
export async function oneProject(c, name) {
  const repo = c.makeRepo();
  const p = await c.project(name, { repoPath: repo });
  const tail = await addTail(c, p.id);
  c.eq("(setup) no watermark exists before the first boot's pass", [watermark(c, p.id), watermark(c, p.id, TAIL)], [null, null]);
  await bootPass(c, p.id);
  c.eq("(setup) the pass read the project's primary repo before its registry key, the order every later boot read is anchored on", storedOrder(c, p.id, ["primary", TAIL]), ["primary", TAIL]);
  const w0 = watermark(c, p.id);
  c.eq("(setup) the boot's first sight stored the watermark at the repo tip and filed nothing", [w0?.sha, await alertsOf(c, p.id)], [head(repo), []]);
  return { repo, p, w0: w0.sha, tail };
}

export const NUDGE_TAG = "[loom:mainline-moved]";

/**
 * The mainline nudges the manager's CURRENT engine boot has had written to its stdin (a boot of its own starts its count again).
 * `afterWarnings(marker)` sends a human turn and waits for its bytes to reach the engine: a human turn is another sender and kind, so it drains after a queued warning and never coalesces with it, and its arrival means every warning enqueued before it has been written.
 */
export function nudgeProbe(c, mgr) {
  const raw = () => rawInputOf(c.eventsOfBoot(c.bootOf(mgr.sess.id)));
  return {
    texts: () => raw().split(NUDGE_TAG).slice(1),
    count: () => raw().split(NUDGE_TAG).length - 1,
    async afterWarnings(marker) {
      c.status(`(setup) marker ${marker} is sent as a human turn`, await c.api.post(`/api/sessions/${mgr.sess.id}/input`, { text: marker }), 200);
      await waitFor(() => raw().includes(marker), { what: `marker ${marker} reaching the manager's stdin`, timeoutMs: 40000 });
    },
  };
}
