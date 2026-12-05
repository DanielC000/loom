// fs-git B1 round 3: how an oversized card read or write is handed back as a file under the calling session's scratch directory (TS tests
// tasks-get-body-spill, tasks-get-excerpt-spill-key, tasks-list-ndjson-spill, tasks-write-body-spill). The cards are made through the board REST
// routes or the tools themselves; the file a result points at is read from the judge's own LOOM_HOME.
import fs from "node:fs";
import path from "node:path";
import { S } from "../lib/runner.mjs";
import { lead } from "../lib/surfaces.mjs";

/** The inline budget in characters (the TS spill's own constant); every fixture here is far past it. */
const BUDGET = 48000;
const LINE = "y".repeat(200);
const bigBody = (tag, n = 275) => Array.from({ length: n }, (_, i) => `${LINE}-${tag}${i}`).join("\n");
const scratchOf = (c, sess) => path.resolve(c.daemon.loomHome, "tmp", "scratch", sess.id) + path.sep;
const inScratch = (c, sess, file) => path.resolve(file).startsWith(scratchOf(c, sess));
const read = (f) => fs.readFileSync(f, "utf8");

/** A plain session on a fresh project with a loom-tasks client; `card(title, body)` makes a card through the board route. */
async function tasksSession(c) {
  const p = await c.project(c.uniq("spill"));
  const sess = await c.session((await c.agent(p.id)).id);
  const T = c.mcp(sess);
  await T.init();
  const call = async (tool, args = {}) => (await T.call(tool, args)).data;
  const text = async (tool, args = {}) => (await T.call(tool, args)).raw?.result?.content?.[0]?.text ?? "";
  const card = async (title, body) => {
    const r = await c.api.post(`/api/projects/${p.id}/tasks`, { title, body });
    if (r.status !== 201) throw new Error(`card create failed ${r.status}: ${r.text.slice(0, 200)}`);
    return r.json;
  };
  return { p, sess, T, call, text, card };
}

