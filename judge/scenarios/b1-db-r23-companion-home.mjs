// B1 DB round 23, the one-shot migration of the old daemon-global companion home onto the one companion it can belong to (TS test companion-home-migration, card e849a487).
// The TS test seeds the pre-migration shape on a raw connection (its L38-L52: the legacy app_meta key `companion_home` holding a raw string, beside companion_config rows) and reopens the Db. Here the daemon is stopped, the judge plants that key with its own writable handle (PLANTED: the daemon only ever writes the per-session key), and the daemon is booted over it.
// Provisioning goes through POST /api/companion/provision and the per-session home is read through GET /api/companion/home; the legacy key's absence is read from the daemon's own DB file (no route returns app_meta). The companion_config rows are the product's own, never planted.
import { downgradeAndBoot } from "../lib/legacy-db.mjs";
import { metaOf, plantMeta } from "../lib/mainline.mjs";
import { own } from "../lib/runner.mjs";

const LEGACY = "companion_home";
const provision = async (c) => {
  const r = await c.api.post("/api/companion/provision", { name: c.uniq("home") });
  if (r.status !== 201) throw new Error(`provision ${r.status}: ${r.text}`);
  return r.json.sessionId;
};
const homeOf = async (c, sid) => { const r = await c.api.get(`/api/companion/home?sessionId=${sid}`); return [r.status, r.json]; };

/** Stops the daemon, plants the legacy key (raw string) over the stored DB, reads back that the plant took (and how many companion rows the DB holds), then boots over it. */
async function plantAndBoot(c, raw, rows, what) {
  await downgradeAndBoot(c, (db) => {
    plantMeta(db, LEGACY, raw);
    c.eq(`setup (PLANTED): ${what}: the legacy key holds the planted value and the DB holds ${rows} companion row(s)`, [db.prepare("SELECT value FROM app_meta WHERE key = ?").get(LEGACY)?.value, db.prepare("SELECT COUNT(*) AS n FROM companion_config").get().n], [raw, rows]);
  });
}

export default [
  own("db-the-legacy-global-companion-home-is-backfilled-onto-the-only-companion-and-dropped-when-there-are-none-two-or-an-unreadable-blob-and-the-migration-runs-once", "a legacy global home key planted beside no companion, one companion, a corrupt or wrong-shape blob and two companions: the daemon boots every time, the key is removed every time, the home reads back only for the single companion with a valid blob, and a further boot changes nothing", ["POST /api/companion/provision", "GET /api/companion/home", "DELETE /api/companion/home"], async (c) => {
    const legacy = { channel: "telegram", chatId: "legacy-home" };
    const left = () => metaOf(c, LEGACY);

    await plantAndBoot(c, JSON.stringify({ channel: "telegram", chatId: "orphan-home" }), 0, "(b) no companion");
    c.eq("(b) with no companion_config rows the legacy key is gone after the boot (nothing to attribute it to)", left(), null);

    const solo = await provision(c);
    c.eq("(b) a companion provisioned after that boot has no stored home: the dropped value went nowhere", await homeOf(c, solo), [200, null]);
    await plantAndBoot(c, "not-json-at-all{{{", 1, "(d) corrupt blob");
    c.eq("(d) a corrupt legacy blob does not stop the boot, is not backfilled and its key is cleaned up", [(await c.api.get("/api/sessions")).status, await homeOf(c, solo), left()], [200, [200, null], null]);
    await plantAndBoot(c, JSON.stringify({ notChannel: "x" }), 1, "(d) wrong-shape blob");
    c.eq("(d) a wrong-shape blob (valid JSON, no channel or chatId) is not backfilled and its key is cleaned up", [await homeOf(c, solo), left()], [[200, null], null]);
    c.eq("(d, added, not a TS row) no value is stored under the companion's own home key (the home read hides a malformed one)", metaOf(c, `companion_home:${solo}`), null);

    await plantAndBoot(c, JSON.stringify(legacy), 1, "(a) one companion, a valid blob");
    c.eq("(a) the single companion's home is backfilled from the legacy value and the key is gone", [await homeOf(c, solo), left()], [[200, legacy], null]);
    await c.daemon.restart();
    c.eq("(e) a further boot leaves the backfilled home unchanged and does not bring the key back", [await homeOf(c, solo), left()], [[200, legacy], null]);

    const second = await provision(c);
    c.eq("(setup) the first companion's home is cleared and the second has none, so a backfill onto either would show", [(await c.api.del(`/api/companion/home?sessionId=${solo}`)).status, await homeOf(c, solo), await homeOf(c, second)], [200, [200, null], [200, null]]);
    await plantAndBoot(c, JSON.stringify({ channel: "telegram", chatId: "ambiguous-home" }), 2, "(c) two companions");
    c.eq("(c) with two companion_config rows neither companion inherits the ambiguous legacy value and the key is gone", [await homeOf(c, solo), await homeOf(c, second), left()], [[200, null], [200, null], null]);
  }),
];
