import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1) — pure file IO, no daemon/Db
// The transcript tail is read in PIECES (card 7080d68c): one read over 2 GiB aborts node and one decode over
// 512 MiB throws. `readIncrementalTail` (sessions/context.ts) with SMALL sizes through its options; no large
// file is made here.
//
// Run: 1) build (shared + daemon), 2) node packages/daemon/test/transcript-tail-pieces.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { useOwnLoomHome, mkdtempManaged, finishAndExit } from "./_tmp-fixture.mjs";

useOwnLoomHome("tail-pieces-home-");
// @decision a92a0913 — `claudeConfigHome()` reads this ahead of the home folder: never the owner's transcripts.
const configDir = mkdtempManaged("tail-pieces-claude-");
process.env.HOME = configDir;
process.env.USERPROFILE = configDir;
process.env.CLAUDE_CONFIG_DIR = configDir;
const C = await import("../dist/sessions/context.js");
const { readIncrementalTail: tail } = C;

let failed = 0;
async function scenario(name, fn) {
  try { await fn(); console.log(`ok   ${name}`); }
  catch (e) { failed++; console.log(`FAIL ${name}\n     ${String(e?.stack ?? e).split("\n").slice(0, 6).join("\n     ")}`); }
}
const dir = mkdtempManaged("tail-pieces-");
let n = 0;
const file = (content = "") => { const f = path.join(dir, `t${n++}.jsonl`); fs.writeFileSync(f, content); return f; };
const size = (f) => fs.statSync(f).size;
const bounds = (pieceBytes, maxLineBytes = 1 << 20, logBytes = 1 << 30) => ({ pieceBytes, maxLineBytes, logBytes });
const none = Buffer.alloc(0);
const captured = async (fn) => {
  const lines = [];
  const { log, warn } = console;
  console.log = console.warn = (...a) => lines.push(a.join(" "));
  try { await fn(); } finally { console.log = log; console.warn = warn; }
  return lines;
};

await scenario("the real sizes: 16 MiB pieces, a line limit that still decodes, a log line above 64 MiB", () => {
  assert.deepEqual([C.TAIL_PIECE_BYTES, C.TAIL_MAX_LINE_BYTES, C.TAIL_LOG_BYTES], [16, 256, 64].map((m) => m * 1024 * 1024));
});

// Two-, three- and four-byte characters, so that every small piece size cuts inside one.
const TEXT = ["é€😀", "", "a".repeat(40), "Ünï €€€ 😀😀", "{\"k\":1}\r"].join("\n") + "\nhalf-écri";
await scenario("every piece size gives the lines, offset and partial bytes of one read", async () => {
  const f = file(TEXT);
  const whole = await tail(f, size(f), 0, none);
  assert.deepEqual(whole.lines, TEXT.slice(0, TEXT.lastIndexOf("\n") + 1).split("\n"));
  for (let piece = 1; piece <= 40; piece++) {
    const r = await tail(f, size(f), 0, none, { bounds: bounds(piece) });
    assert.deepEqual(r.lines, whole.lines, `lines at ${piece}`);
    assert.equal(r.offset, whole.offset, `offset at ${piece}`);
    assert.ok(r.partialBytes.equals(whole.partialBytes), `partial at ${piece}`);
  }
});

await scenario("a sink gets the lines piece by piece and the result holds none", async () => {
  const f = file("one\ntwo\nthree\nfour\n");
  const batches = [];
  const r = await tail(f, size(f), 0, none, { bounds: bounds(5), sink: { reset: () => assert.fail("no shrink"), lines: (b) => batches.push(b) } });
  assert.ok(batches.length >= 3, `${batches.length} batches`);
  assert.deepEqual(batches.flat(), ["one", "two", "three", "four"]);
  assert.deepEqual([r.lines, r.offset, r.partialBytes.length], [[], size(f), 0]);
});

