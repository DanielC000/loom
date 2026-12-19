// B1 strengthening: the card-title type guard and the content-only version counter (TS tests task-title-conventional-type-guard, task-version-guard).
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { S } from "../lib/runner.mjs";

const err = (d) => (typeof d === "string" ? d : d?.error ?? "");
const BAD = "design(pty): decide whether human terminal input should be folded";

async function session(c) {
  const p = await c.project();
  const sess = await c.session((await c.agent(p.id)).id);
  const mcp = c.mcp(sess);
  await mcp.init();
  return { call: async (tool, args = {}) => (await mcp.call(tool, args)).data };
}
const task = async (c, id) => (await c.api.get(`/api/tasks/${id}`)).json;

const gitIn = (dir, ...args) => execFileSync("git", ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" }).trim();
const ANCHOR = ["@", "decision"].join("");

export default [
  S("tasks-decisions-for-sha-sigil-stores-symbols-and-size-cap", "decisions_for verifies sha: anchors against real history, refuses a path escape, reads the adr and investigations stores, resolves a symbol to its file, and names a file too large to scan", ["decisions_for"], async (c) => {
    const mgr = await c.manager();
    const t = c.mcp(mgr.sess, "loom-tasks");
    await t.init();
    const call = async (tool, args = {}) => (await t.call(tool, args)).data;
    const repo = mgr.p.repoPath;
    const write = (rel, text) => { fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true }); fs.writeFileSync(path.join(repo, rel), text); };
    const real = gitIn(repo, "rev-parse", "--short=8", "HEAD");
    write("src/s.txt", `// ${ANCHOR} sha:${real} - a real commit\n// ${ANCHOR} sha:deadc0de - not a commit\n// ${ANCHOR} deadc0de - bare card form\n`);
    write(`docs/decisions/${real}-real.md`, "# Real commit record\n\nDo not remove.\n");
    write("docs/decisions/deadc0de-fake.md", "# Fake sha record\n");
    write("docs/adr/aadd1122-adr.md", "# An ADR record\n");
    write("docs/investigations/bbcc3344-incident/findings.md", "# An investigation\n");
    write("src/z.txt", `// ${ANCHOR} aadd1122 - adr\n// ${ANCHOR} bbcc3344 - investigation\n`);
    write("src/bar.ts", `// ${ANCHOR} aadd1122 - lives with the symbol\nexport function barSymbol() { return 1; }\n`);
    fs.writeFileSync(path.join(repo, "src", "huge.txt"), Buffer.concat([Buffer.from(`// ${ANCHOR} 99998888 - in a file too big to scan\n`), Buffer.alloc(4 * 1024 * 1024 + 1024, 0x61)]));
    write("docs/decisions/99998888-huge.md", "# Huge file decision\n");
    fs.writeFileSync(path.join(repo, "src", "mid.txt"), Buffer.concat([Buffer.from(`// ${ANCHOR} 55554444 - in a 1 MB file, between the old and the current cap\n`), Buffer.alloc(1024 * 1024, 0x61)]));
    write("docs/decisions/55554444-mid.md", "# Mid file decision\n");
    gitIn(repo, "add", "-A");
    gitIn(repo, "commit", "-q", "-m", "docs(judge): decision anchors");

    const sha = await call("decisions_for", { query: `sha:${real}` });
    c.check("a verified sha: query resolves its record and citing site", sha.mode === "record" && sha.ns === "sha" && sha.orphan === false && sha.record?.path === `docs/decisions/${real}-real.md` && sha.anchoredIn.some((x) => x.file.replaceAll("\\", "/").endsWith("src/s.txt") && x.line === 1), JSON.stringify(sha).slice(0, 400));
    const fake = await call("decisions_for", { query: "sha:deadc0de" });
    c.check("a sha: query that is not a commit is refused even though a record file exists", fake.ns === "sha" && fake.record === null, JSON.stringify(fake).slice(0, 300));
    const bare = await call("decisions_for", { query: "deadc0de" });
    c.check("the bare form of that id is a card id and resolves unverified", bare.ns === "card" && bare.record?.path === "docs/decisions/deadc0de-fake.md", JSON.stringify(bare).slice(0, 300));
    const file = await call("decisions_for", { query: "src/s.txt" });
    c.eq("a path lists three anchors", file.anchorCount, 3);
    const flags = Object.fromEntries((file.anchors ?? file.decisions ?? []).map((a) => [`${a.ns ?? "card"}:${a.id}`, a.orphan]));
    c.check("the real sha anchor is not an orphan and the refused one is", flags[`sha:${real}`] === false && flags["sha:deadc0de"] === true, JSON.stringify(file).slice(0, 500));
    const outside = path.join(repo, "..", `outside-${path.basename(repo)}.txt`);
    fs.writeFileSync(outside, `// ${ANCHOR} 77776666 - outside the repo\n`);
    const escaped = await call("decisions_for", { query: `../${path.basename(outside)}` });
    fs.rmSync(outside, { force: true });
    c.check("a path that escapes the repo to a real file is refused and reads nothing", typeof escaped.error === "string" && !JSON.stringify(escaped).includes("77776666"), JSON.stringify(escaped).slice(0, 300));

    const adr = await call("decisions_for", { query: "aadd1122" });
    c.eq("an id is found in the adr store", [adr.record?.path, adr.orphan], ["docs/adr/aadd1122-adr.md", false]);
    const inv = await call("decisions_for", { query: "bbcc3344" });
    c.check("and one in the investigations store", !!inv.record && /investigations/.test(inv.record.path) && inv.orphan === false, JSON.stringify(inv).slice(0, 300));
    const sym = await call("decisions_for", { query: "barSymbol" });
    c.check("a symbol resolves to its defining file and that file's decisions", sym.mode === "symbol" && sym.resolvedFiles.includes("src/bar.ts") && JSON.stringify(sym).includes("aadd1122"), JSON.stringify(sym).slice(0, 400));
    const none = await call("decisions_for", { query: "noSuchSymbolAnywhere" });
    c.check("an unresolvable symbol says so", none.mode === "symbol" && typeof none.error === "string" && none.resolvedFiles.length === 0, JSON.stringify(none).slice(0, 300));

    const index = await call("decisions_for", {});
    c.check("the full index names the file it could not scan", Array.isArray(index.skippedFiles) && index.skippedFiles.some((f) => f.replaceAll("\\", "/") === "src/huge.txt"), JSON.stringify(index.skippedFiles));
    const big = await call("decisions_for", { query: "99998888" });
    c.check("an id anchored only in that file is an orphan that discloses the skipped file", big.orphan === true && JSON.stringify(big).includes("huge.txt"), JSON.stringify(big).slice(0, 400));
    const mid = await call("decisions_for", { query: "src/mid.txt" });
    c.check("a 1 MB file is scanned, not skipped", mid.skippedForSize !== true && mid.anchorCount === 1, JSON.stringify(mid).slice(0, 300));
    const midId = await call("decisions_for", { query: "55554444" });
    c.check("an id anchored in the 1 MB file is not an orphan", midId.orphan === false, JSON.stringify(midId).slice(0, 300));
    const bigFile = await call("decisions_for", { query: "src/huge.txt" });
    c.check("querying that file by path reports it skipped for size with no anchors", bigFile.skippedForSize === true && bigFile.anchorCount === 0, JSON.stringify(bigFile).slice(0, 300));
  }),

  S("tasks-title-type-guard-create-update-override", "a type-shaped title with an unrecognised type is refused on create and update unless allowNonConventionalType, while prose, valid types and field-only patches pass", ["tasks_create", "tasks_update"], async (c) => {
    const { call } = await session(c);
    const prose = await call("tasks_create", { title: "Release list shows literal quoting: needs a fix" });
    c.check("a capitalised prose title with a colon is untouched", !!prose.id && !prose.error, JSON.stringify(prose).slice(0, 200));
    const valid = await call("tasks_create", { title: "fix(web): correct the footer padding" });
    c.check("a valid type passes (a discriminator, not a blanket refusal)", !!valid.id && !valid.error, JSON.stringify(valid).slice(0, 200));

    const refused = await call("tasks_create", { title: BAD });
    c.check("create refuses the unrecognised type", !!refused.error && !refused.id, JSON.stringify(refused).slice(0, 200));
    c.check("the refusal names the type, the allowed set and the override", /"design:"/.test(err(refused)) && err(refused).includes("feat, fix, docs, style, refactor, perf, test, build, ci, chore, revert") && /allowNonConventionalType/.test(err(refused)), err(refused).slice(0, 300));
    const bang = await call("tasks_create", { title: "design(pty)!: breaking change with a bang" });
    c.check("a scope plus bang marker still yields the type", /"design:"/.test(err(bang)), JSON.stringify(bang).slice(0, 200));

    const allowed = await call("tasks_create", { title: BAD, allowNonConventionalType: true });
    c.eq("allowNonConventionalType stores the title byte-identical", allowed.title, BAD);

    const editRefused = await call("tasks_update", { id: prose.id, title: BAD, baseVersion: prose.version });
    c.check("update refuses an edit into an unrecognised type", !!editRefused.error && /"design:"/.test(err(editRefused)), JSON.stringify(editRefused).slice(0, 200));
    c.eq("and the stored title is unchanged", (await task(c, prose.id)).title, prose.title);
    const editAllowed = await call("tasks_update", { id: prose.id, title: BAD, baseVersion: prose.version, allowNonConventionalType: true });
    c.eq("update with the override lands the title", editAllowed.title, BAD);
    const fieldOnly = await call("tasks_update", { id: prose.id, priority: "p0" });
    c.eq("a field-only patch on a card whose stored title has the bad type is never blocked", [fieldOnly.priority, !!fieldOnly.error], ["p0", false]);
  }),

  S("tasks-version-counter-is-content-only", "the task version advances on title/body writes only, a stale or omitted baseVersion returns the current task with distinct wording, and field moves never invalidate a composer's base", ["tasks_update", "tasks_get"], async (c) => {
    const { call } = await session(c);
    const card = await call("tasks_create", { title: "feat(judge): race card", body: "original body (v1)" });
    c.eq("a fresh card is at version 1", card.version, 1);
    const w1 = await call("tasks_update", { id: card.id, body: "writer 1's edit", baseVersion: 1 });
    c.eq("the first body write bumps to 2", w1.version, 2);
    const w2 = await call("tasks_update", { id: card.id, body: "writer 2 clobber", baseVersion: 1 });
    c.check("a stale second writer is a conflict", w2.conflict === true, JSON.stringify(w2).slice(0, 200));
    c.eq("the conflict carries the current body and version", [w2.current?.body, w2.current?.version], ["writer 1's edit", 2]);
    c.check("a stale message names both versions and is not the omitted wording", /baseVersion 1 was read/.test(err(w2)) && /current version is 2/.test(err(w2)) && !/omitted baseVersion/.test(err(w2)), err(w2));
    c.eq("the clobber never persisted", (await task(c, card.id)).body, "writer 1's edit");

    const move = await call("tasks_update", { id: card.id, columnKey: "review" });
    c.check("a field-only move needs no base", !move.error, JSON.stringify(move).slice(0, 200));
    const omitted = await call("tasks_update", { id: card.id, body: "no base at all" });
    c.check("an omitted baseVersion conflicts and returns the current body", omitted.conflict === true && omitted.current?.body === "writer 1's edit", JSON.stringify(omitted).slice(0, 200));
    c.check("its wording names the real cause and differs from the stale message", /omitted baseVersion/.test(err(omitted)) && /no separate read-tracking/.test(err(omitted)) && err(omitted) !== err(w2), err(omitted));

    c.eq("the column move did not bump the version", (await task(c, card.id)).version, 2);
    const two = await call("tasks_update", { id: card.id, priority: "p0", held: true });
    c.check("a second field-only move succeeds", !two.error, JSON.stringify(two).slice(0, 200));
    c.eq("two interleaved field moves still leave version 2", (await task(c, card.id)).version, 2);
    const w3 = await call("tasks_update", { id: card.id, body: "v3 body", baseVersion: 2 });
    c.check("a body write on the pre-move base succeeds and bumps to 3", !w3.error && w3.version === 3, JSON.stringify(w3).slice(0, 200));
    c.eq("the field moves survived the body write", [w3.columnKey, w3.priority, w3.held], ["review", "p0", true]);

    const titleStale = await call("tasks_update", { id: card.id, title: "feat(judge): stale title", baseVersion: 2 });
    c.check("a title-only write on a stale base conflicts", titleStale.conflict === true, JSON.stringify(titleStale).slice(0, 200));
    const titleOk = await call("tasks_update", { id: card.id, title: "feat(judge): right title", baseVersion: 3 });
    c.eq("a title write on the current base bumps to 4 and returns the trimmed ack", [titleOk.version, "body" in titleOk], [4, false]);
  }),
];
