// B1 pty round 2: the note a live manager gets when its project's repo registry changes (TS test repo-registry-notify), through the real PATCH /api/projects/:id.
import { waitFor } from "../lib/client.mjs";
import { notesOf as occurrences } from "../lib/notes.mjs";
import { S } from "../lib/runner.mjs";

const TAG = "[loom:repo-registry-changed]";
const notesOf = (c, id) => occurrences(c.promptsOf(id), TAG);

export default [
  S("pty-repo-registry-change-notes-the-live-manager-only-when-the-registry-really-changed", "a live manager is told by one note, without the project name, which registry key was added, which was reconfigured (a gate command added, or only noGateByDesign flipped) and which was removed with a warning that a card still aiming at it is refused at write time, while a PATCH that leaves the registry as it was and a rebind of the primary repo path send nothing", ["PATCH /api/projects/:id"], async (c) => {
    const p = await c.project(c.uniq("registry"));
    const mgr = await c.manager(p);
    await c.idle(mgr.sess.id);
    const id = mgr.sess.id;
    const svc = c.makeRepo();
    const patch = async (body) => c.status("(setup) the project is patched", await c.api.patch(`/api/projects/${p.id}`, body), 200);
    const next = async (count) => waitFor(() => (notesOf(c, id).length >= count ? notesOf(c, id)[count - 1] : null), { what: `registry note number ${count}`, timeoutMs: 40000 }).catch(() => "");

    await patch({ repos: [{ key: "svc-a", path: svc }] });
    const added = await next(1);
    c.check("adding an entry sends one note that names the added key", added.includes("added: `svc-a`") && added.startsWith(TAG), added);
    c.check("the note restates that a card without repoKey goes to the primary repo, and does not carry the project name", /repoKey/.test(added) && /primary/.test(added) && !added.includes(p.name), added);

    await patch({ repos: [{ key: "svc-a", path: svc }] });
    await patch({ repos: [{ key: "svc-a", path: svc, gateCommand: "make check" }] });
    const reconfigured = await next(2);
    c.check("the PATCH that changed nothing sent no note: the next note is the reconfiguration, naming the key as reconfigured and not as added or removed", /reconfigured[^`]*`svc-a`/.test(reconfigured) && !reconfigured.includes("added: `svc-a`") && !reconfigured.includes("removed: `svc-a`"), reconfigured);

    await patch({ repos: [{ key: "svc-a", path: svc, gateCommand: "make check", noGateByDesign: true }] });
    const flipped = await next(3);
    c.check("flipping only noGateByDesign is a reconfiguration too", /reconfigured[^`]*`svc-a`/.test(flipped) && !flipped.includes("added: `svc-a`") && !flipped.includes("removed: `svc-a`"), flipped);

    await patch({ repoPath: c.makeRepo() });
    await patch({ repos: [] });
    const removed = await next(4);
    c.check("removing the entry sends a note naming the removed key and warning that a card still targeting it is refused with a 400", removed.includes("removed: `svc-a`") && /400/.test(removed), removed);
    c.eq("four notes in all, counted by tag: the no-op PATCH and the rebind of the primary path sent none", notesOf(c, id).length, 4);
    c.check("no note is the empty-diff one saying its entries were updated", !notesOf(c, id).some((n) => n.includes("its entries were updated")), JSON.stringify(notesOf(c, id).map((n) => n.slice(0, 120))));
  }, { own: true }),
];