await scenario("a line over the limit is left out, said once, and reading goes on", async () => {
  const f = file(`before\n${"x".repeat(100)}`);
  const state = { offset: 0, partial: none, skipping: false };
  const seen = [];
  const step = async () => {
    const r = await tail(f, size(f), state.offset, state.partial, { bounds: bounds(8, 32), skippingLine: state.skipping });
    Object.assign(state, { offset: r.offset, partial: r.partialBytes, skipping: r.skippingLine });
    seen.push(...r.lines.filter(Boolean));
  };
  const said = await captured(async () => {
    await step();
    assert.equal(state.skipping, true);
    assert.equal(state.offset + state.partial.length, size(f), "it does not stand still");
    fs.appendFileSync(f, "x".repeat(100));
    await step();
    fs.appendFileSync(f, "xx\nafter\nlast");
    await step();
  });
  assert.deepEqual(seen, ["before", "after"]);
  assert.equal(state.skipping, false);
  assert.equal(state.partial.toString(), "last");
  assert.equal(state.offset, size(f) - 4);
  assert.equal(said.filter((l) => l.includes("is left out")).length, 1, said.join("\n"));
});

await scenario("a file that shrinks between two pieces ends the read; the next call resets before any line", async () => {
  const f = file("aaaa\nbbbb\ncccc\ndddd\n");
  const events = [];
  const sink = { reset: () => events.push("reset"), lines: (b) => { events.push(...b); if (events.length === 1) fs.writeFileSync(f, "zz\n"); } };
  const first = await tail(f, size(f), 0, none, { bounds: bounds(5), sink });
  assert.deepEqual([events, first.offset, first.readFailed], [["aaaa"], 5, false]);
  const next = await tail(f, size(f), first.offset, first.partialBytes, { bounds: bounds(5), sink });
  assert.deepEqual([next.truncated, next.offset, events], [true, 3, ["aaaa", "reset", "zz"]]);
});

await scenario("a file replaced by name between two pieces is read to its end from the one handle", async () => {
  const f = file("aaaa\nbbbb\ncccc\n");
  const seen = [];
  await tail(f, size(f), 0, none, { bounds: bounds(5), sink: { reset() {}, lines: (b) => {
    seen.push(...b);
    // Moved aside first: Windows refuses a rename ONTO an open file.
    if (seen.length === 1) { fs.renameSync(f, `${f}.old`); fs.writeFileSync(f, "XXXXXXXXXXXXXX\n"); }
  } } });
  assert.deepEqual(seen, ["aaaa", "bbbb", "cccc"]);
});

await scenario("a large unread tail is logged once, by file name only", async () => {
  const f = file("abc\n".repeat(50));
  const said = await captured(() => tail(f, size(f), 0, none, { bounds: bounds(16, 1 << 20, 100) }));
  assert.equal(said.length, 1, said.join("\n"));
  assert.equal(said[0], `[transcript] ${path.basename(f)}: 200 unread bytes, read in pieces`);
});

await scenario("a read that fails part way: the reader reports nothing, then goes on without counting twice", async () => {
  const transcript = await import("../dist/sessions/transcript.js");
  const cwd = mkdtempManaged("tail-pieces-cwd-");
  const id = "11111111-2222-3333-4444-555555555555";
  const f = transcript.engineTranscriptPath(cwd, id);
  assert.ok(f.startsWith(configDir), `the transcript stays in the test's own folder: ${f}`);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const line = (i) => JSON.stringify({ type: "assistant", pad: "p".repeat(1 << 20), message: { id: `m${i}`, model: "x", usage: { input_tokens: 1, output_tokens: 1 } } }) + "\n";
  fs.writeFileSync(f, Array.from({ length: 20 }, (_, i) => line(i)).join(""));
  const open = fs.promises.open;
  let reads = 0;
  fs.promises.open = async (...a) => {
    const fh = await open(...a);
    const read = fh.read.bind(fh);
    fh.read = (...r) => (++reads === 2 ? Promise.reject(new Error("EIO")) : read(...r));
    return fh;
  };
  const usage = new C.IncrementalRunUsageReader();
  try {
    assert.equal(await usage.read("s", cwd, id), null);
    const total = await usage.read("s", cwd, id);
    assert.equal(total.inputTokens, 20);
    assert.equal(total.turns, 20);
  } finally { fs.promises.open = open; }
});