export default [
  S("mcp-tasks-get-spills-an-oversized-body-as-title-blank-line-body-keyed-by-the-card-and-leaves-a-small-read-inline", "tasks_get on a card whose body is far past the inline budget keeps the card's other fields inline and answers bodyFile, bodyChars and a note instead of body, the file lies under the caller's own scratch directory and holds the title, a blank line and the body byte for byte, a repeat read reuses the same file, a second oversized card gets its own file and leaves the first untouched, a small card is read inline with no pointer fields, and the Lead's project_task_get does the same on both its single and its batch path", ["tasks_get", "project_task_get"], async (c) => {
    const { p, sess, call, card } = await tasksSession(c);
    const a = await card("Big Card A", bigBody("L"));
    const b = await card("Big Card B", bigBody("B"));
    const small = await card("Small Card", "just a short body");

    const gotA = await call("tasks_get", { id: a.id });
    c.eq("(A) the card's id, title and column stay inline", [gotA.id, gotA.title, gotA.columnKey], [a.id, "Big Card A", "backlog"]);
    c.eq("(A) body is replaced by bodyFile, bodyChars and a note", [gotA.body, typeof gotA.bodyFile, typeof gotA.bodyChars, typeof gotA.note], [undefined, "string", "number", "string"]);
    c.check("(A) bodyChars is past the inline budget", gotA.bodyChars > BUDGET, gotA.bodyChars);
    c.check("(A) the file lies under the calling session's own scratch directory", inScratch(c, sess, gotA.bodyFile), gotA.bodyFile);
    const textA = read(gotA.bodyFile);
    c.eq("(A) the file is the title, a blank line and the body, byte for byte", textA, `Big Card A\n\n${bigBody("L")}`);
    c.eq("(A) bodyChars is the file's own length", gotA.bodyChars, textA.length);

    const gotSmall = await call("tasks_get", { id: small.id });
    c.eq("(B) a small card keeps its body inline with no pointer fields", [gotSmall.body, gotSmall.bodyFile, gotSmall.bodyChars, gotSmall.note], ["just a short body", undefined, undefined, undefined]);
    c.eq("(C) a repeat read of the same card reuses the same file", (await call("tasks_get", { id: a.id })).bodyFile, gotA.bodyFile);
    const gotB = await call("tasks_get", { id: b.id });
    c.check("(D) a second oversized card spills too, to a different file", typeof gotB.bodyFile === "string" && gotB.bodyChars > BUDGET && gotB.bodyFile !== gotA.bodyFile, JSON.stringify(gotB).slice(0, 200));
    c.eq("(D) the first card's file is untouched by the second card's read", read(gotA.bodyFile), `Big Card A\n\n${bigBody("L")}`);
    c.eq("(D) the second card's file holds its own text", read(gotB.bodyFile), `Big Card B\n\n${bigBody("B")}`);
    const lines = textA.split("\n");
    c.eq("(F) the file keeps the body's real lines, plus the title and the blank line", lines.length, bigBody("L").split("\n").length + 2);
    c.eq("(F) a search for one line's marker finds exactly that line", lines.filter((l) => l.includes("-L137")).length, 1);

    const L = await lead(c);
    const tp = await c.project(c.uniq("spill-target"));
    const target = (await c.api.post(`/api/projects/${tp.id}/tasks`, { title: "Big Card C", body: bigBody("C") })).json;
    const tinyTarget = (await c.api.post(`/api/projects/${tp.id}/tasks`, { title: "Small Card D", body: "tiny" })).json;
    const single = await L.call("project_task_get", { projectId: tp.id, taskId: target.id });
    c.eq("(E1) the Lead's single read spills the body", [single.body, typeof single.bodyFile], [undefined, "string"]);
    c.eq("(E1) its file is the title, a blank line and the body, under the Lead's own scratch directory", [read(single.bodyFile), inScratch(c, L.sess, single.bodyFile)], [`Big Card C\n\n${bigBody("C")}`, true]);
    const batch = await L.call("project_task_get", { projectId: tp.id, taskIds: [target.id, tinyTarget.id] });
    c.eq("(E2) the batch answers one entry per id, in order", Array.isArray(batch) && batch.map((e) => e.taskId), [target.id, tinyTarget.id]);
    c.eq("(E2) the oversized entry spills to the same file as the single read and the small one stays inline", [batch[0].task.body, batch[0].task.bodyFile === single.bodyFile, batch[1].task.body, batch[1].task.bodyFile], [undefined, true, "tiny", undefined]);
    void p;
  }),

  S("mcp-tasks-get-keys-an-excerpt-spill-apart-from-the-full-read-and-from-another-excerpt", "an oversized body read in full, then through a bodyGrep whose matching lines are themselves past the budget, then through a second bodyGrep, lands in three different files, the full read's file is still the whole text afterwards, each excerpt's file holds only its own matching lines under the title, and a repeat full read reuses its first file", ["tasks_get"], async (c) => {
    const { sess, call, card } = await tasksSession(c);
    const PAD = "x".repeat(170);
    const lines = [];
    for (let i = 0; i < 300; i++) lines.push(`KEEP-${i}-${PAD}`, `DROP-${i}-${PAD}`, `SPARE-${i}-${PAD}`);
    const body = lines.join("\n");
    const keep = lines.filter((l) => l.startsWith("KEEP-")).join("\n");
    const drop = lines.filter((l) => l.startsWith("DROP-")).join("\n");
    c.check("setup: the whole body and each excerpt are past the budget", [body, keep, drop].every((t) => t.length > BUDGET), [body, keep, drop].map((t) => t.length));
    const TITLE = "Big Card For Excerpt Spill Keys";
    const t = await card(TITLE, body);

    const plain = await call("tasks_get", { id: t.id });
    c.eq("(1) the full read spills the title, a blank line and the whole body", [typeof plain.bodyFile, "body" in plain, read(plain.bodyFile)], ["string", false, `${TITLE}\n\n${body}`]);
    const k = await call("tasks_get", { id: t.id, bodyGrep: "KEEP-" });
    c.eq("(2) the KEEP excerpt spills too, and to another file", [typeof k.bodyFile, "body" in k, k.bodyFile !== plain.bodyFile], ["string", false, true]);
    c.check("(2) both files lie under the caller's own scratch directory", inScratch(c, sess, plain.bodyFile) && inScratch(c, sess, k.bodyFile), `${plain.bodyFile} ${k.bodyFile}`);
    c.eq("(3) the full read's file is still the whole text after the excerpt read", read(plain.bodyFile), `${TITLE}\n\n${body}`);
    const keepText = read(k.bodyFile);
    c.eq("(4) the excerpt's file is the title, a blank line and only the matching lines", keepText, `${TITLE}\n\n${keep}`);
    c.eq("(4) it holds no DROP or SPARE line", [keepText.includes("DROP-"), keepText.includes("SPARE-")], [false, false]);
    const d = await call("tasks_get", { id: t.id, bodyGrep: "DROP-" });
    c.eq("(5) a second excerpt gets a third file, different from the full read's and the first excerpt's", [typeof d.bodyFile, d.bodyFile !== plain.bodyFile, d.bodyFile !== k.bodyFile], ["string", true, true]);
    c.eq("(5) the second excerpt carries no inline body", "body" in d, false);
    c.eq("(5) the second excerpt's file holds its own lines", read(d.bodyFile), `${TITLE}\n\n${drop}`);
    c.eq("(5) the full read's file is still untouched after the second excerpt", read(plain.bodyFile), `${TITLE}\n\n${body}`);
    c.eq("(6) a repeat full read reuses the first full read's file", (await call("tasks_get", { id: t.id })).bodyFile, plain.bodyFile);
  }),

  S("mcp-tasks-list-spills-an-oversized-page-as-ndjson-keyed-by-the-query-and-answers-a-small-page-bare", "tasks_list with bodies over sixty cards answers one pointer object with rowsFile, rowsChars, rowCount and a note instead of rows, the file lies under the caller's own scratch directory and holds one parseable row per card with the body, a repeat query reuses the file, a differently filtered oversized query gets its own file and leaves the first untouched, and a small page is still bare newline-delimited rows without a body", ["tasks_list"], async (c) => {
    const { sess, call, text, card } = await tasksSession(c);
    const BODY = "x".repeat(1500);
    const N = 60;
    const ids = { A: [], B: [] };
    for (const g of ["A", "B"]) for (let i = 0; i < N; i++) ids[g].push((await card(`Task ${g} ${i} MARKER${g}-${String(i).padStart(3, "0")}`, BODY)).id);

    const pointer = await call("tasks_list", { excludeDone: false, includeBody: true, titleContains: "Task A ", limit: N });
    c.eq("(A) an oversized page is one pointer object, not rows", [typeof pointer.rowsFile, pointer.rowCount, typeof pointer.rowsChars, typeof pointer.note, Array.isArray(pointer)], ["string", N, "number", "string", false]);
    c.check("(A) rowsChars is past the inline budget", pointer.rowsChars > BUDGET, pointer.rowsChars);
    c.check("(A) the file lies under the calling session's own scratch directory", inScratch(c, sess, pointer.rowsFile), pointer.rowsFile);
    const fileA = read(pointer.rowsFile);
    c.eq("(A) rowsChars is the file's own length", fileA.length, pointer.rowsChars);
    const rowsA = fileA.split("\n").filter(Boolean).map((l) => JSON.parse(l));
    c.eq("(A) one parseable row per card, each carrying the body, and every card's id", [rowsA.length, rowsA.every((r) => r.body === BODY), ids.A.every((id) => rowsA.some((r) => r.id === id))], [N, true, true]);
    c.eq("(A) a search for one card's marker finds exactly its own line", fileA.split("\n").filter((l) => l.includes("MARKERA-030")).length, 1);

    c.eq("(D) a repeat of the same query reuses the same file", (await call("tasks_list", { excludeDone: false, includeBody: true, titleContains: "Task A ", limit: N })).rowsFile, pointer.rowsFile);
    const pointerB = await call("tasks_list", { excludeDone: false, includeBody: true, titleContains: "Task B ", limit: N });
    c.eq("(E) a differently filtered oversized query spills too, to another file", [typeof pointerB.rowsFile, pointerB.rowCount, pointerB.rowsFile !== pointer.rowsFile], ["string", N, true]);
    const afterA = read(pointer.rowsFile);
    c.eq("(E) the first query's file is untouched by the second query", [afterA.includes("MARKERA-030"), afterA.includes("MARKERB-030")], [true, false]);
    const rowsB = read(pointerB.rowsFile).split("\n").filter(Boolean);
    c.eq("(E) the second query's file holds exactly the second group's cards", [rowsB.length, ids.B.every((id) => rowsB.some((l) => l.includes(`"${id}"`))), rowsB.some((l) => l.includes("MARKERA-"))], [N, true, false]);

    const smallText = await text("tasks_list", { titleContains: `Task A 0 ` });
    c.eq("(B) a small page carries no pointer field", smallText.includes("rowsFile"), false);
    const smallRows = smallText.split("\n").filter(Boolean).map((l) => JSON.parse(l));
    c.eq("(B) it is exactly the matching card, without a body", [smallRows.length, smallRows[0]?.id, smallRows[0]?.body], [1, ids.A[0], undefined]);
  }),

  S("mcp-task-writes-spill-an-oversized-result-and-its-refusal-snapshots-keyed-by-the-card", "tasks_create, a body write, an appendBody write and a truncation or conflict refusal of tasks_update each hand an oversized body back as a file holding the title, a blank line and the card's persisted body byte for byte (the refusals under current, with the card unchanged), a column-only move answers the trimmed acknowledgement with no body even on an oversized card, a small write stays inline, and the Lead's project_task_update does the same on its single path and its batch path", ["tasks_create", "tasks_update", "project_task_update"], async (c) => {
    const { p, sess, call, card } = await tasksSession(c);
    const body = bigBody("L");
    const persisted = async (id) => (await c.api.get(`/api/tasks/${id}`)).json;

    const createdBig = await call("tasks_create", { title: "Big New Card", body });
    c.eq("(A) the oversized create keeps id and title inline and replaces body with a pointer", [typeof createdBig.id, createdBig.title, createdBig.body, typeof createdBig.bodyFile, typeof createdBig.bodyChars, typeof createdBig.note], ["string", "Big New Card", undefined, "string", "number", "string"]);
    c.check("(A) the file lies under the calling session's own scratch directory", inScratch(c, sess, createdBig.bodyFile), createdBig.bodyFile);
    c.eq("(A) the file is the title, a blank line and the body, and bodyChars is its length", [read(createdBig.bodyFile), createdBig.bodyChars], [`Big New Card\n\n${body}`, `Big New Card\n\n${body}`.length]);
    const createdSmall = await call("tasks_create", { title: "Small New Card", body: "short body" });
    c.eq("(A) a small create keeps the body inline with no pointer fields", [createdSmall.body, createdSmall.bodyFile, createdSmall.bodyChars, createdSmall.note], ["short body", undefined, undefined, undefined]);

    const forBody = await card("Direct Body Write Card", "starts small");
    const bodyResult = await call("tasks_update", { id: forBody.id, body, baseVersion: forBody.version });
    const rowBody = await persisted(forBody.id);
    c.eq("(B1) a body write past the budget spills and the write landed", [bodyResult.body, typeof bodyResult.bodyFile, rowBody.body], [undefined, "string", body]);
    c.check("(B1) bodyChars is past the inline budget", bodyResult.bodyChars > BUDGET, bodyResult.bodyChars);
    c.eq("(B1) the file is the persisted title, a blank line and the persisted body",read(bodyResult.bodyFile), `${rowBody.title}\n\n${rowBody.body}`);
    const forAppend = await card("Append Card", "starts small too");
    const appendResult = await call("tasks_update", { id: forAppend.id, appendBody: body, returnFullTask: true });
    const rowAppend = await persisted(forAppend.id);
    c.eq("(B2) an appendBody past the budget spills too and the appended text landed after the first body", [appendResult.body, typeof appendResult.bodyFile, rowAppend.body.startsWith("starts small too"), rowAppend.body.includes(body)], [undefined, "string", true, true]);
    c.check("(B2) bodyChars is past the inline budget", appendResult.bodyChars > BUDGET, appendResult.bodyChars);
    c.eq("(B2) the persisted body also carries the triage-note heading the append adds", rowAppend.body.includes("Triage note"), true);
    c.eq("(B2) the file is the persisted title, a blank line and the persisted body", read(appendResult.bodyFile), `${rowAppend.title}\n\n${rowAppend.body}`);

    const forMove = await card("Field-Only Move Card", body);
    const moved = await call("tasks_update", { id: forMove.id, columnKey: "in_progress" });
    c.eq("(C) a column-only move answers the trimmed acknowledgement: no body and no pointer, with the move named", ["body" in moved, moved.bodyFile, moved.bodyChars, moved.note, moved.columnKey, Array.isArray(moved.changed) && moved.changed.includes("columnKey")], [false, undefined, undefined, undefined, "in_progress", true]);

    const forTrunc = await card("Truncate-Guard Card", body);
    const trunc = await call("tasks_update", { id: forTrunc.id, body: "oops, replaced almost everything" });
    c.eq("(D1) replacing a large body with a short one is refused as a truncation", [trunc.truncation, typeof trunc.error], [true, "string"]);
    c.eq("(D1) the refusal's current snapshot spills its body", [trunc.current.body, typeof trunc.current.bodyFile, trunc.current.bodyChars > BUDGET], [undefined, "string", true]);
    const rowTrunc = await persisted(forTrunc.id);
    c.eq("(D1) the card is unchanged and the file is its title, a blank line and its body", [rowTrunc.body, read(trunc.current.bodyFile)], [body, `${rowTrunc.title}\n\n${rowTrunc.body}`]);
    const forConflict = await card("Conflict-Guard Card", body);
    const conflict = await call("tasks_update", { id: forConflict.id, body: `${body} (edited, no baseVersion)` });
    c.eq("(D2) a comparable body without a baseVersion is refused as a conflict, its snapshot spilled", [conflict.conflict, typeof conflict.error, conflict.current.body, typeof conflict.current.bodyFile], [true, "string", undefined, "string"]);
    c.check("(D2) the conflict snapshot's bodyChars is past the inline budget", conflict.current.bodyChars > BUDGET, conflict.current.bodyChars);
    const rowConflict = await persisted(forConflict.id);
    c.eq("(D2) the card is unchanged and the file is its title, a blank line and its body", [rowConflict.body, read(conflict.current.bodyFile)], [body, `${rowConflict.title}\n\n${rowConflict.body}`]);
    c.check("(D3) the two refusals' files are different", trunc.current.bodyFile !== conflict.current.bodyFile, `${trunc.current.bodyFile} ${conflict.current.bodyFile}`);

    const forSmall = await card("Small Update Card", "tiny");
    const small = await call("tasks_update", { id: forSmall.id, body: "still tiny", baseVersion: forSmall.version });
    c.eq("(E) a small body write stays inline with no pointer fields", [small.body, small.bodyFile, small.bodyChars, small.note], ["still tiny", undefined, undefined, undefined]);
    const linesG = read(bodyResult.bodyFile).split("\n");
    c.eq("(G) the file keeps the body's real lines, plus the title and the blank line", linesG.length, body.split("\n").length + 2);
    c.eq("(G) a search for one line's marker finds exactly that line", linesG.filter((l) => l.includes("-L137")).length, 1);

    const L = await lead(c);
    const tp = await c.project(c.uniq("spill-write-target"));
    const platBody = (await c.api.post(`/api/projects/${tp.id}/tasks`, { title: "Plat Body Card", body: "small on target" })).json;
    const platMove = (await c.api.post(`/api/projects/${tp.id}/tasks`, { title: "Plat Move Card", body })).json;
    const single = await L.call("project_task_update", { projectId: tp.id, taskId: platBody.id, body, baseVersion: platBody.version });
    const rowPlat = (await c.api.get(`/api/tasks/${platBody.id}`)).json;
    c.eq("(F1) the Lead's single body write spills and landed", [single.body, typeof single.bodyFile, rowPlat.body], [undefined, "string", body]);
    c.check("(F1) its bodyChars is past the inline budget", single.bodyChars > BUDGET, single.bodyChars);
    c.eq("(F1) its file is the persisted title, a blank line and the persisted body, under the Lead's own scratch directory", [read(single.bodyFile), inScratch(c, L.sess, single.bodyFile)], [`${rowPlat.title}\n\n${rowPlat.body}`, true]);
    const batch = await L.call("project_task_update", { projectId: tp.id, taskIds: [platMove.id], columnKey: "in_progress" });
    c.eq("(F2) the batch answers one entry per id and a column-only move stays the trimmed acknowledgement", [Array.isArray(batch) && batch.map((e) => e.taskId), "body" in batch[0].task, batch[0].task.bodyFile], [[platMove.id], false, undefined]);
    void p;
  }),
];
