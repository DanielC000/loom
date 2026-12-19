// B1 pty round 2: the project-memory digest a session's kickoff carries (TS tests project-memory-floor-compact, -dropped-title, -cited-dropped, -cited-reserve, -pinned-fairness,
// -pinned-order, -relevance-selection). The judge writes real notes through memory_write, sets the project's memory.budgetTokens, and reads the digest off the first turn the engine of a
// fresh session received. The fake engine's log keeps a turn on one line, so the digest is read with the line breaks gone: "### title (key) [v1, date]" then the note text.
import { waitFor } from "../lib/client.mjs";
import { notesOf } from "../lib/notes.mjs";
import { S } from "../lib/runner.mjs";

const OPTS = { own: true };
const PAD = ` ${"filler ".repeat(80)}`;
const HEADER = /### (.*?) \(([^()]+)\) \[v\d+, \d{4}-\d\d-\d\d\]/g;

const write = async (m, key, text, extra = {}) => { const r = (await m.call("memory_write", { key, text, ...extra })).data; if (r.error || r.conflict) throw new Error(`memory_write ${key}: ${JSON.stringify(r)}`); return r; };

export async function notesSession(c, project) {
  const sess = await c.session((await c.agent(project.id)).id);
  const m = c.mcp(sess);
  await m.init();
  return (key, text, extra) => write(m, key, text, extra);
}

/** The first turn a fresh session of `project` takes, after the agent's startup prompt was set to `startup`; the session is stopped again. */
export async function kickoff(c, project, startup = "Please start.") {
  const agent = await c.agent(project.id);
  c.status("(setup) the agent's startup prompt is set", await c.api.post(`/api/agents/${agent.id}`, { startupPrompt: startup }), 200);
  const sess = await c.session(agent.id);
  await waitFor(() => c.promptsOf(sess.id).length >= 1, { what: "the session's first turn" });
  const turn = c.promptsOf(sess.id)[0].replace(/[\r\n]/g, "");
  await c.api.post(`/api/sessions/${sess.id}/stop`, { mode: "hard" });
  return turn;
}

