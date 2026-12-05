// B1 MCP round 12: memory_list answers a small store inline and an oversized store as a pointer to a file under the caller's own scratch directory (TS test mcp-memory-skill-spill, part (a)).
import fs from "node:fs";
import path from "node:path";
import { S } from "../lib/runner.mjs";

const BUDGET = 48000;

export default [
  S("mcp-memory-list-answers-a-small-store-inline-and-an-oversized-store-as-a-pointer-to-its-ndjson-under-the-callers-scratch-directory", "memory_list on a project with two small notes answers two NDJSON lines and no pointer, and after enough two-thousand-character notes to pass the inline budget answers one pointer object whose file lies under the calling session's own scratch directory and holds one parseable line per note", ["memory_write", "memory_list"], async (c) => {
    const p = await c.project(c.uniq("memspill"));
    const sess = await c.session((await c.agent(p.id)).id);
    const T = c.mcp(sess);
    await T.init();
    const call = async (tool, args = {}) => (await T.call(tool, args)).data;
    const text = async (tool, args = {}) => (await T.call(tool, args)).raw?.result?.content?.[0]?.text ?? "";
    for (const k of ["small-1", "small-2"]) await call("memory_write", { key: k, text: `a small note ${k}` });
    const small = await text("memory_list");
    const smallRows = small.split("\n").map((l) => JSON.parse(l));
    c.eq("(a) a small store answers one bare NDJSON line per note, no pointer", [smallRows.map((r) => r.key).sort(), small.includes("notesFile")], [["small-1", "small-2"], false]);

    const big = "y".repeat(2000);
    const written = new Map([["small-1", "a small note small-1"], ["small-2", "a small note small-2"]]);
    let lastInline = small.length;
    let pointer = null;
    for (let i = 0; pointer === null && i < Math.ceil(BUDGET / 2000) + 10; i++) {
      await call("memory_write", { key: `big-${i}`, text: big });
      written.set(`big-${i}`, big);
      const listed = await text("memory_list");
      if (listed.includes("notesFile")) pointer = JSON.parse(listed);
      else lastInline = listed.length;
    }
    c.check("(a) the store spilled before the loop ran out", pointer !== null);
    const total = written.size;
    const rowWidth = Math.ceil(lastInline / (total - 1));
    c.check("(a) the last store that stayed inline was just under the inline budget, within one row (about 2450 characters with metadata) of it, so the budget is pinned to one row", lastInline <= BUDGET && lastInline > BUDGET - rowWidth - 1, `${lastInline} chars, one note is about ${rowWidth}`);
    c.check("(a) the spilled text is over the inline budget", pointer.notesChars > BUDGET, pointer.notesChars);
    c.eq("(a) an oversized store answers one pointer object carrying the file, its length, the row count and a note", [typeof pointer.notesFile, typeof pointer.notesChars, pointer.rowCount, typeof pointer.note, Array.isArray(pointer)], ["string", "number", total, "string", false]);
    const scratch = path.resolve(c.daemon.loomHome, "tmp", "scratch", sess.id) + path.sep;
    c.check("(a) the file lies under the calling session's own scratch directory", path.resolve(pointer.notesFile).startsWith(scratch), pointer.notesFile);
    const file = fs.readFileSync(pointer.notesFile, "utf8");
    const lines = file.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } });
    c.eq("(a) notesChars is the file's own length and the file holds one parseable line per note including the first big one", [file.length, lines.filter(Boolean).length, lines.length, lines.some((r) => r?.key === "big-0")], [pointer.notesChars, total, total, true]);
    c.eq("(a) every spilled row carries exactly the key and the text that was written, whole", Object.fromEntries(lines.filter(Boolean).map((r) => [r.key, r.text]).sort(([a], [b]) => (a < b ? -1 : 1))), Object.fromEntries([...written].sort(([a], [b]) => (a < b ? -1 : 1))));
  }),
];
