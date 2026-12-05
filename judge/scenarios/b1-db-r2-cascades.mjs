// B1 DB round 2, what a delete takes with it and what a read records: the per-session board-read snapshot (app_meta `board_read:<session>:<project>`) and the mainline ledger/trust rows of a deleted project
// (TS tests tasks-list-records-board-read, board-read-purged-on-session-removal, mainline-ledger-delete-project). The rows the routes cannot create (a landing's ledger rows, a snapshot of a session that is
// already gone) are written by hand into the DB the judge owns while its daemon is stopped; the key shapes are the TS reference's own.
import { downgradeAndBoot, openRead, rebootManager } from "../lib/legacy-db.mjs";
import { waitFor } from "../lib/client.mjs";
import { own as S } from "../lib/runner.mjs";

const keysLike = (c, prefix) => { const db = openRead(c.daemon.loomHome); try { return db.prepare("SELECT key FROM app_meta WHERE key LIKE ? ESCAPE '\\' ORDER BY key").all(`${prefix.replace(/[\\%_]/g, "\\$&")}%`).map((r) => r.key); } finally { db.close(); } };
const snapshotOf = (c, sid, pid) => { const db = openRead(c.daemon.loomHome); try { const row = db.prepare("SELECT value FROM app_meta WHERE key = ?").get(`board_read:${sid}:${pid}`); return row ? JSON.parse(row.value) : null; } finally { db.close(); } };
const count = (c, sql, ...args) => { const db = openRead(c.daemon.loomHome); try { return db.prepare(sql).get(...args)?.n ?? null; } finally { db.close(); } };
const card = async (c, pid, title, columnKey) => (await c.api.post(`/api/projects/${pid}/tasks`, { title, columnKey })).json;
const reattach = async (c, mgr) => {
  await waitFor(() => { const b = c.bootOf(mgr.sess.id); return b && Object.values(b.mcpServers).every((u) => u.includes(`:${c.daemon.port}/`)) ? b : null; }, { what: "manager engine boot on the new port", timeoutMs: 40000 });
  mgr.orch = c.mcp(mgr.sess, "loom-orchestration");
  await mgr.orch.init();
};
const archived = async (c, id) => waitFor(async () => ((await c.api.get(`/api/archived-sessions/${id}`)).status === 200 ? true : null), { what: `session ${id} archived` });