await scenario("the whole-file readers' lines are those of split, at every piece size", () => {
  const whole = `${TEXT}\n\n`;
  for (const content of [TEXT, whole, "", "one", "\n"]) {
    const f = file(content);
    for (const piece of [1, 2, 3, 5, 8, 13, 64, 1 << 20]) {
      const got = [...C.transcriptLines(f, () => assert.fail("read failed"), { pieceBytes: piece, maxLineBytes: 1 << 20 })];
      assert.deepEqual(got, content.split("\n"), `${JSON.stringify(content.slice(0, 12))} at ${piece}`);
    }
  }
  const long = file(`a\n${"x".repeat(50)}\nb\n${"y".repeat(50)}`);
  for (const piece of [4, 1 << 20]) {
    assert.deepEqual([...C.transcriptLines(long, () => {}, { pieceBytes: piece, maxLineBytes: 10 })], ["a", "b"], `over-long at ${piece}`);
  }
  let said = 0;
  assert.deepEqual([...C.transcriptLines(path.join(dir, "none.jsonl"), () => said++)], []);
  assert.equal(said, 1);
});

await scenario("context and run usage are read even when the file is too large for one string", async () => {
  const transcript = await import("../dist/sessions/transcript.js");
  const cwd = mkdtempManaged("tail-pieces-cwd2-");
  const id = "22222222-2222-3333-4444-555555555555";
  const f = transcript.engineTranscriptPath(cwd, id);
  assert.ok(f.startsWith(configDir), f);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify({ type: "assistant", message: { id: "m", model: "x", usage: { input_tokens: 7, output_tokens: 1 } } }) + "\n");
  const read = fs.readFileSync;
  fs.readFileSync = (p, ...r) => { if (p === f) throw Object.assign(new Error("too long"), { code: "ERR_STRING_TOO_LONG" }); return read(p, ...r); };
  try {
    assert.equal(C.readContextStats(cwd, id)?.inputTokens, 7);
    assert.equal(C.readRunUsageFromFile(f)?.inputTokens, 7);
  } finally { fs.readFileSync = read; }
  assert.equal(C.readRunUsageFromFile(path.join(dir, "none.jsonl")), null);
});

const assistant = (input, id, extra = {}) => JSON.stringify({ type: "assistant", ...extra, message: { ...(id ? { id } : {}), model: "x", usage: { input_tokens: input, output_tokens: 1 } } });
/** A transcript of this test's own, at the engine path of `id` for a fresh cwd. */
async function engineFile(id, content) {
  const transcript = await import("../dist/sessions/transcript.js");
  const cwd = mkdtempManaged("tail-pieces-cwd3-");
  const f = transcript.engineTranscriptPath(cwd, id);
  assert.ok(f.startsWith(configDir), f);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, content);
  return { cwd, f };
}

await scenario("a line that is not an object, or holds a null block, throws out of no fold", async () => {
  const id = "33333333-2222-3333-4444-555555555555";
  const bad = [
    "null", "[null]", "7", "\"s\"",
    JSON.stringify({ type: "user", message: { content: [null, { type: "text", text: "asked" }] } }),
    JSON.stringify({ type: "assistant", message: { content: [null] } }),
  ];
  const { cwd, f } = await engineFile(id, [assistant(2), ...bad, assistant(3), ""].join("\n"));
  const stats = C.readContextStats(cwd, id);
  assert.deepEqual([stats.inputTokens, stats.lastUserText], [3, "asked"]);
  assert.equal(C.readRunUsageFromFile(f).inputTokens, 5);
  const usage = new C.IncrementalRunUsageReader(), context = new C.IncrementalContextStatsReader();
  assert.equal((await usage.read("s", cwd, id)).inputTokens, 5);
  assert.equal((await usage.read("s", cwd, id)).inputTokens, 5);
  assert.equal((await context.read("s", cwd, id)).inputTokens, 3);
  fs.appendFileSync(f, `null\n${assistant(4)}\n`);
  assert.equal((await usage.read("s", cwd, id)).inputTokens, 9);
  assert.equal((await context.read("s", cwd, id)).inputTokens, 4);
});

