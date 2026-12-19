// B1 DB round 10, the reserved Loom Platform home (the dev-only mirror cases of the TS test setup-home): its id marker survives a rename, a lost marker is stamped back by name, a marker naming the other home, a missing project or an ordinary project is repaired, and an archived home counts as seeded.
import { downgradeAndBoot, editLive } from "../lib/legacy-db.mjs";
import { own } from "../lib/runner.mjs";
import { SETUP_KEY, PLATFORM_KEY, meta, reserved, reservedIds, home, agentsOf, names, sql } from "./b1-db-r9-homes.mjs";

const platformHome = async (c) => (await c.api.get("/api/platform/home")).json;
const snapshot = async (c, platId, setupId) => ({ ids: [...reservedIds(c)].sort(), platform: names(await agentsOf(c, platId)), setup: names(await agentsOf(c, setupId)) });

export default [
  own("db-platform-home-marker-names-it-after-a-fresh-boot-survives-a-rename-and-a-lost-marker-is-stamped-back-by-name", "on a dev install the Loom Platform home's id marker names it after the first boot, a boot after the owner renames it mints no second home and keeps its agents, a home stored without its marker is found by its name and gets the marker back, and a later rename after that still mints no second home", ["GET /api/platform/home", "GET /api/projects/:id/agents", "PATCH /api/projects/:id"], async (c) => {
    const plat = (await platformHome(c)).project;
    const setupId = (await home(c)).project.id;
    c.eq("the platform marker is the Loom Platform home's id from the first boot", meta(c, PLATFORM_KEY), plat.id);
    c.eq("(setup) the two reserved homes are the setup home and the Loom Platform home", reserved(c).map((r) => r[1]), ["Loom Platform", "Platform"]);
    const before = await snapshot(c, plat.id, setupId);
    c.eq("(setup) the Loom Platform home holds its two platform agents", before.platform, ["Platform Auditor", "Platform Lead"]);

    c.status("(setup) the owner renames the Loom Platform home", await c.api.patch(`/api/projects/${plat.id}`, { name: "Renamed Platform Home" }), 200);
    await downgradeAndBoot(c, () => {});
    c.eq("a boot after the rename keeps the same two reserved ids and the renamed home keeps its name, so no home named Loom Platform was minted", [await snapshot(c, plat.id, setupId), reserved(c).map((r) => [r[0], r[1]])], [before, [[setupId, "Platform"], [plat.id, "Renamed Platform Home"]]]);

    c.status("(setup) the owner renames it back to the name the seeder looks for", await c.api.patch(`/api/projects/${plat.id}`, { name: "Loom Platform" }), 200);
    await downgradeAndBoot(c, sql("DELETE FROM app_meta WHERE key = ?", PLATFORM_KEY));
    c.eq("a home stored without its marker is found by name, gets the marker back and no second home is minted", [meta(c, PLATFORM_KEY), await snapshot(c, plat.id, setupId)], [plat.id, before]);

    c.status("(setup) the owner renames it again", await c.api.patch(`/api/projects/${plat.id}`, { name: "Something Else" }), 200);
    await downgradeAndBoot(c, () => {});
    c.eq("a rename after the marker came back still mints no second home", [await snapshot(c, plat.id, setupId), reserved(c).map((r) => [r[0], r[1]])], [before, [[setupId, "Platform"], [plat.id, "Something Else"]]]);
  }, { own: true, env: { LOOM_DEV: "1" } }),

  own("db-platform-home-marker-naming-a-project-that-does-not-exist-is-replaced-by-the-platform-homes-own-id", "on a dev install a platform marker pointing at a project that does not exist is put back on the Loom Platform home at the next boot, with no third home, no agent added to either home and the setup marker unchanged", ["GET /api/platform/home", "GET /api/setup/home", "GET /api/projects/:id/agents"], async (c) => {
    const plat = (await platformHome(c)).project;
    const setupId = (await home(c)).project.id;
    const before = await snapshot(c, plat.id, setupId);
    await downgradeAndBoot(c, sql("UPDATE app_meta SET value = ? WHERE key = ?", "no-such-project", PLATFORM_KEY));
    c.eq("the platform marker is the Loom Platform home's id again", meta(c, PLATFORM_KEY), plat.id);
    c.eq("no third home was minted and neither home gained or lost an agent", await snapshot(c, plat.id, setupId), before);
    c.eq("the setup marker is still the setup home's id", meta(c, SETUP_KEY), setupId);
  }, { own: true, env: { LOOM_DEV: "1" } }),

  own("db-platform-home-marker-naming-an-ordinary-project-is-replaced-by-the-platform-homes-own-id", "on a dev install a platform marker pointing at an ordinary project is put back on the Loom Platform home at the next boot, with no third home, no agent added to either home and the setup marker unchanged", ["GET /api/platform/home", "GET /api/setup/home", "GET /api/projects/:id/agents"], async (c) => {
    const plat = (await platformHome(c)).project;
    const setupId = (await home(c)).project.id;
    const ordinary = await c.project();
    const before = await snapshot(c, plat.id, setupId);
    await downgradeAndBoot(c, sql("UPDATE app_meta SET value = ? WHERE key = ?", ordinary.id, PLATFORM_KEY));
    c.eq("the platform marker is the Loom Platform home's id again", meta(c, PLATFORM_KEY), plat.id);
    c.eq("no third home was minted and neither home gained or lost an agent", await snapshot(c, plat.id, setupId), before);
    c.eq("the setup marker is still the setup home's id", meta(c, SETUP_KEY), setupId);
  }, { own: true, env: { LOOM_DEV: "1" } }),

  own("db-platform-home-archived-home-without-a-marker-counts-as-seeded-and-no-live-twin-is-minted", "on a dev install a Loom Platform home stored archived and without its id marker is found by name on the next boot: the marker is stamped onto it and no second, live platform home is minted", ["GET /api/platform/home"], async (c) => {
    const plat = (await platformHome(c)).project;
    const setupId = (await home(c)).project.id;
    const stamp = "2020-01-01T00:00:00.000Z";
    await downgradeAndBoot(c, (db) => { db.prepare("UPDATE projects SET archived_at = ? WHERE id = ?").run(stamp, plat.id); db.prepare("DELETE FROM app_meta WHERE key = ?").run(PLATFORM_KEY); });
    c.eq("the archived platform home is still the only Loom Platform row and the marker is stamped onto it", [reserved(c).filter((r) => r[1] === "Loom Platform"), meta(c, PLATFORM_KEY)], [[[plat.id, "Loom Platform", stamp]], plat.id]);
    c.eq("the setup home is untouched and no other reserved project exists", reserved(c).filter((r) => r[1] !== "Loom Platform"), [[setupId, "Platform", null]]);
  }, { own: true, env: { LOOM_DEV: "1" } }),

  own("db-platform-home-route-puts-a-platform-marker-holding-the-setup-homes-id-back-on-the-loom-platform-home", "on a dev install whose platform marker is rewritten, with the daemon live, to the setup home's id (the setup marker still holding it), the platform home route still serves the Loom Platform home, stamps its own id back on the marker and neither home gains or loses an agent", ["GET /api/platform/home", "GET /api/projects/:id/agents"], async (c) => {
    const plat = (await platformHome(c)).project;
    const setupId = (await home(c)).project.id;
    const before = await snapshot(c, plat.id, setupId);
    editLive(c, sql("UPDATE app_meta SET value = ? WHERE key = ?", setupId, PLATFORM_KEY));
    c.eq("(setup) the platform marker now holds the setup home's id, written under the live daemon", [meta(c, PLATFORM_KEY), meta(c, SETUP_KEY)], [setupId, setupId]);
    c.eq("the platform home route serves the Loom Platform home, never the setup home", (await platformHome(c)).project?.id, plat.id);
    c.eq("the marker is stamped back to the Loom Platform home's own id and the setup marker is unchanged", [meta(c, PLATFORM_KEY), meta(c, SETUP_KEY)], [plat.id, setupId]);
    c.eq("no home was minted and neither home gained or lost an agent", await snapshot(c, plat.id, setupId), before);
  }, { own: true, env: { LOOM_DEV: "1" } }),

  own("db-platform-home-route-rejects-a-platform-marker-naming-the-setup-home-while-the-setup-marker-is-unset-and-a-live-loom-platform-home-exists", "on a dev install whose setup marker is deleted and whose platform marker is rewritten, with the daemon live, to the id of the home named like the setup home, the platform home route does not trust the marker because a distinct live Loom Platform home exists: it serves that home, stamps its id back and neither home gains or loses an agent", ["GET /api/platform/home", "GET /api/projects/:id/agents"], async (c) => {
    const plat = (await platformHome(c)).project;
    const setupId = (await home(c)).project.id;
    const before = await snapshot(c, plat.id, setupId);
    editLive(c, (db) => { db.prepare("DELETE FROM app_meta WHERE key = ?").run(SETUP_KEY); db.prepare("UPDATE app_meta SET value = ? WHERE key = ?").run(setupId, PLATFORM_KEY); });
    c.eq("(setup) the setup marker is gone and the platform marker holds the id of the home named Platform, written under the live daemon", [meta(c, SETUP_KEY), meta(c, PLATFORM_KEY)], [null, setupId]);
    c.eq("the platform home route serves the Loom Platform home, not the home its marker names", (await platformHome(c)).project?.id, plat.id);
    c.eq("the platform marker is stamped back to the Loom Platform home's own id", meta(c, PLATFORM_KEY), plat.id);
    c.eq("no home was minted and neither home gained or lost an agent", await snapshot(c, plat.id, setupId), before);
  }, { own: true, env: { LOOM_DEV: "1" } }),
];
