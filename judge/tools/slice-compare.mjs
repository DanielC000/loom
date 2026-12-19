// Drives the reference TS daemon and a candidate daemon over the same copy of the slice fixture DB and diffs the normalised responses.
// Usage: node judge/tools/slice-compare.mjs --candidate "<JUDGE_DAEMON_CMD form>" [--out judge/slice-runs]
// Each daemon gets its own fresh copy of judge/fixtures/slice/loom.db in a hermetic LOOM_HOME (never a real ~/.loom).
// What is compared, per response: (1) the parsed value, normalised with the judge's own normaliser (key order kept, ids/timestamps folded);
// (2) the RAW response text with only ids, timestamps, shas and ports folded and keys NOT sorted, so key order and number/escape formatting count;
// (3) for MCP, the HTTP status, content type and the result object minus its content. A third phase gives the project a real git repo with a
// landed card, where the reference computes `merged` and the candidate must refuse instead of answering null.
// Exit 0: all of the above agree; 1: a difference; 2: harness error.
import fs from "node:fs";
import path from "node:path";
import { DaemonProcess, JUDGE_ROOT, parseCommand, tempDir } from "../lib/daemon.mjs";
import { Api, McpClient } from "../lib/client.mjs";
import { makeNormalizer } from "../lib/normalize.mjs";
import { diffText } from "../lib/golden.mjs";
import { compareRaw, rawText } from "../lib/raw-compare.mjs";
import { createRequire } from "node:module";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { gitRepo, must, startSession } from "./slice-lib.mjs";
import { refuseUnknownFlags } from "../mutants/script-args.mjs";

refuseUnknownFlags(process.argv.slice(2), { value: ["--candidate", "--out"], usage: "usage: node judge/tools/slice-compare.mjs --candidate \"<JUDGE_DAEMON_CMD form>\" [--out judge/slice-runs] [--help]" });
const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? undefined : process.argv[i + 1]; };
const candidateCmd = arg("candidate");
if (!candidateCmd) { console.error("--candidate is required"); process.exit(2); }
const outDir = path.resolve(arg("out") ?? path.join(JUDGE_ROOT, "slice-runs"));
const fixtureDir = path.join(JUDGE_ROOT, "fixtures", "slice");
const ids = JSON.parse(fs.readFileSync(path.join(fixtureDir, "ids.json"), "utf8"));
const MCP_TOKEN = "slice-judge-token";

/** Number tokens in raw JSON text that JavaScript would never print: an integral value with a fraction ("42.0") or an exponent. Parsed JSON cannot tell 42 from 42.0, so the wire text is scanned. */
function nonJsNumbers(raw) {
  const out = [];
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === "\"") { i++; while (i < raw.length && raw[i] !== "\"") i += raw[i] === "\\" ? 2 : 1; i++; continue; }
    const m = /^-?\d+(\.\d+)?([eE][+-]?\d+)?/.exec(raw.slice(i, i + 40));
    if (m && !/[\w.]/.test(raw[i - 1] ?? " ")) { if (/^-?\d+\.0+$/.test(m[0]) || /[eE]/.test(m[0])) out.push(m[0]); i += m[0].length; continue; }
    i++;
  }
  return out;
}
const rawTexts = {};

/** Normalised with the judge's own normaliser; the epoch numbers (card positions) are kept, ISO timestamps and ids are folded. */
const norm = () => makeNormalizer({ volatileKeys: false, epochs: false });

