// B1 REST round 3, the project memory read route (TS test memory-rest).
import { S } from "../lib/runner.mjs";

const MAX_BACKLINKS = 20;

export default [
  S("rest-project-memory-list-is-project-scoped-pinned-first-and-carries-structured-backlinks", "GET /api/projects/:id/memory lists only that project's notes with pinned, retrievalCount, updatedAt, title and text, pinned notes first, a 404 for an unknown project, and a backlinks object {keys, totalFound} per note: the bare keys of the notes that link it by [[key]] inside the same project only, empty and present for an unlinked note, the true total beside a list capped at the backlink cap, and never an agent-facing annotation key", ["GET /api/projects/:id/memory", "memory_write"], async (c) => {
    const writer = async (p) => {
      const sess = await c.session((await c.agent(p.id, c.uniq("mem"))).id);
      const mcp = c.mcp(sess, "loom-tasks");
      await mcp.init();
      return async (args) => { const r = await mcp.call("memory_write", args); if (r.isError || r.data?.error) throw new Error(`memory_write ${JSON.stringify(args.key)}: ${JSON.stringify(r.data)}`); return r.data; };
    };
    const [pA, pB, pC] = [await c.project(), await c.project(), await c.project()];
    const [wA, wB, wC] = [await writer(pA), await writer(pB), await writer(pC)];
    await wA({ key: "a-pinned-1", text: "A pinned one body", title: "A Pinned One", pinned: true });
    await wA({ key: "a-pinned-2", text: "A pinned two body", title: "A Pinned Two", pinned: true });
    await wA({ key: "a-hot", text: "A hot unpinned body", title: "A Hot" });
    await wA({ key: "a-cold", text: "A cold unpinned body", title: "A Cold" });
    await wA({ key: "a-hot-companion", text: "overflow, see [[a-hot]] for the parent", title: "A Hot Companion" });
    await wB({ key: "b-secret-note", text: "B-only body, must never appear under A", title: "B Secret" });
    await wB({ key: "b-cross-project-linker", text: "mentions [[a-hot]] but this is project B, not A", title: "B Cross-Project Linker" });
    await wC({ key: "c-popular", text: "a note many others link to", title: "C Popular" });
    const linkers = MAX_BACKLINKS + 4;
    for (let i = 0; i < linkers; i++) await wC({ key: `c-linker-${String(i).padStart(2, "0")}`, text: `references [[c-popular]] among ${i}` });

    const mem = (p) => c.api.get(`/api/projects/${p.id}/memory`);
    const a = await mem(pA);
    const aRows = a.json ?? [];
    c.eq("(1) A answers 200 with exactly its five notes", [a.status, aRows.map((r) => r.key).sort()], [200, ["a-cold", "a-hot", "a-hot-companion", "a-pinned-1", "a-pinned-2"]]);
    c.eq("(1) every A row carries A's project id, none of B's notes", [aRows.every((r) => r.projectId === pA.id), aRows.some((r) => r.key === "b-secret-note")], [true, false]);
    const b = await mem(pB);
    c.eq("(1) B answers 200 with exactly its two notes, none of A's", [b.status, (b.json ?? []).map((r) => r.key).sort()], [200, ["b-cross-project-linker", "b-secret-note"]]);
    const hot = aRows.find((r) => r.key === "a-hot");
    c.eq("(2) a note row carries a boolean pinned, a numeric retrievalCount, a non-empty updatedAt, and its title and text", [typeof hot?.pinned, typeof hot?.retrievalCount, typeof hot?.updatedAt === "string" && hot.updatedAt.length > 0, hot?.title, hot?.text], ["boolean", "number", true, "A Hot", "A hot unpinned body"]);
    c.eq("(2) a pinned note reads pinned true and an unpinned one false", [aRows.find((r) => r.key === "a-pinned-1")?.pinned, hot?.pinned], [true, false]);
    c.eq("(3) the two pinned notes sort ahead of the unpinned ones", [aRows.slice(0, 2).every((r) => r.pinned === true), aRows.slice(2).every((r) => r.pinned === false)], [true, true]);
    c.eq("(4) an unknown project is a 404", (await c.api.get("/api/projects/does-not-exist/memory")).status, 404);
    const cold = aRows.find((r) => r.key === "a-cold");
    c.eq("(5) a note's backlinks are {keys, totalFound}, not annotation lines", [Array.isArray(hot?.backlinks?.keys), typeof hot?.backlinks?.totalFound], [true, "number"]);
    c.eq("(5) the linked note names its linker by bare key with a total of one", [hot?.backlinks?.keys, hot?.backlinks?.totalFound], [["a-hot-companion"], 1]);
    c.eq("(5) the unlinked note reports empty keys and a zero total, present rather than omitted", ["backlinks" in (cold ?? {}), cold?.backlinks?.keys, cold?.backlinks?.totalFound], [true, [], 0]);
    c.eq("(5) the other project's note that mentions [[a-hot]] is not counted as a backlink", hot?.backlinks?.keys?.includes("b-cross-project-linker"), false);
    const cc = await mem(pC);
    const popular = (cc.json ?? []).find((r) => r.key === "c-popular");
    c.eq("(5) the cap: the true total is reported uncapped beside a list capped at the backlink cap", [cc.status, popular?.backlinks?.totalFound, popular?.backlinks?.keys?.length], [200, linkers, MAX_BACKLINKS]);
    c.eq("(5) every capped key is a real linker key, no notice string mixed in", (popular?.backlinks?.keys ?? []).every((k) => k.startsWith("c-linker-")), true);
    const raw = JSON.stringify([aRows, cc.json]);
    c.eq("(5) no row carries requestAnnotations or everDelivered", [raw.includes("requestAnnotations"), raw.includes("everDelivered")], [false, false]);
  }),
];
