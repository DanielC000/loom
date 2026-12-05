// B1 DB round 1: the project memory store opened in place after older releases (TS tests project-memory-migration, project-memory-version-guard). Pre-migration shape = the daemon's own
// schema minus the migrated columns, or minus the whole store (table, search index and its sync triggers), written by the judge into its own DB (lib/legacy-db.mjs).
import { waitFor } from "../lib/client.mjs";
import { dropColumns, downgradeAndBoot, openRead, rebootManager } from "../lib/legacy-db.mjs";
import { own as S } from "../lib/runner.mjs";

async function notes(c, p) {
  const sess = await c.session((await c.agent(p.id)).id);
  const m = c.mcp(sess);
  await m.init();
  return { sess, call: async (tool, args) => (await m.call(tool, args)).data };
}
const ftsHits = (home, word) => {
  const db = openRead(home);
  try { return db.prepare("SELECT count(*) AS n FROM project_memory_fts WHERE project_memory_fts MATCH ?").get(word).n; } finally { db.close(); }
};

export default [
  S("db-legacy-project-memory-store-created-at-boot", "a DB with no project memory table, search index or sync triggers gets them at boot: writes, keyed updates and forgets work and the search index follows each of them", ["memory_write", "memory_read", "memory_forget"], async (c) => {
    const p = await c.project();
    await downgradeAndBoot(c, (db) => {
      for (const t of db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'project_memory'").all()) db.exec(`DROP TRIGGER "${t.name}"`);
      db.exec("DROP TABLE project_memory_fts; DROP TABLE project_memory");
    });
    const home = c.daemon.loomHome;
    const db0 = openRead(home);
    const triggers = (() => { try { return db0.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'project_memory'").all().length; } finally { db0.close(); } })();
    c.eq("the three sync triggers exist again", triggers, 3);
    const { call } = await notes(c, p);
    const w1 = await call("memory_write", { key: "legacy-note", title: "after", text: "zephyrword in the first body" });
    c.check("a write against the recreated store succeeds", typeof w1.id === "string", JSON.stringify(w1).slice(0, 200));
    c.eq("the search index holds it", ftsHits(home, "zephyrword"), 1);
    const w2 = await call("memory_write", { key: "legacy-note", text: "quasarword replaced the body", baseVersion: 1 });
    c.eq("a keyed update keeps the same row and replaces the text", [w2.id, w2.text, w2.version], [w1.id, "quasarword replaced the body", 2]);
    c.eq("and the index follows the update: the old word no longer matches, the new one does", [ftsHits(home, "zephyrword"), ftsHits(home, "quasarword")], [0, 1]);
    const gone = await call("memory_forget", { key: "legacy-note" });
    c.check("forgetting the note works", gone.error === undefined, JSON.stringify(gone));
    c.eq("and the index no longer matches it", ftsHits(home, "quasarword"), 0);
  }),

  S("db-legacy-project-memory-columns-migrate-in-place", "a project memory table without version, request_ids, trigger_glob and expires_at opens in place: old notes read version 1 and no links, predicate or expiry, keep their text, pin and tags, gate edits by version, take the new fields, and an expired migrated note stops riding kickoffs but stays readable", ["memory_write", "memory_read", "GET /api/projects/:id/memory", "worker_spawn"], async (c) => {
    const mgr = await c.manager();
    const sess = await c.session((await c.agent(mgr.p.id)).id);
    const m0 = c.mcp(sess); await m0.init();
    const w = async (args) => (await m0.call("memory_write", args)).data;
    await w({ key: "plain-note", title: "Plain", text: "this note predates the version column", tags: ["old"] });
    await w({ key: "pinned-note", title: "Pinned", text: "this pinned note predates the trigger and expiry columns", pinned: true });
    await rebootManager(c, mgr, (db) => {
      db.prepare("UPDATE project_memory SET version = 9, trigger_glob = 'src/**', expires_at = '2020-01-01T00:00:00.000Z', request_ids = '[\"r1\"]' WHERE key = 'pinned-note'").run();
      dropColumns(db, "project_memory", ["version", "request_ids", "trigger_glob", "expires_at"]);
    });
    const cur = await notes(c, mgr.p);
    const read = (key) => cur.call("memory_read", { key });
    const plain = await read("plain-note");
    c.eq("an old note reads version 1 and no links, predicate or expiry, and keeps its text and tags", [plain.version, plain.requestIds, plain.triggerGlob, plain.expiresAt, plain.text, plain.tags, plain.pinned], [1, null, null, null, "this note predates the version column", ["old"], false]);
    const pinned = await read("pinned-note");
    c.eq("a note whose values sat in the dropped columns reads the defaults, not the stored values", [pinned.version, pinned.requestIds, pinned.triggerGlob, pinned.expiresAt, pinned.pinned], [1, null, null, null, true]);
    const listed = (await c.api.get(`/api/projects/${mgr.p.id}/memory`)).json.find((n) => n.key === "plain-note");
    c.eq("the REST list shows the same defaults", [listed.version, listed.requestIds, listed.triggerGlob, listed.expiresAt], [1, null, null, null]);

    const stale = await cur.call("memory_write", { key: "plain-note", text: "stale clobber", baseVersion: 7 });
    c.check("a base that is not the migrated version is refused", typeof stale.error === "string" && /version/i.test(stale.error), JSON.stringify(stale).slice(0, 300));
    c.eq("the refusal carries the migrated note's own text and version as `current`", [stale.current?.text, stale.current?.version], ["this note predates the version column", 1]);
    c.eq("and the stored note is unchanged", [(await read("plain-note")).text, (await read("plain-note")).version], ["this note predates the version column", 1]);
    const ok = await cur.call("memory_write", { key: "plain-note", text: "the real next edit", baseVersion: 1 });
    c.eq("the migrated version 1 is accepted and the version becomes 2", [ok.version, ok.text], [2, "the real next edit"]);
    const linked = await cur.call("memory_write", { key: "plain-note", text: "the real next edit", baseVersion: 2, requestIds: ["req-after-migration"], triggerGlob: "packages/daemon/src/memory/**" });
    c.eq("links and a predicate set on a migrated note persist", [(await read("plain-note")).requestIds, (await read("plain-note")).triggerGlob, linked.version], [["req-after-migration"], "packages/daemon/src/memory/**", 3]);
    const fresh = await cur.call("memory_write", { key: "fresh-note", text: "a brand-new note" });
    c.eq("a new note after the migration defaults the new fields", [fresh.version, fresh.requestIds, fresh.triggerGlob, fresh.expiresAt], [1, null, null, null]);

    const spawned = async (title) => { const wk = await c.worker(mgr, { title, kickoffPrompt: "KICKOFF-MARK" }); await waitFor(() => c.promptsOf(wk.id).some((x) => x.includes("KICKOFF-MARK")), { what: "worker kickoff", timeoutMs: 40000 }); return c.promptsOf(wk.id).join("\n"); };
    const k1 = await spawned("feat(judge): kickoff before expiry");
    c.check("a migrated pinned note with no predicate and no expiry rides an unrelated kickoff", k1.includes("this pinned note predates the trigger and expiry columns"), k1.slice(0, 200));
    const past = "2020-01-01T00:00:00.000Z";
    const exp = await cur.call("memory_write", { key: "pinned-note", text: "this pinned note predates the trigger and expiry columns", baseVersion: 1, expiresAt: past });
    c.eq("an expiry set on the migrated note persists", [exp.expiresAt, (await read("pinned-note")).expiresAt], [past, past]);
    const k2 = await spawned("feat(judge): kickoff after expiry");
    c.check("once expired it no longer rides a kickoff", !k2.includes("this pinned note predates the trigger and expiry columns"), k2.slice(0, 200));
    const still = await read("pinned-note");
    c.eq("but it is still readable and marked expired", [still.text, still.expired], ["this pinned note predates the trigger and expiry columns", true]);
  }),

  S("db-project-memory-version-gate-ignores-an-updated-at-collision", "a stale writer is refused on the version alone even when the stored updated_at is rewritten to equal the time of the version it read, the newer text survives the attempt, and the holder of the current version still lands", ["memory_write", "memory_read"], async (c) => {
    const p = await c.project();
    const first = await notes(c, p);
    const w1 = await first.call("memory_write", { key: "race-note", text: "writer one" });
    const w2 = await first.call("memory_write", { key: "race-note", text: "writer two", baseVersion: 1 });
    c.eq("(setup) two writes make version 2 with a later stamp", [w1.version, w2.version, w2.updatedAt > w1.updatedAt], [1, 2, true]);
    await downgradeAndBoot(c, (db) => { db.prepare("UPDATE project_memory SET updated_at = ? WHERE key = 'race-note'").run(w1.updatedAt); });
    const cur = await notes(c, p);
    const collided = await cur.call("memory_read", { key: "race-note" });
    c.eq("the stored stamp now equals the version-1 stamp while the version and text are version 2's", [collided.updatedAt, collided.version, collided.text], [w1.updatedAt, 2, "writer two"]);
    const stale = await cur.call("memory_write", { key: "race-note", text: "stale clobber", baseVersion: 1 });
    c.check("the stale writer is refused although its stamp matches", typeof stale.error === "string" && /version/i.test(stale.error), JSON.stringify(stale).slice(0, 300));
    c.eq("the refusal shows writer two's text and nothing was stored from the stale attempt", [stale.current?.text, (await cur.call("memory_read", { key: "race-note" })).text], ["writer two", "writer two"]);
    const good = await cur.call("memory_write", { key: "race-note", text: "writer three", baseVersion: 2 });
    c.eq("the holder of version 2 lands and the version advances to 3", [good.version, good.text], [3, "writer three"]);
  }),
];
