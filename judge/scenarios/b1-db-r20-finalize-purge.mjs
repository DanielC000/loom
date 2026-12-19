// DB B1 round 20: the three routes that must clear a project's finalize-withheld marker (TS test watermark-finalize-withheld, PURGE_COVERAGE).
// The TS test calls the three Db methods in process. Here each is reached through its human route: POST /api/projects/:id/mainline-watermark/reset, PATCH /api/projects/:id with another repoPath, and DELETE /api/projects/:id/permanent.
// PLANTED: the four markers (a marker is written by the boot sweep only, which needs a worker and a manager: the sweep itself is pinned by b1-db-r20-finalize-withheld.mjs). A bystander project keeps its own marker through all three calls.
import { own } from "../lib/runner.mjs";
import { editLive } from "../lib/legacy-db.mjs";
import { metaOf, plantMeta } from "../lib/mainline.mjs";

const skipKey = (projectId) => `watermark-finalize-skip:${projectId}:primary`;
const marker = (cause, branch) => ({ cause, ...(branch ? { branch } : {}), detectedAt: "2026-01-01T00:00:00.000Z", nudgedAt: null });

export default [
  own("db-finalize-withheld-marker-is-cleared-by-the-watermark-reset-route-a-repo-path-rebind-and-a-project-delete-and-only-for-that-project", "a project's finalize-withheld marker is gone after the mainline-watermark reset route, after a rebind of its repo path and after the project is deleted, while a bystander project keeps its own", ["POST /api/projects/:id/mainline-watermark/reset", "PATCH /api/projects/:id", "DELETE /api/projects/:id/permanent"], async (c) => {
    const [bystander, reset, rebind, doomed] = [await c.project(c.uniq("wfp-by")), await c.project(c.uniq("wfp-reset")), await c.project(c.uniq("wfp-rebind")), await c.project(c.uniq("wfp-del"))];
    const planted = [[bystander, marker("unreadable")], [reset, marker("unreadable")], [rebind, marker("ref-unresolvable", "ghost-r20")], [doomed, marker("unreadable")]];
    editLive(c, (db) => { for (const [p, m] of planted) plantMeta(db, skipKey(p.id), m); });
    const present = () => planted.map(([p]) => metaOf(c, skipKey(p.id)) !== null);
    c.eq("(setup, PLANTED) all four markers are stored", present(), [true, true, true, true]);

    c.status("(setup) the human reset route is called for the reset project", await c.api.post(`/api/projects/${reset.id}/mainline-watermark/reset`, {}), 200);
    c.eq("the reset route clears that project's marker and no other", present(), [true, false, true, true]);

    c.status("(setup) the rebind project's repo path is changed to another repository", await c.api.patch(`/api/projects/${rebind.id}`, { repoPath: c.makeRepo() }), 200);
    c.eq("a rebind of the repo path clears that project's marker and no other", present(), [true, false, false, true]);

    c.status("(setup) the last project is deleted permanently", await c.api.del(`/api/projects/${doomed.id}/permanent`), 200);
    c.eq("deleting the project clears its marker and leaves the bystander's", present(), [true, false, false, false]);
    c.eq("the bystander's marker is byte-for-byte the one planted", JSON.parse(metaOf(c, skipKey(bystander.id))), marker("unreadable"));
  }),
];
