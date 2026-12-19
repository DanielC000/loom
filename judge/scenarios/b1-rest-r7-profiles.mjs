// B1 REST round 7, bundled-profile customization (TS test profile-customization PART B): the profile's base snapshot is PLANTED through a second writer on the judge-owned DB (not a product route), and the state flags, update-diff, merge-preview, adopt and reset routes are read against it.
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { own } from "../lib/runner.mjs";

const COMPUTED = ["bundled", "customized", "updateAvailable", "grantReach"];

export default [
  own("rest-bundled-profile-state-update-diff-merge-preview-adopt-and-reset-follow-a-planted-base-snapshot", "for the bundled Dev profile with a PLANTED base snapshot the list and get rows read customized and updateAvailable from mine against base against shipped (pristine, customized only, update only, both), update-diff lists exactly the base-to-shipped field changes, a clean merge-preview adopts the shipped text and keeps an edit it did not collide with, a conflict is refused with its field until resolved and then takes the chosen side, a repeat is refused with no update available, reset restores the shipped fields and base including the four capability flags and the harness, the harness is compared and the name is not, a boot stores the shipped fields as a missing base for a bundled profile only and never overwrites a stored one, a user-made profile has no state and every one of these routes 404s for it, and a GET body PUTs back", ["GET /api/profiles", "GET /api/profiles/:id", "GET /api/profiles/:id/update-diff", "GET /api/profiles/:id/merge-preview", "POST /api/profiles/:id/adopt", "POST /api/profiles/:id/reset", "PUT /api/profiles/:id"], async (c) => {
    const list = async () => (await c.api.get("/api/profiles")).json;
    const dev = (await list()).find((p) => p.name === "Dev");
    const id = dev.id;
    const def = Object.fromEntries(Object.entries(dev).filter(([k]) => k !== "id" && !COMPUTED.includes(k)));
    const plantFor = (pid, snapshot) => {
      const db = new DatabaseSync(path.join(c.daemon.loomHome, "loom.db"));
      try {
        db.exec("PRAGMA busy_timeout = 5000");
        db.prepare("UPDATE profiles SET base_snapshot = ? WHERE id = ?").run(snapshot === null ? null : JSON.stringify(snapshot), pid);
      } finally { db.close(); }
    };
    const plant = (snapshot) => plantFor(id, snapshot);
    const readBaseFor = (pid) => {
      const db = new DatabaseSync(path.join(c.daemon.loomHome, "loom.db"), { readOnly: true });
      try { const b = db.prepare("SELECT base_snapshot AS b FROM profiles WHERE id = ?").get(pid).b; return b === null ? null : JSON.parse(b); } finally { db.close(); }
    };
    const readBase = () => readBaseFor(id);
    const edit = async (over) => c.status(`(setup) the Dev profile is edited ${Object.keys(over)}`, await c.api.put(`/api/profiles/${id}`, { ...def, ...over }), 200);
    const state = async () => { const p = (await list()).find((x) => x.id === id); return [p.bundled, p.customized, p.updateAvailable]; };
    const row = async () => (await c.api.get(`/api/profiles/${id}`)).json;
    const fieldsOf = (r) => ({ description: r.description, icon: r.icon });

    c.eq("(setup) Dev is bundled and starts pristine", await state(), [true, false, false]);
    const shipped = fieldsOf(dev);
    c.eq("(setup) the shipped description is text and the shipped icon is unset", [typeof shipped.description, shipped.description.length > 0, shipped.icon], ["string", true, null]);

    plant({ ...def, description: "OLD SHIPPED", icon: "OLD-ICON" });
    c.eq("(1) a copy equal to the shipped fields but behind an older base reads customized with an update available", await state(), [true, true, true]);
    await edit({ description: "OLD SHIPPED", icon: "OLD-ICON" });
    c.eq("(1) the copy equal to its older base reads not customized with an update available", await state(), [true, false, true]);
    c.eq("(1) get reads the same state as list", [(await row()).bundled, (await row()).customized, (await row()).updateAvailable], [true, false, true]);
    const diff = await c.api.get(`/api/profiles/${id}/update-diff`);
    c.eq("(1) update-diff lists exactly the base-to-shipped changes with the copy, base and shipped values", [diff.status, diff.json.changed.map((x) => x.field).sort(), Object.fromEntries(diff.json.changed.map((x) => [x.field, [x.mine, x.base, x.shipped]]))], [200, ["description", "icon"], { description: ["OLD SHIPPED", "OLD SHIPPED", shipped.description], icon: ["OLD-ICON", "OLD-ICON", shipped.icon] }]);
    const preview = await c.api.get(`/api/profiles/${id}/merge-preview`);
    c.eq("(1) the merge preview is clean and carries the shipped values", [preview.status, preview.json.clean, preview.json.conflicts, preview.json.merged.description, preview.json.merged.icon], [200, true, [], shipped.description, shipped.icon]);
    const adopted = await c.api.post(`/api/profiles/${id}/adopt`, {});
    c.eq("(1) adopt answers the profile with the shipped values and no pending update", [adopted.status, adopted.json.description, adopted.json.icon, adopted.json.bundled, adopted.json.customized, adopted.json.updateAvailable], [200, shipped.description, shipped.icon, true, false, false]);
    c.eq("(1) the stored base is now the shipped fields", [readBase().description, readBase().icon], [shipped.description, shipped.icon]);
    const gone = [await c.api.get(`/api/profiles/${id}/merge-preview`), await c.api.post(`/api/profiles/${id}/adopt`, {})];
    c.eq("(1) merge-preview and adopt are both refused with a 409 and no update available once adopted", gone.map((r) => [r.status, r.json]), [[409, { error: "no update available" }], [409, { error: "no update available" }]]);

    await edit({ description: "MY EDIT" });
    plant(def);
    c.eq("(2) an edited copy whose base is the shipped text reads customized with no update", await state(), [true, true, false]);
    c.eq("(2) merge-preview is refused with no update available", [(await c.api.get(`/api/profiles/${id}/merge-preview`)).status, (await c.api.get(`/api/profiles/${id}/merge-preview`)).json], [409, { error: "no update available" }]);
    c.eq("(2) update-diff is empty", (await c.api.get(`/api/profiles/${id}/update-diff`)).json, { changed: [] });

    await edit({ description: "MY EDIT", icon: "OLD-ICON" });
    plant({ ...def, icon: "OLD-ICON" });
    c.eq("(3) an edited copy beside an older base reads customized with an update available", await state(), [true, true, true]);
    c.eq("(3) the icon is a fast-forward: the copy equals its base and differs from the shipped value", [(await row()).icon, readBase().icon, shipped.icon], ["OLD-ICON", "OLD-ICON", null]);
    const pv3 = await c.api.get(`/api/profiles/${id}/merge-preview`);
    c.eq("(3) the preview is clean for the non-overlapping update, keeps the description edit and takes the shipped icon", [pv3.status, pv3.json.clean, pv3.json.conflicts, pv3.json.merged.description, pv3.json.merged.icon], [200, true, [], "MY EDIT", shipped.icon]);
    const keep = await c.api.post(`/api/profiles/${id}/adopt`, {});
    c.eq("(3) a non-overlapping adopt keeps the description edit and takes the shipped icon", [keep.status, keep.json.description, keep.json.icon, keep.json.customized, keep.json.updateAvailable], [200, "MY EDIT", shipped.icon, true, false]);
    c.eq("(3) the stored copy carries the shipped icon", (await row()).icon, shipped.icon);

    const conflict = async (pick) => {
      await edit({ description: `MINE-${pick}` });
      plant({ ...def, description: `BASE-${pick}` });
      const pv = await c.api.get(`/api/profiles/${id}/merge-preview`);
      c.eq(`(4 ${pick}) the preview reports the description conflict with its three sides and keeps the copy's value`, [pv.status, pv.json.clean, pv.json.conflicts, pv.json.merged.description], [200, false, [{ field: "description", mine: `MINE-${pick}`, base: `BASE-${pick}`, shipped: shipped.description }], `MINE-${pick}`]);
      const refused = await c.api.post(`/api/profiles/${id}/adopt`, {});
      c.eq(`(4 ${pick}) adopt with no resolution is refused with the unresolved field and changes nothing`, [refused.status, refused.json, (await row()).description, readBase().description], [409, { error: "merge has conflicts; resolve and resubmit", unresolved: ["description"] }, `MINE-${pick}`, `BASE-${pick}`]);
      return c.api.post(`/api/profiles/${id}/adopt`, { resolutions: { description: pick } });
    };
    const mine = await conflict("mine");
    c.eq("(4 mine) resolving to mine keeps the copy's text, advances the base and leaves it customized", [mine.status, mine.json.description, mine.json.customized, mine.json.updateAvailable, readBase().description], [200, "MINE-mine", true, false, shipped.description]);
    const theirs = await conflict("shipped");
    c.eq("(4 shipped) resolving to shipped takes the shipped text and leaves it pristine", [theirs.status, theirs.json.description, theirs.json.customized, theirs.json.updateAvailable], [200, shipped.description, false, false]);

    await edit({ description: "EDIT", icon: "EDIT-ICON" });
    plant({ ...def, model: "behind-model" });
    c.eq("(5) a copy edited beside a behind base reads customized with an update available", await state(), [true, true, true]);
    const reset = await c.api.post(`/api/profiles/${id}/reset`, {});
    c.eq("(5) reset answers the shipped fields and a pristine state", [reset.status, reset.json.description, reset.json.icon, reset.json.customized, reset.json.updateAvailable], [200, shipped.description, shipped.icon, false, false]);
    c.eq("(5) reset advanced the stored base to the shipped fields", [readBase().description, readBase().icon, readBase().model ?? null], [shipped.description, shipped.icon, dev.model ?? null]);

    const CAPS = ["browserTesting", "documentConversion", "vaultWrite", "restrictedTools", "noCommit"];
    const caps = (r) => CAPS.map((k) => r[k]);
    const all = (v) => CAPS.map(() => v);
    await edit(Object.fromEntries(CAPS.map((k) => [k, true])));
    c.eq("(5b) the five flags are set on the copy", [caps(await row()), (await state())[1]], [all(true), true]);
    const resetCaps = await c.api.post(`/api/profiles/${id}/reset`, {});
    c.eq("(5b) reset clears every flag the shipped profile omits and reads pristine", [resetCaps.status, caps(resetCaps.json), caps(await row()), await state()], [200, all(false), all(false), [true, false, false]]);
    await edit({ harness: "codex" });
    c.eq("(5b) the copy is switched to the codex harness", [(await row()).harness, (await state())[1]], ["codex", true]);
    const resetHarness = await c.api.post(`/api/profiles/${id}/reset`, {});
    c.eq("(5b) reset restores the claude harness and reads pristine", [resetHarness.status, resetHarness.json.harness, (await row()).harness, await state()], [200, "claude", "claude", [true, false, false]]);

    const body = await row();
    const put = await c.api.put(`/api/profiles/${id}`, { ...body, description: "ROUND TRIP" });
    c.eq("(6) a GET body with its computed fields PUTs back and the new text reads back", [put.status, put.json.description, (await row()).description], [200, "ROUND TRIP", "ROUND TRIP"]);

    plant({ ...def, name: "RENAMED-BASE", harness: "codex" });
    const diffH = await c.api.get(`/api/profiles/${id}/update-diff`);
    const pvH = await c.api.get(`/api/profiles/${id}/merge-preview`);
    c.eq("(6b) the harness is part of the compared set and the name is not: only the harness differs in update-diff", [diffH.json.changed.map((x) => [x.field, x.mine, x.base, x.shipped])], [[["harness", "claude", "codex", "claude"]]]);
    c.eq("(6b) the merge result carries the harness and no name", [pvH.json.clean, "harness" in pvH.json.merged, "name" in pvH.json.merged], [true, true, false]);

    const own1 = await c.api.post("/api/profiles", { name: c.uniq("mine"), role: "worker", description: "user made" });
    c.status("(setup) a user-made profile is created", own1, 201);
    const uid = own1.json.id;
    const user = (await list()).find((p) => p.id === uid);
    c.eq("(7) a user-made profile is not bundled and carries no state flags", [user.bundled, "customized" in user, "updateAvailable" in user], [false, false, false]);
    const nb = [await c.api.get(`/api/profiles/${uid}/update-diff`), await c.api.get(`/api/profiles/${uid}/merge-preview`), await c.api.post(`/api/profiles/${uid}/adopt`, {}), await c.api.post(`/api/profiles/${uid}/reset`, {})];
    c.eq("(7) update-diff, merge-preview, adopt and reset are each a 404 with the no bundled version message", nb.map((r) => [r.status, r.json]), nb.map(() => [404, { error: "no bundled version for this profile" }]));

    const SEEDED = ["name", "role", "description", "allowDelta", "skills", "model", "icon"];
    const seededOf = (b) => Object.fromEntries(SEEDED.map((k) => [k, b?.[k]]));
    const shippedSeed = seededOf(def);
    await c.api.post(`/api/profiles/${id}/reset`, {});
    plant(null);
    c.eq("(8) a pristine copy with no stored base reads pristine", await state(), [true, false, false]);
    await edit({ description: "KEPT EDIT" });
    c.eq("(8) an edited copy with no stored base reads customized with no update (the base falls back to the shipped fields)", await state(), [true, true, false]);
    const ubase = [readBaseFor(uid), readBase()];
    c.eq("(8) before the restart both stored bases are empty", ubase, [null, null]);
    await c.daemon.restart();
    c.eq("(8) boot stored the shipped fields as the missing base and left the edited copy alone", [seededOf(readBase()), (await row()).description, await state()], [shippedSeed, "KEPT EDIT", [true, true, false]]);
    c.eq("(8) boot gave the user-made profile no base", readBaseFor(uid), null);
    plant({ ...def, description: "CUSTOM BASE" });
    await c.daemon.restart();
    c.eq("(8) a second boot never overwrites a stored base", [readBase().description, await state()], ["CUSTOM BASE", [true, true, true]]);
  }),
];