await scenario("the offset is stored before a piece is folded: a throw on a later piece counts nothing twice", async () => {
  const id = "44444444-2222-3333-4444-555555555555";
  // No message id, so nothing dedupes a line that is folded again.
  const { cwd, f } = await engineFile(id, `${assistant(1, null, { pad: "p".repeat(1 << 20) })}\n`.repeat(20));
  const secondPiece = size(f) - C.TAIL_PIECE_BYTES;
  const alloc = Buffer.alloc;
  let thrown = 0;
  Buffer.alloc = (n, ...r) => { if (n === secondPiece && thrown++ === 0) throw new RangeError("Array buffer allocation failed"); return alloc(n, ...r); };
  const usage = new C.IncrementalRunUsageReader();
  try { await assert.rejects(usage.read("s", cwd, id), RangeError); } finally { Buffer.alloc = alloc; }
  assert.equal(thrown, 1);
  assert.equal((await usage.read("s", cwd, id)).turns, 20);
  // The context reader counts turns too, and keeps its own position.
  thrown = 0;
  Buffer.alloc = (n, ...r) => { if (n === secondPiece && thrown++ === 0) throw new RangeError("Array buffer allocation failed"); return alloc(n, ...r); };
  const context = new C.IncrementalContextStatsReader();
  try { await assert.rejects(context.read("s", cwd, id), RangeError); } finally { Buffer.alloc = alloc; }
  assert.equal(thrown, 1);
  assert.equal((await context.read("s", cwd, id)).turns, 20);
});

/** The sampler's cursor methods over a Map; `insert` may throw, and then the cursor does not move. */
function cursorStore(insert) {
  const cursors = new Map();
  return {
    getMeta: () => undefined,
    seedUsageCursorsOnce: () => {},
    getUsageCursor: (eng) => cursors.get(eng) ?? null,
    usageLastLineElsewhere: () => null,
    bookUsage: (cursor, sample) => { if (sample) insert(sample); cursors.set(cursor.engineSessionId, cursor); },
  };
}

await scenario("a sample that could not be written is booked by the next tick, once", async () => {
  const { UsageSampler } = await import("../dist/sessions/usage-sampler.js");
  const id = "99999999-2222-3333-4444-555555555555";
  const { cwd, f } = await engineFile(id, `${assistant(6, "a")}\n`);
  const rows = [];
  let busy = 0;
  const db = {
    listLiveSessions: () => [{ id: "s", cwd, engineSessionId: id, projectId: "p", agentId: "a", role: "worker", taskId: null }],
    ...cursorStore((row) => { if (busy-- > 0) throw new Error("SQLITE_BUSY"); rows.push(row.inputTokens); }),
    pruneUsageSamples: () => {},
  };
  const sampler = new UsageSampler({ db, intervalMs: 1000, retentionDays: 1 });
  await captured(async () => {
    busy = 1; // the first sight
    await sampler.tick();
    await sampler.tick();
    await sampler.tick();
    assert.deepEqual(rows, [6]);
    fs.appendFileSync(f, `${assistant(11, "b")}\n`);
    busy = 1; // a later delta
    await sampler.tick();
    await sampler.tick();
    await sampler.tick();
  });
  assert.deepEqual(rows, [6, 11]);
});

await scenario("one session's failure stops neither the other sessions nor the pruning", async () => {
  const { UsageSampler } = await import("../dist/sessions/usage-sampler.js");
  const { MidTurnContextSampler } = await import("../dist/sessions/mid-turn-context-sampler.js");
  const id = "55555555-2222-3333-4444-555555555555";
  const { cwd } = await engineFile(id, `${assistant(6, "m")}\n`);
  const session = (sid) => ({ id: sid, cwd, engineSessionId: id, projectId: "p", agentId: "a", role: "worker", taskId: null, busy: true, harness: null });
  const booked = [], counted = [];
  let pruned = 0;
  const db = {
    listLiveSessions: () => [session("first"), session("second")],
    ...cursorStore((row) => { if (row.sessionId === "first") throw new Error("SQLITE_BUSY"); booked.push(row.sessionId); }),
    pruneUsageSamples: () => { pruned++; },
    setContextCountersIfUnchanged: (sid) => { if (sid === "first") throw new Error("SQLITE_BUSY"); counted.push(sid); },
  };
  const said = await captured(async () => {
    await new UsageSampler({ db, intervalMs: 1000, retentionDays: 1 }).tick();
    await new MidTurnContextSampler({ db }).tick();
  });
  assert.deepEqual([booked, pruned, counted], [["second"], 1, ["second"]]);
  assert.ok(said.some((l) => l.includes("first")), said.join("\n"));
});

/** Run `fn` with the `nth` call of `fs.promises` file reads failing. */
async function failingHandleRead(nth, fn) {
  const open = fs.promises.open;
  let reads = 0;
  fs.promises.open = async (...a) => {
    const fh = await open(...a);
    const read = fh.read.bind(fh);
    fh.read = (...r) => (++reads === nth ? Promise.reject(new Error("EIO")) : read(...r));
    return fh;
  };
  try { return await fn(); } finally { fs.promises.open = open; }
}

