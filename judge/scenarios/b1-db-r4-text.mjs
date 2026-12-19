// B1 DB round 4, escape and control bytes in agent-writable text (TS test control-chars-write-boundaries): a card's or agent's text is stripped at the write, and the title guards read the stripped title.
import { S } from "../lib/runner.mjs";

const ESC = "\x1b";
const C0 = "\x07";
const C1 = "\x9b";

export default [
  S("db-control-bytes-in-card-and-agent-text-are-stripped-at-the-write-and-the-title-guards-see-the-stripped-title", "a card or agent written over REST or the task tools has its ESC, C0 and C1 bytes stripped from title, body and startup prompt while tab, newline and carriage return survive and a clean text is untouched, a control byte hidden inside a bogus conventional type, inside an HTML entity or as the whole title is refused on create and on update with the row left alone, and a UUID broken by an escape byte is stripped before the duplicate detector reads it", ["POST /api/projects/:id/tasks", "POST /api/tasks/:id", "POST /api/projects/:id/agents", "POST /api/agents/:id", "tasks_create", "tasks_update"], async (c) => {
    const mgr = await c.manager();
    const tasks = c.mcp(mgr.sess, "loom-tasks");
    await tasks.init();
    const call = async (tool, args) => { const r = await tasks.call(tool, args); return r.data ?? {}; };
    const pid = mgr.p.id;
    const read = async (id) => (await c.api.get(`/api/tasks/${id}`)).json;

    const bad = (await c.api.post(`/api/projects/${pid}/tasks`, { title: `Bad${ESC}Title`, body: `Bad ${C1} Body` })).json;
    c.eq("a card created over REST has ESC stripped from its title and C1 from its body", [bad.title, bad.body], ["BadTitle", "Bad  Body"]);
    c.status("a title update with a C0 byte", await c.api.post(`/api/tasks/${bad.id}`, { title: `Updated${C0}Title`, baseVersion: bad.version }), 200);
    const retitled = await read(bad.id);
    c.eq("a title-only update strips C0 and leaves the body alone", [retitled.title, retitled.body], ["UpdatedTitle", bad.body]);
    c.status("a body update with an ESC byte", await c.api.post(`/api/tasks/${bad.id}`, { body: `## Re-escalation\n\n- **Severity:** high\n\n${ESC}payload here`, baseVersion: retitled.version }), 200);
    const rebodied = await read(bad.id);
    c.check("a body update strips ESC and keeps the text", !rebodied.body?.includes(ESC) && rebodied.body?.includes("payload here"), JSON.stringify(rebodied));
    const multi = (await c.api.post(`/api/projects/${pid}/tasks`, { title: "line one\nline two\ttabbed", body: "multi\nline\r\nbody" })).json;
    c.eq("tab, newline and carriage return survive in a title and a body", [multi.title, multi.body], ["line one\nline two\ttabbed", "multi\nline\r\nbody"]);
    const clean = (await c.api.post(`/api/projects/${pid}/tasks`, { title: "Perfectly Clean Title", body: "perfectly clean body" })).json;
    c.status("a field-only move", await c.api.post(`/api/tasks/${clean.id}`, { columnKey: "todo", position: 99 }), 200);
    const moved = await read(clean.id);
    c.eq("a clean card is unaffected, and a field-only move leaves its text alone", [clean.title, clean.body, moved.title, moved.body], ["Perfectly Clean Title", "perfectly clean body", "Perfectly Clean Title", "perfectly clean body"]);

    const a1 = (await c.api.post(`/api/projects/${pid}/agents`, { name: "REST Agent", startupPrompt: `You are helpful.${ESC}\nDo X.` }));
    c.status("an agent created over REST with a control byte in its startup prompt", a1, 201);
    c.eq("is stored stripped, with the newline kept", a1.json.startupPrompt, "You are helpful.\nDo X.");
    const a2 = await c.api.post(`/api/agents/${a1.json.id}`, { startupPrompt: `Revised with a ${C1} byte.` });
    c.status("an update with a C1 byte", a2, 200);
    c.eq("is stored stripped", a2.json.startupPrompt, "Revised with a  byte.");
    const a3 = (await c.api.post(`/api/projects/${pid}/agents`, { name: "Clean Agent", startupPrompt: "line one\nline two\ttabbed\rcr" })).json;
    const a4 = (await c.api.post(`/api/agents/${a3.id}`, { name: "Renamed Clean Agent" })).json;
    c.eq("tab, newline and carriage return survive in a prompt, and a name-only update leaves it alone", [a3.startupPrompt, a4.startupPrompt, a4.name], ["line one\nline two\ttabbed\rcr", "line one\nline two\ttabbed\rcr", "Renamed Clean Agent"]);

    const badType = await call("tasks_create", { title: `fea${C0}ture(x): y` });
    c.check("a control byte hidden inside a bogus conventional type is refused on create, naming the stripped type", !badType.id && /feature/.test(badType.error ?? "") && /not a recognized Conventional Commits type/.test(badType.error ?? ""), JSON.stringify(badType));
    const badEntity = await call("tasks_create", { title: `fix(web): a &${ESC}amp; b` });
    c.check("a control byte hidden inside an HTML entity is refused on create, naming the entity", !badEntity.id && /&amp;/.test(badEntity.error ?? "") && /HTML entity/.test(badEntity.error ?? ""), JSON.stringify(badEntity));
    const allEsc = await call("tasks_create", { title: ESC });
    c.check("a title of only an escape byte is refused on create as empty", !allEsc.id && /empty/.test(allEsc.error ?? ""), JSON.stringify(allEsc));
    const good = await call("tasks_create", { title: "fix(daemon): a perfectly normal title" });
    c.eq("a clean conventional title is created as written", good.title, "fix(daemon): a perfectly normal title");

    const guarded = async (label, title, expectEmpty) => {
      const seed = await call("tasks_create", { title: `fix(daemon): ${label} seed title` });
      const res = await call("tasks_update", { id: seed.id, title, baseVersion: seed.version });
      c.check(`${label}: the hidden-byte title is refused on update${expectEmpty ? " as empty" : ""}`, !!res.error && (!expectEmpty || /empty/.test(res.error)), JSON.stringify(res));
      c.eq(`${label}: the row keeps its title`, (await c.api.get(`/api/tasks/${seed.id}`)).json.title, `fix(daemon): ${label} seed title`);
    };
    await guarded("F1", `fea${C0}ture(x): y`, false);
    await guarded("F2", `fix(web): a &${ESC}amp; b`, false);
    await guarded("F3", ESC, true);
    const seed4 = await call("tasks_create", { title: "fix(daemon): F4 seed title" });
    const okUpdate = await call("tasks_update", { id: seed4.id, title: "fix(daemon): a clean revised title", baseVersion: seed4.version });
    c.eq("a clean title update succeeds", [okUpdate.error ?? null, (await c.api.get(`/api/tasks/${seed4.id}`)).json.title], [null, "fix(daemon): a clean revised title"]);

    const uuid = "0c5d7a41-93b2-4f0e-8a16-5e2b7c9d1f34";
    const base = await call("tasks_create", { title: `Investigate crash in session ${uuid}` });
    const broken = `${uuid.slice(0, 8)}${ESC}${uuid.slice(8)}`;
    const dup = await call("tasks_create", { title: `Investigate crash in session ${broken}` });
    c.eq("a UUID broken by an escape byte is created stripped, and the duplicate detector names the first card", [dup.error ?? null, dup.title, dup.related?.taskId], [null, `Investigate crash in session ${uuid}`, base.id]);
  }),
];
