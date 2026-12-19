// B1 REST round 3, what the daemon serves about itself: the built web shell (TS tests web-static-serve), the version (version) and the usage-hold flag on /api/usage/limits (usage-hold-armed).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { S } from "../lib/runner.mjs";
import { REPO_ROOT, tempDir } from "../lib/daemon.mjs";
import { rawHttp } from "../lib/raw-http.mjs";

const own = (id, title, covers, run, extra = {}) => S(id, title, covers, run, { own: true, ...extra });
const fetchPath = async (daemon, p) => { const r = await rawHttp(daemon, p); return { ...r, body: r.text }; };

const INDEX_HTML = '<!doctype html><html><head><title>Loom</title></head><body><div id="root"></div><script type="module" src="/assets/index-abc123.js"></script></body></html>';
const ASSET_JS = 'export const hello="loom";console.log(hello);';
const webDist = { dir: null };
const ensureDist = () => {
  if (!webDist.dir) {
    webDist.dir = tempDir("ljw-");
    fs.mkdirSync(path.join(webDist.dir, "assets"), { recursive: true });
    fs.writeFileSync(path.join(webDist.dir, "index.html"), INDEX_HTML);
    fs.writeFileSync(path.join(webDist.dir, "assets", "index-abc123.js"), ASSET_JS);
  }
  return webDist.dir;
};

const SENTINEL = "9.9.9-runtime-proof";
const WINDOW = 6 * 60 * 60_000;