async function drive(label, cmd) {
  const d = new DaemonProcess();
  if (cmd) d.cmd = cmd;
  d.root = tempDir("lj-");
  fs.mkdirSync(path.join(d.root, "h"), { recursive: true });
  fs.copyFileSync(path.join(fixtureDir, "loom.db"), path.join(d.root, "h", "loom.db"));
  // each run's projects point at a path under its own root that nothing creates before a session starts; the reference daemon creates it when it
  // spawns a session there, which would otherwise leave a directory on the host for the next run to find
  const Database = createRequire(path.join(JUDGE_ROOT, "..", "packages", "daemon", "package.json"))("better-sqlite3");
  const seed = new Database(path.join(d.root, "h", "loom.db"));
  for (const [id, name] of [[ids.alphaProjectId, "alpha"], [ids.betaProjectId, "beta"]]) seed.prepare("UPDATE projects SET repo_path = ? WHERE id = ?").run(path.join(d.root, `no-repo-${name}`), id);
  seed.close();
  // the candidate has no sessions of its own, so it is handed a token for a fixture session
  if (cmd) fs.writeFileSync(path.join(d.root, "h", "slice-mcp-tokens.json"), JSON.stringify({ [ids.alphaSessionId]: MCP_TOKEN }));
  // a staged web dist: the shell, one asset and the bundle name index.html references
  const dist = path.join(d.root, "web");
  fs.mkdirSync(path.join(dist, "assets"), { recursive: true });
  fs.writeFileSync(path.join(dist, "index.html"), '<!doctype html><html><head><script type="module" crossorigin src="/assets/index-abc123.js"></script></head><body><div id="root"></div></body></html>');
  fs.writeFileSync(path.join(dist, "assets", "index-abc123.js"), "export const hello=1;");
  d.extraEnv.LOOM_WEB_DIST = dist;
  d.extraEnv.LOOM_TEST = "1";
  await d.start();
  const calls = [];
  // each daemon's own temp root names its projects' paths; fold it so the compare sees the daemons, not their directories
  const foldRoot = (v) => {
    const text = JSON.stringify(v);
    return text === undefined ? v : JSON.parse(text.split(JSON.stringify(d.root).slice(1, -1)).join("<root>"));
  };
  const rec = (name, value) => calls.push({ name, value: foldRoot(value) });
  try {
    const api = new Api(d);
    const rest = async (name, url) => { const r = await api.get(url); rec(name, { status: r.status, body: r.json ?? r.text }); (rawTexts[label] ??= []).push([name, r.text]); return r; };
    await rest("GET /api/sessions", "/api/sessions");
    const alpha = await rest("board alpha", `/api/projects/${ids.alphaProjectId}/board`);
    const beta = await rest("board beta", `/api/projects/${ids.betaProjectId}/board`);
    await rest("board unknown project", "/api/projects/00000000-0000-4000-8000-000000000000/board");

    // the gateway's own routes: version, web bundle, the shared fields of deploy-status (the candidate answers four of the reference's), static web, the refusals
    await rest("GET /api/version", "/api/version");
    await rest("GET /api/web-bundle", "/api/web-bundle");
    const shared = ["version", "webBundle", "uptimeSeconds", "liveSessionCount"];
    const deploy = await api.get("/api/deploy-status");
    rec("GET /api/deploy-status (the four shared fields: key order, version, webBundle, integer types)", {
      status: deploy.status, keys: Object.keys(deploy.json).filter((k) => shared.includes(k)), version: deploy.json.version, webBundle: deploy.json.webBundle,
      uptimeIsInteger: Number.isInteger(deploy.json.uptimeSeconds), liveSessionCount: deploy.json.liveSessionCount,
    });
    const plain = async (name, p, init) => {
      const r = await fetch(`${d.base}${p}`, init);
      const text = await r.text();
      rec(name, { status: r.status, contentType: (r.headers.get("content-type") ?? "").split(";")[0], body: text });
      (rawTexts[label] ??= []).push([name, text]);
    };
    await plain("GET / (the shell)", "/");
    await plain("GET /board (spa fallback)", "/board");
    await plain("GET /assets/index-abc123.js", "/assets/index-abc123.js");
    await plain("GET /api/does-not-exist", "/api/does-not-exist");
    await plain("GET /internal/does-not-exist", "/internal/does-not-exist");
    await plain("POST /internal/shutdown without the secret", "/internal/shutdown", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    await plain("POST /internal/shutdown with a wrong secret", "/internal/shutdown", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer wrong" }, body: "{}" });
    await plain("GET /api/version with a proxy-shaped header", "/api/version", { headers: { "x-forwarded-for": "1.2.3.4" } });
    await plain("GET /api/version with a foreign Origin", "/api/version", { headers: { origin: "https://evil.example" } });
    rec("HEAD /api/version status", (await fetch(`${d.base}/api/version`, { method: "HEAD" })).status);

    // wrong methods on registered paths, the static caching headers, trailing slash, NUL byte and the e2e seed route: the shape of each answer, never the values that differ per daemon
    const shape = (v) => (v === null ? null : /^W\/"[0-9a-f]+-[0-9a-f]+"$/.test(v) ? "weak-etag" : /^[A-Z][a-z]{2}, \d\d [A-Z][a-z]{2} \d{4} \d\d:\d\d:\d\d GMT$/.test(v) ? "http-date" : v);
    const probeRoute = async (name, p, init = {}) => {
      const r = await fetch(`${d.base}${p}`, init);
      const text = await r.text();
      const h = (n) => shape(r.headers.get(n));
      rec(name, { status: r.status, contentType: r.headers.get("content-type"), cacheControl: h("cache-control"), etag: h("etag"), lastModified: h("last-modified"), acceptRanges: h("accept-ranges"), allow: h("allow"), body: text });
      (rawTexts[label] ??= []).push([name, text]);
      return r;
    };
    for (const [m, p] of [["POST", "/api/version"], ["OPTIONS", "/api/version"], ["PUT", "/api/sessions"], ["DELETE", "/api/web-bundle"], ["GET", "/internal/shutdown"], ["DELETE", "/internal/shutdown"]]) await probeRoute(`${m} ${p} (a method the route does not answer)`, p, { method: m });
    const asset = await probeRoute("GET the asset (caching headers)", "/assets/index-abc123.js");
    await probeRoute("GET the shell (caching headers)", "/board");
    const etag = asset.headers.get("etag");
    const modified = asset.headers.get("last-modified");
    await probeRoute("GET the asset with a matching If-None-Match", "/assets/index-abc123.js", { headers: { "if-none-match": etag } });
    await probeRoute("GET the asset with a stale If-None-Match", "/assets/index-abc123.js", { headers: { "if-none-match": 'W/"0-0"' } });
    await probeRoute("GET the asset with If-Modified-Since", "/assets/index-abc123.js", { headers: { "if-modified-since": modified } });
    await probeRoute("GET the asset with an old If-Modified-Since", "/assets/index-abc123.js", { headers: { "if-modified-since": "Thu, 01 Jan 1970 00:00:00 GMT" } });
    await probeRoute("GET the asset with a matching If-None-Match and no-cache", "/assets/index-abc123.js", { headers: { "if-none-match": etag, "cache-control": "no-cache" } });
    await probeRoute("GET the asset with a trailing slash", "/assets/index-abc123.js/");
    await probeRoute("GET a path with a NUL byte", "/a%00b");
    await probeRoute("GET a dotfile path", "/.env");
    const auth = { authorization: `Bearer ${d.token}` };
    await probeRoute("POST /internal/test/seed with no credential", "/internal/test/seed", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    await probeRoute("POST /internal/test/seed, empty object", "/internal/test/seed", { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: "{}" });
    await probeRoute("POST /internal/test/seed, an empty known kind and an unknown key", "/internal/test/seed", { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: '{"usageSamples":[],"nonsense":[1]}' });
    await probeRoute("POST /internal/test/seed, empty body with a JSON content type", "/internal/test/seed", { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: "" });
    await probeRoute("POST /internal/test/seed, empty body and no content type", "/internal/test/seed", { method: "POST", headers: auth });
    await probeRoute("GET /internal/test/seed", "/internal/test/seed", { headers: auth });

    // the platform and project config routes (card 016eacf5): the public reads, the human PATCHes, every body shape, the refusals
    const jsonType = { "content-type": "application/json" };
    const alphaConfig = `/api/projects/${ids.alphaProjectId}/config`;
    const patchAs = (name, p, body, headers = auth) => probeRoute(name, p, { method: "PATCH", headers: { ...headers, ...jsonType }, body });
    await probeRoute("GET /api/platform/config (fresh)", "/api/platform/config");
    await probeRoute("HEAD /api/platform/config", "/api/platform/config", { method: "HEAD" });
    await probeRoute("GET /api/platform/config/history (empty)", "/api/platform/config/history");
    await probeRoute("GET the project config history (alpha)", `${alphaConfig}/history`);
    await probeRoute("GET the config history of an unknown project", "/api/projects/00000000-0000-4000-8000-000000000000/config/history");
    for (const [m, p] of [["DELETE", "/api/platform/config"], ["POST", "/api/platform/config"], ["PUT", "/api/platform/config/history"], ["DELETE", alphaConfig], ["POST", `${alphaConfig}/history`]]) await probeRoute(`${m} ${p} (a method the route does not answer)`, p, { method: m, headers: auth });
    await patchAs("PATCH /api/platform/config without the secret", "/api/platform/config", '{"schedulerEnabled":true}', {});
    await patchAs("PATCH /api/platform/config with a wrong secret", "/api/platform/config", '{"schedulerEnabled":true}', { authorization: "Bearer wrong" });
    await patchAs("PATCH platform, bare", "/api/platform/config", '{"schedulerEnabled":true,"backup":{"keep":3,"intervalMinutes":5}}');
    await patchAs("PATCH platform, wrapped", "/api/platform/config", '{"config":{"coalesceAgentMessages":true}}');
    await patchAs("PATCH platform, null deletes and a group merges", "/api/platform/config", '{"schedulerEnabled":null,"backup":{"keep":4,"intervalMinutes":null}}');
    await patchAs("PATCH platform, a null config is the whole body", "/api/platform/config", '{"config":null,"schedulerEnabled":false}');
    await patchAs("PATCH platform, invalid", "/api/platform/config", '{"backup":{"keep":0}}');
    await patchAs("PATCH platform, malformed JSON", "/api/platform/config", "{nope");
    await probeRoute("PATCH platform, no body and no content type", "/api/platform/config", { method: "PATCH", headers: auth });
    await probeRoute("PATCH platform, text/plain", "/api/platform/config", { method: "PATCH", headers: { ...auth, "content-type": "text/plain" }, body: "schedulerEnabled" });
    await patchAs("PATCH platform, a shared vault roots change", "/api/platform/config", '{"sharedVaultRoots":["/judge-roots-a"]}');
    await probeRoute("GET /api/platform/config (after the writes)", "/api/platform/config");
    await probeRoute("GET /api/platform/config/history (after the writes)", "/api/platform/config/history");
    await patchAs("PATCH project without the secret", alphaConfig, '{"docLint":true}', {});
    await patchAs("PATCH project, bare", alphaConfig, '{"docLint":true}');
    await patchAs("PATCH project, wrapped with unset", alphaConfig, '{"config":{"pty":{"cols":90}},"unset":["docLint"]}');
    await patchAs("PATCH project, a write and an unset of one path", alphaConfig, '{"config":{"pty":{"cols":80}},"unset":["pty.cols"]}');
    await patchAs("PATCH project, replace", alphaConfig, '{"replace":true,"config":{"docLint":false}}');
    await patchAs("PATCH project, sessionEnv is masked in the reply", alphaConfig, '{"sessionEnv":{"TOKEN":"s3cr3t"}}');
    await patchAs("PATCH project, a masked echo is refused", alphaConfig, '{"sessionEnv":{"TOKEN":"••••••"}}');
    await patchAs("PATCH project, a gate command warning", alphaConfig, '{"orchestration":{"gateCommand":"cd web && npm test"}}');
    await patchAs("PATCH project, a webhook url stays unmasked in the reply", alphaConfig, '{"orchestration":{"alertWebhook":{"url":"https://hooks.example.com/services/abc/def","events":["x"]}}}');
    await patchAs("PATCH project, a cadence change", alphaConfig, '{"orchestration":{"mergeGate":"off","mergeGateInterval":5}}');
    await patchAs("PATCH project, invalid", alphaConfig, '{"pty":{"cols":"wide"}}');
    await patchAs("PATCH project, unknown card id in a policy", alphaConfig, '{"orchestration":{"cardPolicies":[{"id":"p","match":{"cardIds":["33333333"]},"require":[{"kind":"code-review-report"}]}]}}');
    await patchAs("PATCH project, malformed JSON", alphaConfig, "{nope");
    await patchAs("PATCH unknown project", "/api/projects/00000000-0000-4000-8000-000000000000/config", '{"docLint":true}');
    await probeRoute("GET the project config history (after the writes)", `${alphaConfig}/history`);

    // the reference daemon authenticates a live session, so it gets one (after the session list was read)
    let url = `${d.base}/mcp/${ids.alphaSessionId}`;
    let token = MCP_TOKEN;
    if (!cmd) {
      const s = await startSession(d, api, ids.alphaAgentId);
      url = s.boot.mcpServers["loom-tasks"]; token = s.boot.mcpToken;
    }
    const mcp = new McpClient(url, token);
    const init = await mcp.init();
    rec("initialize serverInfo", init.json?.result?.serverInfo);
    // the transport and the result envelope: HTTP status, content type, whether a session header is sent, and the result object minus its content (key order kept)
    const probe = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/call", params: { name: "tasks_get", arguments: { id: ids.epicTaskId } } }),
    });
    const probeText = await probe.text();
    const probeResult = JSON.parse(/^data: (.*)$/m.exec(probeText)?.[1] ?? probeText).result ?? {};
    const { content: probeContent = [], ...probeRest } = probeResult;
    rec("MCP envelope (tools/call tasks_get)", {
      status: probe.status, contentType: probe.headers.get("content-type"), sessionHeader: probe.headers.has("mcp-session-id"),
      resultKeys: Object.keys(probeResult), resultMinusContent: probeRest, contentParts: probeContent.map((c) => Object.keys(c)),
    });
    for (const part of probeContent) if (part.type === "text") (rawTexts[label] ??= []).push(["MCP envelope (tools/call tasks_get)", part.text]);
    const listed = await mcp.listTools();
    // the candidate serves two of the reference router's 17 tools; only those two entries are compared (the rest is a named gap)
    // rmcp's Tool type has no `execution` field, which the reference SDK adds (`{taskSupport:"forbidden"}`), so that one key is dropped from both sides
    rec("tools/list (tasks_get, tasks_list entries, without `execution`)", listed.filter((t) => ["tasks_get", "tasks_list"].includes(t.name)).map(({ execution, ...rest }) => rest));
    console.log(`${label}: tools/list names = ${listed.map((t) => t.name).join(",")}`);
    const call = async (name, tool, args) => {
      const r = await mcp.call(tool, args);
      const lines = typeof r.data === "string" && r.data.includes("\n") ? r.data.split("\n").map((l) => { try { return JSON.parse(l); } catch { return l; } }) : r.data;
      rec(name, { isError: r.isError, data: lines });
      for (const part of r.raw?.result?.content ?? []) if (part.type === "text") (rawTexts[label] ??= []).push([name, part.text]);
      return r.data;
    };
    const taskId = (title) => alpha.json.tasks.find((t) => t.title === title)?.id;
    const epic = ids.epicTaskId, child = ids.childTaskId, done = ids.finishedTaskId;
    const dependent = taskId(ids.blockedTaskTitle);
    const betaCard = beta.json.tasks[0].id;
    await call("tasks_get epic", "tasks_get", { id: epic });
    await call("tasks_get held child", "tasks_get", { id: child });
    await call("tasks_get done card", "tasks_get", { id: done });
    await call("tasks_get blocked card", "tasks_get", { id: dependent });
    await call("tasks_get id prefix", "tasks_get", { id: epic.slice(0, 8) });
    await call("tasks_get taskId alias", "tasks_get", { taskId: epic });
    await call("tasks_get unknown", "tasks_get", { id: "00000000-0000-4000-8000-000000000000" });
    await call("tasks_get other project's card", "tasks_get", { id: betaCard });
    await call("tasks_get no id", "tasks_get", {});
    await call("tasks_get grep and slice", "tasks_get", { id: epic, bodyGrep: "x", bodySlice: [0, 1] });
    await call("tasks_get fields", "tasks_get", { id: epic, fields: ["id", "title", "children", "nope"] });
    await call("tasks_get bodyGrep", "tasks_get", { id: epic, bodyGrep: "SECOND" });
    await call("tasks_get bodySlice", "tasks_get", { id: epic, bodySlice: [5, 30] });
    await call("tasks_list default", "tasks_list", {});
    await call("tasks_list includeBody", "tasks_list", { includeBody: true });
    await call("tasks_list excludeDone false", "tasks_list", { excludeDone: false });
    await call("tasks_list columns", "tasks_list", { columns: ["todo", "in_progress"] });
    await call("tasks_list minPriority", "tasks_list", { minPriority: "p1" });
    await call("tasks_list idPrefix", "tasks_list", { idPrefix: epic.slice(0, 8) });
    await call("tasks_list titleContains", "tasks_list", { titleContains: "CHILD" });
    await call("tasks_list parentId", "tasks_list", { parentId: epic, excludeDone: false });
    await call("tasks_list parentId no match", "tasks_list", { parentId: "ffffffff" });
    await call("tasks_list ready", "tasks_list", { ready: true });
    await call("tasks_list limit", "tasks_list", { limit: 2 });
    await call("tasks_list limit offset", "tasks_list", { limit: 2, offset: 2 });
    await call("tasks_list offset past the end", "tasks_list", { offset: 100 });
    await call("tasks_list countsOnly", "tasks_list", { countsOnly: true, excludeDone: false });
    await call("tasks_list fields", "tasks_list", { fields: ["id", "columnKey"] });
    await call("tasks_list no match", "tasks_list", { titleContains: "no such card" });
  } finally {
    await d.stop();
  }
  // each daemon's own temp root names its projects' paths; fold it so the raw text compares the daemons, not their directories
  rawTexts[label] = (rawTexts[label] ?? []).map(([name, text]) => [name, text.split(d.root).join("<root>")]);
  return calls;
}

/** The project's repo is a real git repository with the epic card landed (a commit whose final paragraph is the `Loom-Worker-Branch` trailer). */
async function driveGitBacked(label, cmd) {
  const repo = gitRepo();
  const g = (...a) => execFileSync("git", ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", ...a], { cwd: repo, stdio: "ignore" });
  const key = crypto.createHash("sha256").update(ids.epicTaskId).digest("hex").slice(0, 12);
  fs.writeFileSync(path.join(repo, "landed.txt"), "landed\n");
  g("add", "landed.txt");
  g("commit", "-q", "-m", "feat(slice): epic card", "-m", `Loom-Worker-Branch: loom/${key}`);
  const d = new DaemonProcess();
  if (cmd) d.cmd = cmd;
  d.root = tempDir("lj-");
  fs.mkdirSync(path.join(d.root, "h"), { recursive: true });
  const dbPath = path.join(d.root, "h", "loom.db");
  fs.copyFileSync(path.join(fixtureDir, "loom.db"), dbPath);
  const Database = createRequire(path.join(JUDGE_ROOT, "..", "packages", "daemon", "package.json"))("better-sqlite3");
  const db = new Database(dbPath);
  db.prepare("UPDATE projects SET repo_path = ? WHERE id = ?").run(repo, ids.alphaProjectId);
  db.close();
  if (cmd) fs.writeFileSync(path.join(d.root, "h", "slice-mcp-tokens.json"), JSON.stringify({ [ids.alphaSessionId]: MCP_TOKEN }));
  if (cmd) d.extraEnv.LOOM_TEST = "1"; // the static MCP token file is read in test mode only (card 63f8207b)
  await d.start();
  try {
    let url = `${d.base}/mcp/${ids.alphaSessionId}`, token = MCP_TOKEN;
    if (!cmd) { const s = await startSession(d, new Api(d), ids.alphaAgentId); url = s.boot.mcpServers["loom-tasks"]; token = s.boot.mcpToken; }
    const mcp = new McpClient(url, token);
    await mcp.init();
    const got = await mcp.call("tasks_get", { id: ids.epicTaskId });
    const list = await mcp.call("tasks_list", {});
    const listed = !list.isError && typeof list.data === "string" ? list.data.split("\n").map((l) => JSON.parse(l)) : [];
    return { label, getIsError: got.isError, getMerged: got.data?.merged ?? null, getText: typeof got.data === "string" ? got.data : null, listIsError: list.isError, listMergedNonNull: listed.filter((r) => r.merged).length };
  } finally {
    await d.stop();
    fs.rmSync(repo, { recursive: true, force: true });
  }
}

fs.mkdirSync(outDir, { recursive: true });
let failed = false;
const results = {};
for (const [label, cmd] of [["reference", null], ["candidate", parseCommand(candidateCmd)]]) {
  try {
    results[label] = await drive(label, cmd);
  } catch (e) {
    console.error(`${label} run failed: ${e.stack ?? e}`);
    process.exit(2);
  }
}
// one normaliser per daemon run, so an id keeps its ordinal across calls and a cross-call identity difference shows up
const n = (calls) => { const nz = norm(); return calls.map((c) => ({ name: c.name, value: nz.normalize(c.value) })); };
const text = (calls) => calls.map((c) => `### ${c.name}\n${JSON.stringify(c.value, null, 2)}\n`).join("\n");
const refN = n(results.reference), candN = n(results.candidate);
const ref = text(refN), cand = text(candN);
fs.writeFileSync(path.join(outDir, "reference.txt"), ref);
fs.writeFileSync(path.join(outDir, "candidate.txt"), cand);
const perCall = refN.map((c, i) => ({ name: c.name, equal: candN[i]?.name === c.name && JSON.stringify(c.value) === JSON.stringify(candN[i]?.value) }));
const report = [`compared ${perCall.length} responses (reference TS daemon vs candidate, same fixture DB, judge normaliser)`, ...perCall.map((c) => `${c.equal ? "EQUAL " : "DIFFER"}  ${c.name}`)].join("\n");
fs.writeFileSync(path.join(outDir, "compare.txt"), report + "\n");
console.log(report);
for (const label of ["reference", "candidate"]) {
  const bad = (rawTexts[label] ?? []).map(([name, raw]) => [name, nonJsNumbers(raw)]).filter(([, nums]) => nums.length);
  console.log(`${label}: ${(rawTexts[label] ?? []).length} raw bodies scanned for non-JS number tokens, ${bad.length} with some${bad.length ? ": " + JSON.stringify(bad.slice(0, 3)) : ""}`);
  if (bad.length) failed = true;
}
if (ref !== cand) { failed = true; console.log("\n" + diffText(ref, cand)); }
// RAW text, key order and escapes included: only ids, timestamps, shas and ports are folded (judge/lib/raw-compare.mjs)
const raw = compareRaw(rawTexts.reference ?? [], rawTexts.candidate ?? []);
fs.writeFileSync(path.join(outDir, "raw-reference.txt"), rawText(raw.ref));
fs.writeFileSync(path.join(outDir, "raw-candidate.txt"), rawText(raw.cand));
console.log(`raw text compared for ${raw.total} responses (keys NOT sorted): ${raw.equal} equal, ${raw.differ.length} differ`);
if (!raw.ok) {
  failed = true;
  console.log(raw.differ.join("\n"));
  console.log(raw.diff);
}
fs.writeFileSync(path.join(outDir, "compare.txt"), `${report}\n${raw.report.join("\n")}\n`);

// the git-backed phase: the reference computes `merged`, so the candidate must refuse rather than answer null
const gitRef = await driveGitBacked("reference", null);
const gitCand = await driveGitBacked("candidate", parseCommand(candidateCmd));
const gitOk = gitRef.getMerged && gitRef.listMergedNonNull >= 1 && gitCand.getIsError === true && /merged ship state/.test(gitCand.getText ?? "") && gitCand.listIsError === true;
console.log(`git-backed project: reference merged = ${JSON.stringify(gitRef.getMerged)}, rows with merged in list = ${gitRef.listMergedNonNull}; candidate tasks_get isError = ${gitCand.getIsError}, tasks_list isError = ${gitCand.listIsError}, text = ${JSON.stringify(gitCand.getText)}`);
console.log(`GIT-BACKED ${gitOk ? "OK (the reference computes merged; the candidate refuses instead of answering null)" : "FAIL"}`);
fs.appendFileSync(path.join(outDir, "compare.txt"), `git-backed: ${gitOk ? "OK" : "FAIL"}; reference merged = ${JSON.stringify(gitRef.getMerged)}; candidate: ${JSON.stringify(gitCand.getText)}\n`);
if (!gitOk) failed = true;
process.exit(failed ? 1 : 0);
