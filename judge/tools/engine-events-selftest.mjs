#!/usr/bin/env node
// Self-test of lib/engine-events.mjs: a pid reused by a later engine must not carry the earlier engine's prompts into the later session's count.
import { arrivedBefore, bareEscapes, bootsOfSession, eventsOfBoot, eventsOfSession, isBootOf, promptsOfSession, rawArrivalIndex, rawInputOf, sleeping, typedLinesOf } from "../lib/engine-events.mjs";

let failures = 0;
const t = (label, ok, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${label}${ok ? "" : ` ${detail}`}`); if (!ok) failures++; };
const boot = (pid, id) => ({ ev: "boot", pid, mcpServers: { orch: `http://127.0.0.1:1/mcp/${id}` } });
const prompt = (pid, text) => ({ ev: "prompt", pid, prompt: text });

// Session A's engine took three turns and died; its pid 7 was then given to session B's engine, which took one.
const reused = [boot(7, "A"), prompt(7, "a1"), prompt(7, "a2"), prompt(7, "a3"), boot(9, "C"), prompt(9, "c1"), boot(7, "B"), prompt(7, "b1")];
const byPid = (events, id) => {
  const pids = new Set(events.filter((e) => e.ev === "boot" && Object.values(e.mcpServers ?? {}).some((u) => u.includes(id))).map((e) => e.pid));
  return events.filter((e) => e.ev === "prompt" && pids.has(e.pid)).map((e) => e.prompt);
};
t("control: matching prompts by pid alone gives B the earlier engine's three prompts too", JSON.stringify(byPid(reused, "B")) === JSON.stringify(["a1", "a2", "a3", "b1"]), JSON.stringify(byPid(reused, "B")));
t("a reused pid counts only the prompts after its own boot", JSON.stringify(promptsOfSession(reused, "B")) === JSON.stringify(["b1"]), JSON.stringify(promptsOfSession(reused, "B")));
t("the earlier session keeps its own three prompts", JSON.stringify(promptsOfSession(reused, "A")) === JSON.stringify(["a1", "a2", "a3"]), JSON.stringify(promptsOfSession(reused, "A")));
t("a resume of one session, a second boot under another pid, counts both engines in order", JSON.stringify(promptsOfSession([boot(1, "R"), prompt(1, "r1"), boot(2, "R"), prompt(2, "r2")], "R")) === JSON.stringify(["r1", "r2"]));
t("a session with no boot has no prompts", promptsOfSession(reused, "Z").length === 0);

// The same reuse, read as events: both engines called my_context and slept; pid-only matching hands B A's results, and a first-match read returns A's.
const result = (pid, t, who) => ({ ev: "mcp-result", pid, t, tool: "my_context", out: who });
const sleep = (pid, t) => ({ ev: "sleep-start", pid, t });
const at = (t, e) => ({ t, ...e });
const log = [at(1, boot(7, "A")), at(2, sleep(7, 2)), at(3, result(7, 3, "a")), at(4, boot(9, "C")), at(5, result(9, 5, "c")), at(6, boot(7, "B")), at(7, result(7, 7, "b"))];
const bootB = bootsOfSession(log, "B").pop();
const pidOnly = (events, pid) => events.filter((e) => e.pid === pid);
t("control: events matched by pid alone hand B the earlier engine's sleep and result", pidOnly(log, bootB.pid).filter((e) => e.ev === "sleep-start").length === 1 && pidOnly(log, bootB.pid).find((e) => e.ev === "mcp-result").out === "a");
t("eventsOfBoot gives B only its own result, and no sleep", eventsOfBoot(log, bootB).find((e) => e.ev === "mcp-result")?.out === "b" && !eventsOfBoot(log, bootB).some((e) => e.ev === "sleep-start"), JSON.stringify(eventsOfBoot(log, bootB)));
t("eventsOfBoot of A stops at the boot that reused its pid", JSON.stringify(eventsOfBoot(log, bootsOfSession(log, "A")[0]).map((e) => e.t)) === JSON.stringify([1, 2, 3]));
t("eventsOfSession keeps log order and each session's own events only", JSON.stringify(eventsOfSession(log, "B").map((e) => e.t)) === JSON.stringify([6, 7]) && JSON.stringify(eventsOfSession(log, "A").map((e) => e.t)) === JSON.stringify([1, 2, 3]));
t("a resumed session's events from both engines come back in order", JSON.stringify(eventsOfSession([boot(1, "R"), prompt(1, "r1"), boot(2, "R"), prompt(2, "r2")], "R").map((e) => e.prompt ?? e.ev)) === JSON.stringify(["boot", "r1", "boot", "r2"]));
t("a boot the log does not hold, or none, has no events", eventsOfBoot(log, { ev: "boot", pid: 7, t: 99 }).length === 0 && eventsOfBoot(log, undefined).length === 0);
t("isBootOf is false for a non-boot record naming the id", !isBootOf({ ev: "prompt", mcpServers: { o: "x/mcp/B" } }, "B") && isBootOf(boot(1, "B"), "B"));

const raw = (...chunks) => chunks.map((chunk) => ({ ev: "stdin-raw", chunk }));
t("bareEscapes: an ESC alone in its chunk is bare even when the next chunk opens with [", bareEscapes(raw("\x1b", "[loom:x] text")) === 1);
t("bareEscapes: an ESC followed by [ inside one chunk is a key sequence, not bare", bareEscapes(raw("\x1b[Z")) === 0);
t("bareEscapes: a chunk-final ESC that shares its chunk and is followed by [ in the next chunk is a split key sequence", bareEscapes(raw("ab\x1b", "[Z")) === 0 && bareEscapes(raw("ab\x1b", "cd")) === 1);
t("bareEscapes: two ESC in two chunks count two, and a chunk with none counts none", bareEscapes(raw("\x1b", "text", "\x1b")) === 2 && bareEscapes(raw("text")) === 0);
const stream = [...raw("first line\r", "TOKENABC and so on"), { ev: "sleep-end" }];
t("arrivedBefore: a needle that arrived before the event is true, and one that arrived after, absent or with the event absent is false", arrivedBefore(stream, "TOKENABC", "sleep-end") === true && arrivedBefore([...stream.slice(2), ...stream.slice(0, 2)], "TOKENABC", "sleep-end") === false && arrivedBefore(stream, "NEVERSEEN", "sleep-end") === false && arrivedBefore(stream, "TOKENABC", "no-such-event") === false);

t("rawInputOf: the stdin chunks are joined in arrival order, whatever other events sit between them", rawInputOf([...raw("ab"), { ev: "sleep-start" }, ...raw("cd"), { ev: "prompt", chunk: "NOPE" }, ...raw("ef")]) === "abcdef");
t("rawInputOf: a needle split across two chunks is whole in the joined text", rawInputOf(raw("x [loo", "m:gate-done] y")).includes("[loom:gate-done]"));
t("rawInputOf: only stdin-raw events count, so a log with none, or none at all, is the empty string", rawInputOf([{ ev: "boot" }, { ev: "prompt", prompt: "p", chunk: "NOPE" }]) === "" && rawInputOf([]) === "");
t("rawInputOf: the chunks are not reordered or deduplicated", rawInputOf(raw("b", "a", "b")) === "bab");
const done = "[loom:gate-done]";
t("rawArrivalIndex: a needle whole inside one chunk is found at that chunk", rawArrivalIndex(raw("noise", `x ${done} y`), done) === 1);
t("rawArrivalIndex: a needle split across two chunks, inside its first eight characters, is found where it starts", rawArrivalIndex(raw("x [loo", "m:gate-done] y"), done) === 0);
t("rawArrivalIndex: a needle split across three chunks is found where it starts", rawArrivalIndex(raw("[lo", "om:g", "ate-done]"), done) === 0 && rawArrivalIndex(raw("zz", "[lo", "om:g", "ate-done]"), done) === 1);
t("rawArrivalIndex: a needle split after its eighth character is found where it starts", rawArrivalIndex(raw("[loom:ga", "te-done]"), done) === 0);
t("rawArrivalIndex: a tag sharing the needle's first eight characters that arrives first is not the needle", rawArrivalIndex(raw("[loom:gate-failed] x", "[loom:gate-done]"), done) === 1);
t("rawArrivalIndex: a sharing tag alone, or only the needle's head, is absent", rawArrivalIndex(raw("[loom:gate-failed]"), done) === -1 && rawArrivalIndex(raw("[loom:ga", "te-do"), done) === -1);
t("rawArrivalIndex: an absent needle, and a log with no stdin, is -1", rawArrivalIndex(raw("nothing here"), done) === -1 && rawArrivalIndex([{ ev: "sleep-end" }], done) === -1);
t("rawArrivalIndex: the index counts every event, not only stdin chunks", rawArrivalIndex([{ ev: "sleep-start" }, ...raw("[lo", "om:gate-done]")], "[loom:gate-done]") === 1);
t("rawArrivalIndex: an empty needle is -1", rawArrivalIndex(raw("abc"), "") === -1);
t("rawArrivalIndex: a repeated needle gives its first arrival", rawArrivalIndex(raw("a", `${done}`, `${done}`), done) === 1);
const orderLog = (...parts) => [...raw(...parts.slice(0, -1)), { ev: "sleep-end" }, ...raw(parts[parts.length - 1])];
t("arrivedBefore: a sharing tag that arrived before the event does not stand in for the needle that arrived after it", arrivedBefore(orderLog("[loom:gate-failed]", done), done, "sleep-end") === false && arrivedBefore(orderLog(done, "[loom:gate-failed]"), done, "sleep-end") === true);
t("arrivedBefore: a needle split across chunks that starts before the event and completes after it counts as arrived before", arrivedBefore([...raw("[loo"), { ev: "sleep-end" }, ...raw("m:gate-done]")], done, "sleep-end") === true);

t("sleeping: no sleep-start is false", sleeping([{ ev: "boot" }, { ev: "prompt" }]) === false);
t("sleeping: a sleep-start with no sleep-end is true", sleeping([{ ev: "boot" }, { ev: "sleep-start" }]) === true);
t("sleeping: a sleep-start followed by its sleep-end is false", sleeping([{ ev: "sleep-start" }, { ev: "sleep-end" }]) === false);
t("sleeping: a second sleep-start after an ended sleep is true again", sleeping([{ ev: "sleep-start" }, { ev: "sleep-end" }, { ev: "sleep-start" }]) === true);
t("sleeping: an empty log is false", sleeping([]) === false);
t("typedLinesOf: text and Enter in separate chunks, merged into one chunk, or two lines merged all give the same lines", [raw("/clear", "\r", "/newx", "\r"), raw("/clear\r", "/newx\r"), raw("/clear\r/newx\r")].every((e) => JSON.stringify(typedLinesOf(e)) === JSON.stringify(["/clear", "/newx", ""])) && raw("/clear\r/newx\r").every((e) => e.chunk !== "/clear"));
t("typedLinesOf: bracketed-paste markers around each line, in their own chunks, are not part of the lines", JSON.stringify(typedLinesOf(raw("\x1b[200~", "/newx", "\x1b[201~", "\r", "\x1b[200~", "AFTER", "\x1b[201~", "\r"))) === JSON.stringify(["/newx", "AFTER", ""]));

if (failures) { console.error(`${failures} check(s) failed`); process.exit(1); }
console.log("engine-events selftest: all checks passed");
