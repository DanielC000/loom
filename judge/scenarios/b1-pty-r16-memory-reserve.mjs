// B1 pty round 16 (TS test project-memory-cited-reserve, card 3b4e5dd4): a pinned note the kickoff cites by key is packed ahead of the ordinary rotation, bounded by a reserve of at most 3 notes AND at most half the pinned tier's token cap.
// Round 2 only named this test in its header. Every expectation here is computed by an independent reimplementation of the packing (the TS test's own technique), from the same byte arithmetic the daemon uses (a token is a quarter of the UTF-8 bytes, rounded up),
// and the budget of each scenario is derived from the notes' own block sizes, so the numbers cannot drift from what the digest really holds.
import { S } from "../lib/runner.mjs";
import { deliveredKeys, digestOf, droppedKeys, kickoff, notesSession, setBudget } from "./b1-pty-r2-memory.mjs";

const HEADER = "## Pinned project memory (always included)";
const SEP = "\n\n";
const MAX_COUNT = 3;
const FRACTION = 0.5;
const tokens = (s) => Math.ceil(Buffer.byteLength(s, "utf8") / 4);
const stamp = () => `v1, ${new Date().toISOString().slice(0, 10)}`;
const blockOf = (n) => `### ${n.key} (${n.key}) [${stamp()}]\n${n.text}`;
const note = (key, size) => ({ key, text: "x".repeat(size) });

/** The reference pack: notes in delivery order, each kept unless the section so far plus its block exceeds `cap` tokens. */
function pack(order, cap) {
  const blocks = [];
  const kept = [];
  for (const n of order) {
    if (tokens([HEADER, ...blocks, blockOf(n)].join(SEP)) > cap) continue;
    blocks.push(blockOf(n));
    kept.push(n.key);
  }
  return { kept, dropped: order.map((n) => n.key).filter((k) => !kept.includes(k)) };
}

/** The reference reorder: up to MAX_COUNT cited notes, in their rotation order, while their blocks together stay within FRACTION of `cap`, move to the front. */
function reorder(order, cited, cap) {
  const blocks = [];
  const front = [];
  for (const n of order.filter((m) => cited.includes(m.key)).slice(0, MAX_COUNT)) {
    if (tokens([...blocks, blockOf(n)].join(SEP)) > Math.floor(cap * FRACTION)) break;
    blocks.push(blockOf(n));
    front.push(n);
  }
  return [...front, ...order.filter((n) => !front.includes(n))];
}

/** A fresh project holding `notes` as pinned notes whose plain delivery order is the array's order (the newest write comes first), a budget of `budget` tokens, and the first kickoff of an agent whose startup prompt cites `cited`. */
async function digestFor(c, notes, budget, cited) {
  const p = await c.project();
  const put = await notesSession(c, p);
  for (const n of [...notes].reverse()) await put(n.key, n.text, { pinned: true, title: n.key });
  await setBudget(c, p, budget);
  return digestOf(await kickoff(c, p, cited.length ? `Required reading: ${cited.join(", ")}.` : "Please start."));
}

