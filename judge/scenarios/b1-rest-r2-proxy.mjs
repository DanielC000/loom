// B1 REST round 2, the trusted-proxy listener over real sockets (TS test remote-trusted-proxy-real, plus the dev-proxy control of dev-proxy-loopback-nonregression): the class of a request follows the listener it arrived on.
import fs from "node:fs";
import path from "node:path";
import { tempDir } from "../lib/daemon.mjs";
import { wsProtocols } from "../lib/client.mjs";
import { HostFeed } from "../lib/feed.mjs";
import { rawHttp } from "../lib/raw-http.mjs";
import { startRemote } from "../lib/remote.mjs";
import { reverseProxy } from "../lib/reverse-proxy.mjs";
import { own } from "../lib/runner.mjs";

const ENTRY = "http://box.tail1.ts.net:8443";
const ENTRY_HOST = "box.tail1.ts.net:8443";
const BAD_HOST = { error: "host header not allowed" };
const BAD_ORIGIN = { error: "cross-origin request refused" };
const FORBIDDEN = { error: "forbidden" };
const TOKEN_REQUIRED = { error: "unauthorized", code: "gateway-token-required", hint: "This remote request needs a gateway token: send it as `Authorization: Bearer <token>`." };
const BIG = { perIpPerMin: 100000, perTokenPerMin: 100000, authFailLockout: { maxAttempts: 5, windowMs: 600000, lockoutMs: 900000 } };
const SHELL = "<!doctype html><title>loom-shell-marker</title>";

let shellDir = null;
const shellFixture = () => {
  shellDir ??= tempDir("ljw-");
  fs.mkdirSync(path.join(shellDir, "web", "assets"), { recursive: true });
  fs.mkdirSync(path.join(shellDir, "web", ".well-known"), { recursive: true });
  fs.writeFileSync(path.join(shellDir, "web", "index.html"), SHELL);
  fs.writeFileSync(path.join(shellDir, "web", "assets", "app.js"), "console.log('shell-asset-marker');");
  fs.writeFileSync(path.join(shellDir, "secret.txt"), "OUTSIDE-THE-WEB-DIST-SECRET");
  fs.writeFileSync(path.join(shellDir, "web", ".hidden-secret"), "DOTFILE-IN-THE-WEB-DIST-SECRET");
  fs.writeFileSync(path.join(shellDir, "web", ".well-known", "x.txt"), "DOTDIR-IN-THE-WEB-DIST-SECRET");
  return path.join(shellDir, "web");
};
const withShellEnv = (sc) => Object.defineProperty(sc, "env", { get: () => ({ LOOM_WEB_DIST: shellFixture() }) });

const upgrade = async (feed) => {
  await feed.open(8000).then(() => {}, () => {});
  const first = feed.opened ? await feed.next((x) => x !== undefined, { timeoutMs: 1500, soft: true }) : undefined;
  const out = { opened: feed.opened, status: feed.refused?.status, json: feed.refused?.json, first };
  feed.close();
  return out;
};

