// B1 MCP round 11: explicit empty results and the symmetric deferral fields of the loom-tasks surface (TS test mcp-full-ids-and-explicit-empties), driven through the real tools.
import { S } from "../lib/runner.mjs";
import { tasksSession } from "./b1-mcp-r1-tasks.mjs";

const stored = async (c, id) => (await c.api.get(`/api/tasks/${id}`)).json;

export default [
  S("mcp-an-empty-task-list-is-an-explicit-envelope-and-a-create-takes-deferral-fields-and-an-append-is-acked-and-a-bad-key-names-its-character", "an empty tasks_list answers a non-empty envelope with no rows while a non-empty one stays bare rows, tasks_create takes the deferral fields like tasks_update and refuses a reasonless manual deferral beside a still-created card, an appendBody update answers a short ack unless the full row is asked for, and a bad memory key names the offending character, its position or its length", ["tasks_list", "tasks_create", "tasks_update", "memory_write"], async (c) => {
    const { call, text } = await tasksSession(c);

    const emptyText = await text("tasks_list", { titleContains: "no-such-card-anywhere" });
    const empty = JSON.parse(emptyText || "null");
    c.eq("(c) an empty list answers an explicit envelope: rows empty, total 0, returned 0", [emptyText.length > 0, empty?.rows, empty?.total, empty?.returned], [true, [], 0, 0]);
    const contrast = await call("tasks_create", { title: "feat(judge): contrast card" });
    const bare = (await text("tasks_list", { titleContains: "contrast card" })).split("\n").filter(Boolean).map((l) => JSON.parse(l));
    c.eq("(c) a non-empty list is bare rows, no envelope: the one card, with no rows key", [bare.map((r) => r.id), "rows" in (bare[0] ?? {})], [[contrast.id], false]);

    const blocker = await call("tasks_create", { title: "feat(judge): the blocker" });
    const viaBlocker = await call("tasks_create", { title: "feat(judge): deferred behind blocker", deferred: true, deferredUntilTaskId: blocker.id });
    const viaRow = await stored(c, viaBlocker.id);
    c.eq("(b) a create with deferred and deferredUntilTaskId answers no error and stores the card deferred behind the blocker", [viaBlocker.error ?? null, viaBlocker.deferralError ?? null, viaRow.deferred, viaRow.deferredUntilTaskId], [null, null, true, blocker.id]);
    const manual = await call("tasks_create", { title: "feat(judge): manually deferred", deferred: true, deferredReason: "waiting on the owner" });
    const manualRow = await stored(c, manual.id);
    c.eq("(b) a manual deferral with a reason stores both", [manualRow.deferred, manualRow.deferredReason], [true, "waiting on the owner"]);
    const noReason = await call("tasks_create", { title: "feat(judge): manual deferral without reason", deferred: true });
    const noReasonRow = await stored(c, noReason.id);
    c.eq("(b) a manual deferral with no reason names deferredReason in a deferralError, and the card is still created and not deferred", [typeof noReason.deferralError === "string" && noReason.deferralError.includes("deferredReason"), noReasonRow.id, noReasonRow.deferred === true], [true, noReason.id, false]);
    const plain = await call("tasks_create", { title: "feat(judge): plain create" });
    c.eq("(b) a create with no deferral field answers no deferralError and is not deferred", [plain.deferralError ?? null, (await stored(c, plain.id)).deferred === true], [null, false]);

    const card = await call("tasks_create", { title: "feat(judge): append target", body: "ORIGINAL-BODY-MARKER" });
    const ack = await call("tasks_update", { id: card.id, appendBody: "a triage note" });
    c.eq("(e) an appendBody update answers a short ack: no body key, the id, a numeric version and body among what changed", [Object.hasOwn(ack, "body"), ack.id, typeof ack.version, ack.changed], [false, card.id, "number", ["body"]]);
    const afterAppend = (await stored(c, card.id)).body;
    c.eq("(e) and the append landed after the original body", [afterAppend.includes("ORIGINAL-BODY-MARKER"), afterAppend.includes("a triage note"), afterAppend.indexOf("ORIGINAL-BODY-MARKER") < afterAppend.indexOf("a triage note")], [true, true, true]);
    const full = await call("tasks_update", { id: card.id, appendBody: "second note", returnFullTask: true });
    c.eq("(e) returnFullTask on an append answers the whole row with the original and the new text", [typeof full.body, full.body?.includes("ORIGINAL-BODY-MARKER"), full.body?.includes("second note")], ["string", true, true]);
    const replaced = await call("tasks_update", { id: card.id, body: "replacement", baseVersion: full.version });
    c.eq("(e) a plain body replace answers the whole row", replaced.body, "replacement");

    const spaced = await call("memory_write", { key: "has space", text: "x" });
    c.check("(d) a key with a space is refused naming the character and its position", typeof spaced.error === "string" && spaced.error.includes('" "') && spaced.error.includes("position 4"), JSON.stringify(spaced).slice(0, 300));
    const dotted = await call("memory_write", { key: "ok.dot", text: "x" });
    c.check("(d) a key with a dot names the dot", typeof dotted.error === "string" && dotted.error.includes('"."'), JSON.stringify(dotted).slice(0, 300));
    const tooLong = await call("memory_write", { key: "a".repeat(65), text: "x" });
    c.check("(d) a key of 65 characters names its length", typeof tooLong.error === "string" && tooLong.error.includes("65 characters"), JSON.stringify(tooLong).slice(0, 300));
    const good = await call("memory_write", { key: "good-key_1", text: "x" });
    c.eq("(d) a valid key is accepted and stored under its name", [good.error ?? null, good.key], [null, "good-key_1"]);
  }),
];
