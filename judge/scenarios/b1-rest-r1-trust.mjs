// B1 REST round 1: the loopback listener's own request guards (TS tests csrf-rebind, ws-rejected-upgrade-close). Raw HTTP with chosen Host / Origin / Sec-Fetch-Site headers.
import { wsProtocols } from "../lib/client.mjs";
import { HostFeed } from "../lib/feed.mjs";
import { rawHttp } from "../lib/raw-http.mjs";
import { startRemote } from "../lib/remote.mjs";
import { own } from "../lib/runner.mjs";

const REFUSED = { error: "cross-origin request refused" };
const BAD_HOST = { error: "host header not allowed" };
const NEEDS_SECRET = { error: "unauthorized — see `loom open` for how to obtain the local access credential" };

export default [
  own("rest-loopback-listener-refuses-cross-origin-and-rebound-requests", "a present non-loopback or null Origin, a non-loopback Host and an absent-Origin Sec-Fetch-Site: cross-site /api request (any method, also through a percent-encoded path) are refused 403 before the handler runs, while loopback origins (also the dev proxy's), an absent Origin, other Sec-Fetch-Site values and a key-bearing client pass", ["GET /api/version", "POST /api/orchestration/pause", "loopback origin guard"], async (c) => {
    const port = c.daemon.port;
    const get = (headers, path = "/api/version") => rawHttp(c.daemon, path, { headers });
    const scope = c.uniq("csrf-scope");
    c.onDone(async () => { await c.api.post("/api/orchestration/resume", { scope }); });
    const authed = { authorization: `Bearer ${c.daemon.token}` };
    const pause = (headers) => rawHttp(c.daemon, "/api/orchestration/pause", { method: "POST", headers: { ...authed, ...headers }, body: { scope } });
    const paused = async () => (await c.api.get("/api/orchestration/status")).json.pausedScopes.includes(scope);
    const ver = (r) => [r.status, r.json?.error];

    c.eq("an absent Origin is allowed (the control for every refusal below)", (await get({})).status, 200);
    c.eq("(1) a cross-origin Origin is refused with the exact body", [await get({ origin: "https://evil.example.com" })].map((r) => [r.status, r.json]), [[403, REFUSED]]);
    c.eq("(2a) Origin http://127.0.0.1:PORT is allowed", (await get({ origin: `http://127.0.0.1:${port}` })).status, 200);
    c.eq("(2b) Origin http://localhost:PORT with Host localhost:PORT is allowed", (await get({ origin: `http://localhost:${port}`, host: `localhost:${port}` })).status, 200);
    c.eq("(2c) the dev proxy's loopback Origin on another port is allowed", (await get({ origin: "http://localhost:5317" })).status, 200);
    c.eq("(4a) a non-loopback Host is refused with the exact body", [await get({ host: "attacker.example.com" })].map((r) => [r.status, r.json]), [[403, BAD_HOST]]);
    c.eq("(4b) a non-loopback Host carrying the bound port is refused too", (await get({ host: `attacker.example.com:${port}` })).status, 403);
    c.eq("(5) a Run-API-key style client (no Origin, loopback Host) is allowed", (await get({ authorization: "Bearer lk_judge_key" })).status, 200);
    c.eq("(j) the literal Origin: null is refused", [await get({ origin: "null" })].map((r) => [r.status, r.json]), [[403, REFUSED]]);

    const cross = await pause({ origin: "https://evil.example.com" });
    c.eq("(6a) a cross-origin POST that carries the real secret is still refused", [cross.status, cross.json], [403, REFUSED]);
    c.eq("(6a) the side effect did not happen: the scope is not paused", await paused(), false);
    const crossSite = await pause({ "sec-fetch-site": "cross-site" });
    c.eq("(h) a cross-site POST with no Origin is refused", [crossSite.status, crossSite.json], [403, REFUSED]);
    c.eq("(h) the side effect did not happen", await paused(), false);
    const nullCross = await pause({ origin: "null", "sec-fetch-site": "cross-site" });
    c.eq("(i) Origin: null plus cross-site is refused", nullCross.status, 403);
    c.eq("(i) the side effect did not happen", await paused(), false);
    const ok = await pause({ origin: `http://localhost:${port}`, host: `localhost:${port}` });
    c.eq("(6b) the same POST from a loopback origin runs", ok.status, 200);
    c.eq("(6b) and its side effect happened (so the checks above could have failed)", await paused(), true);

    c.eq("(a) no Origin and Sec-Fetch-Site: cross-site on /api is refused", [await get({ "sec-fetch-site": "cross-site" })].map((r) => [r.status, r.json]), [[403, REFUSED]]);
    for (const v of ["same-site", "same-origin", "none", "Cross-Site", "bogus"]) c.eq(`(b-e) Sec-Fetch-Site: ${v} is allowed`, (await get({ "sec-fetch-site": v })).status, 200);
    c.eq("(f2) a percent-encoded /api prefix is refused too", ver(await get({ "sec-fetch-site": "cross-site" }, "/%61pi/version")), [403, REFUSED.error]);
    c.eq("(f3) a percent-encoded route tail is refused too", ver(await get({ "sec-fetch-site": "cross-site" }, "/api/%76ersion")), [403, REFUSED.error]);
    c.eq("a percent-encoded path without the header still reaches the route", (await get({}, "/api/%76ersion")).status, 200);
    c.check("(f, the part this daemon can show) a cross-site request with no Origin outside /api is not the CSRF 403 (the judge's daemon serves no web bundle, so it is a 404 and not the 200 the TS expects)", (await get({ "sec-fetch-site": "cross-site" }, "/judge-spa-route")).status !== 403);
  }),

  own("ws-rejected-upgrades-answer-their-http-status-and-do-not-strand-the-daemon", "a /ws/term upgrade without the loopback secret is refused 401 and a /ws/fleet upgrade with a cross-origin Origin 403, each with its JSON body, an authorised upgrade opens, and the daemon still shuts down cleanly afterwards", ["WS /ws/term/:sessionId", "WS /ws/fleet"], async (c) => {
    const host = `127.0.0.1:${c.daemon.port}`;
    const refused = async (path, opts) => {
      const f = new HostFeed(`${c.daemon.wsBase}${path}`, { host, ...opts, headers: { "x-forwarded-proto": null, ...opts?.headers } });
      let opened = false;
      await f.open(8000).then(() => { opened = true; }, () => {});
      f.close();
      return { opened, refused: f.refused };
    };
    const noSecret = await refused("/ws/term/judge-session");
    c.eq("a /ws/term upgrade without the secret is not opened", noSecret.opened, false);
    c.eq("and is answered 401 with the unchanged body", [noSecret.refused?.status, noSecret.refused?.json], [401, NEEDS_SECRET]);
    const wrongSecret = await refused("/ws/term/judge-session", { protocols: wsProtocols("not-the-secret") });
    c.eq("a wrong secret is refused the same way", [wrongSecret.opened, wrongSecret.refused?.status, wrongSecret.refused?.json], [false, 401, NEEDS_SECRET]);
    const badOrigin = await refused("/ws/fleet", { headers: { Origin: "https://evil.example" } });
    c.eq("a /ws/fleet upgrade from a cross-origin page is refused 403 with the unchanged body", [badOrigin.opened, badOrigin.refused?.status, badOrigin.refused?.json], [false, 403, REFUSED]);
    const control = new HostFeed(`${c.daemon.wsBase}/ws/term/judge-session`, { host, protocols: wsProtocols(c.daemon.token), headers: { "x-forwarded-proto": null } });
    await control.open(8000);
    c.check("an authorised /ws/term upgrade opens (the control)", control.opened === true && control.negotiated !== undefined, "not opened");
    control.close();

    const t0 = Date.now();
    await c.daemon.stop({ keep: true });
    c.eq("after the rejected upgrades the daemon exits cleanly on /internal/shutdown (no stranded socket holding it)", c.daemon.exited?.code, 0);
    c.check("and within the stop's own 15 s budget", Date.now() - t0 < 14000, `${Date.now() - t0} ms`);
  }),

  own("rest-internal-update-is-refused-through-the-trusted-proxy-listener", "POST /internal/update reaching the daemon through the trusted-proxy listener, with a gateway token or with the loopback secret, is refused 403 and starts nothing, while the same POST from the loopback surface with the secret is still the from-source 409", ["POST /internal/update"], async (c) => {
    const r = await startRemote(c);
    const viaToken = await r.req("/internal/update", { method: "POST" });
    c.eq("a gateway token's POST is 403", viaToken.status, 403);
    const viaSecret = await r.req("/internal/update", { method: "POST", token: c.daemon.token });
    c.eq("the loopback secret presented through the proxy is 403 too", viaSecret.status, 403);
    const local = await rawHttp(c.daemon, "/internal/update", { method: "POST", headers: { authorization: `Bearer ${c.daemon.token}` } });
    c.eq("the loopback surface with the secret is the from-source 409, so the 403s above are the proxy's own", local.status, 409);
  }),
];
