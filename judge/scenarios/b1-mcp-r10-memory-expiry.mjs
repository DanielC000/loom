// B1 MCP round 10: a note's expiresAt (TS test project-memory-expiry), driven through memory_write, memory_read, memory_list and a worker kickoff.
import { waitFor } from "../lib/client.mjs";
import { S, own } from "../lib/runner.mjs";

const PAST = "2020-01-01";
const FUTURE = "2099-01-01";
const errOf = (d) => (typeof d?.error === "string" ? d.error : "");
const nd = (d) => (typeof d === "string" ? d.split("\n").filter(Boolean).map((l) => JSON.parse(l)) : Array.isArray(d) ? d : d ? [d] : []);

async function notes(c, p) {
  const m = c.mcp(await c.session((await c.agent(p.id)).id));
  await m.init();
  return async (tool, args) => (await m.call(tool, args)).data;
}

export default [
  S("mcp-memory-expires-at-is-validated-patched-annotated-and-never-hides-the-note-from-reads", "memory_write refuses an unparseable or over-long expiresAt storing nothing and accepts a good one, keeps it when omitted on a later write, clears it on an empty string, answers expiryStatus only for a set date with alreadyExpired only for a past one, and memory_read and memory_list return an expired note whole annotated expired true beside expired false for a live one", ["memory_write", "memory_read", "memory_list"], async (c) => {
    const call = await notes(c, await c.project(c.uniq("mx")));
    const good = await call("memory_write", { key: "good-date", text: "clean", expiresAt: FUTURE });
    c.eq("(1) a well-formed date is accepted and stored as written", [errOf(good), good.expiresAt], ["", FUTURE]);
    const bad = await call("memory_write", { key: "bad-date", text: "clean", expiresAt: "definitely-not-a-date" });
    c.check("(1) an unparseable date is refused naming expiresAt", errOf(bad).includes("expiresAt") && bad.conflict === undefined, JSON.stringify(bad).slice(0, 300));
    c.check("(1) and nothing was stored under its key", errOf(await call("memory_read", { key: "bad-date" })).includes("no memory note"), "stored");
    const long = await call("memory_write", { key: "long-date", text: "clean", expiresAt: "2026-01-01T00:00:00.000Z-with-trailing-garbage-making-this-too-long" });
    c.check("(2) an over-long value is refused on its length before it is parsed", errOf(long).includes("too long"), JSON.stringify(long).slice(0, 300));
    c.check("(2) and nothing was stored under its key", errOf(await call("memory_read", { key: "long-date" })).includes("no memory note"), "stored");

    const made = await call("memory_write", { key: "patched", text: "v1" });
    c.eq("(3) a new note written without expiresAt reads null", made.expiresAt, null);
    const set = await call("memory_write", { key: "patched", text: "v2", expiresAt: FUTURE, baseVersion: made.version });
    c.eq("(3) setting it on an update stores it", set.expiresAt, FUTURE);
    const kept = await call("memory_write", { key: "patched", text: "v3", baseVersion: set.version });
    c.eq("(3) a later update that omits it keeps the stored value", [errOf(kept), kept.expiresAt], ["", FUTURE]);
    const cleared = await call("memory_write", { key: "patched", text: "v4", expiresAt: "", baseVersion: kept.version });
    c.eq("(3) an empty string clears it back to null", [errOf(cleared), cleared.expiresAt], ["", null]);

    const plain = await call("memory_write", { key: "no-expiry", text: "no expiry at all" });
    c.check("(4) a note with no expiresAt carries no expiryStatus", errOf(plain) === "" && plain.key === "no-expiry" && !("expiryStatus" in plain), JSON.stringify(plain).slice(0, 300));
    const future = await call("memory_write", { key: "future-status", text: "future", expiresAt: FUTURE });
    c.check("(4) a future date carries an expiryStatus naming the date and no alreadyExpired", typeof future.expiryStatus?.message === "string" && future.expiryStatus.message.includes(FUTURE) && !future.expiryStatus.alreadyExpired, JSON.stringify(future.expiryStatus));
    const past = await call("memory_write", { key: "past-status", text: "already past", expiresAt: PAST });
    c.eq("(4) a past date carries alreadyExpired true", [errOf(past), past.expiryStatus?.alreadyExpired], ["", true]);

    const readPast = await call("memory_read", { key: "past-status" });
    c.eq("(5) memory_read returns an expired note's whole body annotated expired true", [readPast.text, readPast.expired], ["already past", true]);
    const readLive = await call("memory_read", { key: "future-status" });
    c.eq("(5) and a note not yet expired reads expired false", [readLive.text, readLive.expired], ["future", false]);
    const listed = nd(await call("memory_list", {}));
    const row = (k) => listed.find((r) => r.key === k);
    c.eq("(6) memory_list returns the expired note whole annotated expired true", [row("past-status")?.text, row("past-status")?.expired], ["already past", true]);
    c.eq("(6) and the live notes annotated expired false", [row("future-status")?.expired, row("no-expiry")?.expired], [false, false]);
  }),

  S("mcp-memory-an-expired-note-still-counts-as-a-near-duplicate-and-a-new-key-near-it-is-flagged", "memory_write of a new key whose text nearly repeats a note whose expiresAt is past answers a nearDuplicateStatus naming that expired note", ["memory_write"], async (c) => {
    const call = await notes(c, await c.project(c.uniq("md")));
    for (let i = 0; i < 25; i++) await call("memory_write", { key: `filler-note-${i}`, text: `filler note number ${i} discusses completely unrelated matters about topic number ${i} with generic words like apple banana cherry date elderberry fig grape honeydew` });
    const first = await call("memory_write", { key: "expired-original", text: "To roll back the foo widget deployment, stop the foo widget service, revert the foo widget config file to the previous foo widget version, and restart the foo widget service using the foo widget restart script.", expiresAt: PAST });
    c.check("(setup) the expired original is written without a near-duplicate advisory", errOf(first) === "" && first.nearDuplicateStatus === undefined && first.expiryStatus?.alreadyExpired === true, JSON.stringify(first).slice(0, 300));
    const dup = await call("memory_write", { key: "reworded-copy", text: "To roll back the foo widget deployment: stop the foo widget service, revert the foo widget config file to the previous foo widget version, then restart the foo widget service with the foo widget restart script." });
    c.eq("(1) a new key repeating the expired note is flagged with that note's key", [errOf(dup), dup.nearDuplicateStatus?.key], ["", "expired-original"]);
    const control = await call("memory_write", { key: "unrelated-note", text: "an entirely different subject about gardening tomatoes in raised beds" });
    c.check("(control) an unrelated new key carries no advisory, so the flag above is about the expired note", errOf(control) === "" && control.nearDuplicateStatus === undefined, JSON.stringify(control).slice(0, 300));
  }),

  own("mcp-memory-an-expired-pinned-note-is-left-out-of-a-worker-kickoff-digest-while-a-live-and-a-dated-future-one-ride", "a worker spawned on a project holding a pinned note with a past expiresAt, one with a future expiresAt and one with none gets a first turn whose memory digest holds the future-dated and the undated notes and not the expired one", ["memory_write", "worker_spawn"], async (c) => {
    const mgr = await c.manager();
    const call = await notes(c, mgr.p);
    for (const [key, text, extra] of [["kickoff-expired", "EXPIRED PINNED BODY MUST NOT RIDE", { expiresAt: PAST }], ["kickoff-future", "FUTURE PINNED BODY RIDES", { expiresAt: FUTURE }], ["kickoff-null", "UNDATED PINNED BODY RIDES", {}]]) {
      const w = await call("memory_write", { key, text, pinned: true, ...extra });
      c.eq(`(setup) ${key} is written`, errOf(w), "");
    }
    const w = await c.worker(mgr, { kickoffPrompt: "Do the judge task." });
    await waitFor(() => c.promptsOf(w.id).length >= 1, { what: "the worker's first turn" });
    const turn = c.promptsOf(w.id)[0].replace(/[\r\n]/g, "");
    c.check("(1) the first turn carries the digest and the live pinned notes", turn.includes("[loom:project-memory]") && turn.includes("FUTURE PINNED BODY RIDES") && turn.includes("UNDATED PINNED BODY RIDES"), turn);
    c.check("(1) and not the expired pinned note", !turn.includes("EXPIRED PINNED BODY MUST NOT RIDE"), turn);
    const back = await call("memory_read", { key: "kickoff-expired" });
    c.eq("(2) the expired note itself is still stored whole", [back.text, back.expired], ["EXPIRED PINNED BODY MUST NOT RIDE", true]);
  }),
];
