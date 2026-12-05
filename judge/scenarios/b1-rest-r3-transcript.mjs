// B1 REST round 3, the transcript read route and the web bundle route (TS tests transcript-turn-classification, transcript-mcp-marker-format, transcript-turn-ts, web-bundle-route).
import fs from "node:fs";
import path from "node:path";
import { S } from "../lib/runner.mjs";
import { tempDir } from "../lib/daemon.mjs";

/** Append engine transcript lines to a live session's own transcript file (where the fake engine already wrote its two start-up turns) and return the turns the route adds. */
async function addTurns(c, lines) {
  const agent = await c.agent((await c.project()).id);
  const sess = await c.session(agent.id);
  const file = path.join(c.daemon.sandboxHome, ".claude", "projects", sess.row.cwd.replace(/[^a-zA-Z0-9]/g, "-"), `${sess.row.engineSessionId}.jsonl`);
  const read = async (q = "") => (await c.api.get(`/api/sessions/${sess.id}/transcript${q}`));
  const before = (await read()).json.length;
  fs.appendFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  const all = (await read()).json;
  return { before, turns: all.slice(before), added: all.length - before, read, id: sess.id };
}

const keysOf = (t) => Object.keys(t).sort().join(",");
const webDist = { dir: null };
const stageDist = () => (webDist.dir ??= tempDir("ljb-"));
const indexNaming = (bundle) => `<!doctype html><html><head><meta charset="utf-8" /><script type="module" crossorigin src="/assets/${bundle}"></script><link rel="stylesheet" crossorigin href="/assets/index-STYLE.css"></head><body><div id="root"></div></body></html>`;