export default [
  S("db-board-read-snapshot-is-recorded-by-a-manager-tasks-list-only", "a manager's tasks_list records one board-read snapshot of the WHOLE non-terminal board under its session and project, whatever filter the call carried; a worker's call and a countsOnly call record nothing", ["tasks_list"], async (c) => {
    const mgr = await c.manager();
    const a = await card(c, mgr.p.id, "todo card", "todo");
    const b = await card(c, mgr.p.id, "doing card", "in_progress");
    const done = await card(c, mgr.p.id, "finished card", "done");
    const tl = c.mcp(mgr.sess, "loom-tasks");
    await tl.init();
    c.eq("(setup) before any tasks_list call the manager has no snapshot", keysLike(c, `board_read:${mgr.sess.id}:`), []);
    const filtered = await tl.call("tasks_list", { columns: ["todo"] });
    c.check("(setup) the filtered call answered", !filtered.isError, JSON.stringify(filtered.data).slice(0, 200));
    c.eq("a filtered call records exactly one snapshot, under this session and project", keysLike(c, `board_read:${mgr.sess.id}:`), [`board_read:${mgr.sess.id}:${mgr.p.id}`]);
    const snap = snapshotOf(c, mgr.sess.id, mgr.p.id);
    c.eq("the snapshot holds every non-terminal card the filter excluded and no terminal card", [Object.keys(snap?.cards ?? {}).includes(a.id), Object.keys(snap?.cards ?? {}).includes(b.id), Object.keys(snap?.cards ?? {}).includes(done.id)], [true, true, false]);
    c.eq("each snapshot card carries its column, priority and title", snap?.cards?.[b.id] && Object.keys(snap.cards[b.id]).sort(), ["columnKey", "priority", "title"]);
    c.eq("the card's column and title are the stored ones", [snap?.cards?.[b.id]?.columnKey, snap?.cards?.[b.id]?.title], ["in_progress", "doing card"]);
    c.eq("the snapshot is stamped with a time", typeof snap?.at, "string");

    const w = await c.worker(mgr);
    const wl = await w.mcp("loom-tasks");
    const wr = await wl.call("tasks_list", {});
    c.check("(setup) a worker's tasks_list answered", !wr.isError, JSON.stringify(wr.data).slice(0, 200));
    c.eq("a worker's tasks_list records no snapshot", keysLike(c, `board_read:${w.id}:`), []);

    const other = await c.manager();
    const tl2 = c.mcp(other.sess, "loom-tasks");
    await tl2.init();
    const counts = await tl2.call("tasks_list", { countsOnly: true });
    c.check("(setup) the countsOnly call answered", !counts.isError, JSON.stringify(counts.data).slice(0, 200));
    c.eq("a countsOnly call records no snapshot", keysLike(c, `board_read:${other.sess.id}:`), []);
    await tl2.call("tasks_list", {});
    c.eq("(control) a full call from the same manager does record one", keysLike(c, `board_read:${other.sess.id}:`), [`board_read:${other.sess.id}:${other.p.id}`]);
  }),

  S("db-board-read-snapshots-are-purged-with-their-session", "a retired session's board-read snapshots never outlive it, whichever way it goes: archived when its engine exits, permanently deleted from the archive, or taken by an agent or project delete; a live session's snapshot survives all four", ["DELETE /api/sessions/:id/archive", "DELETE /api/agents/:id", "DELETE /api/projects/:id/permanent"], async (c) => {
    const live = await c.manager();
    const liveKey = `board_read:${live.sess.id}:${live.p.id}`;

    const arch = await c.manager();
    const archTl = c.mcp(arch.sess, "loom-tasks");
    await archTl.init();
    await archTl.call("tasks_list", {});
    c.eq("(positive control) the manager about to be archived has a snapshot", keysLike(c, `board_read:${arch.sess.id}:`), [`board_read:${arch.sess.id}:${arch.p.id}`]);
    c.status("stopping it hard", await c.api.post(`/api/sessions/${arch.sess.id}/stop`, { mode: "hard" }), 200);
    await archived(c, arch.sess.id);
    c.eq("archiving it purged its snapshot", keysLike(c, `board_read:${arch.sess.id}:`), []);

    const p1 = await c.project();
    const p2 = await c.project();
    const aDel = await c.agent(p1.id);
    const aAgent = await c.agent(p1.id);
    const aProj = await c.agent(p2.id);
    const sess = {};
    for (const [name, agent] of [["del", aDel], ["agent", aAgent], ["proj", aProj]]) {
      sess[name] = await c.session(agent.id);
      await c.api.post(`/api/sessions/${sess[name].id}/stop`, { mode: "hard" });
      await archived(c, sess[name].id);
    }
    const snap = (sid, pid) => [`board_read:${sid}:${pid}`, JSON.stringify({ at: "2026-03-01T00:00:00.000Z", cards: {} })];
    await rebootManager(c, live, (db) => {
      const ins = db.prepare("INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, '2026-03-01T00:00:00.000Z')");
      ins.run(...snap(sess.del.id, p1.id));
      ins.run(...snap(sess.del.id, p2.id));
      ins.run(...snap(sess.agent.id, p1.id));
      ins.run(...snap(sess.proj.id, p2.id));
    });
    const liveTl = c.mcp(live.sess, "loom-tasks");
    await liveTl.init();
    await liveTl.call("tasks_list", {});
    c.eq("(setup, after the restart that wrote the rows) the live manager's snapshot exists", keysLike(c, liveKey), [liveKey]);
    const left = (sid) => keysLike(c, `board_read:${sid}:`);
    c.eq("(setup) the three stopped sessions carry snapshots, one of them for two projects", [left(sess.del.id).length, left(sess.agent.id).length, left(sess.proj.id).length], [2, 1, 1]);
    c.status("deleting an archived session permanently", await c.api.del(`/api/sessions/${sess.del.id}/archive`), 200);
    c.eq("it purges the snapshots of every project the session read, not one exact key", left(sess.del.id), []);
    const agentDel = await c.api.del(`/api/agents/${aAgent.id}`);
    c.eq("deleting the agent removes its session", [agentDel.status, agentDel.json?.deleted?.sessions], [200, 1]);
    c.eq("and the session's snapshot", left(sess.agent.id), []);
    const projDel = await c.api.del(`/api/projects/${p2.id}/permanent`);
    c.status("deleting the project permanently", projDel, 200);
    c.eq("it takes its sessions' snapshots with it", left(sess.proj.id), []);
    c.eq("the live manager's snapshot survived all four", keysLike(c, liveKey), [liveKey]);
  }),

  S("db-deleting-a-project-takes-its-mainline-ledger-and-trust-keys", "permanently deleting a project that has landed commits succeeds and removes its ledger rows and every mainline app_meta key it owns (watermark, trust, branch-gone boundary), while a sibling project's rows and a project that never landed are untouched", ["DELETE /api/projects/:id/permanent"], async (c) => {
    const gone = await c.project();
    const keep = await c.project();
    const empty = await c.project();
    const sha = (ch) => ch.repeat(40);
    await downgradeAndBoot(c, (db) => {
      const ledger = db.prepare("INSERT INTO mainline_landed_commits (project_id, repo_key, branch, tip, base, landed_at) VALUES (?, 'primary', 'main', ?, ?, '2026-03-01T00:00:00.000Z')");
      const meta = db.prepare("INSERT INTO app_meta (key, value, updated_at) VALUES (?, ?, '2026-03-01T00:00:00.000Z')");
      for (const [p, t, b] of [[gone, "c", "d"], [keep, "a", "b"]]) {
        ledger.run(p.id, sha(t), sha(b));
        meta.run(`mainline-branch-trust:${p.id}:primary:main`, sha(t));
        meta.run(`mainline-watermark:${p.id}:primary`, JSON.stringify({ branch: "main", sha: sha(t) }));
        meta.run(`gone-branch-ledger-boundary:${p.id}:primary`, sha(b));
      }
    });
    const rows = (p) => count(c, "SELECT COUNT(*) AS n FROM mainline_landed_commits WHERE project_id = ?", p.id);
    const metaKeys = (p) => ["mainline-branch-trust:", "mainline-watermark:", "gone-branch-ledger-boundary:"].flatMap((k) => keysLike(c, `${k}${p.id}:`));
    c.eq("(setup) both landed projects have a ledger row and three mainline keys", [rows(gone), metaKeys(gone).length, rows(keep), metaKeys(keep).length], [1, 3, 1, 3]);
    const del = await c.api.del(`/api/projects/${gone.id}/permanent`);
    c.status("deleting the landed project", del, 200);
    c.eq("its ledger row is gone, not orphaned", rows(gone), 0);
    c.eq("its trust, watermark and branch-gone boundary keys are gone", metaKeys(gone), []);
    c.eq("the sibling project's ledger row and keys are untouched", [rows(keep), metaKeys(keep).length, count(c, "SELECT tip AS n FROM mainline_landed_commits WHERE project_id = ?", keep.id)], [1, 3, sha("a")]);
    c.status("a project that never landed deletes cleanly", await c.api.del(`/api/projects/${empty.id}/permanent`), 200);
  }),

  S("db-deleting-an-agent-keeps-durable-audit-events-and-drops-bookkeeping", "deleting an agent removes its sessions' bookkeeping events but keeps the durable-audit ones, which stay findable by project through the project id stamped on them and invisible to another project; deleting a whole project wipes both", ["DELETE /api/agents/:id", "DELETE /api/projects/:id/permanent", "events_search"], async (c) => {
    const reader = await c.manager();
    const other = await c.manager();
    const old = await c.agent(reader.p.id);
    const oldSess = await c.session(old.id);
    const doomed = await c.project();
    const doomedAgent = await c.agent(doomed.id);
    const doomedSess = await c.session(doomedAgent.id);
    for (const s of [oldSess, doomedSess]) { await c.api.post(`/api/sessions/${s.id}/stop`, { mode: "hard" }); await archived(c, s.id); }
    const ids = { report: c.uniq("ev-report"), gate: c.uniq("ev-gate"), doomedGate: c.uniq("ev-doomed") };
    await downgradeAndBoot(c, (db) => {
      const ins = db.prepare("INSERT INTO orchestration_events (id, ts, manager_session_id, kind, detail_json, seq) VALUES (?, '2026-03-01T00:00:00.000Z', ?, ?, ?, ?)");
      ins.run(ids.report, oldSess.id, "worker_report", JSON.stringify({ ok: true }), 900001);
      ins.run(ids.gate, oldSess.id, "worker_gate", JSON.stringify({ passed: true, projectId: reader.p.id }), 900002);
      ins.run(ids.doomedGate, doomedSess.id, "worker_gate", JSON.stringify({ passed: true, projectId: doomed.id }), 900003);
    });
    for (const m of [reader, other]) await reattach(c, m);
    const rowIds = () => { const db = openRead(c.daemon.loomHome); try { return db.prepare("SELECT id FROM orchestration_events WHERE id IN (?, ?, ?) ORDER BY id").all(ids.report, ids.gate, ids.doomedGate).map((r) => r.id).sort(); } finally { db.close(); } };
    c.eq("(setup) the three hand-written events are stored", rowIds(), Object.values(ids).sort());
    const search = async (mgr) => (await mgr.orch.call("events_search", { kind: ["worker_gate"], sessionId: oldSess.id })).data;
    c.eq("(setup) before the delete the project's own manager sees the durable event", (await search(reader)).events?.map((e) => e.id), [ids.gate]);
    const del = await c.api.del(`/api/agents/${old.id}`);
    c.eq("deleting the agent removes its stopped session", [del.status, del.json?.deleted?.sessions], [200, 1]);
    c.eq("its bookkeeping event is gone and its durable-audit event survives with a dangling session", rowIds(), [ids.gate, ids.doomedGate].sort());
    const kept = (await search(reader)).events?.find((e) => e.id === ids.gate);
    c.eq("the surviving event is still found by its own project's manager and resolves to that project", [kept?.kind, kept?.projectId], ["worker_gate", reader.p.id]);
    c.eq("another project's manager does not see it", (await search(other)).events, []);
    c.status("deleting the other project permanently", await c.api.del(`/api/projects/${doomed.id}/permanent`), 200);
    c.eq("a project delete is the one full wipe: its durable event goes too and the survivor stays", rowIds(), [ids.gate]);
  }),

  S("db-question-of-a-gone-session-reads-orphaned-and-goes-with-its-session", "a pending Request reads sessionOrphaned only when its asker is gone for good (resumability dead), not when it is merely stopped and resumable; deleting the asking session or its whole project removes the Request instead of failing on the foreign key", ["GET /api/questions", "GET /api/questions/:id", "DELETE /api/sessions/:id/archive", "DELETE /api/projects/:id/permanent"], async (c) => {
    const resumable = await c.manager();
    const dead = await c.manager();
    const inProject = await c.manager();
    const ask = async (m, title) => (await m.orch.call("question_ask", { title, body: "judge" })).data.questionId;
    const q = { resumable: await ask(resumable, "asker resumable"), dead: await ask(dead, "asker dead"), project: await ask(inProject, "asker in a doomed project") };
    for (const m of [resumable, dead, inProject]) { await c.api.post(`/api/sessions/${m.sess.id}/stop`, { mode: "hard" }); await archived(c, m.sess.id); }
    await downgradeAndBoot(c, (db) => { db.prepare("UPDATE sessions SET resumability = 'dead' WHERE id = ?").run(dead.sess.id); });
    const read = async (id) => { const r = (await c.api.get(`/api/questions/${id}`)).json; return [r.sessionLive, r.sessionOrphaned]; };
    c.eq("a stopped session that can still resume is neither live nor orphaned", await read(q.resumable), [false, false]);
    c.eq("a session known dead is not live and is orphaned", await read(q.dead), [false, true]);
    const list = (await c.api.get("/api/questions")).json;
    c.eq("the list read agrees with the single read for both", [q.resumable, q.dead].map((id) => { const r = list.find((x) => x.id === id); return [r?.sessionLive, r?.sessionOrphaned]; }), [[false, false], [false, true]]);
    const del = await c.api.del(`/api/sessions/${dead.sess.id}/archive`);
    c.status("deleting the dead asker's archived session", del, 200);
    c.eq("its pending Request went with it", (await c.api.get(`/api/questions/${q.dead}`)).status, 404);
    c.eq("another asker's Request is untouched", (await c.api.get(`/api/questions/${q.resumable}`)).status, 200);
    c.status("deleting a project whose session has a pending Request", await c.api.del(`/api/projects/${inProject.p.id}/permanent`), 200);
    c.eq("the project and its Request are gone", [(await c.api.get("/api/projects")).json.some((x) => x.id === inProject.p.id), (await c.api.get(`/api/questions/${q.project}`)).status], [false, 404]);
  }),

  S("db-companion-unbind-clears-that-channels-allowlist-codes-and-the-sessions-grants", "a per-channel companion unbind clears only that channel's allowed senders and unredeemed pairing codes (the other channel's and another session's survive) and keeps the capability grants; a full unbind clears the codes, senders and grants of that session alone, is safe to repeat, and a re-bind starts with no allowlist and no grants; deleting a project removes the grants scoped to it", ["DELETE /api/companion/bindings/:sessionId", "POST /api/companion/allowed-senders", "POST /api/companion/pairing", "POST /api/companion/:sessionId/grants"], async (c) => {
    const provision = async () => { const r = await c.api.post("/api/companion/provision", { name: c.uniq("comp") }); if (r.status !== 201) throw new Error(`provision failed ${r.status}: ${r.text}`); return r.json.sessionId; };
    const sid = await provision();
    const other = await provision();
    const bind = (sessionId, channel, chatId) => c.api.post("/api/companion/bindings", { sessionId, channel, chatId, scope: "group" });
    c.status("(setup) the companion's telegram group binding", await bind(sid, "telegram", "-1001000000001"), 201);
    c.status("(setup) its in-app binding", await bind(sid, "in-app", sid), 201);
    c.status("(setup) another companion's telegram binding", await bind(other, "telegram", "-1001000000002"), 201);
    const sender = (sessionId, channel, senderId) => c.api.post("/api/companion/allowed-senders", { sessionId, channel, senderId, label: senderId });
    for (const [s, ch, who] of [[sid, "telegram", "alice"], [sid, "in-app", "bob"], [other, "telegram", "carol"]]) c.status(`(setup) allowed sender ${who}`, await sender(s, ch, who), 201);
    const allowed = async (s) => (await c.api.get(`/api/companion/allowed-senders?sessionId=${s}`)).json.map((x) => `${x.channel}:${x.senderId}`).sort();
    const code = async (s) => { const r = await c.api.post("/api/companion/pairing", { sessionId: s, grantType: "group-sender" }); if (r.status !== 201) throw new Error(`pairing ${r.status}`); return r.json.codeId; };
    const codeIds = { tg: await code(sid), other: await code(other) };
    const proj = await c.project();
    const grant = (s, body) => c.api.post(`/api/companion/${s}/grants`, body);
    c.status("(setup) an unscoped grant", await grant(sid, { capability: "session-status" }), 201);
    c.status("(setup) a grant scoped to a project that is later deleted", await grant(other, { capability: "session-status", projectId: proj.id }), 201);
    const grants = async (s) => (await c.api.get(`/api/companion/${s}/grants`)).json.grants.map((g) => [g.capability, g.projectId ?? null]);
    await downgradeAndBoot(c, (db) => {
      db.prepare("INSERT INTO companion_pairing_codes (code_id, session_id, channel, grant_type, code_hash, code_salt, minted_at, expires_at) SELECT ?, session_id, 'in-app', grant_type, code_hash, code_salt, minted_at, expires_at FROM companion_pairing_codes WHERE code_id = ?").run("in-app-code", codeIds.tg);
    });
    codeIds.app = "in-app-code";
    const codes = () => { const db = openRead(c.daemon.loomHome); try { return db.prepare("SELECT code_id FROM companion_pairing_codes WHERE code_id IN (?, ?, ?)").all(codeIds.tg, codeIds.app, codeIds.other).map((r) => r.code_id).sort(); } finally { db.close(); } };
    c.eq("(setup) three unredeemed codes are stored: telegram and in-app for one session, telegram for the other", codes(), Object.values(codeIds).sort());
    c.eq("(setup) both sessions' allowlists and the first session's grant are as set", [await allowed(sid), await allowed(other), await grants(sid)], [["in-app:bob", "telegram:alice"], ["telegram:carol"], [["session-status", null]]]);

    c.status("unbinding telegram only", await c.api.del(`/api/companion/bindings/${sid}?channel=telegram`), 200);
    c.eq("only that channel's allowed sender is gone", [await allowed(sid), await allowed(other)], [["in-app:bob"], ["telegram:carol"]]);
    c.eq("only that channel's code is gone; the other channel's and the other session's survive", codes(), [codeIds.app, codeIds.other].sort());
    c.eq("the grant is kept: the companion is still reachable in-app", await grants(sid), [["session-status", null]]);

    c.status("a full unbind", await c.api.del(`/api/companion/bindings/${sid}`), 200);
    c.eq("it clears the session's remaining sender and code and leaves the other session's", [await allowed(sid), await allowed(other), codes()], [[], ["telegram:carol"], [codeIds.other]]);
    c.eq("and clears its grants", await grants(sid), []);
    c.status("repeating the full unbind is a no-op", await c.api.del(`/api/companion/bindings/${sid}`), 200);
    c.status("a re-bind of the same telegram group", await bind(sid, "telegram", "-1001000000001"), 201);
    c.eq("starts with no allowlist and no resurrected grant", [await allowed(sid), await grants(sid)], [[], []]);

    c.eq("(setup) the project-scoped grant is still there", await grants(other), [["session-status", proj.id]]);
    c.status("deleting the project that grant names", await c.api.del(`/api/projects/${proj.id}/permanent`), 200);
    c.eq("the grant scoped to the deleted project is gone", await grants(other), []);
  }),

  S("db-delivered-credentials-rotation-picks-one-effective-row-and-revokes-by-variable", "of several live deliveries for one variable the newest is effective and each older one names it as shadowedBy; revoking any one revokes every live sibling of that variable and nothing else, a second revoke of the same row is refused naming its state, and revoked rows report neither effective nor shadowed", ["POST /api/questions/:id/answer", "GET /api/projects/:id/delivered-credentials", "POST /api/credentials/:id/revoke"], async (c) => {
    const mgr = await c.manager();
    const give = async (envVar, secret) => {
      const q = (await mgr.orch.call("question_ask", { type: "credential", title: `cred ${envVar}`, body: "b", envVar })).data.questionId;
      c.status(`(setup) the owner answers the ${envVar} credential`, await c.api.post(`/api/questions/${q}/answer`, { secret }), 200);
      return q;
    };
    const list = async () => (await c.api.get(`/api/projects/${mgr.p.id}/delivered-credentials`)).json;
    const row = async (q) => (await list()).find((d) => d.sourceQuestionId === q);
    const single = await give("SINGLE_VAR", "sk-single");
    c.eq("a variable with one delivery: it is effective and shadowed by nothing", [(await row(single)).effective, (await row(single)).shadowedBy], [true, null]);

    const older = await give("ROT_VAR", "sk-old");
    await new Promise((r) => setTimeout(r, 15));
    const newer = await give("ROT_VAR", "sk-new");
    const [o, n] = [await row(older), await row(newer)];
    c.eq("both rotation rows are live", [o.revokedAt, n.revokedAt], [null, null]);
    c.eq("the older one is shadowed by the newer one's id", [o.effective, o.shadowedBy], [false, n.id]);
    c.eq("the newer one is effective and shadowed by nothing", [n.effective, n.shadowedBy], [true, null]);

    const unrelated = await give("UNRELATED_VAR", "sk-other");
    const revoke = await c.api.post(`/api/credentials/${o.id}/revoke`, { reason: "rotation test" });
    c.eq("revoking the older row answers with both live siblings of the variable", [revoke.status, (revoke.json ?? []).map((r) => r.id).sort()], [200, [o.id, n.id].sort()]);
    c.eq("each returned row is revoked and no longer effective", (revoke.json ?? []).map((r) => [r.revokedAt !== null, r.effective]), [[true, false], [true, false]]);
    const [o2, n2] = [await row(older), await row(newer)];
    c.eq("re-reading shows both revoked, neither effective nor shadowed", [o2.revokedAt !== null, n2.revokedAt !== null, o2.effective, n2.effective, o2.shadowedBy, n2.shadowedBy], [true, true, false, false, null, null]);
    const u = await row(unrelated);
    c.eq("(negative control) the unrelated variable in the same project is still live and effective", [u.revokedAt, u.effective], [null, true]);
    const again = await c.api.post(`/api/credentials/${o.id}/revoke`, { reason: "second click" });
    c.eq("revoking an already revoked row is refused naming its state", [again.status, /already revoked/i.test(again.json?.error ?? "")], [409, true]);
  }),

  S("db-delivered-credentials-outlive-their-asking-session-and-agent-but-not-their-project", "a delivered credential keeps delivering, unrevoked and byte-for-byte the same sealed value, after the session or the agent that asked for it is deleted (its Request goes, the delivery stays); deleting the whole project removes it", ["DELETE /api/sessions/:id/archive", "DELETE /api/agents/:id", "DELETE /api/projects/:id/permanent", "GET /api/projects/:id/delivered-credentials"], async (c) => {
    const rows = (pid) => (c.api.get(`/api/projects/${pid}/delivered-credentials`)).then((r) => r.json);
    const sealed = (id) => { const db = openRead(c.daemon.loomHome); try { return db.prepare("SELECT secret_blob AS b FROM delivered_credentials WHERE id = ?").get(id)?.b ?? null; } finally { db.close(); } };
    const prep = async (envVar) => {
      const mgr = await c.manager();
      const q = (await mgr.orch.call("question_ask", { type: "credential", title: `cred ${envVar}`, body: "b", envVar })).data.questionId;
      c.status(`(setup) the owner answers ${envVar}`, await c.api.post(`/api/questions/${q}/answer`, { secret: `sk-${envVar}` }), 200);
      const all = await rows(mgr.p.id);
      const [d] = all;
      c.eq(`(setup) exactly one live delivery for ${envVar}, with sealed bytes`, [all.length, d?.credentialEnvVar, d?.revokedAt, typeof sealed(d?.id)], [1, envVar, null, "string"]);
      await c.api.post(`/api/sessions/${mgr.sess.id}/stop`, { mode: "hard" });
      await archived(c, mgr.sess.id);
      return { mgr, q, d, before: sealed(d.id) };
    };
    const a = await prep("A_VAR");
    c.status("deleting the asking session from the archive", await c.api.del(`/api/sessions/${a.mgr.sess.id}/archive`), 200);
    const aAfter = await rows(a.mgr.p.id);
    c.eq("the session's Request is gone", (await c.api.get(`/api/questions/${a.q}`)).status, 404);
    c.eq("the delivery survives: same row, still unrevoked, same sealed bytes", [aAfter.length, aAfter[0]?.id === a.d.id, aAfter[0]?.revokedAt, sealed(a.d.id) === a.before], [1, true, null, true]);
    const b = await prep("B_VAR");
    const del = await c.api.del(`/api/agents/${b.mgr.agent.id}`);
    c.eq("deleting the asking agent removes its session", [del.status, del.json?.deleted?.sessions], [200, 1]);
    const bAfter = await rows(b.mgr.p.id);
    c.eq("the Request is gone and the delivery survives unrevoked", [(await c.api.get(`/api/questions/${b.q}`)).status, bAfter.length, bAfter[0]?.revokedAt], [404, 1, null]);
    const p = await prep("C_VAR");
    c.status("deleting the whole project", await c.api.del(`/api/projects/${p.mgr.p.id}/permanent`), 200);
    c.eq("its delivery row went with it", sealed(p.d.id), null);
  }),
];