export default [
  own("rest-proxy-listener-checks-host-origin-funnel-and-credential", "every request on the trusted-proxy listener is remote-class whatever its Host: the loopback secret is no credential and opens no write, a Host that is not the trusted entry (a loopback one, a trailing dot, userinfo, another or no port) is refused host-header-not-allowed, an Origin that is not the entry's own is refused cross-origin, an absent Origin passes with a token, a Funnel-fronted request is refused, and the same checks hold on a WebSocket upgrade", ["trusted-proxy listener", "gateway token auth", "WS /ws/fleet", "WS /ws/term/:sessionId"], async (c) => {
    const r = await startRemote(c, { origin: ENTRY, rateLimit: BIG });
    const loopPort = c.daemon.port;
    const scope = c.uniq("proxy-scope");
    c.onDone(async () => { await c.api.post("/api/orchestration/resume", { scope }); });
    const get = (headers, opts = {}) => r.req("/api/version", { headers, ...opts });
    const originOf = { origin: ENTRY };

    const secretOnly = await get({}, { token: c.daemon.token });
    c.eq("(P) the loopback secret is not a credential here: 401 with the token-required body", [secretOnly.status, secretOnly.json], [401, TOKEN_REQUIRED]);
    const pause = await r.req("/api/orchestration/pause", { method: "POST", token: c.daemon.token, body: { scope } });
    c.eq("(P) a write carrying the loopback secret is 403 forbidden, from the tier wall", [pause.status, pause.json], [403, FORBIDDEN]);
    c.eq("(P) and it did not happen", (await c.api.get("/api/orchestration/status")).json.pausedScopes.includes(scope), false);
    const tier0 = await r.req("/api/platform/config", {});
    c.eq("(P) a Tier-0 read with a valid token and a valid Host is 403 forbidden from the tier wall, not the Host check", [tier0.status, tier0.json], [403, FORBIDDEN]);
    const shutdown = await r.req("/internal/shutdown", { method: "POST", token: c.daemon.token });
    c.eq("(P) /internal/shutdown with the loopback secret does not shut the daemon down", [shutdown.status, shutdown.json, (await c.api.get("/api/version")).status], [403, FORBIDDEN, 200]);
    for (const url of ["/internal/hook", "/internal/update"]) c.eq(`(P) POST ${url} is 403 forbidden from the tier wall`, [(await r.req(url, { method: "POST", body: {} })).status], [403]);

    for (const [label, host] of [["a loopback Host with the proxy's own port", `127.0.0.1:${r.port}`], ["a client-chosen Host naming the daemon's own port", `127.0.0.1:${loopPort}`], ["a trailing-dot Host", "box.tail1.ts.net.:8443"], ["a userinfo Host", `evil@${ENTRY_HOST}`], ["a wrong-port Host", "box.tail1.ts.net:9443"], ["a port-less Host (the entry carries :8443)", "box.tail1.ts.net"]]) {
      const res = await get({ host });
      c.eq(`(P) ${label} is 403 host-header-not-allowed`, [res.status, res.json], [403, BAD_HOST]);
    }
    const claimed = await r.req("/api/platform/config", { token: null, headers: { host: `127.0.0.1:${loopPort}` } });
    c.eq("(P) a Tier-0 GET with the daemon's own loopback Host and no token is refused, not served (it would be a loopback 200)", claimed.status, 403);

    for (const [label, origin] of [["another origin", "https://evil.example.com"], ["the entry's host on the default port", "http://box.tail1.ts.net"], ["a loopback origin", "http://127.0.0.1:5317"], ["Origin: null", "null"], ["an empty Origin", ""]]) {
      const res = await get({ origin });
      c.eq(`(P) ${label} is 403 cross-origin-request-refused`, [res.status, res.json], [403, BAD_ORIGIN]);
    }
    c.eq("(P) the entry's own Origin with a token is served", (await get(originOf)).status, 200);
    c.eq("(P) an absent Origin with a token is served (a non-browser client)", (await get({})).status, 200);
    const funnel = await get({ "tailscale-funnel-request": "?1" });
    c.eq("(P) a Funnel-fronted request is refused even with a valid token", [funnel.status, funnel.json], [403, { error: "funnel requests refused" }]);

    const ws = (p, o) => upgrade(r.ws(p, { ...o, headers: { Origin: ENTRY, ...o?.headers } }));
    c.eq("(W) /ws/fleet with no token is refused 401 with the token-required body", (({ opened, status, json }) => [opened, status, json])(await ws("/ws/fleet", { token: null })), [false, 401, TOKEN_REQUIRED]);
    const fleet = await ws("/ws/fleet");
    c.eq("(W) /ws/fleet with the token opens and says hello", [fleet.opened, fleet.first], [true, { t: "hello", v: 1 }]);
    const badHostWs = await upgrade(new HostFeed(`ws://127.0.0.1:${r.port}/ws/fleet`, { host: `127.0.0.1:${loopPort}`, protocols: wsProtocols(r.secret), headers: { Origin: ENTRY } }));
    c.eq("(W) an upgrade with a loopback Host is 403, never loopback trust", [badHostWs.opened, badHostWs.status], [false, 403]);
    const badOriginWs = await ws("/ws/fleet", { headers: { Origin: "https://evil.example.com" } });
    c.eq("(W) a cross-site page's upgrade is 403", [badOriginWs.opened, badOriginWs.status, badOriginWs.json], [false, 403, BAD_ORIGIN]);
    const secretWs = await ws("/ws/term/s1", { token: c.daemon.token });
    c.eq("(W) /ws/term with the loopback secret is 401", [secretWs.opened, secretWs.status], [false, 401]);
  }),

  own("rest-loopback-port-treats-proxy-shaped-requests-as-forwarded", "a request on the daemon's own loopback port that carries X-Forwarded-For (or any other proxy-shaped header) is refused 403 proxy-shaped-header while no proxy mode is configured, and once a trusted-proxy listener exists it is the forwarded class there (401 token required on a Tier-1 read, 403 forbidden for the shell and Tier-0 routes), while a trusted entry Host on that port is refused host-header-not-allowed and a plain loopback request is unchanged", ["loopback origin guard", "trusted-proxy listener"], async (c) => {
    const lb = (headers, p = "/api/version") => rawHttp(c.daemon, p, { headers });
    c.eq("(0, control) a plain loopback request is 200", (await lb({})).status, 200);
    const fwd = await lb({ "x-forwarded-for": "198.51.100.7" });
    c.eq("(0) with no proxy mode, an X-Forwarded-For request is 403 with code proxy-shaped-header", [fwd.status, fwd.json?.code], [403, "proxy-shaped-header"]);
    const r = await startRemote(c, { origin: ENTRY, rateLimit: BIG });
    const loop = c.daemon.port;
    const lbTrusted = await rawHttp(c.daemon, "/api/version", { headers: { host: ENTRY_HOST, authorization: `Bearer ${r.secret}` } });
    c.eq("(M) Serve aimed at the daemon's own port: a trusted entry Host there is 403 host-header-not-allowed", [lbTrusted.status, lbTrusted.json], [403, BAD_HOST]);
    const xff = await rawHttp(c.daemon, "/api/version", { headers: { host: `127.0.0.1:${loop}`, "x-forwarded-for": "100.64.9.9" } });
    c.eq("(M) a proxy that rewrites Host to loopback but adds X-Forwarded-For is the forwarded class: 401 token required", [xff.status, xff.json], [401, TOKEN_REQUIRED]);
    for (const h of ["x-real-ip", "via"]) {
      const res = await rawHttp(c.daemon, "/api/version", { headers: { host: `127.0.0.1:${loop}`, [h]: "100.64.9.9" } });
      c.eq(`(M) a proxy that adds only ${h} is the forwarded class too`, [res.status, res.json?.code], [401, "gateway-token-required"]);
    }
    const tier0 = await rawHttp(c.daemon, "/api/platform/config", { headers: { host: `127.0.0.1:${loop}`, "tailscale-user-login": "a@b" } });
    c.check("(M) a Tier-0 GET carrying a Tailscale-* header on the daemon's own port is refused, not served", tier0.status === 401 || tier0.status === 403, String(tier0.status));
    const shell = await rawHttp(c.daemon, "/", { headers: { host: `127.0.0.1:${loop}`, "x-forwarded-for": "100.64.9.9" } });
    c.eq("(S) the shell exemption is the proxy listener's: GET / on the daemon's own port with a forwarded header is 403 forbidden, naming the header", [shell.status, shell.json?.error, shell.json?.code, shell.json?.header, typeof shell.json?.hint], [403, "forbidden", "proxy-shaped-header", "x-forwarded-for", "string"]);
    const plainShell = await rawHttp(c.daemon, "/", { headers: { host: `127.0.0.1:${loop}` } });
    c.check("(S, control) the loopback listener still serves the shell to a plain browser", plainShell.status === 200 && /<html/i.test(plainShell.text), `${plainShell.status}`);
    c.eq("(0, control) a plain loopback API request is still 200 after the proxy listener exists", (await lb({})).status, 200);
  }),

  own("rest-proxy-listener-fails-closed-behind-real-reverse-proxies", "behind a real reverse proxy that keeps the Host the listener serves normally (a token gets 200, none gets 401, a Tier-0 read 403, a WebSocket is token-gated), while one that rewrites the Host to loopback, or forwards a client-chosen loopback Host, is refused and never served as loopback", ["trusted-proxy listener", "WS /ws/fleet"], async (c) => {
    const r = await startRemote(c, { origin: ENTRY, rateLimit: BIG });
    const serveLike = await reverseProxy(r.port, (h) => ({ ...h, "x-forwarded-for": "100.64.7.7", "x-forwarded-proto": "https", "tailscale-user-login": "someone@example.com" }));
    const rewrites = await reverseProxy(r.port, (h) => ({ ...h, host: `127.0.0.1:${r.port}`, "x-forwarded-for": "100.64.7.7" }));
    const chosen = await reverseProxy(r.port, (h) => ({ ...h, host: `127.0.0.1:${c.daemon.port}` }));
    c.onDone(async () => { await serveLike.close(); await rewrites.close(); await chosen.close(); });
    const via = (proxy, p, { token = r.secret, host = ENTRY_HOST, method = "GET" } = {}) => rawHttp({ port: proxy.port }, p, { method, headers: { host, origin: ENTRY, ...(token ? { authorization: `Bearer ${token}` } : {}) } });

    const a = await via(serveLike, "/api/version");
    c.eq("(R) through a Host-preserving proxy a token holder is served 200", a.status, 200);
    const a0 = await via(serveLike, "/api/version", { token: null });
    c.eq("(R) and without a token it is 401 token-required: the daemon sees a loopback peer yet classes it remote", [a0.status, a0.json], [401, TOKEN_REQUIRED]);
    const a1 = await via(serveLike, "/api/platform/config");
    c.eq("(R) a Tier-0 read through it is 403 forbidden", [a1.status, a1.json], [403, FORBIDDEN]);
    const wsThrough = (proxy, o = {}) => upgrade(new HostFeed(`ws://127.0.0.1:${proxy.port}/ws/fleet`, { host: ENTRY_HOST, protocols: o.token === null ? undefined : wsProtocols(o.token ?? r.secret), headers: { Origin: ENTRY, ...o.headers } }));
    const awOk = await wsThrough(serveLike);
    c.eq("(R) a WebSocket upgrade through the proxy opens with the token", [awOk.opened, awOk.first], [true, { t: "hello", v: 1 }]);
    const awNo = await wsThrough(serveLike, { token: null });
    c.eq("(R) and is refused 401 without it", [awNo.opened, awNo.status], [false, 401]);

    const b = await via(rewrites, "/api/version");
    c.eq("(R) through a Host-rewriting proxy aimed at the proxy listener a token holder is 403 host-header-not-allowed: fails closed", [b.status, b.json], [403, BAD_HOST]);
    const b1 = await via(rewrites, "/api/platform/config", { token: null });
    c.eq("(R) a Tier-0 read through it with no token is 403, not served (a loopback peer would be served it)", b1.status, 403);
    const cc = await rawHttp({ port: chosen.port }, "/api/platform/config", { headers: { host: `127.0.0.1:${c.daemon.port}` } });
    c.eq("(R) a client-chosen loopback Host forwarded verbatim through a proxy is 403, not served", cc.status, 403);
    const c1 = await upgrade(new HostFeed(`ws://127.0.0.1:${chosen.port}/ws/fleet`, { host: `127.0.0.1:${c.daemon.port}` }));
    c.eq("(R) and /ws/fleet through it (ungated on loopback) is refused", c1.opened, false);
  }),

  withShellEnv(own("rest-proxy-listener-serves-the-shell-publicly-and-only-the-shell", "the trusted-proxy listener serves the web shell and its assets to a trusted Host with no token (and a client-router deep link, and HEAD /), never an API path, an MCP path or another method, still needs the trusted Host and Origin and refuses Funnel, serves nothing outside the web dist or a dotfile inside it, and is not rate limited for static bytes", ["trusted-proxy listener", "web shell"], async (c) => {
    c._cleanup.push(shellDir);
    shellDir = null;
    const r = await startRemote(c, { origin: ENTRY, rateLimit: BIG });
    const get = (p, headers = {}, method = "GET", body) => rawHttp({ port: r.port }, p, { method, headers: { host: ENTRY_HOST, ...headers }, body });
    const shell = await get("/");
    c.eq("(S) GET / with a trusted Host and no token is the shell", [shell.status, shell.text], [200, SHELL]);
    const asset = await get("/assets/app.js", { origin: ENTRY });
    c.eq("(S) a static asset is served the same way", [asset.status, asset.text], [200, "console.log('shell-asset-marker');"]);
    const deep = await get("/board");
    c.eq("(S) a client-router deep link falls back to the shell", [deep.status, deep.text], [200, SHELL]);
    c.eq("(S) HEAD / is 200", (await get("/", {}, "HEAD")).status, 200);
    const api = await get("/api/version");
    c.eq("(S, control) the exemption is the shell only: GET /api/version with no token is 401 token-required", [api.status, api.json], [401, TOKEN_REQUIRED]);
    const unknown = await get("/api/does-not-exist");
    c.eq("(S) an unknown /api path is never answered with the shell", [unknown.status, unknown.json, unknown.text.includes("loom-shell-marker")], [404, { error: "not found" }, false]);
    const mcp = await get("/mcp/some-session");
    c.check("(S) /mcp/* is not the shell either", !mcp.text.includes("loom-shell-marker") && mcp.status !== 200, `${mcp.status}`);
    const postShell = await get("/", { "content-type": "application/json" }, "POST", {});
    const postDeep = await get("/board", { "content-type": "application/json" }, "POST", {});
    c.eq("(S) only GET and HEAD: POST / and POST /board are 403 forbidden", [postShell.status, postShell.json, postDeep.status, postDeep.json], [403, FORBIDDEN, 403, FORBIDDEN]);
    const badHost = await rawHttp({ port: r.port }, "/", { headers: { host: "evil.example.com" } });
    c.eq("(S) the shell still needs a trusted Host", [badHost.status, badHost.json], [403, BAD_HOST]);
    const badOrigin = await get("/assets/app.js", { origin: "https://evil.example.com" });
    c.eq("(S) and a cross-site Origin is refused", [badOrigin.status, badOrigin.json], [403, BAD_ORIGIN]);
    c.eq("(S) and a Funnel-fronted shell request is refused", (await get("/", { "tailscale-funnel-request": "?1" })).status, 403);
    const served = [];
    for (const trav of ["/..%2fsecret.txt", "/%2e%2e/secret.txt", "/assets/..%2f..%2fsecret.txt", "/..%5csecret.txt"]) if ((await get(trav)).text.includes("OUTSIDE-THE-WEB-DIST-SECRET")) served.push(trav);
    c.eq("(S) no path traversal serves a file outside the web dist", served, []);
    const dot = [];
    for (const p of ["/.hidden-secret", "/.well-known/x.txt", "/%2ehidden-secret"]) { const t = (await get(p)).text; if (t.includes("DOTFILE-IN-THE-WEB-DIST-SECRET") || t.includes("DOTDIR-IN-THE-WEB-DIST-SECRET")) dot.push(p); }
    c.eq("(S) no dotfile or dot-directory inside the web dist is served", dot, []);
    const loopDot = await rawHttp(c.daemon, "/.hidden-secret", {});
    c.check("(S) nor on the loopback listener", !loopDot.text.includes("DOTFILE-IN-THE-WEB-DIST-SECRET"), loopDot.text.slice(0, 80));
    const burst = [];
    for (let i = 0; i < 14; i++) burst.push(...await Promise.all(Array.from({ length: 50 }, () => get("/assets/app.js"))));
    c.eq("(S) 700 shell requests in waves of 50 are all served (no shared cap on static bytes)", burst.filter((x) => x.status !== 200).length, 0);
    const afterBurst = await rawHttp({ port: r.port }, "/api/version", { headers: { host: ENTRY_HOST, authorization: `Bearer ${r.secret}` } });
    c.eq("(S) a valid-token API call right after the burst is still served", afterBurst.status, 200);
  })),

  own("rest-proxy-failed-token-flood-is-throttled-and-never-locks-out-a-valid-token", "behind the trusted-proxy listener a flood of wrong tokens answers 401 for exactly the shared failure budget and 429 after it (the failed-auth text, the token-required code and a Retry-After), a valid token is served throughout, and the failure path stays throttled", ["trusted-proxy listener", "gateway rate limit"], async (c) => {
    const r = await startRemote(c, { origin: ENTRY });
    const statuses = [];
    let last;
    for (let i = 0; i < 55; i++) { last = await r.req("/api/version", { token: `guess-${i}`, headers: { origin: ENTRY } }); statuses.push(last.status); }
    c.eq("the first 30 wrong tokens are 401 and every later one is 429 (verify first, throttle only the failure path)", [statuses.slice(0, 30).every((s) => s === 401), statuses.slice(30).every((s) => s === 429), statuses.length], [true, true, 55]);
    c.eq("the throttled refusal carries the failed-auth text and the token-required code", last.json, { error: "too many failed attempts — try again shortly", code: "gateway-token-required" });
    const retry = Number(last.headers["retry-after"]);
    c.check("and a Retry-After in whole seconds up to the 600 s failure window", Number.isInteger(retry) && retry >= 1 && retry <= 600 && String(last.headers["retry-after"]) === String(retry), String(last.headers["retry-after"]));
    c.eq("a valid token right after is served 200: never locked out", (await r.req("/api/version", { headers: { origin: ENTRY } })).status, 200);
    const many = await Promise.all(Array.from({ length: 10 }, () => r.req("/api/version", { headers: { origin: ENTRY } })));
    c.eq("ten valid requests in a row all succeed while the failure path is throttled", many.map((x) => x.status), Array(10).fill(200));
    c.eq("the failure path is still throttled (the control: the throttle was engaged, not absent)", (await r.req("/api/version", { token: "another-guess", headers: { origin: ENTRY } })).status, 429);
    c.eq("a request with no token at all is still the ordinary 401: only a presented, failed credential counts", (await r.req("/api/version", { token: null, headers: { origin: ENTRY } })).status, 401);
  }),

  own("rest-proxy-listener-opens-only-with-a-token-and-a-valid-config", "the trusted-proxy listener opens only when remote access is enabled with a proxy port and a trusted origin and a gateway token exists: with no token the daemon warns it is not opening it and stays loopback-only, and with no proxy port, remote access disabled or no usable origin nothing opens at all", ["trusted-proxy listener", "PATCH /api/platform/config"], async (c) => {
    const opened = () => /trusted-proxy listener: http:\/\/127\.0\.0\.1:\d+/.test(c.daemon.stdoutTail);
    const restart = async (remoteAccess) => {
      const set = await c.api.patch("/api/platform/config", { config: { remoteAccess } });
      c.daemon.stdoutTail = ""; c.daemon.stderrTail = "";
      await c.daemon.restart();
      return set;
    };
    const free = async () => (await import("../lib/daemon.mjs")).freePort();

    const made = await c.api.post("/api/gateway-tokens", { name: "judge" });
    c.status("a gateway token", made, 201);
    const noPort = await restart({ enabled: true, bindHost: "127.0.0.1", trustedProxyOrigins: [ENTRY] });
    c.eq("the config is accepted", noPort.status, 200);
    c.eq("(B) with a token but no proxy port nothing extra listens", opened(), false);

    c.status("the token is deleted", await c.api.del(`/api/gateway-tokens/${made.json.token.id}`), 200);
    await restart({ proxyPort: await free() });
    c.eq("(B) with a proxy port and an origin but no gateway token the proxy listener does not open", opened(), false);
    c.check("(B) and the daemon warns that no gateway token exists", /trusted-proxy mode is configured but .*no gateway token.* — NOT opening the proxy listener/.test(c.daemon.stderrTail + c.daemon.stdoutTail), c.daemon.stderrTail.slice(-300));
    c.eq("(B) the daemon carries on loopback-only", (await c.api.get("/api/version")).status, 200);
    c.status("a new gateway token", await c.api.post("/api/gateway-tokens", { name: "judge-2" }), 201);

    await restart({ enabled: false });
    c.eq("(B) enabled:false is the one master switch: no proxy listener even with a port, an origin and a token", opened(), false);
    const wild = await c.api.patch("/api/platform/config", { config: { remoteAccess: { enabled: true, trustedProxyOrigins: ["https://*.ts.net"] } } });
    c.eq("(B) a wildcard trusted origin is refused by the config validator", wild.status, 400);
    const good = await restart({ enabled: true, trustedProxyOrigins: [ENTRY] });
    c.eq("(control) the same config with a token, a port and an origin does open the listener", [good.status, opened()], [200, true]);
  }),
];