export default [
  own("rest-web-shell-is-served-with-an-spa-fallback-and-api-misses-stay-json", "with a built web dist the daemon serves its index shell at the root, a built asset with the javascript content type and its exact bytes, the shell again for an unknown client route and a nested deep link, a JSON 404 (never the shell) for an unknown /api path, and a registered API route still answers beside it", ["GET /", "GET /assets/:file", "GET /api/projects"], async (c) => {
    const dir = ensureDist();
    c._cleanup.push(dir);
    const get = (p) => fetchPath(c.daemon, p);
    const root = await get("/");
    c.eq("GET / answers 200 with the fixture shell bytes", [root.status, root.body], [200, INDEX_HTML]);
    c.check("GET / is served as HTML", String(root.headers["content-type"] ?? "").includes("text/html"), JSON.stringify(root.headers["content-type"]));
    const asset = await get("/assets/index-abc123.js");
    c.eq("a built asset answers 200 with its exact bytes", [asset.status, asset.body], [200, ASSET_JS]);
    c.check("the asset is served with a javascript content type", String(asset.headers["content-type"] ?? "").includes("javascript"), JSON.stringify(asset.headers["content-type"]));
    const board = await get("/board");
    c.eq("an unknown client route answers 200 with the shell", [board.status, board.body], [200, INDEX_HTML]);
    const deep = await get("/projects/abc/sessions");
    c.eq("a nested deep link answers 200 with the shell", [deep.status, deep.body], [200, INDEX_HTML]);
    const miss = await get("/api/does-not-exist");
    c.eq("an unknown /api path answers 404", miss.status, 404);
    c.check("and that 404 is not the shell", miss.body !== INDEX_HTML, miss.body.slice(0, 120));
    c.check("and it is JSON", String(miss.headers["content-type"] ?? "").includes("application/json"), JSON.stringify(miss.headers["content-type"]));
    const projects = await c.api.get("/api/projects");
    c.eq("a registered API route still answers 200 with a list beside the static serve", [projects.status, Array.isArray(projects.json)], [200, true]);
  }, { env: { get LOOM_WEB_DIST() { return ensureDist(); } } }),

  own("rest-daemon-without-a-web-dist-still-serves-its-api", "pointed at a web dist directory that does not exist the daemon still boots and answers its API, and the root is a plain 404 that is not a shell", ["GET /", "GET /api/projects"], async (c) => {
    const projects = await c.api.get("/api/projects");
    c.eq("GET /api/projects answers 200 with a list", [projects.status, Array.isArray(projects.json)], [200, true]);
    const root = await fetchPath(c.daemon, "/");
    c.eq("GET / answers 404", root.status, 404);
    c.check("and its body is not the shell", !root.body.includes("<div id=\"root\">") && !root.body.includes("<!doctype html>"), root.body.slice(0, 120));
  }, { env: { get LOOM_WEB_DIST() { return path.join(os.tmpdir(), `ljn-no-such-web-dist-${process.pid}`); } } }),

  own("rest-version-follows-the-package-and-the-runtime-override", "GET /api/version answers 200 with a non-empty string version that equals the umbrella package.json version, and a daemon started with LOOM_VERSION set reports exactly that value", ["GET /api/version"], async (c) => {
    const v = await c.api.get("/api/version");
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")).version;
    c.eq("the response is 200 with a single string version key", [v.status, Object.keys(v.json ?? {}), typeof v.json?.version, (v.json?.version ?? "").length > 0], [200, ["version"], "string", true]);
    c.eq("and the version is the umbrella package.json version", v.json?.version, pkg);
  }),

  own("rest-version-reads-the-environment-override-at-runtime", "a daemon started with LOOM_VERSION set reports that value from GET /api/version, so the version is not a literal baked into the build", ["GET /api/version"], async (c) => {
    const v = await c.api.get("/api/version");
    c.eq("GET /api/version reports the override", [v.status, v.json], [200, { version: SENTINEL }]);
  }, { env: { LOOM_VERSION: SENTINEL } }),

  own("rest-usage-limits-reports-whether-the-usage-hold-latch-is-armed", "GET /api/usage/limits adds exactly one boolean key, usageHoldArmed, to the usage status: false with no latch file, true for a fresh hit or a known future reset, false for an old hit, a passed reset once the hit's own window is over or an empty object, true while a passed reset's hit window is still ahead, true for a corrupt or non-object latch file, with no timestamp or path in the body, and it follows the platform recencyWindowMs", ["GET /api/usage/limits", "PATCH /api/platform/config"], async (c) => {
    const latch = path.join(c.daemon.loomHome, "tmp", "claude-usage.json");
    const write = (text) => { fs.mkdirSync(path.dirname(latch), { recursive: true }); fs.writeFileSync(latch, text, "utf8"); };
    const iso = (ms) => new Date(Date.now() + ms).toISOString();
    const read = async () => (await c.api.get("/api/usage/limits")).json;
    const none = await read();
    c.eq("with no latch file usageHoldArmed is exactly false", none.usageHoldArmed, false);
    const baseKeys = Object.keys(none).filter((k) => k !== "usageHoldArmed").sort();
    c.eq("the hermetic status carries exactly its own three keys plus the one added key, usageHoldArmed", Object.keys(none).sort(), ["available", "fetchedAt", "reason", "usageHoldArmed"]);
    c.eq("and the base keys beside it are those three", baseKeys, ["available", "fetchedAt", "reason"]);
    const rows = [
      ["a fresh hit with no reset known", { lastRateLimitAt: iso(-60_000) }, true],
      ["a hit older than the recency window with no reset known", { lastRateLimitAt: iso(-WINDOW - 60_000) }, false],
      ["an old hit with a known reset still in the future", { lastRateLimitAt: iso(-WINDOW - 60_000), lastResetsAt: iso(3_600_000) }, true],
      ["a hit whose known reset has already passed and whose own recency window is over", { lastRateLimitAt: iso(-WINDOW - 120_000), lastResetsAt: iso(-1_000) }, false],
      ["a fresh hit whose known reset has passed but whose own recency window is still ahead", { lastRateLimitAt: iso(-60_000), lastResetsAt: iso(-1_000) }, true],
      ["an empty object", {}, false],
    ];
    const seen = [];
    for (const [label, state, expected] of rows) { write(JSON.stringify(state)); seen.push([label, (await read()).usageHoldArmed, expected]); }
    c.eq("every well-formed latch state reads as the recency and reset rules say", seen.map(([l, got]) => [l, got]), seen.map(([l, , exp]) => [l, exp]));
    const corrupt = [];
    for (const [label, text] of [["garbage text", "{not json"], ["an empty file", ""], ["JSON null", "null"], ["a JSON number", "42"]]) { write(text); corrupt.push([label, (await read()).usageHoldArmed]); }
    c.eq("a corrupt or non-object latch file reads as armed, so the clear button stays reachable", corrupt, [["garbage text", true], ["an empty file", true], ["JSON null", true], ["a JSON number", true]]);
    write("[1,2]");
    c.eq("a JSON array latch is an object without a hit, so it reads as not armed", (await read()).usageHoldArmed, false);
    write("{not json");
    const mgr = await c.manager();
    const dev = await c.agent(mgr.p.id, c.uniq("dev"));
    const task = (await c.api.post(`/api/projects/${mgr.p.id}/tasks`, { title: "feat(judge): corrupt latch spawn", columnKey: "backlog" })).json;
    const spawned = await mgr.orch.call("worker_spawn", { agentId: dev.id, taskId: task.id, kickoffPrompt: "GO" });
    c.eq("a corrupt latch reads as armed on the status but does not refuse worker_spawn", [(await read()).usageHoldArmed, JSON.stringify(spawned.data).includes("usage limit active"), spawned.isError], [true, false, false]);
    write(JSON.stringify({ lastRateLimitAt: iso(-60_000) }));
    c.eq("(clear) an armed latch reads armed before the manual clear", (await read()).usageHoldArmed, true);
    c.status("(clear) the manual hold clear", await c.api.post("/api/usage/clear-hold", {}), 200);
    c.eq("(clear) and reads not armed straight after", (await read()).usageHoldArmed, false);
    write(JSON.stringify({ lastRateLimitAt: iso(-60_000) }));
    const armed = await read();
    const text = JSON.stringify(armed);
    c.check("an armed response carries no timestamp, latch key or path", !/lastRateLimitAt|lastResetsAt|claude-usage/.test(text) && !text.includes(c.daemon.loomHome), text);
    write(JSON.stringify({ lastRateLimitAt: iso(-10 * 60_000) }));
    c.eq("with the default window a ten minute old hit is armed", (await read()).usageHoldArmed, true);
    c.status("a platform config write shrinks the recency window to a minute", await c.api.patch("/api/platform/config", { rateLimit: { recencyWindowMs: 60_000 } }), 200);
    c.eq("the same ten minute old hit is no longer armed", (await read()).usageHoldArmed, false);
  }),

  own("rest-usage-limits-serves-an-unpolled-status-when-the-usage-poller-is-suppressed", "a daemon started with LOOM_SUPPRESS_USAGE_POLLER=1 answers GET /api/usage/limits 200 with available false, the never-polled reason and no fetch time, so it never reads or serves the host's plan usage", ["GET /api/usage/limits"], async (c) => {
    const r = await c.api.get("/api/usage/limits");
    c.eq("the suppressed daemon answers 200 with exactly the never-polled status", [r.status, r.json?.available, r.json?.reason, r.json?.fetchedAt], [200, false, "not polled yet", null]);
  }, { env: { LOOM_SUPPRESS_USAGE_POLLER: "1" } }),
];
