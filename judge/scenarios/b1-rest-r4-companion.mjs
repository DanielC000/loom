// B1 REST round 4, the companion's human-only review routes: its self-authored memory, its recurring reminders and its cross-channel chat history (TS tests companion-memory-rest, companion-reminders-rest and companion-messages-rest). The stored rows are written by the judge into its own LOOM_HOME, as the companion's own tools would.
import fs from "node:fs";
import path from "node:path";
import { downgradeAndBoot } from "../lib/legacy-db.mjs";
import { own } from "../lib/runner.mjs";

const UNKNOWN = "00000000-0000-4000-8000-000000000000";
const provision = async (c) => { const r = await c.api.post("/api/companion/provision", { name: c.uniq("comp") }); if (r.status !== 201) throw new Error(`provision ${r.status}: ${r.text}`); return r.json.sessionId; };
const twoCompanionsAndAWorker = async (c) => {
  const a = await provision(c);
  const b = await provision(c);
  const p = await c.project();
  const worker = await c.session((await c.agent(p.id, "not-a-companion")).id, "worker");
  return { a, b, worker: worker.id };
};

export default [
  own("rest-companion-memory-review-lists-reads-and-deletes-only-its-own-entries", "the companion memory routes list an entry as name, description and pinned, return its full text, delete it and answer the updated list, keep every companion's store isolated, and answer 404 for an unknown session or name and 400 for a session that is not a companion", ["GET /api/companion/memory/:sessionId", "GET /api/companion/memory/:sessionId/:name", "DELETE /api/companion/memory/:sessionId/:name"], async (c) => {
    const { a, b, worker } = await twoCompanionsAndAWorker(c);
    const put = (sid, name, text) => { const dir = path.join(c.daemon.loomHome, "companion-memory", sid, name); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, "MEMORY.md"), text); };
    put(a, "user-timezone", "---\nname: user-timezone\ndescription: the user's home timezone\npinned: true\n---\n\nUS/Pacific.");
    put(b, "other-memory", "---\nname: other-memory\ndescription: belongs to the other companion\npinned: false\n---\n\nnope.");
    const list = await c.api.get(`/api/companion/memory/${a}`);
    c.eq("(1) the list is 200 with the compact entry only and none of the other companion's", [list.status, list.json?.memories], [200, [{ name: "user-timezone", description: "the user's home timezone", pinned: true }]]);
    const one = await c.api.get(`/api/companion/memory/${a}/user-timezone`);
    c.eq("(1) the single read returns the entry's name and its full file text", [one.status, one.json?.name, one.json?.content.includes("US/Pacific.")], [200, "user-timezone", true]);
    c.eq("(3) a name absent from the store is 404, and so is another companion's name", [(await c.api.get(`/api/companion/memory/${a}/nope`)).status, (await c.api.get(`/api/companion/memory/${a}/other-memory`)).status], [404, 404]);
    const del = await c.api.del(`/api/companion/memory/${a}/user-timezone`);
    c.eq("(1) a delete answers 200 ok with the entry gone from the returned list", [del.status, del.json?.ok, del.json?.memories], [200, true, []]);
    c.eq("(1) the entry is gone from the store on disk and a re-read is 404", [fs.existsSync(path.join(c.daemon.loomHome, "companion-memory", a, "user-timezone", "MEMORY.md")), (await c.api.get(`/api/companion/memory/${a}/user-timezone`)).status], [false, 404]);
    c.eq("(3) deleting an already-gone name is 404", (await c.api.del(`/api/companion/memory/${a}/user-timezone`)).status, 404);
    c.eq("(4) the other companion's entry is untouched", (await c.api.get(`/api/companion/memory/${b}`)).json?.memories?.map((m) => m.name), ["other-memory"]);
    c.eq("(2) an unknown session is 404 on every route", [(await c.api.get(`/api/companion/memory/${UNKNOWN}`)).status, (await c.api.get(`/api/companion/memory/${UNKNOWN}/x`)).status, (await c.api.del(`/api/companion/memory/${UNKNOWN}/x`)).status], [404, 404, 404]);
    c.eq("(2) a worker session is a 400 on every route, never served", [(await c.api.get(`/api/companion/memory/${worker}`)).status, (await c.api.get(`/api/companion/memory/${worker}/x`)).status, (await c.api.del(`/api/companion/memory/${worker}/x`)).status], [400, 400, 400]);
  }),

  own("rest-companion-reminders-review-lists-any-state-degrades-a-bad-cron-and-deletes-only-its-own", "the companion reminders routes list every reminder of the companion in any enabled state with its cron, prompt, label and next fire time, show a null next fire time for an unparseable cron instead of failing, delete one and nothing of another companion's, and answer 404 for an unknown session or id and 400 for a session that is not a companion", ["GET /api/companion/reminders/:sessionId", "DELETE /api/companion/reminders/:sessionId/:reminderId"], async (c) => {
    const { a, b, worker } = await twoCompanionsAndAWorker(c);
    const ids = { morning: c.uniq("rem-m"), evening: c.uniq("rem-e"), other: c.uniq("rem-o"), broken: c.uniq("rem-b") };
    const at = "2026-07-06T10:00:00.000Z";
    await downgradeAndBoot(c, (db) => {
      const ins = db.prepare("INSERT INTO companion_reminders (id, session_id, cron, prompt, label, route, enabled, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)");
      ins.run(ids.morning, a, "0 9 * * *", "morning check-in", "Morning", 1, at);
      ins.run(ids.evening, a, "0 18 * * *", "evening check-in", null, 0, at);
      ins.run(ids.other, b, "0 9 * * *", "belongs to the other companion", null, 1, at);
      ins.run(ids.broken, a, "not-a-cron", "broken cron", null, 1, at);
    });
    const list = await c.api.get(`/api/companion/reminders/${a}`);
    const by = (id) => list.json?.reminders?.find((r) => r.id === id);
    c.eq("(1) the enabled reminder carries its id, cron, prompt, label, enabled flag, creation time and a next fire time", [list.status, by(ids.morning)?.cron, by(ids.morning)?.prompt, by(ids.morning)?.label, by(ids.morning)?.enabled, by(ids.morning)?.createdAt, typeof by(ids.morning)?.nextFireAt], [200, "0 9 * * *", "morning check-in", "Morning", true, at, "string"]);
    c.eq("(1) a disabled reminder is listed too, with no label", [by(ids.evening)?.enabled, by(ids.evening)?.label], [false, null]);
    c.eq("(1) another companion's reminder is not listed", by(ids.other), undefined);
    c.eq("(1) an unparseable cron lists with a null next fire time and does not fail the list", [by(ids.broken)?.nextFireAt, by(ids.broken)?.enabled], [null, true]);
    const del = await c.api.del(`/api/companion/reminders/${a}/${ids.morning}`);
    c.eq("(3) a delete answers 200 ok with the reminder gone from the returned list", [del.status, del.json?.ok, del.json?.reminders.some((r) => r.id === ids.morning)], [200, true, false]);
    c.eq("(3) an already-gone id is 404", (await c.api.del(`/api/companion/reminders/${a}/${ids.morning}`)).status, 404);
    c.eq("(4) another companion's reminder id is 404 on this companion's route and is still there", [(await c.api.del(`/api/companion/reminders/${a}/${ids.other}`)).status, (await c.api.get(`/api/companion/reminders/${b}`)).json?.reminders?.map((r) => r.id)], [404, [ids.other]]);
    c.eq("(2) an unknown session is 404 on both routes", [(await c.api.get(`/api/companion/reminders/${UNKNOWN}`)).status, (await c.api.del(`/api/companion/reminders/${UNKNOWN}/x`)).status], [404, 404]);
    c.eq("(2) a worker session is a 400 on both routes", [(await c.api.get(`/api/companion/reminders/${worker}`)).status, (await c.api.del(`/api/companion/reminders/${worker}/x`)).status], [400, 400]);
  }),

  own("rest-companion-messages-review-returns-every-channel-in-order-and-only-its-own", "the companion chat history route returns the companion's rows from every channel in time order with id, session, channel, chat, author, text, time and the voice flag, excludes another companion's rows, and answers 404 for an unknown session and 400 for a session that is not a companion", ["GET /api/companion/messages/:sessionId"], async (c) => {
    const { a, b, worker } = await twoCompanionsAndAWorker(c);
    const row = (id, sid, channel, chatId, author, text, sec, voice = 0) => ({ id, sid, channel, chatId, author, text, createdAt: `2026-07-06T10:00:0${sec}.000Z`, voice });
    const rows = [
      row(c.uniq("m1"), a, "in-app", a, "user", "hi there", 0),
      row(c.uniq("m2"), a, "in-app", a, "companion", "hello!", 1),
      row(c.uniq("m3"), a, "telegram", "123", "user", "a telegram row on the SAME session", 2),
      row(c.uniq("m4"), a, "telegram", "123", "user", "a voice note transcript", 3, 1),
      row(c.uniq("m5"), b, "in-app", b, "user", "belongs to the other companion", 4),
    ];
    await downgradeAndBoot(c, (db) => {
      const ins = db.prepare("INSERT INTO companion_messages (id, session_id, channel, chat_id, author, text, created_at, via_voice) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
      for (const r of [...rows].reverse()) ins.run(r.id, r.sid, r.channel, r.chatId, r.author, r.text, r.createdAt, r.voice);
    });
    const res = await c.api.get(`/api/companion/messages/${a}`);
    const msgs = res.json?.messages ?? [];
    c.eq("(1) the four rows of both channels come back in time order, whatever order they were stored in", [res.status, msgs.map((m) => m.text)], [200, ["hi there", "hello!", "a telegram row on the SAME session", "a voice note transcript"]]);
    c.eq("(1) a row carries id, sessionId, channel, chatId, author, text, createdAt and viaVoice", [["id", "sessionId", "channel", "chatId", "author", "text", "createdAt", "viaVoice"].filter((k) => !(k in (msgs[0] ?? {}))), msgs[0]?.id === rows[0].id, msgs[0]?.sessionId, msgs[0]?.channel, msgs[0]?.chatId, msgs[0]?.author, msgs[0]?.createdAt], [[], true, a, "in-app", a, "user", rows[0].createdAt]);
    c.eq("(1) the telegram row is tagged with its own channel and chat", [msgs[2]?.channel, msgs[2]?.chatId], ["telegram", "123"]);
    c.eq("(1) only the voice-note row is flagged viaVoice", msgs.map((m) => m.viaVoice), [false, false, false, true]);
    c.eq("(2) the other companion's row is excluded, and that companion sees only its own", [msgs.some((m) => m.text.includes("other companion")), (await c.api.get(`/api/companion/messages/${b}`)).json?.messages?.map((m) => m.text)], [false, ["belongs to the other companion"]]);
    c.eq("(3) an unknown session is 404 and a worker session is 400", [(await c.api.get(`/api/companion/messages/${UNKNOWN}`)).status, (await c.api.get(`/api/companion/messages/${worker}`)).status], [404, 400]);
  }),
];
