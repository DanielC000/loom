// B1 MCP round 1: the loom-tasks surface (TS tests task-column-guard, task-title-no-html-escape, tasks-priority, task-deferred-until-event-guard, task-deferred-reason-truncation-guard, tasks-get-taskid-alias, tasks-get-body-excerpt, tasks-get-fields-projection, tasks-list-fields-projection, tasks-list-ndjson-filter, tasks-list-parentid-prefix-resolve, tasks-filter).
import fs from "node:fs";
import { S } from "../lib/runner.mjs";

const errOf = (d) => (typeof d?.error === "string" ? d.error : typeof d === "string" ? d : "");

export async function tasksSession(c, project) {
  const p = project ?? await c.project();
  const sess = await c.session((await c.agent(p.id)).id);
  const mcp = c.mcp(sess);
  await mcp.init();
  const text = async (tool, args = {}) => { const r = await mcp.call(tool, args); return r.raw?.result?.content?.[0]?.text ?? ""; };
  const call = async (tool, args = {}) => (await mcp.call(tool, args)).data;
  const rows = async (args = {}) => { const t = await text("tasks_list", args); const parsed = t.split("\n").filter(Boolean).map((l) => JSON.parse(l)); return parsed.length === 1 && Array.isArray(parsed[0].rows) ? parsed[0].rows : parsed; };
  return { p, call, text, rows };
}
const stored = async (c, id) => (await c.api.get(`/api/tasks/${id}`)).json;
const boardCount = async (c, p) => (await c.api.get(`/api/projects/${p.id}/tasks`)).json.length;