export default [
  S("pty-kickoff-memory-cited-note-the-plain-rotation-drops-is-packed-first", "when the budget fits four of five equal pinned notes and the kickoff cites the one the plain order drops, that note is delivered, the note that would have been last takes its place in the drop line, and nothing warns that a cited note was lost; the same corpus without the citation drops the cited note", ["memory_write", "POST /api/agents/:id", "PATCH /api/projects/:id/config"], async (c) => {
    const notes = ["rsva0", "rsva1", "rsva2", "rsva3", "rsva4"].map((k) => note(k, 220));
    const budget = tokens([HEADER, ...notes.slice(0, 4).map(blockOf)].join(SEP));
    const plain = pack(notes, budget);
    c.eq("(setup) the budget fits exactly the first four notes of the plain order", [plain.kept, plain.dropped], [["rsva0", "rsva1", "rsva2", "rsva3"], ["rsva4"]]);
    const front = reorder(notes, ["rsva4"], budget);
    c.eq("(setup) a reserve of half the cap holds the cited note's block, so it moves to the front", front.map((n) => n.key), ["rsva4", "rsva0", "rsva1", "rsva2", "rsva3"]);
    const expected = pack(front, budget);

    const without = await digestFor(c, notes, budget, []);
    c.eq("without the citation the plain order delivers the first four and drops the last", [deliveredKeys(without), droppedKeys(without)], [plain.kept, plain.dropped]);
    const cited = await digestFor(c, notes, budget, ["rsva4"]);
    c.eq("with the citation the cited note comes first and the plain order's fourth note is the one dropped", [deliveredKeys(cited), droppedKeys(cited)], [expected.kept, expected.dropped]);
    c.check("the digest carries no warning that a cited note was dropped", !cited.includes("🔴"), cited.slice(0, 400));
  }, { own: true }),

  S("pty-kickoff-memory-cited-reserve-takes-at-most-three-notes-and-the-rest-keep-their-rotation-place", "with room for every note and five of six notes cited by the kickoff, the first three cited notes in rotation order are delivered ahead of the uncited note and the other two cited notes keep their ordinary place behind it", ["memory_write", "POST /api/agents/:id", "PATCH /api/projects/:id/config"], async (c) => {
    const notes = [note("cnta0", 60), note("cntc0", 60), note("cntc1", 60), note("cntc2", 60), note("cntc3", 60), note("cntc4", 60)];
    const cited = notes.slice(1).map((n) => n.key);
    const budget = 4000;
    const citedTokens = tokens(notes.slice(1).map(blockOf).join(SEP));
    c.check("(setup) all five cited blocks together fit within half the cap, so the token bound has slack", citedTokens <= Math.floor(budget * FRACTION), `${citedTokens} vs ${Math.floor(budget * FRACTION)}`);
    const slack = reorder(notes, cited, budget);
    c.eq("(setup) the cap holds every note, so the order is the whole of the difference", pack(slack, budget).dropped, []);
    c.eq("(setup) the count bound, not the token bound, ends the reserve at the third cited note", slack.map((n) => n.key), ["cntc0", "cntc1", "cntc2", "cnta0", "cntc3", "cntc4"]);
    const digest = await digestFor(c, notes, budget, cited);
    c.eq("the first three cited notes come first, then the uncited note, then the other two cited notes", deliveredKeys(digest), slack.map((n) => n.key));
  }, { own: true }),

  S("pty-kickoff-memory-cited-reserve-stops-at-half-the-token-cap-and-a-note-past-it-keeps-its-rotation-place", "with room for every note, two large cited notes that together exceed half the cap and two small uncited ones, only the first cited note is moved to the front and the second keeps its place behind the first uncited note", ["memory_write", "POST /api/agents/:id", "PATCH /api/projects/:id/config"], async (c) => {
    const notes = [note("frca0", 40), note("frcc0", 600), note("frcc1", 600), note("frca1", 40)];
    const cited = ["frcc0", "frcc1"];
    const budget = tokens([HEADER, ...notes.map(blockOf)].join(SEP)) + 4;
    const reserve = Math.floor(budget * FRACTION);
    c.check("(setup) the first cited note fits the reserve and the two together do not", tokens(blockOf(notes[1])) <= reserve && tokens([blockOf(notes[1]), blockOf(notes[2])].join(SEP)) > reserve, `${tokens(blockOf(notes[1]))} ${tokens([blockOf(notes[1]), blockOf(notes[2])].join(SEP))} ${reserve}`);
    const expected = reorder(notes, cited, budget).map((n) => n.key);
    c.eq("(setup) the token bound leaves the second cited note in its rotation place", expected, ["frcc0", "frca0", "frcc1", "frca1"]);
    c.eq("(setup) the cap holds every note", pack(reorder(notes, cited, budget), budget).dropped, []);
    const digest = await digestFor(c, notes, budget, cited);
    c.eq("the first cited note is moved to the front and the second stays behind the first uncited note", deliveredKeys(digest), expected);
  }, { own: true }),
];