export const setBudget = async (c, p, budgetTokens) => c.status("(setup) the project's memory budget is set", await c.api.patch(`/api/projects/${p.id}/config`, { config: { memory: { budgetTokens } } }), 200);
export const digestOf = (turn) => turn.slice(turn.indexOf("[loom:project-memory]"));
export const deliveredKeys = (digest) => [...digest.matchAll(HEADER)].map((m) => m[2]);
const droppedLine = (digest) => /⚠️ \d+ pinned note\(s\) dropped for budget: (.*?)(?=🔴|## |\[\/loom:project-memory\]|$)/.exec(digest)?.[1] ?? "";
export const droppedKeys = (digest) => droppedLine(digest).split(", ").filter(Boolean).map((e) => e.split(" — ")[0].replace(/ \(never delivered\)$/, ""));
const neverDelivered = (digest) => droppedLine(digest).split(", ").filter((e) => e.endsWith("(never delivered)")).map((e) => e.split(" — ")[0].replace(/ \(never delivered\)$/, ""));

export default [
  S("pty-kickoff-memory-floor-notes-ride-as-their-rule-line-unless-short-or-cited", "a never-drop pinned note longer than the short-note size reaches a kickoff as its header, its first eligible line and a memory_read pointer, with the rule line taken from the first plain or quoted line after any provenance line and heading, a short never-drop note and one the kickoff cites by key reach it whole, and the floor notes come before the other pinned notes", ["memory_write", "POST /api/agents/:id"], async (c) => {
    const p = await c.project();
    const put = await notesSession(c, p);
    const floor = { pinned: true, tags: ["never-drop"] };
    await put("rest-note", "An ordinary pinned note.", { pinned: true, title: "Rest note" });
    await put("floor-short", "Short floor note, whole.", { ...floor, title: "Short floor" });
    await put("floor-plain", `First plain line.\n\n> a later quote${PAD}`, { ...floor, title: "Plain first" });
    await put("floor-quote", `> The quoted rule.\n\nplain line after${PAD}`, { ...floor, title: "Quote first" });
    await put("floor-prov", `**Est. 2026-08-01, card abc.**\n\n## THE RULE\n> THE RULE: do X\n\nmore text${PAD}`, { ...floor, title: "Provenance first" });
    await put("floor-cited", `Cited rule line.\n\nCITED-TAIL-MARK${PAD}`, { ...floor, title: "Cited floor" });
    const digest = digestOf(await kickoff(c, p, "Please read floor-cited first."));
    const pointer = (key) => `[… \`memory_read\` ${key} for the full note]`;
    c.check("a long floor note is its header, its first plain line and the pointer, with a later quote left out", digest.includes(`### Plain first (floor-plain) `) && /\(floor-plain\) \[v1, [\d-]+\]First plain line\.\[… `memory_read` floor-plain for the full note\]/.test(digest) && !digest.includes("a later quote"), digest);
    c.check("a quote that comes first is the rule, without its quote marker", /\(floor-quote\) \[v1, [\d-]+\]The quoted rule\.\[… `memory_read` floor-quote for the full note\]/.test(digest) && !digest.includes("plain line after"), digest);
    c.check("a provenance line and a heading are skipped and the quoted rule after them is the line", /\(floor-prov\) \[v1, [\d-]+\]THE RULE: do X\[… `memory_read` floor-prov for the full note\]/.test(digest), digest);
    c.check("a short floor note is carried whole, with no pointer", /\(floor-short\) \[v1, [\d-]+\]Short floor note, whole\./.test(digest) && !digest.includes(pointer("floor-short")), digest);
    c.check("a floor note the kickoff cites by key is carried in full, filler and all, with no pointer", /\(floor-cited\) \[v1, [\d-]+\]Cited rule line\.[\s\S]*CITED-TAIL-MARK[\s\S]*filler/.test(digest) && !digest.includes(pointer("floor-cited")), digest);
    c.check("the other long floor notes do not carry their filler", (digest.match(/filler /g) ?? []).length < 200, String((digest.match(/filler /g) ?? []).length));
    const order = deliveredKeys(digest);
    c.check("every floor note comes before the ordinary pinned note", order.indexOf("rest-note") > Math.max(...["floor-short", "floor-plain", "floor-quote", "floor-prov", "floor-cited"].map((k) => order.indexOf(k))), order.join(","));
  }, OPTS),

  S("pty-kickoff-memory-drop-line-names-each-dropped-note-with-its-title-and-warns-about-a-cited-one", "when the budget drops pinned notes the digest says so on one line that lists every dropped note as key, a dash and its title (a note without a title as the bare key, a title over the cut-off cut with an ellipsis), marks one that never reached a kickoff, and adds a warning naming the notes the kickoff cited by key that were dropped", ["memory_write", "POST /api/agents/:id"], async (c) => {
    const p = await c.project();
    const put = await notesSession(c, p);
    const LONG_TITLE = "A very long title ".repeat(10).trim();
    await put("note-n6", "body of n6. ".repeat(100), { pinned: true, title: LONG_TITLE });
    await put("note-n7", "body of n7. ".repeat(100), { pinned: true });
    for (const k of ["n1", "n2", "n3", "n4", "n5"]) await put(`note-${k}`, `body of ${k}. `.repeat(100), { pinned: true, title: `Title of ${k}` });
    await setBudget(c, p, 700);
    const digest = digestOf(await kickoff(c, p, "Read note-n1 note-n2 note-n3 note-n4 note-n5 note-n6 note-n7 first."));
    const line = droppedLine(digest);
    const dropped = droppedKeys(digest);
    c.check("some pinned notes were dropped for budget, and the line counts them", dropped.length >= 2 && new RegExp(`⚠️ ${dropped.length} pinned note\\(s\\) dropped for budget:`).test(digest), digest);
    c.eq("every pinned note is either delivered or on the drop line, none twice", [...deliveredKeys(digest), ...dropped].sort(), ["note-n1", "note-n2", "note-n3", "note-n4", "note-n5", "note-n6", "note-n7"]);
    const entry = (key) => line.split(", ").find((e) => e.startsWith(`${key} `) || e === key);
    const titled = dropped.filter((k) => /^note-n[1-5]$/.test(k));
    c.check("a dropped note with a title is listed as its key, a dash and the title, then the never-delivered marker", titled.length > 0 && titled.every((k) => entry(k) === `${k} — Title of ${k.slice(-2)} (never delivered)`), line);
    c.eq("a dropped note without a title is the bare key", entry("note-n7"), "note-n7 (never delivered)");
    const e = entry("note-n6") ?? "";
    c.check("a dropped note with a long title has the title cut with an ellipsis", e.includes("…") && !e.includes(LONG_TITLE) && e.startsWith("note-n6 — A very long title"), e);
    const warning = /🔴 (\d+) note\(s\) this kickoff cited by key were dropped for budget and did NOT reach you — run memory_read on each: (.*?)(?=##|\[\/loom:project-memory\]|$)/.exec(digest);
    c.check("the warning names every dropped note, all of which the kickoff cited", !!warning && Number(warning[1]) === dropped.length && warning[2].split(", ").sort().join() === [...dropped].sort().join(), digest);
    c.check("the drop line comes before the warning", digest.indexOf("⚠️") < digest.indexOf("🔴"), digest);
  }, OPTS),

  S("pty-kickoff-memory-pinned-notes-come-newest-first-and-rotate-until-every-note-was-delivered", "with a budget that fits some but not all equal-size pinned notes the first kickoff takes the newest notes and drops the oldest, successive kickoffs rotate so that every note is delivered at least once, and a dropped note is marked as never delivered exactly while no earlier kickoff carried it", ["memory_write", "POST /api/agents/:id"], async (c) => {
    const p = await c.project();
    const put = await notesSession(c, p);
    const KEYS = ["rot-a", "rot-b", "rot-c", "rot-d", "rot-e", "rot-f"];
    for (const k of KEYS) await put(k, `equal sized body for ${k}. `.repeat(12), { pinned: true, title: k });
    await setBudget(c, p, 300);
    const seen = new Set();
    const rounds = [];
    for (let i = 0; i < 6; i++) {
      const digest = digestOf(await kickoff(c, p));
      rounds.push({ delivered: deliveredKeys(digest), dropped: droppedKeys(digest), marked: neverDelivered(digest), before: new Set(seen) });
      for (const k of deliveredKeys(digest)) seen.add(k);
    }
    const first = rounds[0];
    c.check("the first kickoff carries some but not all of the notes", first.delivered.length > 0 && first.dropped.length > 0, JSON.stringify(first));
    c.eq("the first kickoff carries the newest notes in newest-first order and drops the oldest", first.delivered, [...KEYS].reverse().slice(0, first.delivered.length));
    c.eq("every note was delivered at least once over the six kickoffs", [...seen].sort(), KEYS);
    c.eq("a note is marked never delivered on a drop line exactly when no earlier kickoff carried it", rounds.map((r) => [r.dropped.filter((k) => !r.before.has(k)).sort(), r.marked.sort()]).map(([a, b]) => a.join() === b.join()), rounds.map(() => true));
    c.check("some round dropped a note an earlier round had carried, and did not mark it", rounds.some((r) => r.dropped.some((k) => r.before.has(k)) && r.marked.length < r.dropped.length), JSON.stringify(rounds));
  }, OPTS),

  S("pty-kickoff-memory-long-notes-are-cut-to-their-lead-and-a-related-note-still-arrives-behind-a-full-pinned-set", "a long ordinary pinned note reaches a kickoff as its lead and a pointer with the omitted size, one the kickoff cites by key reaches it whole, and an unpinned note that shares a rare word with the kickoff is delivered under the related heading even though the pinned notes alone would fill the budget, while an unpinned note sharing nothing is not", ["memory_write", "POST /api/agents/:id"], async (c) => {
    const p = await c.project();
    const put = await notesSession(c, p);
    const LATE = "LATE-SENTINEL-DO-NOT-RENDER";
    const longText = (lead) => [`${lead} lead rule sentence that must survive the cut.`, ...Array.from({ length: 12 }, (_, i) => `Paragraph ${i} ${"filler ".repeat(25)}`), LATE].join("\n\n");
    await put("long-cited", longText("Cited"), { pinned: true, title: "Long cited" });
    for (const k of ["pad-a", "pad-b", "pad-c", "pad-d"]) await put(k, `pinned padding for ${k}. `.repeat(120), { pinned: true, title: k });
    await put("long-plain", longText("Plain"), { pinned: true, title: "Long plain" });
    await put("related-hit", "Concerning zzquasarword and nothing else, never pinned.", { title: "Related hit" });
    await put("related-miss", "Concerning yyunmatchedword and nothing else, never pinned.", { title: "Related miss" });
    await setBudget(c, p, 1500);
    const digest = digestOf(await kickoff(c, p, "Please read long-cited, and look at zzquasarword."));
    const plain = /### Long plain \(long-plain\) \[v\d+, [\d-]+\](.*?)(?=### |## |⚠️|$)/s.exec(digest)?.[1] ?? "";
    const cited = /### Long cited \(long-cited\) \[v\d+, [\d-]+\](.*?)(?=### |## |⚠️|$)/s.exec(digest)?.[1] ?? "";
    c.check("the long ordinary note is its lead followed by a pointer that gives the omitted size and the key, and the end of the note is not carried", plain.startsWith("Plain lead rule sentence that must survive the cut.") && /\[… \d+ more chars omitted — `memory_read` long-plain for the full note\]/.test(plain) && !plain.includes(LATE), plain.slice(0, 400));
    c.check("the long note the kickoff cites is carried whole, its last paragraph included", cited.startsWith("Cited lead rule sentence") && cited.includes(LATE) && !cited.includes("more chars omitted"), cited.slice(-200));
    const related = digest.slice(digest.indexOf("## Related project memory"));
    c.check("the related heading names the kickoff and carries the note that shares the rare word", digest.includes("## Related project memory (matched your kickoff)") && /### Related hit \(related-hit\)/.test(related), digest.slice(-600));
    c.check("the note that shares nothing with the kickoff is not carried anywhere", !digest.includes("related-miss"), digest.slice(-600));
    c.check("the pinned set did not fit, so something pinned was dropped for budget while the related note arrived", droppedKeys(digest).length > 0, digest.slice(-900));
  }, OPTS),

  S("pty-resume-sends-the-memory-digest-again-only-after-the-memory-changed", "resuming a session whose project memory did not change sends no digest, however many times it is resumed against a budget that drops pinned notes, a memory write makes the next resume send one digest turn, and the resume after that sends none again", ["memory_write", "POST /api/sessions/:id/resume", "POST /api/sessions/:id/input"], async (c) => {
    const p = await c.project();
    const put = await notesSession(c, p);
    for (const k of ["a", "b", "c", "d", "e", "f"]) await put(`rot-${k}`, `equal sized body for ${k}. `.repeat(12), { pinned: true, title: k });
    await setBudget(c, p, 300);
    const agent = await c.agent(p.id);
    c.status("(setup) the agent's startup prompt is set", await c.api.post(`/api/agents/${agent.id}`, { startupPrompt: "Please start." }), 200);
    const sess = await c.session(agent.id);
    await waitFor(() => c.promptsOf(sess.id).length >= 1, { what: "the first turn" });
    const digests = () => notesOf(c.promptsOf(sess.id).slice(1), "[loom:project-memory]").length;
    c.eq("the fresh session carried the digest inside its first turn, not as a separate one", [digests(), c.promptsOf(sess.id)[0].includes("[loom:project-memory]")], [0, true]);
    let marker = 0;
    const cycle = async () => {
      await c.api.post(`/api/sessions/${sess.id}/stop`, { mode: "hard" });
      await waitFor(async () => (await c.sessionRow(sess.id))?.processState !== "live", { what: "the session stopped" });
      const boots = c.bootCount(sess.id);
      c.status("the session is resumed", await c.api.post(`/api/sessions/${sess.id}/resume`, {}), 200);
      await c.bootAfter(sess.id, boots);
      const text = `MARKER-${++marker}`;
      await waitFor(async () => (await c.api.post(`/api/sessions/${sess.id}/input`, { text })).status === 200, { what: "the marker line accepted" });
      await waitFor(() => c.promptsOf(sess.id).some((t) => t.includes(text)), { what: "the marker line reached the engine", timeoutMs: 40000 });
    };
    for (let i = 0; i < 3; i++) await cycle();
    c.eq("three resumes with unchanged memory sent no digest turn", digests(), 0);
    const writer = c.mcp(await c.session((await c.agent(p.id)).id));
    await writer.init();
    await write(writer, "rot-new", "a brand new note", { pinned: true, title: "new" });
    await cycle();
    c.eq("the first resume after a memory write sent one digest turn", digests(), 1);
    await cycle();
    c.eq("the next resume with no further write sent none", digests(), 1);
  }, OPTS),

  S("pty-worker-kickoff-carries-the-memory-digest-and-a-project-without-notes-carries-no-memory-tag", "a worker spawned on a card by a manager gets the project's memory digest in its kickoff, written by another session before it, and in a project with no memory notes neither a worker's nor a plain session's first turn mentions project memory at all", ["memory_write", "worker_spawn"], async (c) => {
    const empty = await c.project();
    const emptyTurn = await kickoff(c, empty, "Please start.");
    c.eq("a plain session of a project without notes gets exactly its startup prompt", emptyTurn, "Please start.");
    const mgr = await c.manager();
    const put = await notesSession(c, mgr.p);
    await put("worker-visible", "This note was written before the worker existed.", { pinned: true, title: "Worker visible" });
    const w = await c.worker(mgr, { kickoffPrompt: "Do the judge task." });
    await waitFor(() => c.promptsOf(w.id).length >= 1, { what: "the worker's first turn" });
    const turn = c.promptsOf(w.id)[0].replace(/[\r\n]/g, "");
    c.check("the worker's first turn carries its kickoff and then the digest with the note", turn.includes("Do the judge task.") && turn.includes("[loom:project-memory]") && /### Worker visible \(worker-visible\) \[v1, [\d-]+\]This note was written before the worker existed\./.test(turn), turn);
    c.check("the kickoff comes before the digest", turn.indexOf("Do the judge task.") < turn.indexOf("[loom:project-memory]"), turn);
  }, OPTS),
];
