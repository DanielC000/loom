// B1 DB round 25, the periodic likely-duplicate memory report (TS test memory-dedup-report, card 446d97f0, sections 3 and 4): the daemon's own ticker files one board card naming a near-duplicate pair of project memory notes, a later sweep updates that same card in place, a card moved to the terminal column keeps its pair reviewed until a note's version advances, and a new pair or an edited note surfaces again.
// The ticker runs on a short interval through the daemon's own LOOM_MEMORY_DEDUP_WATCH_INTERVAL_MS. Its cadence stamp (the app_meta key memory-dedup-last-sweep:<project>) is deleted by the judge (PLANTED: no route resets it) to make the next tick due again, and the stamp the sweep writes LAST, at or after the planted time, is what says that sweep finished, so every card is read after the sweep that produced it.
// Not asserted: the chunked yielding of a large sweep, the single-flight per project, the disabled cadence (0 hours), the expiry exclusion and the omitted-pair counts (TS sections 1, 2, 5, 7).
import { waitFor } from "../lib/client.mjs";
import { editLive, openRead } from "../lib/legacy-db.mjs";
import { own } from "../lib/runner.mjs";
import { tasksSession } from "./b1-mcp-r1-tasks.mjs";

const TITLE = "chore(memory): review likely-duplicate memory notes";
const FOO = [
  { key: "foo-widget-rollback-procedure", title: "Foo widget rollback procedure", text: "To roll back the foo widget deployment, stop the foo widget service, revert the foo widget config file to the previous foo widget version, and restart the foo widget service using the foo widget restart script." },
  { key: "foo-widget-rollback-procedure-v2", text: "To roll back the foo widget deployment: stop the foo widget service, revert the foo widget config file to the previous foo widget version, then restart the foo widget service with the foo widget restart script." },
];
const BAR = [
  { key: "bar-widget-snapshot-restore", title: "Bar widget snapshot restore", text: "To restore the bar widget database snapshot, pause the bar widget writer process, copy the bar widget backup archive onto the live bar widget data volume, then resume the bar widget writer process." },
  { key: "bar-widget-snapshot-restore-v2", text: "To restore the bar widget database snapshot: pause the bar widget writer process, copy the bar widget backup archive onto the live bar widget data volume, resume the bar widget writer process afterward." },
];

export default [
  own("db-the-memory-duplicate-ticker-files-one-card-updates-it-in-place-keeps-a-closed-pairs-reviewed-and-resurfaces-an-edited-pair", "on a daemon with a short ticker interval a near-duplicate pair of project memory notes is reported on one board card, a second pair updates that same card, a card moved to the terminal column stays closed with no new card while no note changed, and an edited note brings its pair back on a new card", ["POST /mcp/:sessionId", "GET /api/projects/:id/tasks", "GET /api/tasks/:id"], async (c) => {
    const { p, call } = await tasksSession(c);
    const stampKey = `memory-dedup-last-sweep:${p.id}`;
    const metaValue = (key) => { const db = openRead(c.daemon.loomHome); try { return db.prepare("SELECT value FROM app_meta WHERE key = ?").get(key)?.value ?? null; } finally { db.close(); } };
    const stamp = () => metaValue(stampKey);
    /** Makes the next tick due and returns once a sweep that began after this call has stamped its end. The time is taken BEFORE the delete: the stamp carries the tick's own start time, so a tick that fires between the delete and a later reading would stamp an earlier time and never satisfy the wait. */
    const sweep = async () => {
      const since = new Date().toISOString();
      editLive(c, (db) => db.prepare("DELETE FROM app_meta WHERE key = ?").run(stampKey));
      await waitFor(() => { const s = stamp(); return s !== null && s >= since ? s : null; }, { what: "a sweep that finished after the planted reset", timeoutMs: 40000 });
    };
    const cards = async () => {
      const list = (await c.api.get(`/api/projects/${p.id}/tasks`)).json.filter((t) => t.title === TITLE);
      return Promise.all(list.map(async (t) => (await c.api.get(`/api/tasks/${t.id}`)).json));
    };
    const write = async (note) => { const r = await call("memory_write", note); if (r?.error) throw new Error(`memory_write ${note.key} failed: ${JSON.stringify(r)}`); return r; };
    const names = (card, keys) => keys.map((k) => new RegExp(`(?<![A-Za-z0-9-])${k}(?![A-Za-z0-9-])`).test(card.body));

    for (let i = 0; i < 25; i++) await write({ key: `filler-note-${i}`, text: `filler note number ${i} discusses completely unrelated matters about topic number ${i} with generic words like apple banana cherry date elderberry fig grape honeydew` });
    await sweep();
    c.eq("(6) a corpus with no near-duplicate pair files no card and records no report card id although a sweep finished (TS L103)", [await cards(), metaValue(`memory-dedup-report-card:${p.id}`)], [[], null]);

    for (const n of FOO) await write(n);
    await sweep();
    const first = await cards();
    c.eq("(3) the first sweep after a pair exists files exactly one card with the conventional title naming both notes of the pair", [first.length, first[0] && names(first[0], FOO.map((n) => n.key))], [1, [true, true]]);

    for (const n of BAR) await write(n);
    await sweep();
    const second = await cards();
    c.eq("(3) a second sweep updates that same card in place: still one card with the same id, now naming both pairs", [second.map((x) => x.id), second[0] && names(second[0], [...FOO, ...BAR].map((n) => n.key))], [[first[0].id], [true, true, true, true]]);

    const columns = (await c.api.get(`/api/projects/${p.id}/board`)).json.columns;
    const terminal = columns.find((x) => x.role === "terminal").key;
    const moved = await call("tasks_update", { id: first[0].id, columnKey: terminal });
    c.check("(setup) the report card is moved to the terminal column", !moved?.error && (await cards())[0]?.columnKey === terminal, JSON.stringify(moved).slice(0, 200));
    await sweep();
    const closed = await cards();
    c.eq("(4) a sweep with no note changed leaves the closed card as it was and files no new card (TS L4 reviewed pairs)", [closed.map((x) => x.id), closed[0]?.columnKey === terminal, closed[0]?.body === second[0].body], [[first[0].id], true, true]);

    const fooV2 = FOO[1];
    await write({ key: fooV2.key, text: `${fooV2.text} Also keep the foo widget rollback ticket open.`, baseVersion: 1 });
    await sweep();
    const after = await cards();
    const fresh = after.find((x) => x.id !== first[0].id);
    c.eq("(4) an edited note brings its pair back on a new open card, the closed card stays closed, and the pair that did not change is not repeated", [after.length, fresh && fresh.columnKey !== terminal, fresh && names(fresh, [FOO[0].key, BAR[0].key]), after.find((x) => x.id === first[0].id)?.columnKey === terminal], [2, true, [true, false], true]);
  }, { own: true, env: { LOOM_MEMORY_DEDUP_WATCH_INTERVAL_MS: "1000" } }),
];
