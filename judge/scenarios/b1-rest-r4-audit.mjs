// B1 REST round 4, planted history: the audit timelines and diff over a recycled manager's waves (TS test audit-log) and the human mainline-watermark reset (TS test mainline-watermark-reset-route). Both need stored rows no route writes, so the judge stops its daemon, writes them into its own DB and boots over it.
import fs from "node:fs";
import { git } from "../lib/fsgit.mjs";
import { downgradeAndBoot, openRead } from "../lib/legacy-db.mjs";
import { own } from "../lib/runner.mjs";

const T0 = Date.parse("2026-03-01T00:00:00.000Z");
const ts = (n) => new Date(T0 + n * 1000).toISOString();
const get = (c, url) => c.api.get(url);
const kindsOf = (steps) => steps.map((s) => [s.op, s.signature]);

export default [
  own("rest-audit-timelines-and-diff-replay-a-planted-recycled-wave", "the audit reads number a session's events in time order with an actor map, union a wave's manager and worker events including a cross-tree send, diff the current wave against its predecessor by outcome-bearing signature with per-kind deltas, resolve the predecessor when b is omitted, and refuse unknown or missing ids", ["GET /api/audit/session/:id", "GET /api/audit/wave/:managerId", "GET /api/audit/diff"], async (c) => {
    const p = await c.project();
    const agent = await c.agent(p.id, "audited");
    const tpl = await c.session(agent.id);
    await c.api.post(`/api/sessions/${tpl.id}/stop`, { mode: "hard" });
    await downgradeAndBoot(c, (db) => {
      const row = db.prepare("SELECT * FROM sessions WHERE id = ?").get(tpl.id);
      if (!row) throw new Error("the template session row was not found");
      for (const col of ["role", "parent_session_id", "task_id", "gen", "recycled_from", "archived_at", "title"]) if (!(col in row)) throw new Error(`sessions has no ${col} column to plant`);
      const mk = (id, role, extra = {}) => {
        const copy = { ...row, id, engine_session_id: null, process_state: "exited", busy: 0, role, parent_session_id: extra.parent ?? null, task_id: extra.task ?? null, gen: extra.gen ?? 0, recycled_from: extra.recycledFrom ?? null, archived_at: extra.archivedAt ?? null, title: extra.title ?? null };
        const cols = Object.keys(copy);
        db.prepare(`INSERT INTO sessions (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...cols.map((k) => copy[k]));
      };
      mk("au-m0", "manager", { gen: 0 });
      mk("au-m1", "manager", { gen: 1, recycledFrom: "au-m0" });
      mk("au-w1", "worker", { parent: "au-m1", task: "t1", title: "feat A" });
      mk("au-w2", "worker", { parent: "au-m1", task: "t2", title: "feat B", archivedAt: ts(9) });
      mk("au-w0", "worker", { parent: "au-m0", task: "t1", title: "feat A (gen0)" });
      mk("au-lead", "platform");
      const ins = db.prepare("INSERT INTO orchestration_events (id, ts, manager_session_id, worker_session_id, task_id, kind, detail_json, seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
      let seq = 910000;
      const ev = (id, sec, kind, manager, worker, task, detail) => ins.run(id, ts(sec), manager, worker, task, kind, JSON.stringify(detail), seq++);
      ev("au-e1", 1, "spawn_worker", "au-m1", "au-w1", "t1", { branch: "loom/t1" });
      ev("au-e2", 2, "message_worker", "au-m1", "au-w1", "t1", { text: "tighten the gate" });
      ev("au-e3", 3, "worker_report", "au-m1", "au-w1", "t1", { status: "done", summary: "landed" });
      ev("au-e4", 4, "merge_request", "au-m1", "au-w1", "t1", {});
      ev("au-e5", 5, "merge_done", "au-m1", "au-w1", "t1", { sha: "abc123" });
      ev("au-e6", 6, "spawn_worker", "au-m1", "au-w2", "t2", { branch: "loom/t2" });
      ev("au-e7", 7, "worker_report", "au-m1", "au-w2", "t2", { status: "blocked", summary: "needs a decision" });
      ev("au-e8", 8, "session_message", "au-lead", "au-w1", null, { text: "fyi" });
      ev("au-f1", 1, "spawn_worker", "au-m0", "au-w0", "t1", { branch: "loom/t1" });
      ev("au-f2", 2, "worker_report", "au-m0", "au-w0", "t1", { status: "done", summary: "landed" });
      ev("au-f3", 3, "merge_request", "au-m0", "au-w0", "t1", {});
      ev("au-f4", 4, "merge_rejected", "au-m0", "au-w0", "t1", { reason: "build red" });
    });

    const m1 = (await get(c, "/api/audit/session/au-m1")).json;
    c.eq("(model) the manager's session timeline names its scope and root and holds its 7 events", [m1.scope, m1.rootId, m1.eventCount, m1.events.length], ["session", "au-m1", 7, 7]);
    c.eq("(model) the events are in time order with a dense 0..n-1 seq and the span matches", [m1.events.map((e) => e.seq), m1.events.every((e, i) => i === 0 || e.ts >= m1.events[i - 1].ts), m1.firstTs, m1.lastTs], [[0, 1, 2, 3, 4, 5, 6], true, ts(1), ts(7)]);
    c.eq("(model) the actor map resolves a referenced session with its role and lineage", [m1.sessions["au-m1"]?.role, m1.sessions["au-w1"]?.parentSessionId, m1.sessions["au-w1"]?.taskId], ["manager", "au-m1", "t1"]);
    const w1 = (await get(c, "/api/audit/session/au-w1")).json;
    c.eq("(model) a worker's timeline includes the cross-tree send and resolves the sender", [w1.eventCount, w1.events.some((e) => e.id === "au-e8"), w1.sessions["au-lead"]?.role], [6, true, "platform"]);
    const wave = (await get(c, "/api/audit/wave/au-m1")).json;
    c.eq("(model) the wave holds the manager's 7 events plus the worker-keyed send, once each", [wave.scope, wave.rootId, wave.eventCount, wave.events.filter((e) => e.id === "au-e8").length], ["wave", "au-m1", 8, 1]);
    c.eq("(model) the wave's actor map spans the manager, both workers and the sender, and its seq is dense and ordered", [["au-m1", "au-w1", "au-w2", "au-lead"].every((id) => wave.sessions[id]), wave.events.every((e, i) => e.seq === i), wave.events.every((e, i) => i === 0 || e.ts >= wave.events[i - 1].ts)], [true, true, true]);
    c.eq("(rest) an unknown session and an unknown wave manager are 404", [(await get(c, "/api/audit/session/nope")).status, (await get(c, "/api/audit/wave/nope")).status], [404, 404]);

    const diff = (await get(c, "/api/audit/diff?a=au-m1&b=au-m0&scope=session")).json;
    c.eq("(diff) the headers carry root, scope and event counts", [diff.a.rootId, diff.a.eventCount, diff.b.rootId, diff.b.eventCount], ["au-m1", 7, "au-m0", 4]);
    c.eq("(diff) three common steps and the runs diverge", [diff.summary.sameCount, diff.summary.changed], [3, true]);
    c.check("(diff) merge_done is a removed step carrying only the a side", diff.steps.some((s) => s.op === "removed" && s.signature === "merge_done" && s.a?.kind === "merge_done" && s.b === null), JSON.stringify(kindsOf(diff.steps)));
    c.check("(diff) merge_rejected is an added step whose signature carries the reason", diff.steps.some((s) => s.op === "added" && s.signature === "merge_rejected:build red" && s.b?.kind === "merge_rejected" && s.a === null), JSON.stringify(kindsOf(diff.steps)));
    c.check("(diff) a changed worker_report outcome aligns by its discriminator", diff.steps.some((s) => s.op === "removed" && s.signature === "worker_report:blocked"), JSON.stringify(kindsOf(diff.steps)));
    const delta = (k) => diff.kindDeltas.find((d) => d.kind === k);
    c.eq("(diff) the per-kind deltas count both sides", [["merge_done", 1, 0, -1], ["merge_rejected", 0, 1, 1], ["spawn_worker", 2, 1, -1]].map(([k]) => [k, delta(k)?.a, delta(k)?.b, delta(k)?.delta]), [["merge_done", 1, 0, -1], ["merge_rejected", 0, 1, 1], ["spawn_worker", 2, 1, -1]]);
    c.eq("(diff) the deltas are sorted by kind", diff.kindDeltas.every((d, i) => i === 0 || d.kind >= diff.kindDeltas[i - 1].kind), true);
    const selfDiff = (await get(c, "/api/audit/diff?a=au-m1&b=au-m1&scope=session")).json;
    c.eq("(diff) a timeline diffed against itself is unchanged", [selfDiff.summary.changed, selfDiff.summary.addedCount, selfDiff.summary.removedCount, selfDiff.summary.sameCount], [false, 0, 0, 7]);
    const pred = await get(c, "/api/audit/diff?a=au-m1");
    c.eq("(rest) with b omitted the predecessor is the manager it was recycled from", [pred.status, pred.json?.a?.rootId, pred.json?.b?.rootId], [200, "au-m1", "au-m0"]);
    c.eq("(rest) with no b and no predecessor, and with no a, the diff is a 400", [(await get(c, "/api/audit/diff?a=au-m0")).status, (await get(c, "/api/audit/diff")).status], [400, 400]);
    c.eq("(rest) an unknown a or an unknown b is a 404", [(await get(c, "/api/audit/diff?a=nope&b=au-m0")).status, (await get(c, "/api/audit/diff?a=au-m1&b=nope")).status], [404, 404]);
    const waveDiff = (await get(c, "/api/audit/diff?a=au-m1&b=au-m0&scope=wave")).json;
    c.eq("(rest) at wave scope the two waves are compared", [waveDiff.a?.scope, waveDiff.b?.scope], ["wave", "wave"]);
  }),

  own("rest-mainline-watermark-reset-clears-audits-and-adopts-the-live-head", "the human watermark reset deletes the stored watermark and an undelivered alert marker and files one human-reset event carrying what it erased (a high severity one when an alert was discarded, a bounded raw excerpt for an unparseable row), is a clean no-op with nothing stored, is a 404 for an unknown project or repo key, resets only the named key, and on a git repo adopts the checked-out head as watermark and trust, names it in the response and on the event, and refuses a displayed head that is not the live one", ["POST /api/projects/:id/mainline-watermark/reset", "GET /api/orchestration/events", "PATCH /api/projects/:id"], async (c) => {
    const p = await c.project();
    const svc = c.makeRepo();
    c.status("(setup) a second registered repo", await c.api.patch(`/api/projects/${p.id}`, { repos: [{ key: "svc-a", path: svc }] }), 200);
    const wKey = (k) => `mainline-watermark:${p.id}:${k}`;
    const aKey = (k) => `mainline-boot-alerted:${p.id}:${k}`;
    const readMeta = async (key) => { const db = openRead(c.daemon.loomHome); try { return db.prepare("SELECT value FROM app_meta WHERE key = ?").get(key)?.value; } finally { db.close(); } };
    const plant = (entries) => downgradeAndBoot(c, (db) => { for (const [k, v] of entries) db.prepare("INSERT OR REPLACE INTO app_meta (key, value, updated_at) VALUES (?, ?, ?)").run(k, v, "2026-03-01T00:00:00.000Z"); });
    const allResets = async () => (await c.api.get("/api/orchestration/events?kinds=mainline_moved_outside_loom")).json.filter((e) => e.detail?.projectId === p.id && e.detail?.source === "human-reset");
    const seen = new Set();
    const resetEvents = async () => { const fresh = (await allResets()).filter((e) => !seen.has(e.id)); for (const e of fresh) seen.add(e.id); return fresh; };
    const reset = (body) => c.api.post(`/api/projects/${p.id}/mainline-watermark/reset`, body ?? {});
    const hex = (ch) => ch.repeat(40);
    // a primary repo that is no longer a git repository takes the live-head read out of the route, as the TS test's stub directory does
    fs.rmSync(`${p.repoPath}/.git`, { recursive: true, force: true });

    await plant([[wKey("primary"), JSON.stringify({ branch: "renamed-main", sha: hex("a") })], [aKey("primary"), JSON.stringify({ branch: "renamed-main", from: hex("a"), to: hex("a"), evidence: ["branch-diverted"], suspectShas: [hex("a")], expectedBranch: "main", source: "landing", nudgedAt: null })]]);
    const a = await reset();
    c.eq("(A) the reset answers 200 with reset true", [a.status, a.json], [200, { reset: true }]);
    c.eq("(A) the watermark and the alert marker are gone", [await readMeta(wKey("primary")), await readMeta(aKey("primary"))], [undefined, undefined]);
    const evA = await resetEvents();
    c.eq("(A) exactly one human-reset event, severity high because an unread alert was discarded", [evA.length, evA[0]?.detail?.severity, evA[0]?.detail?.reset], [1, "high", true]);
    c.eq("(A) the discarded alert's evidence and the erased watermark are on the event", [evA[0]?.detail?.discardedAlert?.evidence, evA[0]?.detail?.previousWatermark], [["branch-diverted"], { branch: "renamed-main", sha: hex("a") }]);

    const b = await reset();
    c.eq("(B) with nothing stored the reset is a clean 200 with reset false and files no event", [b.status, b.json, (await resetEvents()).length], [200, { reset: false }, 0]);
    c.eq("(C) an unknown project is a 404", (await c.api.post("/api/projects/no-such-project/mainline-watermark/reset", {})).status, 404);
    await plant([[wKey("primary"), JSON.stringify({ branch: "main", sha: hex("b") })]]);
    const d = await reset({ repoKey: "no-such-repo" });
    c.eq("(D) an unknown repo key is a 404 and the primary watermark is untouched", [d.status, await readMeta(wKey("primary")) !== undefined], [404, true]);
    const e1 = await reset();
    const evE1 = await resetEvents();
    c.eq("(E1) omitting the key resets primary and the event carries the erased row", [e1.json, await readMeta(wKey("primary")), evE1.length, evE1[0]?.detail?.previousWatermark], [{ reset: true }, undefined, 1, { branch: "main", sha: hex("b") }]);
    await plant([[wKey("svc-a"), JSON.stringify({ branch: "main", sha: hex("c") })], [wKey("primary"), JSON.stringify({ branch: "main", sha: hex("d") })]]);
    const e2 = await reset({ repoKey: "svc-a" });
    const svcHead = { branch: git(svc, "rev-parse", "--abbrev-ref", "HEAD"), sha: git(svc, "rev-parse", "HEAD") };
    const svcW = await readMeta(wKey("svc-a"));
    c.eq("(E2) a registered repo's own key resets only that key, adopts that repo's head and leaves the primary row alone", [e2.json, svcW === undefined ? undefined : JSON.parse(svcW), (await readMeta(wKey("primary"))) !== undefined], [{ reset: true, adopted: svcHead }, svcHead, true]);

    const raw = "this is not json at all";
    await plant([[wKey("primary"), raw]]);
    await resetEvents();
    const f = await reset();
    const evF = await resetEvents();
    c.eq("(F) an unparseable row still resets, omits previousWatermark and carries its raw bytes", [f.json, await readMeta(wKey("primary")), evF.length, "previousWatermark" in (evF[0]?.detail ?? {}), evF[0]?.detail?.previousWatermarkRaw], [{ reset: true }, undefined, 1, false, raw]);
    const long = "x".repeat(250);
    await plant([[wKey("primary"), long]]);
    await reset();
    const evG = await resetEvents();
    c.eq("(G) a long unparseable row is carried truncated to 200 characters", [evG.length, evG[0]?.detail?.previousWatermarkRaw?.length, evG[0]?.detail?.previousWatermarkRaw === long.slice(0, 200)], [1, 200, true]);

    const q = await c.project();
    await plant([[`mainline-watermark:${q.id}:primary`, JSON.stringify({ branch: "renamed-main", sha: hex("a") })]]);
    const h = await c.api.post(`/api/projects/${q.id}/mainline-watermark/reset`, {});
    const evH = (await c.api.get("/api/orchestration/events?kinds=mainline_moved_outside_loom")).json.filter((x) => x.detail?.projectId === q.id);
    const adopted = evH.find((x) => x.detail?.adoptedTrust)?.detail?.adoptedTrust;
    const liveBranch = git(q.repoPath, "rev-parse", "--abbrev-ref", "HEAD");
    const liveTip = git(q.repoPath, "rev-parse", "HEAD");
    c.eq("(H) on a git repo the reset answers reset true naming the adopted head, and the event's adopted trust is the repo's real checked-out branch and tip", [h.json, adopted], [{ reset: true, adopted: { branch: liveBranch, sha: liveTip } }, { branch: liveBranch, sha: liveTip }]);
    const trustKey = `mainline-branch-trust:${q.id}:primary:${liveBranch}`;
    c.eq("(H) the real branch's own trust record now holds the real tip", await readMeta(trustKey), liveTip);
    const wQ = `mainline-watermark:${q.id}:primary`;
    c.eq("(H) the watermark is written as the adopted head, not left purged", JSON.parse(await readMeta(wQ) ?? "null"), { branch: liveBranch, sha: liveTip });

    // the page sends the head it displayed; a different live checkout is refused with nothing written
    const sentinel = JSON.stringify({ branch: "sentinel", sha: hex("b") });
    const plantedTrust = hex("d");
    await plant([[wQ, sentinel], [trustKey, plantedTrust]]);
    const resetsOfQ = async () => (await c.api.get("/api/orchestration/events?kinds=mainline_moved_outside_loom")).json.filter((x) => x.detail?.projectId === q.id && x.detail?.source === "human-reset").length;
    const eventsBefore = await resetsOfQ();
    const post = (body) => c.api.post(`/api/projects/${q.id}/mainline-watermark/reset`, body);
    const STALE = "The checked-out branch changed since you loaded this page; reload and check again before re-adopting.";
    const half = await post({ expectedBranch: liveBranch });
    c.eq("(I) only one of the two expected fields is a 400", [half.status, half.json], [400, { error: "expectedBranch and expectedTip must be sent together, as strings" }]);
    const wrongBranch = await post({ expectedBranch: "some-other-branch", expectedTip: liveTip });
    c.eq("(I) a displayed branch that differs from the live checkout is a 409", [wrongBranch.status, wrongBranch.json], [409, { error: STALE }]);
    const wrongTip = await post({ expectedBranch: liveBranch, expectedTip: hex("c") });
    c.eq("(I) a displayed tip that differs from the live checkout is a 409", [wrongTip.status, wrongTip.json], [409, { error: STALE }]);
    c.eq("(I) none of the refusals wrote the watermark, the trust record or an event", [await readMeta(wQ), await readMeta(trustKey), await resetsOfQ()], [sentinel, plantedTrust, eventsBefore]);
    const matched = await post({ expectedBranch: liveBranch, expectedTip: liveTip });
    c.eq("(I) a matching displayed head is a 200 that names the adopted head and rewrites the watermark", [matched.status, matched.json, JSON.parse(await readMeta(wQ) ?? "null")], [200, { reset: true, adopted: { branch: liveBranch, sha: liveTip } }, { branch: liveBranch, sha: liveTip }]);
    git(q.repoPath, "checkout", "-q", "--detach");
    const detachedExpected = await post({ expectedBranch: liveBranch, expectedTip: liveTip });
    c.eq("(I) a displayed head while the checkout is detached is a 409 and the watermark is untouched", [detachedExpected.status, detachedExpected.json, JSON.parse(await readMeta(wQ) ?? "null")], [409, { error: STALE }, { branch: liveBranch, sha: liveTip }]);
    const detached = await post({});
    c.eq("(I) a reset with no displayed head on a detached checkout adopts nothing and purges the watermark", [detached.status, detached.json, await readMeta(wQ)], [200, { reset: true }, undefined]);
  }),
];
