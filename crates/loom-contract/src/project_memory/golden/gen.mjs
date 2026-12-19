// Writes golden.json: every expected value is what the reference TypeScript returns for the input beside it, so the Rust tests compare bytes to the
// reference, never to a hand-typed string. Run from the repo root after `pnpm build` of the reference copy:
//   node crates/loom-contract/src/project_memory/golden/gen.mjs
// The reference's digest has no closing fence; the Rust frame adds one, so the tests append it to `expected.framed`.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = new URL("../../../../../packages/daemon/dist/sessions/", import.meta.url);
const recall = await import(new URL("project-memory-recall.js", root));
const tokens = await import(new URL("project-memory-path-tokens.js", root));

let n = 0;
const note = (key, title, text, o = {}) => ({
  id: `id-${key}`, projectId: "p", key, title, text, pinned: o.pinned ?? false, tags: o.tags ?? [],
  createdAt: "2026-01-01T00:00:00.000Z", updatedAt: o.updatedAt ?? `2026-11-0${(n++ % 9) + 1}T10:00:00.000Z`,
  lastRetrievedAt: o.lastRetrievedAt ?? null, retrievalCount: 0, version: o.version ?? 1,
  requestIds: o.requestIds ?? null, triggerGlob: o.triggerGlob ?? null, expiresAt: o.expiresAt ?? null,
});
const pad = (s, len) => (s + " filler words about the subject ").repeat(Math.ceil(len / 32)).slice(0, len);
const longNote = `Provenance paragraph for the long note.\n\n## First rule\n\n${pad("Always do the first thing", 380)}\n\n\`\`\`js\nconst open = 1;\n${pad("code", 900)}\n\nTail paragraph ${pad("tail", 600)}`;
const floorLong = `# Heading is skipped\n\n**v3, 2026-11-06** provenance stamp\n\n2026-11-06\n\n\`\`\`\nfenced line is skipped\n\`\`\`\n\n> **NEVER** change the daemon-global setting silently; file a request first. ${pad("because", 260)}\n\nBody continues ${pad("more", 300)}`;
const emoji = `${"a".repeat(899)}\u{1F600}${pad("tail", 700)}\n\n${pad("second", 700)}`;

const digestCases = [];
const addDigest = (name, pinned, related, budgetTokens, kickoffText = "", annotations = {}) => {
  const annotate = (m) => annotations[m.id] ?? [];
  const r = recall.buildFramedProjectMemory(pinned, related, budgetTokens, annotate, kickoffText);
  digestCases.push({ name, pinned, related, budgetTokens, kickoffText, annotations, expected: r });
};

const fl1 = note("floor-short", "Short floor", "NEVER do X. Always do Y.", { pinned: true, tags: ["never-drop"], version: 5, updatedAt: "2026-09-02T08:00:00.000Z" });
const fl2 = note("floor-long", "  Long\n floor\ttitle ", floorLong, { pinned: true, tags: ["never-drop"], version: 2, updatedAt: "2026-10-01T08:00:00.000Z", requestIds: ["req-1", "req-gone"] });
const rs1 = note("rest-long", "Rest long", longNote, { pinned: true, updatedAt: "2026-11-03T08:00:00.000Z" });
const rs2 = note("rest-short", "Rest short", "Short rest body.", { pinned: true, updatedAt: "2026-11-04T08:00:00.000Z", lastRetrievedAt: "2026-12-01T00:00:00.000Z" });
const rl1 = note("related-one", "Related one", pad("alpha beta", 300), { updatedAt: "2026-11-05T08:00:00.000Z" });
const rl2 = note("related-two", "Related two", longNote, { updatedAt: "2026-11-06T08:00:00.000Z" });
const annotations = { "id-floor-long": ["[linked request req-1: PENDING as of 2026-12-12]", "[linked request req-gone: request not found — may be deleted]"] };

addDigest("tiers-fit", [fl1, fl2, rs1, rs2], [rl1, rl2], 4000, "see related-two for details", annotations);
addDigest("pinned-only", [fl1, rs2], [], 4000);
addDigest("related-only", [], [rl1], 4000);
addDigest("nothing", [], [], 4000);
addDigest("expired-only", [note("old", "Old", "gone", { pinned: true, expiresAt: "2020-01-01T00:00:00.000Z" })], [], 4000);
addDigest("expired-and-live", [note("old", "Old", "gone", { pinned: true, expiresAt: "2020-01-01T00:00:00.000Z" }), rs2], [], 4000);

