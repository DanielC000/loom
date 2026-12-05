// B1 DB round 15, the mainline watermark and its boot alert (TS tests mainline-watch-boot-dedupe, mainline-watch-rebind-reset, mainline-watch-first-sight-no-stray-seed).
import { aKey, addTail, alertsOf, bootPass, branchOf, head, humanCommit, metaOf, normPath, oneProject, plantMeta, plantW, rawMove, storedOrder, TAIL, watermark, wKey } from "../lib/mainline.mjs";
import { editLive } from "../lib/legacy-db.mjs";
import { confirm, doneWorker, fixture, git } from "../lib/fsgit.mjs";
import { waitFor } from "../lib/client.mjs";
import { own } from "../lib/runner.mjs";

const projectRow = async (c, id) => (await c.api.get("/api/projects")).json.find((x) => x.id === id);
const COVERS = ["GET /api/orchestration/events", "GET /api/projects", "POST /api/projects", "PATCH /api/projects/:id"];

export default [
  own("db-mainline-boot-alert-is-filed-once-per-move-across-restarts-and-a-different-move-files-again", "a move of main outside Loom is alerted on at the next boot and not again at the next two boots while the watermark stays put, and a later different move files a second alert naming the new tip", COVERS, async (c) => {
    const { repo, p, w0 } = await oneProject(c, "mw-dedupe");
    let tip1;
    await bootPass(c, p.id, () => { tip1 = rawMove(repo, "judge-side-1", "1"); });
    c.check("(setup) main moved past the watermark by a write outside Loom", tip1 !== w0 && head(repo) === tip1);
    const first = await alertsOf(c, p.id);
    c.eq("the first boot after the move files one high alert from the watermark to the new tip", [first.length, first[0]?.detail?.severity, first[0]?.detail?.from, first[0]?.detail?.to], [1, "high", w0, tip1]);
    await bootPass(c, p.id);
    await bootPass(c, p.id);
    c.eq("two further boots over the same move file nothing new", (await alertsOf(c, p.id)).length, 1);
    c.eq("a boot alert never stores the watermark: it is still where it was", watermark(c, p.id)?.sha, w0);
    let tip2;
    await bootPass(c, p.id, () => { humanCommit(repo, "chore(judge): human commit on top"); tip2 = rawMove(repo, "judge-side-2", "2"); });
    const all = await alertsOf(c, p.id);
    c.eq("a later, different move files again: two alerts, one per tip, both from the same watermark", [all.map((e) => e.detail.to).sort(), all.map((e) => e.detail.from)], [[tip1, tip2].sort(), [w0, w0]]);
  }),

  own("db-mainline-boot-loom-tip-cap-skip-files-a-low-unverifiable-event-and-still-stores-the-watermark", "a human commit on main with no more than the cap of loom branches at the new tip files nothing and moves the watermark, and the same commit with more than the cap of them files one low unverifiable event naming the skip and moves the watermark too", COVERS, async (c) => {
    const { repo, p, w0 } = await oneProject(c, "mw-cap");
    let h1;
    await bootPass(c, p.id, () => { h1 = humanCommit(repo, "docs: human commit, no cap trip"); });
    c.check("(setup) main moved by an ordinary commit", h1 !== w0 && head(repo) === h1);
    c.eq("control: with no cap trip nothing is filed and the watermark follows main", [(await alertsOf(c, p.id)).length, watermark(c, p.id)?.sha], [0, h1]);
    let h2;
    await bootPass(c, p.id, () => {
      h2 = humanCommit(repo, "docs: human commit, cap trip");
      for (let i = 0; i < 21; i++) git(repo, "branch", `loom/cap-${i}`);
    });
    const evs = await alertsOf(c, p.id);
    c.eq("the cap skip files one low unverifiable event naming the skip", [evs.length, evs[0]?.detail?.severity, evs[0]?.detail?.unverifiable, evs[0]?.detail?.reason], [1, "low", true, "loom-tip signal skipped (cap)"]);
    c.eq("and the watermark is still stored at the new tip", watermark(c, p.id)?.sha, h2);
  }),

  own("db-mainline-rebind-of-the-repo-path-resets-the-baseline-and-files-one-audit-event-and-a-no-op-rebind-does-not", "a no-op repo path rebind or a rename keeps the watermark and files nothing, a rebind to another repo deletes the watermark and files one low rebind event naming both paths, the next boot re-seeds the new repo's tip without an alert, and a stale watermark read against the new repo is a loud alert", COVERS, async (c) => {
    const { repo: repoA, p, w0 } = await oneProject(c, "mw-rebind");
    const pathOf = async () => (await projectRow(c, p.id)).repoPath;
    const original = await pathOf();
    c.status("(setup) a no-op rebind to the same path", await c.api.patch(`/api/projects/${p.id}`, { repoPath: original }), 200);
    c.status("(setup) a no-op rebind in the trailing-separator spelling", await c.api.patch(`/api/projects/${p.id}`, { repoPath: `${original}/` }), 200);
    const fromPath = await pathOf();
    c.status("(setup) a rename", await c.api.patch(`/api/projects/${p.id}`, { name: "aa-mw-rebind-renamed" }), 200);
    c.eq("a no-op rebind and a rename keep the watermark and file nothing, and the path is stored as it was spelled", [watermark(c, p.id)?.sha, await alertsOf(c, p.id), fromPath], [w0, [], `${original}/`]);
    const repoB = c.makeRepo();
    c.check("(setup) the other repo has a different tip", head(repoB) !== head(repoA));
    c.status("(setup) the rebind to the other repo", await c.api.patch(`/api/projects/${p.id}`, { repoPath: repoB }), 200);
    const toPath = await pathOf();
    const evs = await alertsOf(c, p.id);
    c.eq("the rebind deletes the watermark and files one low rebind event naming both paths", [watermark(c, p.id), evs.length, evs[0]?.detail?.severity, evs[0]?.detail?.source, evs[0]?.detail?.reset, evs[0]?.detail?.repoKey, evs[0]?.detail?.fromPath, evs[0]?.detail?.toPath], [null, 1, "low", "rebind", true, "primary", fromPath, toPath]);
    c.eq("the event's two paths are the two repos the judge made", [normPath(evs[0]?.detail?.fromPath), normPath(evs[0]?.detail?.toPath)], [normPath(repoA), normPath(repoB)]);
    await bootPass(c, p.id);
    c.eq("the next boot's first sight stores the new repo's tip and files no further alert", [watermark(c, p.id)?.sha, (await alertsOf(c, p.id)).length], [head(repoB), 1]);
    await bootPass(c, p.id, (db) => plantW(db, p.id, watermark(c, p.id).branch, w0));
    const after = await alertsOf(c, p.id);
    const stale = after.find((e) => e.detail?.source !== "rebind");
    c.eq("control: a stale watermark of the old repo read against the new one is a loud high alert with the watermark-missing evidence", [after.length, stale?.detail?.severity, stale?.detail?.evidence?.includes("watermark-missing")], [2, "high", true]);
  }),

  own("db-mainline-rebind-over-a-boot-alert-marker-carries-an-unread-one-in-a-high-event-and-keeps-a-delivered-one-low", "a rebind over a boot alert marker nobody has been told about files a high rebind event that carries the discarded alert and says it was unread, a rebind over a delivered marker stays low with no discarded alert, and both delete the marker", COVERS, async (c) => {
    const { repo: repoA, p } = await oneProject(c, "mw-marker");
    const marker = { branch: "master", from: "aaaaaaaa11111111", to: "bbbbbbbb22222222", evidence: ["reflog-raw-write"], suspectShas: ["bbbbbbbb22222222"], nudgedAt: null };
    editLive(c, (db) => plantMeta(db, aKey(p.id), marker));
    c.eq("(setup) an undelivered marker is planted", JSON.parse(metaOf(c, aKey(p.id))).nudgedAt, null);
    const repoB = c.makeRepo();
    c.status("(setup) the rebind over the undelivered marker", await c.api.patch(`/api/projects/${p.id}`, { repoPath: repoB }), 200);
    const first = await alertsOf(c, p.id);
    const d1 = first[0]?.detail;
    c.eq("the rebind files one high event carrying the marker's branch, from, to and evidence and saying an unread alert was discarded", [first.length, d1?.severity, d1?.source, /unread mainline alert/.test(String(d1?.reason)), d1?.discardedAlert?.branch, d1?.discardedAlert?.from, d1?.discardedAlert?.to, d1?.discardedAlert?.evidence], [1, "high", "rebind", true, marker.branch, marker.from, marker.to, marker.evidence]);
    c.eq("the marker is deleted", metaOf(c, aKey(p.id)), null);
    await bootPass(c, p.id);
    c.eq("(setup) the new repo's watermark is stored again", watermark(c, p.id)?.sha, head(repoB));
    editLive(c, (db) => plantMeta(db, aKey(p.id), { ...marker, nudgedAt: new Date().toISOString() }));
    const repoC = c.makeRepo();
    c.status("(setup) the rebind over the delivered marker", await c.api.patch(`/api/projects/${p.id}`, { repoPath: repoC }), 200);
    const second = (await alertsOf(c, p.id)).filter((e) => e.id !== first[0].id);
    c.eq("the rebind over a delivered marker stays low with no discarded alert, and the marker is deleted", [second.length, second[0]?.detail?.severity, second[0]?.detail?.discardedAlert ?? null, metaOf(c, aKey(p.id))], [1, "low", null, null]);
  }),

  own("db-mainline-repos-registry-repath-resets-only-that-keys-baseline-and-removing-a-key-drops-its-baseline", "re-pathing one key of the repos registry resets that key's watermark only and files one event naming it, and removing a key drops its watermark and files one event with no target path", COVERS, async (c) => {
    const repoX = c.makeRepo(), repoY = c.makeRepo(), repoZ = c.makeRepo();
    const p = await c.project("mw-registry");
    c.status("(setup) a registry of two keys", await c.api.patch(`/api/projects/${p.id}`, { repos: [{ key: "x", path: repoX }, { key: "y", path: repoY }] }), 200);
    const tail = await addTail(c, p.id);
    c.eq("(setup) no watermark exists for any repo key before the first boot's pass", [watermark(c, p.id), watermark(c, p.id, "x"), watermark(c, p.id, "y"), watermark(c, p.id, TAIL)], [null, null, null, null]);
    await bootPass(c, p.id);
    c.eq("(setup) the pass read the registry keys in array order after the primary repo", storedOrder(c, p.id, ["primary", "x", "y", TAIL]), ["primary", "x", "y", TAIL]);
    c.eq("(setup) both keys have a watermark at their own tip", [watermark(c, p.id, "x")?.sha, watermark(c, p.id, "y")?.sha], [head(repoX), head(repoY)]);
    c.eq("(setup) the boot filed nothing", (await alertsOf(c, p.id)).length, 0);
    const rebinds = async (key) => (await alertsOf(c, p.id)).filter((e) => e.detail?.source === "rebind" && e.detail?.repoKey === key);
    c.status("(setup) the registry repaths x only", await c.api.patch(`/api/projects/${p.id}`, { repos: [{ key: "x", path: repoZ }, { key: "y", path: repoY }, tail] }), 200);
    const evX = await rebinds("x");
    c.eq("the repath resets x only and files one event naming x and the new path", [watermark(c, p.id, "x"), watermark(c, p.id, "y")?.sha, evX.length, evX[0]?.detail?.repoKey, evX[0]?.detail?.toPath], [null, head(repoY), 1, "x", (await projectRow(c, p.id)).repos.find((r) => r.key === "x").path]);
    c.eq("and that path is the repo the judge repathed it to", normPath(evX[0]?.detail?.toPath), normPath(repoZ));
    c.status("(setup) the registry drops y", await c.api.patch(`/api/projects/${p.id}`, { repos: [{ key: "x", path: repoZ }, tail] }), 200);
    const evY = await rebinds("y");
    c.eq("removing y drops its watermark and files one event with no target path", [watermark(c, p.id, "y"), evY.length, evY[0]?.detail?.repoKey, evY[0]?.detail?.toPath], [null, 1, "y", null]);
  }),

  own("db-mainline-first-landing-on-a-stray-branch-seeds-the-watermark-and-files-one-low-event-and-one-nudge-once", "a first landing that lands on a stray branch while the repo's default is another is not refused, seeds the watermark from the stray branch, files one low first-sight-seeded-stray event and one nudge to the manager naming both branches and the remedy, and a second first-sight landing onto the same stray branch seeds again without a second event", ["worker_merge_confirm", "GET /api/orchestration/events"], async (c) => {
    const { repo, p, mgr } = await fixture(c);
    const main = branchOf(repo);
    git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${main}`);
    c.eq("(setup) the repo's default branch resolves to its main branch", git(repo, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"), `origin/${main}`);
    c.eq("(setup) no watermark exists before the first landing", watermark(c, p.id), null);
    const TAG = "[loom:mainline-moved]";
    const nudges = () => c.promptsOf(mgr.sess.id).reduce((n, t) => n + t.split(TAG).length - 1, 0);
    const texts = () => c.promptsOf(mgr.sess.id).filter((t) => t.includes(TAG));
    /** A human composer turn is another sender and kind, so it drains after a queued warning and never coalesces with it: its arrival means every warning enqueued before it has been delivered. */
    const afterWarnings = async (marker) => {
      c.status(`(setup) marker ${marker} is sent as a human turn`, await c.api.post(`/api/sessions/${mgr.sess.id}/input`, { text: marker }), 200);
      await waitFor(() => c.promptsOf(mgr.sess.id).some((t) => t.includes(marker)), { what: `marker ${marker} delivered to the manager`, timeoutMs: 40000 });
    };
    const w1 = await doneWorker(c, mgr, { "first.txt": "1\n" }, "feat(judge): first landing");
    git(repo, "checkout", "-q", "-b", "judge-stray");
    c.eq("the first landing is not refused", (await confirm(mgr, w1)).merged, true);
    c.eq("(setup) it landed on the stray branch", branchOf(repo), "judge-stray");
    c.eq("the watermark is seeded from the stray branch at its tip", watermark(c, p.id), { branch: "judge-stray", sha: head(repo) });
    const evs = await alertsOf(c, p.id);
    c.eq("one low first-sight-seeded-stray event names the stray branch and the expected one", [evs.length, evs[0]?.detail?.severity, evs[0]?.detail?.evidence, evs[0]?.detail?.branch, evs[0]?.detail?.expectedBranch], [1, "low", ["first-sight-seeded-stray"], "judge-stray", main]);
    await afterWarnings("judge-marker-1");
    const nudge = texts()[0] ?? "";
    c.eq("one nudge reached the manager and it names both branches and the remedy", [nudges(), nudge.includes("\"judge-stray\""), nudge.includes(`default mainline branch "${main}"`), nudge.includes("git remote set-head origin -a")], [1, true, true, true]);
    editLive(c, (db) => db.prepare("DELETE FROM app_meta WHERE key = ?").run(wKey(p.id)));
    c.eq("(setup) the watermark alone is deleted, the delivered alert marker stays", [watermark(c, p.id), metaOf(c, aKey(p.id)) !== null], [null, true]);
    const w2 = await doneWorker(c, mgr, { "second.txt": "2\n" }, "feat(judge): second landing");
    c.eq("the second first-sight landing onto the same stray branch lands", (await confirm(mgr, w2)).merged, true);
    c.eq("it seeds the watermark again", watermark(c, p.id), { branch: "judge-stray", sha: head(repo) });
    await afterWarnings("judge-marker-2");
    c.eq("and files no second event or nudge for the same fact", [(await alertsOf(c, p.id)).length, nudges()], [1, 1]);
  }),
];
