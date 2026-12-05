// B1 MCP round 4: project memory write rules (TS tests project-memory-control-chars, project-memory-baseversion-delete-conflict, project-memory-near-duplicate).
import { rebootManager } from "../lib/legacy-db.mjs";
import { S, own } from "../lib/runner.mjs";

const ESC = "\u001b";
const BEL = "\u0007";
const CSI = "\u009b";

async function notes(c, p) {
  const sess = await c.session((await c.agent(p.id)).id);
  const m = c.mcp(sess);
  await m.init();
  return { sess, call: async (tool, args) => (await m.call(tool, args)).data };
}
const errOf = (d) => (typeof d?.error === "string" ? d.error : "");
const nd = (d) => (typeof d === "string" ? d.split("\n").filter(Boolean).map((l) => JSON.parse(l)) : Array.isArray(d) ? d : d ? [d] : []);

export default [
  S("mcp-memory-write-refuses-control-bytes-in-every-free-text-field-and-keeps-tabs-and-newlines", "memory_write refuses an ESC, C0 or C1 byte in text, title, a tag, triggerGlob or a request id naming the field and the byte class but never echoing the content, writes nothing, answers a bad key with the slug rule instead, still accepts tab, newline and carriage return, and tells a refusal apart from a version conflict", ["memory_write", "memory_read"], async (c) => {
    const p = await c.project(c.uniq("mc"));
    const { call } = await notes(c, p);
    const refusedWhole = async (label, args, field, cls, leaked) => {
      const r = await call("memory_write", args);
      const e = errOf(r);
      c.check(`${label}: refused naming the field and the byte class`, e.includes(`"${field}"`) && e.includes(cls), JSON.stringify(r).slice(0, 300));
      c.check(`${label}: the error echoes none of the written content`, leaked.every((w) => !e.includes(w)), e);
      c.check(`${label}: it is a plain refusal, not a version conflict`, r.conflict === undefined && r.current === undefined, JSON.stringify(r).slice(0, 300));
      c.check(`${label}: nothing was stored under the key`, errOf(await call("memory_read", { key: args.key })).includes("no memory note"), "stored");
    };
    await refusedWhole("(1) ESC in text", { key: "note-1", text: `hello ${ESC} world` }, "text", "ESC", ["hello", "world"]);
    await refusedWhole("(3) C0 in title", { key: "note-2", title: `Title${BEL}Bad`, text: "clean text" }, "title", "C0", ["Title", "Bad"]);
    await refusedWhole("(4) ESC in a tag", { key: "note-3", text: "clean text", tags: ["ok-tag", `bad${ESC}tag`] }, "tags", "ESC", ["bad", "ok-tag"]);
    await refusedWhole("(5) C1 in triggerGlob", { key: "note-4", text: "clean text", triggerGlob: `packages/${CSI}/**` }, "triggerGlob", "C1", ["packages"]);
    await refusedWhole("(5b) ESC in a request id", { key: "note-5", text: "clean text", requestIds: [`req${ESC}bad`] }, "requestIds", "ESC", ["bad"]);
    const t = await call("memory_write", { key: "note-t", title: `Bad${ESC}Title`, text: "clean" });
    c.check("(10) the title refusal names ESC and no echoed word of the title", errOf(t).includes("ESC") && !errOf(t).includes("Title") && !errOf(t).toLowerCase().includes("bad"), errOf(t));
    const g = await call("memory_write", { key: "note-6", text: "clean text", tags: [`x${CSI}y`] });
    c.check("(11) a C1 byte in a tag is refused naming tags", errOf(g).includes("tags") && errOf(g).includes("C1"), JSON.stringify(g).slice(0, 300));

    const badKey = await call("memory_write", { key: `bad${ESC}key`, text: "clean" });
    c.check("(12) an ESC in the key is refused by the slug rule, not the control-byte rule", errOf(badKey).includes("slug") && !errOf(badKey).includes("ESC"), JSON.stringify(badKey).slice(0, 300));
    const badExp = await call("memory_write", { key: "note-exp", text: "clean text", expiresAt: `2026-01-01${ESC}` });
    c.check("(5a) an ESC in expiresAt is refused too", errOf(badExp) !== "" && badExp.conflict === undefined, JSON.stringify(badExp).slice(0, 200));
    c.check("(5a) and nothing was stored", errOf(await call("memory_read", { key: "note-exp" })).includes("no memory note"), "stored");

    const body = "line one\nline two\ttabbed\rcr";
    const multi = await call("memory_write", { key: "note-multiline", text: body });
    c.eq("(6) tab, newline and carriage return are ordinary text and the note is written", [errOf(multi), multi.text], ["", body]);
    c.eq("(6) memory_read returns the same bytes", (await call("memory_read", { key: "note-multiline" })).text, body);
    const clean = await call("memory_write", { key: "note-clean", title: "Clean Title", text: "perfectly ordinary text", tags: ["a", "b"] });
    c.eq("(7) a clean write is unaffected", [errOf(clean), clean.title, clean.text, clean.tags, clean.version], ["", "Clean Title", "perfectly ordinary text", ["a", "b"], 1]);
    const reject = await call("memory_write", { key: "note-clean", text: `now has ${ESC} in it`, baseVersion: 1 });
    c.check("(8) a control byte in an update with the right base is refused with no current note and no conflict flag", errOf(reject).includes("ESC") && reject.conflict === undefined && reject.current === undefined, JSON.stringify(reject).slice(0, 300));
    c.eq("(8) the stored note is unchanged", [(await call("memory_read", { key: "note-clean" })).text, (await call("memory_read", { key: "note-clean" })).version], ["perfectly ordinary text", 1]);
    const bumped = await call("memory_write", { key: "note-clean", text: "a real, clean follow-up edit", baseVersion: 1 });
    c.eq("(9 setup) a clean follow-up edit succeeds and bumps the version", [errOf(bumped), bumped.version], ["", 2]);
    const stale = await call("memory_write", { key: "note-clean", text: "stale writer's text", baseVersion: 1 });
    c.check("(9) a stale base is still a version conflict that carries the current note", stale.conflict === true && stale.current?.version === 2 && stale.current?.text === "a real, clean follow-up edit", JSON.stringify(stale).slice(0, 300));
  }),

  own("mcp-memory-note-with-a-control-byte-in-a-stored-request-id-reads-back-stripped", "a note whose stored request id carries ESC and C1 bytes (a row older than the refusal, written by the judge into its own DB) reads back through memory_read and memory_list with the bytes stripped, still saying not found, while the printable parts of the id survive", ["memory_read", "memory_list"], async (c) => {
    const mgr = await c.manager();
    const sess = await c.session((await c.agent(mgr.p.id)).id);
    const m0 = c.mcp(sess); await m0.init();
    await m0.call("memory_write", { key: "note-legacy-requestid", text: "clean text", requestIds: ["req-placeholder"] });
    const poisoned = `req-legacy${ESC}poison${CSI}tail`;
    await rebootManager(c, mgr, (db) => {
      c.check("(17 setup) the plant rewrote exactly one row's request ids", db.prepare("UPDATE project_memory SET request_ids = ? WHERE key = 'note-legacy-requestid'").run(JSON.stringify([poisoned])).changes === 1);
    });
    const cur = await notes(c, mgr.p);
    const read = await cur.call("memory_read", { key: "note-legacy-requestid" });
    const line = (read.requestAnnotations ?? [])[0] ?? "";
    c.check("(17) the annotation has no ESC byte", read.requestAnnotations?.length === 1 && !line.includes(ESC), JSON.stringify(read.requestAnnotations));
    c.check("(17) the annotation has no C1 byte", !line.includes(CSI), JSON.stringify(line));
    c.check("(17) it still says not found", line.includes("not found"), line);
    c.check("(17) the printable parts of the id survive", ["req-legacy", "poison", "tail"].every((w) => line.includes(w)), line);
    const listed = nd(await cur.call("memory_list", {})).find((n) => n.key === "note-legacy-requestid");
    c.check("(17) memory_list renders the same safe line", listed?.requestAnnotations?.length === 1 && !listed.requestAnnotations[0].includes(ESC) && !listed.requestAnnotations[0].includes(CSI), JSON.stringify(listed?.requestAnnotations));
  }),

  S("mcp-memory-write-with-a-base-version-from-before-a-forget-is-refused-and-never-resurrects-the-key", "memory_write carrying the base version of a note that memory_forget has since deleted answers a conflict marked notFound with no current note and leaves the key deleted, while a base on a live note, a no-base create and a stale base on a live note behave as before", ["memory_write", "memory_forget", "memory_read"], async (c) => {
    const p = await c.project(c.uniq("bv"));
    const { call } = await notes(c, p);
    const w1 = await call("memory_write", { key: "deleted-note", text: "original text" });
    c.eq("(setup) the first write lands at version 1", w1.version, 1);
    c.eq("(setup) the key is forgotten", (await call("memory_forget", { key: "deleted-note" })).deleted, true);
    const gone = await call("memory_write", { key: "deleted-note", text: "a stale writer trying to resurrect it", baseVersion: 1 });
    c.check("(THE FIX) a write with a base against a deleted key is refused as a conflict", gone.conflict === true && typeof gone.error === "string", JSON.stringify(gone).slice(0, 300));
    c.check("(THE FIX) the refusal is marked notFound and carries no current note", gone.notFound === true && gone.current === undefined, JSON.stringify(gone).slice(0, 300));
    c.check("(THE FIX) the refusal says the note no longer exists", /no longer exists/.test(gone.error), gone.error);
    c.check("(THE FIX) the key was not recreated", errOf(await call("memory_read", { key: "deleted-note" })).includes("no memory note"), "recreated");

    const live = await call("memory_write", { key: "live-note", text: "original text" });
    const upd = await call("memory_write", { key: "live-note", text: "a real follow-up edit", baseVersion: live.version });
    c.eq("(sanity) a base on a live note works", [errOf(upd), upd.text, upd.version], ["", "a real follow-up edit", 2]);
    const fresh = await call("memory_write", { key: "brand-new-note", text: "never existed before" });
    c.eq("(sanity) a brand-new key with no base still creates at version 1", [errOf(fresh), fresh.version], ["", 1]);
    const a = await call("memory_write", { key: "still-here-note", text: "version 1" });
    await call("memory_write", { key: "still-here-note", text: "version 2, by someone else", baseVersion: a.version });
    const stale = await call("memory_write", { key: "still-here-note", text: "stale writer's clobber attempt", baseVersion: a.version });
    c.check("(sanity) a stale base on a live note is an ordinary conflict carrying the current note", stale.conflict === true && stale.current?.text === "version 2, by someone else", JSON.stringify(stale).slice(0, 300));
    c.check("(sanity) and it is not marked notFound", stale.notFound === undefined, JSON.stringify(stale).slice(0, 200));
  }),

  S("mcp-memory-write-flags-a-near-duplicate-of-another-note-only-on-a-new-key", "memory_write of a new key whose text nearly repeats another note answers nearDuplicateStatus naming that note, while an unrelated note, an update to an existing key and short generic notes carry none", ["memory_write"], async (c) => {
    const p = await c.project(c.uniq("nd"));
    const { call } = await notes(c, p);
    for (let i = 0; i < 25; i++) await call("memory_write", { key: `filler-note-${i}`, text: `filler note number ${i} discusses completely unrelated matters about topic number ${i} with generic words like apple banana cherry date elderberry fig grape honeydew` });
    const original = await call("memory_write", {
      key: "foo-widget-rollback-procedure", title: "Foo widget rollback procedure",
      text: "To roll back the foo widget deployment, stop the foo widget service, revert the foo widget config file to the previous foo widget version, and restart the foo widget service using the foo widget restart script.",
    });
    c.check("(setup) the original note is written without an advisory", errOf(original) === "" && original.nearDuplicateStatus === undefined, JSON.stringify(original).slice(0, 300));
    const dup = await call("memory_write", {
      key: "foo-widget-rollback-procedure-v2",
      text: "To roll back the foo widget deployment: stop the foo widget service, revert the foo widget config file to the previous foo widget version, then restart the foo widget service with the foo widget restart script.",
    });
    c.check("(1) a near-duplicate under a different key is still written", errOf(dup) === "" && dup.version === 1, JSON.stringify(dup).slice(0, 300));
    c.eq("(1) it carries an advisory naming the existing key", dup.nearDuplicateStatus?.key, "foo-widget-rollback-procedure");
    c.check("(1) the advisory carries a numeric score and a coverage of at least 0.7", typeof dup.nearDuplicateStatus?.score === "number" && dup.nearDuplicateStatus.score <= -20 &&dup.nearDuplicateStatus.coverage >= 0.7, JSON.stringify(dup.nearDuplicateStatus));
    c.check("(1) the advisory message names the key", typeof dup.nearDuplicateStatus?.message === "string" && dup.nearDuplicateStatus.message.includes("foo-widget-rollback-procedure"), JSON.stringify(dup.nearDuplicateStatus));
    const nato = await call("memory_write", { key: "phonetic-alphabet-note", text: "alfa bravo charlie delta echo foxtrot golf hotel india juliet kilo lima" });
    c.check("(setup) a note holding the twelve phonetic words is written so they exist in the search index", errOf(nato) === "", JSON.stringify(nato).slice(0, 200));
    const scoreOnly = await call("memory_write", {
      key: "foo-widget-with-nato-words",
      text: "alfa bravo charlie delta echo foxtrot golf hotel india juliet kilo lima To roll back the foo widget deployment, stop the foo widget service, revert the foo widget config file to the previous foo widget version, and restart the foo widget service using the foo widget restart script.",
    });
    c.check("(1 score-only) a text that clears the score gate but not the coverage gate is written with no advisory", errOf(scoreOnly) === "" && scoreOnly.nearDuplicateStatus === undefined, JSON.stringify(scoreOnly.nearDuplicateStatus));
    const coverageOnly = await call("memory_write", { key: "filler-style-note", text: "filler note number discusses generic words apple banana" });
    c.check("(1 coverage-only) a text that clears the coverage gate but not the score gate is written with no advisory", errOf(coverageOnly) === "" && coverageOnly.nearDuplicateStatus === undefined, JSON.stringify(coverageOnly.nearDuplicateStatus));
    const unrelated = await call("memory_write", { key: "quarterly-budget-review-meeting", text: "The quarterly budget review meeting is scheduled for next Thursday with the finance team to discuss projected revenue growth and headcount planning for the coming fiscal year." });
    c.check("(2) an unrelated note is written with no advisory", errOf(unrelated) === "" && unrelated.nearDuplicateStatus === undefined, JSON.stringify(unrelated).slice(0, 300));
    const upd = await call("memory_write", {
      key: "foo-widget-rollback-procedure-v2",
      text: "To roll back the foo widget deployment: stop the foo widget service, revert the foo widget config file to the previous foo widget version, then restart using the foo widget restart script (edited).",
      baseVersion: 1,
    });
    c.check("(3) updating the existing key succeeds and never carries the advisory", errOf(upd) === "" && upd.version === 2 && upd.nearDuplicateStatus === undefined, JSON.stringify(upd).slice(0, 300));
    const s1 = await call("memory_write", { key: "short-note-one", text: "fixed a typo in the readme" });
    const s2 = await call("memory_write", { key: "short-note-two", text: "bumped a dependency version" });
    c.check("(4) short generic notes carry no advisory", errOf(s1) === "" && errOf(s2) === "" && s1.nearDuplicateStatus === undefined && s2.nearDuplicateStatus === undefined, JSON.stringify([s1.nearDuplicateStatus, s2.nearDuplicateStatus]));
  }),
];
