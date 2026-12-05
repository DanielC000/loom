// B1 MCP round 4: sizes of default list reads (TS tests task-summary-inline-capacity, gate-history-default-limit).
import { randomUUID } from "node:crypto";
import { rebootManager } from "../lib/legacy-db.mjs";
import { S, own } from "../lib/runner.mjs";

export default [
  S("mcp-tasks-list-default-rows-are-bodyless-summaries-with-room-for-a-hundred-inline", "tasks_list with no arguments over 50 cards with 131-character titles answers bare newline-delimited rows with every card and no body, each row small enough that at least 100 of them fit inside the 48000-character inline budget", ["tasks_list"], async (c) => {
    const p = await c.project(c.uniq("cap"));
    const sess = await c.session((await c.agent(p.id)).id);
    const T = c.mcp(sess);
    await T.init();
    const TITLE = "fix(orchestration): a representative card title, sized to Loom own measured average card-title length, for this capacity guard test";
    c.eq("(setup) the title is the 131-character average", TITLE.length, 131);
    for (let i = 0; i < 50; i++) { const r = await c.api.post(`/api/projects/${p.id}/tasks`, { title: TITLE, body: "b" }); if (r.status !== 201) throw new Error(`task ${r.status}`); }
    const r = await T.rpc("tools/call", { name: "tasks_list", arguments: {} });
    const text = (r.json?.result?.content ?? []).filter((x) => x.type === "text").map((x) => x.text).join("");
    c.check("(1) the response is bare newline-delimited rows, not a spill pointer or a completeness envelope", !text.includes("rowsFile") && !text.startsWith('{"rows":'), text.slice(0, 120));
    const lines = text.split("\n").filter(Boolean);
    c.eq("(2) all 50 cards are present", lines.length, 50);
    const rows = lines.map((l) => JSON.parse(l));
    c.check("(3) no row carries a body", rows.every((x) => x.body === undefined), "");
    const perRow = text.length / lines.length;
    c.check("(4) at least 100 rows fit inline in the 48000-character budget", Math.floor(48000 / perRow) >= 100, `${perRow.toFixed(1)} chars per row`);
  }),

  own("mcp-gate-history-default-page-is-25-rows-that-fit-inline-and-narrower-fields-fit-more-per-page", "gate_history with no limit answers a page of 25 rows with the full total and a next offset, the page staying inside the inline budget, while limit 100 with fields outcome and durationMs still answers all 100 rows far smaller than whole rows", ["gate_history"], async (c) => {
    const mgr = await c.manager();
    const worker = await c.worker(mgr, { title: "feat(judge): gate history worker" });
    const mgrId = mgr.sess.id;
    const ROWS = 110;
    await rebootManager(c, mgr, (db) => {
      const ins = db.prepare("INSERT INTO orchestration_events (id, ts, manager_session_id, worker_session_id, task_id, kind, detail_json) VALUES (?, ?, ?, ?, ?, 'build_gate', ?)");
      for (let i = 0; i < ROWS; i++) ins.run(randomUUID(), new Date(Date.now() - (ROWS - i) * 1000).toISOString(), mgrId, worker.id, worker.task.id, JSON.stringify({ opId: randomUUID(), passed: true, durationMs: 45000 + i, gateCap: 2, concurrentGates: 1, concurrentGatesMax: 2, gateCommand: "pnpm gate", reason: "r".repeat(700) }));
    });
    const call = async (args) => (await mgr.orch.call("gate_history", args)).data;
    const def = await call({});
    c.eq("(2) the page reports its own limit as 25", def.limit, 25);
    c.eq("(2) an omitted limit answers exactly 25 rows",def.items?.length, 25);
    c.eq("(2) the total still counts every row", def.total, ROWS);
    c.eq("(2) nextOffset points past the page", def.nextOffset, 25);
    c.check("(4) the default page stays under the 48000-character inline budget", JSON.stringify(def).length < 48000, String(JSON.stringify(def).length));
    const old = await call({ limit: 100 });
    c.eq("(3 setup) limit 100 answers 100 rows", old.items?.length, 100);
    c.check("(3) the 100-row page genuinely exceeds the inline budget", JSON.stringify(old).length > 48000, String(JSON.stringify(old).length));
    c.check("(4) the default page is far smaller than the 100-row page", JSON.stringify(def).length < JSON.stringify(old).length / 2, `${JSON.stringify(def).length} vs ${JSON.stringify(old).length}`);
    const projected = await call({ limit: 100, fields: ["outcome", "durationMs"] });
    c.eq("(5) fields still answers all 100 requested rows", projected.items?.length, 100);
    c.check("(5) the projected page is far smaller than the whole-row page", JSON.stringify(projected).length < JSON.stringify(old).length / 4, `${JSON.stringify(projected).length} vs ${JSON.stringify(old).length}`);
  }),

  S("mcp-lead-list-all-tasks-spills-an-oversized-page-as-ndjson-and-counts-only-answers-exact-totals", "the Lead's list_all_tasks over a 106-card backlog with long titles answers a file pointer carrying the whole pagination envelope, the file holding one task per line under the Lead's own scratch directory, while a small board stays a bare array and countsOnly answers exact column and priority totals on both list_all_tasks and the in-project tasks_list", ["list_all_tasks", "tasks_list"], async (c) => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const { lead } = await import("../lib/surfaces.mjs");
    const L = await lead(c);
    const N = 106;
    const p = await c.project(c.uniq("lat"));
    const small = await c.project(c.uniq("lat-small"));
    const title = (i) => `Card ${i}: ${"lorem ipsum board triage detail ".repeat(12)}MARKER-${String(i).padStart(3, "0")}`;
    const ids = [];
    for (let i = 0; i < N; i++) {
      const r = await c.api.post(`/api/projects/${p.id}/tasks`, { title: title(i), body: "", priority: i % 3 === 0 ? "p1" : "p2" });
      if (r.status !== 201) throw new Error(`task ${r.status} ${r.text}`);
      ids.push(r.json.id);
    }
    for (const [t, pr] of [["in review", "p0"], ["in review 2", "p3"]]) {
      const r = (await c.api.post(`/api/projects/${p.id}/tasks`, { title: t, body: "", priority: pr })).json;
      c.status("(setup) a review card moves", await c.api.post(`/api/tasks/${r.id}`, { columnKey: "review" }), 200);
    }
    const s = (await c.api.post(`/api/projects/${small.id}/tasks`, { title: "tiny", body: "" })).json;

    const big = await L.call("list_all_tasks", { projectId: p.id, columns: ["backlog"], limit: 200 });
    c.check("(A) the oversized read is a file pointer, not bare tasks", typeof big.rowsFile === "string" && big.tasks === undefined, JSON.stringify(Object.keys(big)));
    c.check("(A) the pointer carries rowsChars, rowCount and a note", typeof big.rowsChars === "number" && big.rowCount === N && typeof big.note === "string", JSON.stringify(big).slice(0, 300));
    c.eq("(A) the pagination envelope survives the spill", [big.total, big.returned, big.offset, big.nextOffset], [N, N, 0, null]);
    c.check("(A) the file lies under the Lead's own scratch directory", path.resolve(big.rowsFile).startsWith(path.resolve(c.daemon.loomHome, "tmp", "scratch", L.sess.id) + path.sep), big.rowsFile);
    const text = fs.readFileSync(big.rowsFile, "utf8");
    c.eq("(A) the file's byte length is rowsChars", Buffer.byteLength(text, "utf8"), big.rowsChars);
    const lines = text.split("\n").filter(Boolean);
    c.eq("(A) the file has one real line per task", lines.length, N);
    const parsed = lines.map((l) => JSON.parse(l));
    c.check("(A) every line parses as a task row and all seeded cards are present", ids.every((id) => parsed.some((r) => r.id === id)), "");
    c.check("(A) a grep for one marker finds exactly its own line", lines.filter((l) => l.includes("MARKER-057")).length === 1, "");

    const smallRead = await L.call("list_all_tasks", { projectId: small.id });
    c.check("(B) a small board answers a bare array of one row with no spill fields", Array.isArray(smallRead) && smallRead.length === 1 && smallRead[0].id === s.id && !("rowsFile" in smallRead[0]), JSON.stringify(smallRead).slice(0, 200));

    const counts = await L.call("list_all_tasks", { projectId: p.id, countsOnly: true });
    c.check("(C) countsOnly answers no rows and no file", counts.tasks === undefined && counts.rowsFile === undefined, JSON.stringify(counts).slice(0, 200));
    c.eq("(C) the total is the full matching set, past the row cap", counts.total, N + 2);
    c.eq("(C) byColumn is exact", [counts.byColumn?.backlog, counts.byColumn?.review], [N, 2]);
    const p1 = Array.from({ length: N }, (_, i) => i).filter((i) => i % 3 === 0).length;
    c.eq("(C) byPriority is exact", [counts.byPriority?.p1, counts.byPriority?.p2, counts.byPriority?.p0, counts.byPriority?.p3], [p1, N - p1, 1, 1]);
    const all = await L.call("list_all_tasks", { countsOnly: true });
    c.check("(C) with no projectId the total sums across projects", all.total >= N + 3, JSON.stringify(all).slice(0, 200));

    const sess = await c.session((await c.agent(p.id)).id);
    const T = c.mcp(sess); await T.init();
    const ip = (await T.call("tasks_list", { countsOnly: true })).data;
    c.check("(D) tasks_list countsOnly matches the per-project counts", ip.total === N + 2 && ip.byColumn?.backlog === N && ip.byColumn?.review === 2, JSON.stringify(ip).slice(0, 200));
    const ipf = (await T.call("tasks_list", { countsOnly: true, columns: ["review"] })).data;
    c.check("(D) tasks_list countsOnly respects the columns filter", ipf.total === 2 && ipf.byColumn?.review === 2 && ipf.byColumn?.backlog === undefined, JSON.stringify(ipf).slice(0, 200));
    const rows = await L.call("list_all_tasks", { projectId: small.id });
    c.check("(E) omitting countsOnly still answers rows", Array.isArray(rows) && rows.length === 1, "");
  }),
];
