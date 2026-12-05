// B1 MCP round 15: memory_read lists the cards, decision anchors and paths a note shares with another live note, with no wikilink between them (TS test project-memory-references).
import { S } from "../lib/runner.mjs";

async function notes(c, p) {
  const sess = await c.session((await c.agent(p.id)).id);
  const m = c.mcp(sess);
  await m.init();
  return { call: async (tool, args) => (await m.call(tool, args)).data };
}
const rows = (d) => (typeof d === "string" ? d.split("\n").filter(Boolean).map((l) => JSON.parse(l)) : Array.isArray(d) ? d : d ? [d] : []);
const card = (id) => ({ kind: "card", id });
const prefixOf = (t) => t.id.slice(0, 8).toLowerCase();

export default [
  S("mcp-memory-read-lists-what-a-note-shares-with-another-live-note-by-card-decision-and-path", "memory_read answers mentions for the cards that resolve to one task on the board, the @decision anchors and the real paths a note shares with another live note, in card, decision, path order, and an empty list for a card no other note cites, an unresolvable or ambiguous hex, a ratio like 3/3, a wikilinked id, an expired sharer or a hex run longer than eight", ["memory_read", "memory_write"], async (c) => {
    const p = await c.project(c.uniq("mn"));
    const { call } = await notes(c, p);
    const mk = async (title) => (await c.api.post(`/api/projects/${p.id}/tasks`, { title: `feat(judge): ${title}`, body: "" })).json;
    const w = async (key, text, extra = {}) => { const r = await call("memory_write", { key, text, ...extra }); c.check(`(setup) ${key} is written`, r.error === undefined && r.conflict === undefined, JSON.stringify(r).slice(0, 200)); };
    const read = (key) => call("memory_read", { key });
    const only = async (label, key, expected, truncated = false) => {
      const r = await read(key);
      c.eq(`${label}: mentions, whole`, [r.mentions, r.mentionsTruncated], [expected, truncated]);
    };

    const shared = prefixOf(await mk("shared card"));
    const lonelyCard = prefixOf(await mk("lonely card"));
    const expiredCard = prefixOf(await mk("expiry card"));
    const wikiCard = prefixOf(await mk("wikilinked card"));
    const decCard = prefixOf(await mk("decision-masked card"));
    const longCard = prefixOf(await mk("long-run card"));
    const upperCard = prefixOf(await mk("uppercase card"));
    await w("ref-a", `the real fix lives behind ${shared}`, { pinned: true });
    await w("ref-b", `independently, ${shared} is also referenced here, with no wikilink to the other note`);
    await only("(1) a card two notes cite is a mention of each, with no link between them", "ref-a", [card(shared)]);
    await only("(1) and the connection is symmetric", "ref-b", [card(shared)]);

    await w("ref-lonely", `only this note cites ${lonelyCard}`);
    await only("(2) a card that resolves to a real task but that no other note cites is not a mention", "ref-lonely", []);
    await w("ref-unrelated", "nothing relevant here at all");
    await only("(2) a note that cites nothing answers an empty list, not an absent one", "ref-unrelated", []);

    await w("ref-ghost-a", "looks like a commit 1234abcd but is not a card");
    await w("ref-ghost-b", "also cites 1234abcd, no card has that prefix");
    await only("(3) a hex token that resolves to no task is not a card mention even when two notes cite it", "ref-ghost-a", []);

    await w("ref-ratio-a", "our suite is green, proven 3/3 on this run, and a/b too");
    await w("ref-ratio-b", "unrelated topic, also proven 3/3 somewhere else, and a/b");
    await only("(4) two notes sharing only a bare ratio and a one-letter pair are not connected", "ref-ratio-a", []);
    await w("ref-path-a", "see packages/daemon/src/db.ts and docs/decisions for the real code");
    await w("ref-path-b", "also packages/daemon/src/db.ts and docs/decisions");
    await only("(4) two notes sharing a real path with an extension and one without are connected by both, in text order", "ref-path-a", [{ kind: "path", id: "packages/daemon/src/db.ts" }, { kind: "path", id: "docs/decisions" }]);

    await w("ref-dp-a", `see @decision a1b2c3d4, @decision sha:c70a5e0e and packages/daemon/src/zzz-unique.ts, plus ${shared}`);
    await w("ref-dp-b", "also @decision A1B2C3D4 and @decision sha:c70a5e0e, packages/daemon/src/zzz-unique.ts");
    const dp = await read("ref-dp-a");
    c.eq("(5) a shared card, two decision anchors (the sha: form kept, case folded) and a path are listed in card, decision, path order", dp.mentions, [card(shared), { kind: "decision", id: "a1b2c3d4" }, { kind: "decision", id: "sha:c70a5e0e" }, { kind: "path", id: "packages/daemon/src/zzz-unique.ts" }]);
    await w("ref-glued", "@decisionX a1b2c3d4 is not an anchor, and neither is a bare a1b2c3d4 a card");
    await only("(5) a glued @decisionX and an unresolvable bare id share nothing with the anchor note", "ref-glued", []);

    await w("ref-expired", `an expired note citing ${expiredCard}`, { expiresAt: "2020-01-01" });
    await w("ref-live-sharer", `a live note also citing ${expiredCard}`);
    await only("(6) a live note whose only sharer has expired is not connected", "ref-live-sharer", []);
    await only("(6) the expired note itself lists nothing", "ref-expired", []);

    await w("ref-wiki-a", `see [[${wikiCard}]] for the fix`);
    await w("ref-wiki-b", `bare ${wikiCard} here`);
    await only("(7) an id inside a wikilink is masked out, so the bare citation elsewhere has no sharer", "ref-wiki-b", []);
    await w("ref-dec-a", `@decision ${decCard} — only an anchor`);
    await w("ref-dec-b", `@decision ${decCard} — also only an anchor`);
    await only("(7) an id inside an anchor is a decision mention and never also a card mention", "ref-dec-a", [{ kind: "decision", id: decCard }]);

    await w("ref-long-a", `commit ${longCard}1111111111111111111111111111aaaa touched this`);
    await w("ref-long-b", `commit ${longCard}2222222222222222222222222222bbbb touched this too`);
    await only("(8) an eight-hex prefix inside a longer hex run is not a card mention", "ref-long-a", []);
    await w("ref-up-a", `see ${upperCard.toUpperCase()} for the fix`);
    await w("ref-up-b", `and ${upperCard} here`);
    await only("(8) an uppercase id is the same card, listed lowercase", "ref-up-a", [card(upperCard)]);

    const hubCards = [];
    for (let i = 0; i < 12; i++) hubCards.push(prefixOf(await mk(`hub ${i}`)));
    await w("ref-hub", `refs: ${hubCards.join(" ")}`);
    for (const h of hubCards) await w(`ref-sat-${h}`, `a satellite note citing ${h}`);
    await only("(9) a note citing twelve shared cards lists the first ten, in text order, and says it was cut", "ref-hub", hubCards.slice(0, 10).map(card), true);
    await only("(9) a satellite lists the one shared card with the hub", `ref-sat-${hubCards[0]}`, [card(hubCards[0])]);
    c.eq("(9) a satellite is forgotten", (await call("memory_forget", { key: `ref-sat-${hubCards[0]}` })).error, undefined);
    await only("(9) with one of the twelve no longer shared the hub still fills its ten", "ref-hub", hubCards.slice(1, 11).map(card), true);
    for (const h of hubCards.slice(3)) await call("memory_forget", { key: `ref-sat-${h}` });
    await only("(9) once only two satellites remain the hub lists exactly them and is not cut", "ref-hub", hubCards.slice(1, 3).map(card));

    const listed = rows(await call("memory_list", {}));
    c.eq("(10) memory_list answers the notes, and no row carries a mentions field", [listed.some((r) => r.key === "ref-a"), listed.some((r) => "mentions" in r || "mentionsTruncated" in r)], [true, false]);
    const none = await read("ref-no-such-key");
    c.eq("(10) an unknown key answers an error and no mentions field", [typeof none.error, "mentions" in none], ["string", false]);
  }),
];