const never = (key, title, text) => note(key, title, text, { pinned: true, updatedAt: "2026-11-02T08:00:00.000Z" });
const bulky = [never("bulk-a", "x".repeat(90), pad("a", 1200)), never("bulk-b", "", pad("b", 1200)), never("bulk-c", "Third\nline", pad("c", 1200)),
  note("bulk-d", "Fourth", pad("d", 1200), { pinned: true, lastRetrievedAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-11-02T08:00:00.000Z" })];
addDigest("rest-dropped", [fl1, ...bulky], [], 700, "please read bulk-b and bulk-d first");
addDigest("floor-alarm", [note("fa", "Floor A", pad("a", 1400), { pinned: true, tags: ["never-drop"] }), note("fb", "Floor B", "short", { pinned: true, tags: ["never-drop"] })], [], 100, "cites fa");
addDigest("related-dropped", [rs2], [rl1, rl2, note("related-three", "R3", pad("three", 900))], 300, "related-three and related-two");
const many = Array.from({ length: 20 }, (_, i) => note(`cited-${i}`, "", pad("z", 200), { pinned: true }));
addDigest("cited-dropped-capped", many, [], 60, many.map((m) => m.key).join(" "));

const edgeFit = recall.buildFramedProjectMemory([rs2], [], 4000, () => []);
const edgeDigest = recall.composeProjectMemoryDigest([rs2], [], 4000).digest;
const edge = recall.estimateTokens(edgeDigest);
addDigest("budget-edge-fits", [rs2], [], edge);
addDigest("budget-edge-drops", [rs2], [], edge - 1);
const relEdge = recall.estimateTokens(recall.composeProjectMemoryDigest([], [rl1], 4000).digest);
addDigest("related-edge-fits", [], [rl1], relEdge);
addDigest("related-edge-drops", [], [rl1], relEdge - 1);
const accented = note("accented", "Café 世界", "éèêë ".repeat(120), { pinned: true });
const accentedEdge = recall.estimateTokens(recall.composeProjectMemoryDigest([accented], [], 4000).digest);
addDigest("budget-edge-non-ascii-fits", [accented], [], accentedEdge);
addDigest("budget-edge-non-ascii-drops", [accented], [], accentedEdge - 1);
const bigFloor = note("big-floor", "Big floor", pad("floor body", 3200), { pinned: true, tags: ["never-drop"] });
addDigest("floor-ignores-the-related-reserve", [bigFloor], [note("related-one", "Related one", pad("alpha beta", 900))], 1000, "cites big-floor");
addDigest("lead-cut-splits-a-surrogate-pair", [note("emoji", "Emoji", emoji, { pinned: true })], [], 4000);
const lookalike = ["Zeta", "alpha", "Beta", "a_b", "a-b", "A1", "same", "Same"].map((k) => note(k, k, "body", { pinned: true, updatedAt: "2026-11-09T00:00:00.000Z" }));
addDigest("rotation-order-ties-on-key", lookalike, [], 4000);
addDigest("rotation-never-delivered-first", [rs2, note("fresh", "Fresh", "b", { pinned: true, updatedAt: "2026-01-01T00:00:00.000Z" })], [], 4000);
addDigest("cited-note-renders-whole-and-first", [rs1, rs2, note("cited-long", "Cited", longNote, { pinned: true, updatedAt: "2025-01-01T00:00:00.000Z" })], [], 4000, "use cited-long");

const noteTexts = [floorLong, "short", `${"> ".repeat(2)}quoted rule line ${pad("q", 300)}`, `# only heading\n\n${pad("p", 420)}`, "x".repeat(400), "x".repeat(401), `${pad("r", 241)}\n\n\`\`\`\nunclosed`, `${"y".repeat(239)}\u{1F600}${pad("t", 300)}`, `**Established 2026-01-01**\n\n**Est. now**\n\n**v12** x\n\n**v12x**\n\n**vX** real rule ${pad("w", 300)}`];
const floorRule = noteTexts.map((text) => ({ key: "k", text, expected: recall.floorRuleLine({ key: "k", text }) }));
const leadTexts = ["short", "a".repeat(1500), "a".repeat(1501), longNote, emoji, `${pad("p1", 100)}\r\n \r\n${pad("p2", 450)}\r\n\r\n${pad("p3", 1200)}`, `\`\`\`\n${pad("fence", 1700)}`, `${pad("one", 600)}\n${pad("two", 400)}\n${pad("three", 800)}`];
const lead = leadTexts.map((text) => ({ key: "k", text, expected: recall.leadOrWhole(text, "k") }));

const kickoffs = [
  ["", "", ""],
  ["Fix the daemon restart bug in the merge gate", "", ""],
  ["Fix the daemon restart bug", "Gate card title", ""],
  [`Intro line\nTASK: port the digest composer into rust crates\nmore detail about composer\nSTANDING constraints:\n- never push the gate`, "", ""],
  [`# TASK: tidy the repository docs and the readme file\n\nconstraints (verbatim):\nnever`, "T", ""],
  [`**TASK**: x\nCONSTRAINTS: run the gate`, "", ""],
  [`  ## TASK : verify the memory digest budget\n> ⛔ CONSTRAINTS (verbatim) never push`, "", ""],
  [`task: lower case opener with several topic words here\r\n## STANDING\r\nrules`, "", ""],
  ["café über naïve привет 世界 \u{1F600}emoji and_underscore 12345 ab abc", "", ""],
  [Array.from({ length: 40 }, (_, i) => `word${i}x`).join(" "), "", ""],
];
const query = kickoffs.map(([text, title]) => {
  const r = recall.buildRecallQuery(text, title || undefined);
  return { kickoff: text, title: title || null, query: r.query, source: r.source, section: recall.extractTaskSection(text) };
});

const globCases = [
  ["packages/daemon/src/**", "see packages/daemon/src/pty/host.ts."], ["*.ts", "edit src/a/b.ts now"], ["*.ts", "edit b.rs"], ["src/*.ts", "src/a/b.ts"],
  ["src/*.ts", "src/b.ts"], ["**/*.md", "docs/a/b.md"], ["docs/**/x.md", "docs/x.md"], ["docs/**/x.md", "docs/a/b/x.md"], ["a?c/x", "abc/x"],
  ["a?c/x", "a/c/x"], ["", "a/b"], ["   ", "a/b"], ["a.b/c+d", "a.b/c+d"], ["[x]/y", "[x]/y"], ["crates/**", "(crates/loom/src/a.rs)"], ["a/b", "A/B"],
];
const triggers = globCases.map(([glob, text]) => ({ glob, kickoff: text, expected: recall.triggerMatchesKickoff(glob, text) }));
const pathTexts = ["see `packages/daemon/src/db.ts`.", "a/b a//b /a/b a/b/ x.y/z.w. (a/b)", "no paths here", "a/b,c/d;e/f:g/h'i/j\"k/l]m/n)o/p", "v1.2/3 is/not a-path/ ok/", "a/./b/../c", "..../x"];
const pathTokens = pathTexts.map((text) => ({ text, expected: tokens.extractPathTokens(text) }));
const citedCases = [["see foo-bar here", "foo-bar"], ["foo-bar-baz", "foo-bar"], ["`foo-bar`", "foo-bar"], ["[[foo-bar]]", "foo-bar"], ["xfoo-bar", "foo-bar"], ["foo_bar", "foo"], ["Foo-Bar", "foo-bar"], ["", "foo"], ["abc", ""], ["foo-bar-baz foo-bar", "foo-bar"], ["é-foo", "foo"]];
const cited = citedCases.map(([text, key]) => ({ text, key, expected: recall.isKeyCitedInText(text, key) }));
const partitionPinned = [fl1, note("gated-hit", "G", "x", { pinned: true, triggerGlob: "crates/**" }), note("gated-miss", "G2", "x", { pinned: true, triggerGlob: "docs/**" }),
  note("floor-gated", "G3", "x", { pinned: true, tags: ["never-drop"], triggerGlob: "docs/**" }), rs2];
const partition = { notes: partitionPinned, kickoff: "touch crates/loom/src/a.rs", expected: recall.partitionPinnedForKickoff(partitionPinned, "touch crates/loom/src/a.rs").forDigest.map((m) => m.key) };
const identity = { notes: [rs2, rl1, fl1], expected: recall.pinnedPoolIdentityInput([rs2, rl1, fl1]) };

writeFileSync(fileURLToPath(new URL("golden.json", import.meta.url)), `${JSON.stringify({ digestCases, floorRule, lead, query, triggers, pathTokens, cited, partition, identity }, null, 1)}\n`);
console.log(`digest cases: ${digestCases.length}`);