await scenario("the context reader reports nothing from a read that failed part way, however much it had read", async () => {
  const id = "66666666-2222-3333-4444-555555555555";
  const { cwd } = await engineFile(id, `${assistant(2, "a")}\n${assistant(9, "b")}\n`);
  const context = new C.IncrementalContextStatsReader(bounds(assistant(2, "a").length + 1));
  assert.equal(await failingHandleRead(2, () => context.read("s", cwd, id)), null, "the first piece's reading is not the last one");
  assert.deepEqual(await context.read("s", cwd, id), { inputTokens: 9, turns: 2, model: "x" });
});

await scenario("both incremental readers keep skipping an over-long line across calls", async () => {
  const id = "77777777-2222-3333-4444-555555555555";
  const { cwd, f } = await engineFile(id, `${assistant(2, "a")}\n${"x".repeat(400)}`);
  const usage = new C.IncrementalRunUsageReader(bounds(64, 200));
  const context = new C.IncrementalContextStatsReader(bounds(64, 200));
  await captured(async () => {
    assert.equal((await usage.read("s", cwd, id)).inputTokens, 2);
    assert.equal((await context.read("s", cwd, id)).inputTokens, 2);
    // The rest of the over-long line looks like a turn of its own: it is not one.
    fs.appendFileSync(f, `${assistant(50, "junk")}\n${assistant(3, "b")}\n`);
    assert.equal((await usage.read("s", cwd, id)).inputTokens, 5);
    assert.deepEqual(await context.read("s", cwd, id), { inputTokens: 3, turns: 2, model: "x" });
  });
});

await scenario("a line that ends inside the piece where it crossed the limit is left out by both readers alike", async () => {
  const f = file("a\nxxxxxxxxxxx\nb\n"); // 11 bytes over a limit of 10, all in one piece
  const said = await captured(async () => {
    assert.deepEqual((await tail(f, size(f), 0, none, { bounds: bounds(1 << 20, 10) })).lines, ["a", "b", ""]);
    assert.deepEqual([...C.transcriptLines(f, () => assert.fail("read failed"), { pieceBytes: 1 << 20, maxLineBytes: 10 })], ["a", "b", ""]);
  });
  assert.equal(said.filter((l) => l.includes("is left out")).length, 2, said.join("\n"));
});

await scenario("a whole-file read that fails part way is reported, and neither reader answers from a part", async () => {
  const id = "88888888-2222-3333-4444-555555555555";
  const { cwd, f } = await engineFile(id, `${assistant(2, "a")}\n`);
  const read = fs.readSync;
  /** The first read of each call gets the whole file; the one after it fails. */
  const failing = (fn) => {
    let reads = 0;
    fs.readSync = (...a) => { if (++reads === 2) throw new Error("EIO"); return read(...a); };
    try { return fn(); } finally { fs.readSync = read; }
  };
  let reported = 0;
  assert.deepEqual(failing(() => [...C.transcriptLines(f, () => reported++)]), [assistant(2, "a")]);
  assert.equal(reported, 1);
  assert.equal(failing(() => C.readContextStats(cwd, id)), null);
  assert.equal(failing(() => C.readRunUsageFromFile(f)), null, "a run is never booked with a part of its cost");
  assert.equal(C.readRunUsageFromFile(f).inputTokens, 2);
});

await scenario("the whole-file lines close their file, read to the end or not", () => {
  const f = file("one\ntwo\n");
  const { openSync, closeSync } = fs;
  const open = new Set();
  fs.openSync = (...a) => { const fd = openSync(...a); open.add(fd); return fd; };
  fs.closeSync = (fd) => { open.delete(fd); return closeSync(fd); };
  try {
    assert.equal([...C.transcriptLines(f, () => {})].length, 3);
    assert.equal(open.size, 0, "read to the end");
    for (const line of C.transcriptLines(f, () => {})) { assert.equal(line, "one"); break; }
    assert.equal(open.size, 0, "left early");
  } finally { Object.assign(fs, { openSync, closeSync }); }
});

console.log(failed === 0 ? "\nALL PASS" : `\n${failed} FAILED`);
await finishAndExit(failed === 0 ? 0 : 1);