export default [
  S("rest-transcript-classifies-tool-results-and-keeps-image-only-turns", "a transcript route read classifies an engine-submitted tool_result as role tool_result and not user, keeps its body, renders an image-only human turn as an [image] placeholder, marks a tool_result with an image sub-block with [image], and pairs a tool_use with its tool_result through the same short correlation tag", ["GET /api/sessions/:id/transcript"], async (c) => {
    const { turns, added } = await addTurns(c, [
      { type: "user", message: { role: "user", content: "hello" } },
      { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name: "Read", input: { file_path: "x.ts" } }] } },
      { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "file contents" }] } },
      { type: "user", message: { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }] } },
      { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "BBBB" } }] }] } },
      { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_pairId01", name: "Grep", input: { pattern: "x" } }] } },
      { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_pairId01", content: "matched" }] } },
    ]);
    c.eq("all seven added lines come back as turns, none dropped", added, 7);
    c.eq("turn 0 is a real user turn with its text", [turns[0]?.role, turns[0]?.text], ["user", "hello"]);
    c.check("turn 1 is the assistant's tool_use", turns[1]?.role === "assistant" && turns[1].text.includes("[tool] Read"), JSON.stringify(turns[1]));
    c.eq("turn 2, an engine-submitted tool result, is role tool_result", turns[2]?.role, "tool_result");
    c.check("turn 2 keeps the tool result body", turns[2]?.text.includes("file contents"), JSON.stringify(turns[2]));
    c.eq("turn 3, an image-only human turn, survives as a user placeholder", [turns[3]?.role, turns[3]?.text], ["user", "[image]"]);
    c.eq("turn 4, a tool result whose only content is an image, is role tool_result", turns[4]?.role, "tool_result");
    c.check("turn 4 renders an [image] marker, not the bare placeholder", turns[4]?.text.includes("[image]") && turns[4]?.text !== "-> tool result", JSON.stringify(turns[4]));
    c.check("turn 5, a tool_use with an id, embeds the short correlation tag", turns[5]?.text.includes("[tool] {pairId01} Grep"), JSON.stringify(turns[5]));
    c.check("turn 6, its matching tool_result, embeds the same tag and the result", turns[6]?.text.includes("-> tool result {pairId01}: matched"), JSON.stringify(turns[6]));
  }),

  S("rest-transcript-emits-the-exact-call-and-result-marker-lines", "a tool call and its result render as the exact marker lines the web activity strip parses: an MCP call as [tool] {tag} mcp__router__tool(json args), an error result as -> tool result {tag} (error): text, an ok result as -> tool result {tag}: text, a non-MCP call keeping the marker, and every call tag paired with a result tag", ["GET /api/sessions/:id/transcript"], async (c) => {
    const OK = "toolu_01AAAAAAAAAAAAAAAokay123";
    const ERR = "toolu_01BBBBBBBBBBBBBBerrr4567";
    const BASH = "toolu_01CCCCCCCCCCCCCCbash8901";
    const { turns, added } = await addTurns(c, [
      { type: "user", message: { role: "user", content: "go" } },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "checking" }, { type: "tool_use", id: OK, name: "mcp__loom-tasks__tasks_get", input: { id: "abcd1234" } }, { type: "tool_use", id: ERR, name: "mcp__loom-orchestration__worker_report", input: { status: "done" } }, { type: "tool_use", id: BASH, name: "Bash", input: { command: "ls" } }] } },
      { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: OK, content: [{ type: "text", text: '{"ok":true}' }] }, { type: "tool_result", tool_use_id: ERR, is_error: true, content: "refused: nope" }, { type: "tool_result", tool_use_id: BASH, content: "file.txt" }] } },
    ]);
    c.eq("three turns come back: user, assistant, tool_result", [added, turns.map((t) => t.role)], [3, ["user", "assistant", "tool_result"]]);
    const calls = (turns[1]?.text ?? "").split("\n");
    c.eq("the exact MCP call lines and the non-MCP call line are present", [
      calls.includes('[tool] {Aokay123} mcp__loom-tasks__tasks_get({"id":"abcd1234"})'),
      calls.includes('[tool] {errr4567} mcp__loom-orchestration__worker_report({"status":"done"})'),
      calls.includes('[tool] {bash8901} Bash({"command":"ls"})'),
    ], [true, true, true]);
    const results = (turns[2]?.text ?? "").split("\n");
    c.eq("the exact result lines for the ok, the error and the non-MCP result are present", [
      results.includes('-> tool result {Aokay123}: {"ok":true}'),
      results.includes("-> tool result {errr4567} (error): refused: nope"),
      results.includes("-> tool result {bash8901}: file.txt"),
    ], [true, true, true]);
    const tagOf = (line) => /^\[tool\] \{([^}]*)\}/.exec(line)?.[1] ?? /^-> tool result \{([^}]*)\}/.exec(line)?.[1];
    c.eq("each call's tag pairs with exactly one result line carrying the same tag", calls.filter((l) => l.startsWith("[tool]")).map((l) => results.filter((r) => tagOf(r) === tagOf(l)).length), [1, 1, 1]);
  }),

  S("rest-transcript-turns-carry-the-engine-timestamp-only-when-it-parses", "the human transcript route keeps each turn's engine timestamp as ts when the line has a parseable one, leaves the key out for a line with none or a garbage one, in the bare array and in the offset envelope", ["GET /api/sessions/:id/transcript"], async (c) => {
    const T1 = "2026-11-06T10:00:00.000Z";
    const T2 = "2026-11-06T10:00:00.042Z";
    const T3 = "2026-11-06T10:00:01.500Z";
    const { before, turns, added, read } = await addTurns(c, [
      { type: "user", timestamp: T1, message: { role: "user", content: "kick off" } },
      { type: "assistant", timestamp: T2, message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_0000tag00001", name: "mcp__loom-tasks__tasks_get", input: { id: "x" } }] } },
      { type: "user", timestamp: T3, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_0000tag00001", content: "{\"id\":\"x\"}" }] } },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "no timestamp on this line" }] } },
      { type: "user", timestamp: "not a date", message: { role: "user", content: "garbage timestamp" } },
    ]);
    c.eq("five turns come back", added, 5);
    c.eq("the three timestamped turns carry their ts, the third being the tool_result", [turns[0]?.ts, turns[1]?.ts, turns[2]?.ts, turns[2]?.role], [T1, T2, T3, "tool_result"]);
    c.eq("a line with no timestamp has no ts key at all", [keysOf(turns[3] ?? {})], ["role,text"]);
    c.check("a garbage timestamp is dropped, not passed through", turns[4] && !("ts" in turns[4]), JSON.stringify(turns[4]));
    const env = (await read(`?offset=${before + 1}`)).json;
    c.eq("the offset envelope's turns carry ts too", [env.offset, env.turns?.[0]?.ts, env.turns?.[1]?.ts], [before + 1, T2, T3]);
  }),

  S("rest-web-bundle-names-the-bundle-index-html-references", "GET /api/web-bundle answers 200 with exactly {webBundle} naming the entry script the built index.html references (never the stylesheet, never the first file on disk), agrees with GET /api/deploy-status, follows a rebuild, and reports null for a dist with no index.html and for a dist that is gone", ["GET /api/web-bundle", "GET /api/deploy-status"], async (c) => {
    const dir = stageDist();
    c._cleanup.push(dir);
    const put = (f, text) => fs.writeFileSync(path.join(dir, f), text);
    fs.mkdirSync(path.join(dir, "assets"), { recursive: true });
    put("index.html", indexNaming("index-AAAA1111.js"));
    put("assets/index-AAAA1111.js", "/* fake bundle */");
    put("assets/index-AAAA1111.css", "/* fake styles */");
    const bundle = async () => (await c.api.get("/api/web-bundle"));
    const deploy = async () => (await c.api.get("/api/deploy-status")).json;
    const first = await bundle();
    c.eq("(1) the route answers 200 with exactly {webBundle: the staged bundle}", [first.status, first.json], [200, { webBundle: "index-AAAA1111.js" }]);
    c.eq("(2) /api/deploy-status answers the same bundle", (await deploy()).webBundle, "index-AAAA1111.js");
    fs.rmSync(path.join(dir, "assets", "index-AAAA1111.js"));
    put("assets/index-BBBB2222.js", "/* rebuilt bundle */");
    put("index.html", indexNaming("index-BBBB2222.js"));
    c.eq("(3) a rebuild moves both answers, nothing is cached", [(await bundle()).json?.webBundle, (await deploy()).webBundle], ["index-BBBB2222.js", "index-BBBB2222.js"]);
    fs.rmSync(path.join(dir, "assets", "index-BBBB2222.js"));
    put("assets/index-AAAAAAAA.js", "/* stale orphan, sorts first */");
    put("assets/index-ZZZZZZZZ.js", "/* the real entry */");
    put("index.html", '<!doctype html><html><head><script type="module" crossorigin src="/assets/index-ZZZZZZZZ.js"></script><link rel="stylesheet" href="/assets/index-ZZZZZZZZ.css"></head><body><div id="root"></div></body></html>');
    c.eq("(5) the bundle index.html references wins over the first one on disk, on both routes", [(await bundle()).json?.webBundle, (await deploy()).webBundle], ["index-ZZZZZZZZ.js", "index-ZZZZZZZZ.js"]);
    fs.rmSync(path.join(dir, "index.html"));
    const mid = await bundle();
    c.eq("(6) a dist with assets but no index.html answers 200 with webBundle null", [mid.status, mid.json], [200, { webBundle: null }]);
    fs.rmSync(dir, { recursive: true, force: true });
    const gone = await bundle();
    c.eq("(4) a web dist that is gone answers 200 with webBundle null", [gone.status, gone.json], [200, { webBundle: null }]);
  }, { own: true, env: { get LOOM_WEB_DIST() { return stageDist(); } } }),
];