export default [
  S("mcp-tasks-create-guards-titles-priority-and-columns", "tasks_create refuses an unknown column leaving no card, defaults to the default lane and to p2, stores titles and bodies byte for byte, and tasks_list filters by minPriority", ["tasks_create", "tasks_update", "tasks_list"], async (c) => {
    const { p, call, rows } = await tasksSession(c);
    const board = (await c.api.get(`/api/projects/${p.id}/board`)).json.columns;
    const landing = board.find((x) => x.role === "defaultLanding").key;
    const valid = board.find((x) => x.key !== landing && x.role !== "terminal").key;
    const before = await boardCount(c, p);
    const bad = await call("tasks_create", { title: "feat(judge): off board", columnKey: "no-such-lane" });
    c.check("an unknown columnKey is refused with an error and no card", /unknown column/.test(errOf(bad)) && !bad.id, JSON.stringify(bad).slice(0, 300));
    c.eq("and nothing was inserted", await boardCount(c, p), before);
    const onValid = await call("tasks_create", { title: "feat(judge): on a real lane", columnKey: valid });
    c.eq("a valid columnKey is stored as given", (await stored(c, onValid.id)).columnKey, valid);
    const dflt = await call("tasks_create", { title: "feat(judge): default lane" });
    c.eq("an omitted columnKey lands on the default landing lane", (await stored(c, dflt.id)).columnKey, landing);
    c.eq("and the priority defaults to p2", (await stored(c, dflt.id)).priority, "p2");
    const p0 = await call("tasks_create", { title: "feat(judge): urgent", priority: "p0" });
    c.eq("an explicit priority is kept", (await stored(c, p0.id)).priority, "p0");
    const upd = await call("tasks_update", { id: dflt.id, priority: "p1" });
    c.eq("a priority update is returned and persisted", [upd.priority, (await stored(c, dflt.id)).priority], ["p1", "p1"]);
    const badPrio = await call("tasks_create", { title: "feat(judge): bad priority", priority: "p4" });
    c.check("an unknown priority is refused", /priority/.test(errOf(badPrio) || JSON.stringify(badPrio)) && !badPrio.id, JSON.stringify(badPrio).slice(0, 300));
    const summary = await rows({});
    c.check("summary rows carry a string priority", summary.length >= 3 && summary.every((t) => typeof t.priority === "string"), JSON.stringify(summary[0]));
    const high = await rows({ minPriority: "p1" });
    c.eq("minPriority p1 keeps only the p0 and p1 cards", high.map((t) => t.priority).sort(), ["p0", "p1"]);
    c.eq("minPriority p0 keeps only the p0 card", (await rows({ minPriority: "p0" })).map((t) => t.id), [p0.id]);

    const angle = "fix(web): render <id> & Partial<T> in a card";
    const created = await call("tasks_create", { title: angle, body: "See `Partial<T>` & `A & B`." });
    c.eq("the created title and body come back unescaped", [created.title, created.body], [angle, "See `Partial<T>` & `A & B`."]);
    const reread = await stored(c, created.id);
    c.check("the stored title and body are byte-identical with no entity escaping", reread.title === angle && reread.body === "See `Partial<T>` & `A & B`." && !reread.title.includes("&lt;") && !reread.title.includes("&amp;"), JSON.stringify(reread.title));
    const quote = 'fix(web): "quoted" and \'single\' titles';
    const edited = await call("tasks_update", { id: created.id, title: quote, body: "quotes: \" and ' and & too", baseVersion: created.version });
    c.eq("an updated title comes back unescaped", edited.title, quote);
    const reread2 = await stored(c, created.id);
    c.eq("and the stored title and body are byte-identical", [reread2.title, reread2.body], [quote, "quotes: \" and ' and & too"]);
  }),

  S("mcp-tasks-deferral-fields-are-guarded", "deferredUntilEvent accepts the two kinds, trims its key, refuses an unknown kind or blank key as a whole patch, clears on null and never touches the deferral; a placeholder deferredReason cannot replace a long one without allowTruncate, while flag flips, nulls, short and half-size rewrites still land", ["tasks_update"], async (c) => {
    const { call } = await tasksSession(c);
    const card = await call("tasks_create", { title: "feat(judge): event card" });
    const set1 = await call("tasks_update", { id: card.id, deferredUntilEvent: { kind: "gate-fail-naming", key: "widget.spec.js" } });
    c.eq("a gate-fail-naming event is accepted and persisted", [set1.deferredUntilEvent, (await stored(c, card.id)).deferredUntilEvent], [{ kind: "gate-fail-naming", key: "widget.spec.js" }, { kind: "gate-fail-naming", key: "widget.spec.js" }]);
    const laneBefore = (await stored(c, card.id)).columnKey;
    const otherLane = (await c.api.get(`/api/projects/${(await stored(c, card.id)).projectId}/board`)).json.columns.find((x) => x.key !== laneBefore).key;
    const bad = await call("tasks_update", { id: card.id, deferredUntilEvent: { kind: "no-such-kind", key: "x" }, columnKey: otherLane });
    c.check("an unknown kind is refused", !!errOf(bad), JSON.stringify(bad).slice(0, 300));
    c.eq("and the whole patch was rejected: event and lane unchanged", [(await stored(c, card.id)).deferredUntilEvent?.key, (await stored(c, card.id)).columnKey], ["widget.spec.js", laneBefore]);
    c.check("a whitespace-only key is refused", !!errOf(await call("tasks_update", { id: card.id, deferredUntilEvent: { kind: "gate-fail-naming", key: "   " } })));
    c.eq("and nothing was written", (await stored(c, card.id)).deferredUntilEvent?.key, "widget.spec.js");
    const padded = await call("tasks_update", { id: card.id, deferredUntilEvent: { kind: "gate-fail-naming", key: "  padded.spec.js  " } });
    c.eq("the key is trimmed on write", [padded.deferredUntilEvent?.key, (await stored(c, card.id)).deferredUntilEvent?.key], ["padded.spec.js", "padded.spec.js"]);
    const answered = await call("tasks_update", { id: card.id, deferredUntilEvent: { kind: "request-answered", key: "req-abc123" } });
    c.eq("the request-answered kind is accepted", answered.deferredUntilEvent, { kind: "request-answered", key: "req-abc123" });
    const field = await call("tasks_update", { id: card.id, priority: "p0" });
    c.eq("an unrelated field-only patch leaves the event untouched and applies its own field", [field.deferredUntilEvent?.key, field.priority], ["req-abc123", "p0"]);
    const deferralBefore = JSON.stringify([(await stored(c, card.id)).deferred, (await stored(c, card.id)).deferredReason, (await stored(c, card.id)).deferredAt]);
    const cleared = await call("tasks_update", { id: card.id, deferredUntilEvent: null });
    c.eq("null clears it", [cleared.deferredUntilEvent, (await stored(c, card.id)).deferredUntilEvent], [null, null]);
    c.eq("setting and clearing it never touched deferred, its reason or its time", JSON.stringify([(await stored(c, card.id)).deferred, (await stored(c, card.id)).deferredReason, (await stored(c, card.id)).deferredAt]), deferralBefore);

    const big = "Measured correlations, four explicit bounds, and a retraction. ".repeat(200).trim();
    const makeDeferred = async (title) => {
      const t = await call("tasks_create", { title });
      const d = await call("tasks_update", { id: t.id, deferred: true, deferredReason: big });
      c.check(`${title}: the long manual deferral landed`, !errOf(d) && d.deferredReason === big, JSON.stringify(d).slice(0, 200));
      return t;
    };
    const t1 = await makeDeferred("feat(judge): destructive reason");
    const placeholder = "reading version";
    const refused = await call("tasks_update", { id: t1.id, deferredReason: placeholder });
    c.check("a placeholder deferredReason is refused as a truncation, not a conflict", refused.truncation === true && typeof refused.error === "string" && refused.conflict === undefined, JSON.stringify(refused).slice(0, 300));
    c.check("the refusal names both lengths", refused.error.includes(String(big.length)) && refused.error.includes(String(placeholder.length)) && refused.currentLength === big.length && refused.proposedLength === placeholder.length, JSON.stringify(refused).slice(0, 300));
    c.eq("it returns the untouched reason to reconcile against", refused.current?.deferredReason, big);
    c.eq("and the stored reason is unchanged", (await stored(c, t1.id)).deferredReason, big);
    const over = await call("tasks_update", { id: t1.id, deferredReason: placeholder, allowTruncate: true });
    c.eq("allowTruncate lands the same write", [!!errOf(over), (await stored(c, t1.id)).deferredReason], [false, placeholder]);
    const t3 = await makeDeferred("feat(judge): bare flag flip");
    const flip = await call("tasks_update", { id: t3.id, deferred: false });
    c.check("a bare deferred:false on a long reason is not blocked", !errOf(flip) && flip.truncation === undefined, JSON.stringify(flip).slice(0, 300));
    c.eq("it clears the flag and nulls the reason as its own side effect", [(await stored(c, t3.id)).deferred, (await stored(c, t3.id)).deferredReason], [false, null]);
    const blocker = await call("tasks_create", { title: "feat(judge): the blocker" });
    const t4 = await call("tasks_create", { title: "feat(judge): deliberate clear" });
    c.check("a deferral behind a blocker may carry a long reason", !errOf(await call("tasks_update", { id: t4.id, deferred: true, deferredUntilTaskId: blocker.id, deferredReason: big })));
    c.check("a deliberate deferredReason:null is not blocked", !errOf(await call("tasks_update", { id: t4.id, deferredReason: null })) && (await stored(c, t4.id)).deferredReason === null);
    const t5 = await call("tasks_create", { title: "feat(judge): short reason" });
    c.check("a short reason lands", !errOf(await call("tasks_update", { id: t5.id, deferred: true, deferredReason: "a short reason, well under 1KB" })));
    c.check("and is replaceable by anything without an override", !errOf(await call("tasks_update", { id: t5.id, deferredReason: "x" })) && (await stored(c, t5.id)).deferredReason === "x");
    const t6 = await makeDeferred("feat(judge): comparable rewrite");
    const half = "y".repeat(Math.ceil(big.length * 0.5));
    c.check("a half-size rewrite is not blocked", !errOf(await call("tasks_update", { id: t6.id, deferredReason: half })) && (await stored(c, t6.id)).deferredReason === half);
  }),

  S("mcp-tasks-get-and-list-reads-projection-excerpt-alias-and-filters", "tasks_get takes id or taskId (id wins), excerpts the body by grep or slice before any spill, projects exact key sets; tasks_list hides done cards by default, filters by columns, idPrefix, titleContains and parentId prefix, projects fields and pages with an envelope only when asked", ["tasks_get", "tasks_list"], async (c) => {
    const { p, call, text, rows } = await tasksSession(c);
    const board = (await c.api.get(`/api/projects/${p.id}/board`)).json.columns;
    const terminal = board.find((x) => x.role === "terminal").key;
    const review = board.find((x) => x.key === "review")?.key ?? board.find((x) => x.role !== "terminal" && x.role !== "defaultLanding").key;
    const body = ["first line", "STATUS: green", "middle line", "status: amber", "trailing line"].join("\n");
    const a = await call("tasks_create", { title: "feat(judge): alpha widget", body });
    const b = await call("tasks_create", { title: "feat(judge): beta gadget", body: "BODY-b" });
    const done = await call("tasks_create", { title: "feat(judge): gamma widget", body: "BODY-done", columnKey: terminal });
    c.check("three cards exist", !!a.id && !!b.id && !!done.id, JSON.stringify([a, b, done]).slice(0, 300));
    c.status("the beta card moves to review", await c.api.post(`/api/tasks/${b.id}`, { columnKey: review }), 200);

    const byId = await call("tasks_get", { id: a.id });
    c.check("tasks_get by id resolves the card with the full body", byId.id === a.id && byId.body === body && !byId.error, JSON.stringify(byId).slice(0, 200));
    c.eq("taskId is an alias for id", (await call("tasks_get", { taskId: a.id })).id, a.id);
    c.eq("a projectId is tolerated and ignored", (await call("tasks_get", { taskId: a.id, projectId: "ignored" })).id, a.id);
    const neither = await call("tasks_get", {});
    c.check("neither id nor taskId is an error naming both", /\bid\b/.test(errOf(neither)) && /taskId/.test(errOf(neither)), JSON.stringify(neither).slice(0, 200));
    c.eq("when both are given id wins", (await call("tasks_get", { id: a.id, taskId: b.id })).id, a.id);
    c.eq("a done card is still readable in full", (await call("tasks_get", { id: done.id })).body, "BODY-done");
    const foreign = await c.project();
    const foreignCard = (await c.api.post(`/api/projects/${foreign.id}/tasks`, { title: "feat(judge): foreign" })).json;
    const cross = await call("tasks_get", { id: foreignCard.id });
    c.check("another project's card is not found and carries no task", !!errOf(cross) && cross.id === undefined, JSON.stringify(cross).slice(0, 200));

    c.check("a default read carries no excerpt keys", !("bodyExcerpt" in byId) && !("bodyCharsFull" in byId) && !("bodyGrepMatches" in byId), JSON.stringify(Object.keys(byId)));
    const grep = await call("tasks_get", { id: a.id, bodyGrep: "status" });
    c.eq("bodyGrep keeps the matching lines only, case-insensitively and in order, and says how long the body was", [grep.body, grep.bodyExcerpt, grep.bodyCharsFull, grep.bodyGrepMatches], ["STATUS: green\nstatus: amber", true, body.length, 2]);
    const none = await call("tasks_get", { id: a.id, bodyGrep: "nothing-matches-this" });
    c.eq("a grep with no match is a zero count, not an error", [none.error, none.bodyGrepMatches, none.bodyCharsFull], [undefined, 0, body.length]);
    const slice = await call("tasks_get", { id: a.id, bodySlice: [0, 17] });
    c.eq("bodySlice is exactly that range with the full length reported", [slice.body, slice.bodyExcerpt, slice.bodyCharsFull], [body.slice(0, 17), true, body.length]);
    const clamp = await call("tasks_get", { id: a.id, bodySlice: [0, 99999] });
    c.eq("an out-of-range end clamps to the body", [clamp.error, clamp.body], [undefined, body]);
    const both = await call("tasks_get", { id: a.id, bodyGrep: "status", bodySlice: [0, 5] });
    c.check("both excerpt params together are an error naming both", /bodyGrep/.test(errOf(both)) && /bodySlice/.test(errOf(both)), JSON.stringify(both).slice(0, 200));
    const projected = await call("tasks_get", { id: b.id, fields: ["id", "title"] });
    c.eq("fields projects the exact key set", Object.keys(projected).sort(), ["id", "title"]);
    c.eq("with the right values", [projected.id, projected.title], [b.id, "feat(judge): beta gadget"]);
    const typo = await call("tasks_get", { id: b.id, fields: ["id", "noSuchField"] });
    c.eq("an unknown field name is ignored, never an error or a key", Object.keys(typo), ["id"]);
    c.eq("id is not auto-added", Object.keys(await call("tasks_get", { id: b.id, fields: ["title"] })), ["title"]);

    const def = await rows({});
    c.eq("the default list drops the done card", def.map((t) => t.id).sort(), [a.id, b.id].sort());
    c.check("default rows are summaries without a body", def.every((t) => !("body" in t)) && def.every((t) => ["id", "title", "columnKey", "position", "updatedAt"].every((k) => k in t)), JSON.stringify(def[0]));
    c.eq("excludeDone:false includes it", (await rows({ excludeDone: false })).map((t) => t.id).sort(), [a.id, b.id, done.id].sort());
    c.eq("columns narrows to one lane", (await rows({ columns: [review] })).map((t) => t.id), [b.id]);
    c.eq("columns on the done lane yields nothing by default", (await rows({ columns: [terminal] })).length, 0);
    c.eq("and its card with excludeDone:false", (await rows({ columns: [terminal], excludeDone: false })).map((t) => t.id), [done.id]);
    const full = await rows({ includeBody: true });
    c.check("includeBody returns full rows and still hides the done card", full.every((t) => typeof t.body === "string") && !full.some((t) => t.id === done.id), JSON.stringify(full.map((t) => t.id)));
    c.eq("idPrefix narrows to the matching ids", (await rows({ idPrefix: a.id.slice(0, 8) })).map((t) => t.id), [a.id]);
    c.eq("titleContains is a case-insensitive substring", (await rows({ titleContains: "GADGET" })).map((t) => t.id), [b.id]);
    c.eq("an idPrefix that matches nothing is an empty list", (await rows({ idPrefix: "ffffffff" })).length, 0);
    const empty = await text("tasks_list", { idPrefix: "ffffffff" });
    c.check("an empty result is an explicit empty envelope, not an empty string", empty.length > 0 && JSON.stringify(JSON.parse(empty).rows) === "[]" && JSON.parse(empty).total === 0, JSON.stringify(empty));
    const raw = await text("tasks_list", {});
    let wholeParses = true;
    try { JSON.parse(raw); } catch { wholeParses = false; }
    c.check("the raw list is NDJSON: not one JSON document, one line per card", !wholeParses && raw.split("\n").filter(Boolean).length === def.length, raw.slice(0, 200));

    const proj = await rows({ fields: ["id", "title"] });
    c.check("a fields projection gives exactly id and title on every row", proj.length === def.length && proj.every((r) => Object.keys(r).sort().join() === "id,title"), JSON.stringify(proj[0]));
    c.check("an unknown field name leaves only the real one", (await rows({ fields: ["id", "noSuchField"] })).every((r) => Object.keys(r).join() === "id"));
    const page = JSON.parse(await text("tasks_list", { limit: 1 }));
    c.check("an explicit limit answers one JSON envelope that says how much remains", page.total === def.length && page.returned === 1 && page.nextOffset === 1 && Array.isArray(page.rows), JSON.stringify(page).slice(0, 300));
    const exact = JSON.parse(await text("tasks_list", { limit: def.length }));
    c.check("a page that exactly fits reports nextOffset null", exact.nextOffset === null && exact.returned === def.length, JSON.stringify(exact).slice(0, 300));
    const filtered = JSON.parse(await text("tasks_list", { limit: 1, titleContains: "widget" }));
    c.check("a filter composes with limit", filtered.rows.length === 1 && filtered.total === 1, JSON.stringify(filtered).slice(0, 300));

    const parent = await call("tasks_create", { title: "feat(judge): parent one" });
    const kid = await call("tasks_create", { title: "feat(judge): child one", parentId: parent.id });
    const other = await call("tasks_create", { title: "feat(judge): parent two" });
    const otherKid = await call("tasks_create", { title: "feat(judge): child two", parentId: other.id });
    c.check("children exist", !!kid.id && !!otherKid.id, JSON.stringify([kid, otherKid]).slice(0, 200));
    c.eq("a full parentId returns exactly that parent's children", (await rows({ parentId: parent.id })).map((t) => t.id), [kid.id]);
    c.eq("an unambiguous 8-char prefix does too", (await rows({ parentId: other.id.slice(0, 8) })).map((t) => t.id), [otherKid.id]);
    c.eq("a well-formed unknown parentId is a plain empty result", (await rows({ parentId: "00000000-0000-4000-8000-000000000000" })).length, 0);

    const big = `${"filler line of the oversized body\n".repeat(2000)}UNIQUE-MARKER-LINE-FOR-GREP\n${"more filler line\n".repeat(500)}`;
    const huge = await call("tasks_create", { title: "feat(judge): oversized body", body: big });
    const spilled = await call("tasks_get", { id: huge.id });
    c.check("the full oversized body spills to a file instead of inline", typeof spilled.bodyFile === "string" && !("body" in spilled), JSON.stringify(Object.keys(spilled)));
    c.eq("the spilled file is the card's title, a blank line, then the whole body byte for byte", fs.readFileSync(spilled.bodyFile, "utf8"), `feat(judge): oversized body

${big}`);
    const bigGrep = await call("tasks_get", { id: huge.id, bodyGrep: "UNIQUE-MARKER" });
    c.check("the same card excerpted by grep stays inline because excerpting precedes the spill decision", bigGrep.body === "UNIQUE-MARKER-LINE-FOR-GREP" && !("bodyFile" in bigGrep) && bigGrep.bodyCharsFull === big.length, JSON.stringify(Object.keys(bigGrep)));

  }),
];

