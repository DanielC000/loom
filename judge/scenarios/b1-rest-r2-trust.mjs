// B1 REST round 2, trust boundary: the remote listener's per-route tier wall (TS tests trust-tier, ssh-exec-loopback-tier, remote-401-body, remote-bind's black-box half). Everything here goes through a trusted-proxy listener, the only remote class a judge-owned daemon can serve.
import { wsProtocols } from "../lib/client.mjs";
import { BOGUS_ID, concretePath, inventory } from "../lib/inventory.mjs";
import { TIER_1, sweepRoutesChecked } from "../lib/sweeps.mjs";
import { own } from "../lib/runner.mjs";
import { HostFeed } from "../lib/feed.mjs";
import { REMOTE_HOST, startRemote } from "../lib/remote.mjs";

const FORBIDDEN = { error: "forbidden" };
const TOKEN_REQUIRED = { error: "unauthorized", code: "gateway-token-required", hint: "This remote request needs a gateway token: send it as `Authorization: Bearer <token>`." };
const BIG = { perIpPerMin: 100000, perTokenPerMin: 100000, authFailLockout: { maxAttempts: 5, windowMs: 600000, lockoutMs: 900000 } };

const INGRESS = "POST /hooks/:endpointPath";
const bodyFor = (method) => (method === "POST" || method === "PUT" || method === "PATCH" ? {} : undefined);

export default [
  own("rest-remote-tier-wall-classifies-every-route", "through the trusted-proxy listener every route of the reference's route table is Tier 0 (403 forbidden even with a valid token, and with none) unless it is on the Tier-1 allowlist (401 without a token, past the wall with one), the webhook ingress is not reachable there, and an unmatched write or a spoofed X-Forwarded-For does not get past it", ["trusted-proxy listener", "gateway token auth", "remote tier wall", "POST /mcp/:sessionId", "POST /internal/shutdown"], async (c) => {
    const r = await startRemote(c, { rateLimit: BIG });
    const routes = sweepRoutesChecked(c, "rest-remote-tier-wall-classifies-every-route").map(([m, p]) => [m === "ALL" ? "POST" : m, p]);
    const table = new Set(inventory("routes.tsv").map(([m, p]) => `${m} ${p}`));
    c.check("every allowlisted Tier-1 route is in the reference's route table (so a typo in the allowlist cannot make the sweep vacuous)", [...TIER_1].every((k) => table.has(k)), [...TIER_1].filter((k) => !table.has(k)).join(","));
    c.check("the sweep covers a real route population", routes.length > 200, String(routes.length));

    const tier0 = [];
    const tier1 = [];
    for (const [method, pattern] of routes) {
      const key = `${method} ${pattern}`;
      if (key === INGRESS) continue;
      (TIER_1.has(key) ? tier1 : tier0).push([method, pattern]);
    }
    c.check("both tiers are populated", tier0.length > 100 && tier1.length > 50, `${tier0.length}/${tier1.length}`);
    const call = (method, pattern, token) => r.req(concretePath(pattern), { method, token, body: bodyFor(method) });

    const open0 = [];
    const noTokenOpen0 = [];
    for (const [method, pattern] of tier0) {
      const withToken = await call(method, pattern);
      if (withToken.status !== 403 || withToken.text !== JSON.stringify(FORBIDDEN)) open0.push(`${method} ${pattern} -> ${withToken.status}`);
      const none = await call(method, pattern, null);
      if (none.status !== 403 || none.text !== JSON.stringify(FORBIDDEN)) noTokenOpen0.push(`${method} ${pattern} -> ${none.status}`);
    }
    c.eq(`every one of the ${tier0.length} Tier-0 routes answers a token holder 403 {"error":"forbidden"}`, open0, []);
    c.eq("and answers a caller with no token the same 403, never a 401 that would invite a credential", noTokenOpen0, []);

    const refused1 = [];
    const walled1 = [];
    for (const [method, pattern] of tier1) {
      const none = await call(method, pattern, null);
      if (none.status !== 401 || JSON.stringify(none.json) !== JSON.stringify(TOKEN_REQUIRED)) walled1.push(`${method} ${pattern} -> ${none.status}`);
      const withToken = await call(method, pattern);
      if (withToken.status === 401 || (withToken.status === 403 && withToken.text === JSON.stringify(FORBIDDEN))) refused1.push(`${method} ${pattern} -> ${withToken.status}`);
    }
    c.eq(`every one of the ${tier1.length} Tier-1 routes answers a caller with no token 401 with the token-required body`, walled1, []);
    c.eq("and lets a token holder past the wall (whatever the handler then says for a bogus id)", refused1, []);

    const ingress = await r.req("/hooks/some-endpoint", { method: "POST", token: null, body: {} });
    c.eq("the webhook ingress is not reachable through the proxy listener, with or without a token", [ingress.status, ingress.json, (await r.req("/hooks/some-endpoint", { method: "POST", body: {} })).status], [403, FORBIDDEN, 403]);

    const wrote = await r.req("/this/write/matches/nothing", { method: "POST", body: {} });
    c.eq("a write to a path no route matches is 403 forbidden for a token holder (an unmatched path is Tier 0, never a 404 that the wall let through)", [wrote.status, wrote.json], [403, FORBIDDEN]);
    const wroteNone = await r.req("/this/write/matches/nothing", { method: "POST", token: null, body: {} });
    c.eq("and for a caller with no token", [wroteNone.status, wroteNone.json], [403, FORBIDDEN]);
    const unmatchedApi = await r.req("/api/this/matches/nothing", {});
    c.eq("an unmatched /api read is the JSON 404, not the single-page shell", [unmatchedApi.status, unmatchedApi.json], [404, { error: "not found" }]);

    const spoof = await r.req("/api/orchestration/kill", { method: "POST", headers: { "x-forwarded-for": "127.0.0.1" }, body: {} });
    c.eq("a spoofed X-Forwarded-For: 127.0.0.1 does not make a remote writer loopback", [spoof.status, spoof.json], [403, FORBIDDEN]);
    const spoofSecret = await r.req("/internal/shutdown", { method: "POST", token: c.daemon.token, headers: { "x-forwarded-for": "127.0.0.1" } });
    c.eq("nor does presenting the loopback secret on a spoofed one", [spoofSecret.status, spoofSecret.json], [403, FORBIDDEN]);
    c.eq("the daemon is still serving after those refused shutdown attempts", (await c.api.get("/api/version")).status, 200);

    c.eq("the MCP mounts (the core one serves ssh_exec) are refused to a token holder under every method", await Promise.all(["GET", "POST", "PUT", "DELETE"].map(async (m) => (await r.req(`/mcp/${BOGUS_ID}`, { method: m, body: bodyFor(m) })).status)), [403, 403, 403, 403]);
    c.eq("and with no token and with a bogus one", [(await r.req(`/mcp/${BOGUS_ID}`, { method: "POST", token: null, body: {} })).status, (await r.req(`/mcp/${BOGUS_ID}`, { method: "POST", token: "lgw_nope.nope", body: {} })).status], [403, 403]);
    const loopMcp = await fetch(`${c.daemon.base}/mcp/${BOGUS_ID}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    c.eq("a loopback caller to the same mount is not the tier wall's 403 (it reaches the per-session bearer check: 401)", loopMcp.status, 401);
  }),

  own("rest-remote-ws-upgrade-takes-its-token-by-subprotocol-or-query-and-never-echoes-it", "a remote WebSocket upgrade authenticates by the two-entry subprotocol offer in either order or by a ?token= query, a bearer entry without the generic marker or a wrong token or none is refused 401 with the token-required body, an accepted upgrade negotiates only the generic marker and never the token, and the 401 body is the same for a wrong token as for none and echoes nothing", ["WS /ws/fleet", "WS /ws/companion/:sessionId", "WS /ws/term/:sessionId", "gateway token auth"], async (c) => {
    const r = await startRemote(c, { rateLimit: BIG });
    const companion = (await c.api.post("/api/companion/provision", { name: c.uniq("comp") })).json.sessionId;
    const attempt = async (path, { protocols, query = "" } = {}) => {
      const f = new HostFeed(`ws://127.0.0.1:${r.port}${path}${query}`, { host: REMOTE_HOST, protocols });
      await f.open(8000).then(() => {}, () => {});
      const out = { opened: f.opened, negotiated: f.negotiated, status: f.refused?.status, json: f.refused?.json };
      f.close();
      return out;
    };
    const refused = (o) => [o.opened, o.status, o.json];
    const NO = [false, 401, TOKEN_REQUIRED];
    for (const path of ["/ws/fleet", `/ws/companion/${companion}`, "/ws/term/some-session"]) {
      c.eq(`${path}: no token is refused 401 with the token-required body`, refused(await attempt(path)), NO);
      c.eq(`${path}: a wrong token in a conforming offer is refused the same way`, refused(await attempt(path, { protocols: wsProtocols("lgw_wrong.wrong") })), NO);
      c.eq(`${path}: a valid token in a bearer entry WITHOUT the generic marker is refused outright`, refused(await attempt(path, { protocols: [`loom.bearer.${r.secret}`] })), NO);
      c.eq(`${path}: a wrong ?token= query is refused`, refused(await attempt(path, { query: "?token=lgw_wrong.wrong" })), NO);
    }
    const inOrder = await attempt("/ws/fleet", { protocols: wsProtocols(r.secret) });
    c.eq("/ws/fleet: [generic, bearer] opens and negotiates only the generic marker", [inOrder.opened, inOrder.negotiated], [true, "loom.v1"]);
    const reversed = await attempt("/ws/fleet", { protocols: [`loom.bearer.${r.secret}`, "loom.v1"] });
    c.eq("/ws/fleet: the offer in the other order opens too and still negotiates the generic marker, never the token", [reversed.opened, reversed.negotiated, String(reversed.negotiated).includes(r.secret)], [true, "loom.v1", false]);
    const comp = await attempt(`/ws/companion/${companion}`, { protocols: wsProtocols(r.secret) });
    c.eq("/ws/companion: a valid [generic, bearer] offer opens", [comp.opened, comp.negotiated], [true, "loom.v1"]);
    const viaQuery = await attempt(`/ws/companion/${companion}`, { query: `?token=${r.secret}` });
    c.eq("/ws/companion: a valid ?token= query fallback opens", viaQuery.opened, true);

    const none = await r.req("/api/version", { token: null });
    const wrong = await r.req("/api/version", { token: "presented-wrong-token-xyz" });
    c.eq("a wrong token's 401 is byte-identical to the absent token's (no oracle) and echoes nothing", [wrong.status, wrong.text === none.text, wrong.text.includes("presented-wrong-token-xyz")], [401, true, false]);
    c.eq("the 401 hint names no path, secret file or `loom open` pointer", [/gateway-loopback|loom open|[\\/]|secret/i.test(none.json.hint), Object.keys(none.json).sort()], [false, ["code", "error", "hint"]]);
    const loop = await fetch(`${c.daemon.base}/api/projects`);
    c.eq("a loopback caller never sees the gateway-token 401", loop.status, 200);
  }),

  own("rest-platform-config-validates-the-remote-access-block-and-no-project-config-can-set-it", "the platform config accepts a loopback IP, a tailnet host name and an IPv6 literal as the remote bind host and refuses a space, a URL, a leading hyphen and an empty one, accepts a well-formed rate-limit block and refuses its out-of-range and old-shaped forms, each refusal leaving the stored block unchanged, while a project's config refuses remoteAccess, allowedHosts and port outright", ["PATCH /api/platform/config", "PATCH /api/projects/:id/config"], async (c) => {
    const stored = async () => (await c.api.get("/api/platform/config")).json.override.remoteAccess;
    const patch = (remoteAccess) => c.api.patch("/api/platform/config", { config: { remoteAccess } });
    const invalid = async (label, remoteAccess, text) => {
      const before = JSON.stringify(await stored());
      const r = await patch(remoteAccess);
      c.eq(`${label}: refused 400 naming the field`, [r.status, typeof r.json?.error === "string" && r.json.error.startsWith("invalid platform config: remoteAccess.") && (text === undefined || r.json.error.includes(text))], [400, true]);
      c.eq(`${label}: the stored block is unchanged`, JSON.stringify(await stored()), before);
    };
    for (const host of ["127.0.0.1", "myhost.tailnet-abc.ts.net", "::1"]) c.eq(`bindHost ${host} is accepted and stored`, [(await patch({ bindHost: host })).status, (await stored()).bindHost], [200, host]);
    await invalid("a bindHost with a space", { bindHost: "not a host" }, "bindHost");
    await invalid("a URL-shaped bindHost", { bindHost: "http://example.com" }, "bindHost");
    await invalid("a bindHost with a leading hyphen", { bindHost: "-bad.example.com" }, "bindHost");
    await invalid("an empty bindHost", { bindHost: "" }, "bindHost");
    const good = { perIpPerMin: 60, perTokenPerMin: 60, authFailLockout: { maxAttempts: 5, windowMs: 600000, lockoutMs: 900000 } };
    const ok = await patch({ rateLimit: good });
    c.eq("a well-formed rateLimit block is accepted and stored", [ok.status, (await stored()).rateLimit], [200, good]);
    await invalid("perIpPerMin 0 (below the floor of 1)", { rateLimit: { ...good, perIpPerMin: 0 } }, "perIpPerMin");
    await invalid("perIpPerMin 100001 (above the ceiling of 100000)", { rateLimit: { ...good, perIpPerMin: 100001 } }, "perIpPerMin");
    await invalid("lockoutMs 86400001 (above the 24 h ceiling)", { rateLimit: { ...good, authFailLockout: { ...good.authFailLockout, lockoutMs: 86400001 } } }, "lockoutMs");
    await invalid("windowMs 999 (below the one-second floor)", { rateLimit: { ...good, authFailLockout: { ...good.authFailLockout, windowMs: 999 } } }, "windowMs");
    await invalid("the old {max, windowMs} rateLimit shape", { rateLimit: { max: 10, windowMs: 60000 } });
    const hosts = await patch({ enabled: false, bindHost: "0.0.0.0", allowedHosts: ["192.168.1.50", "loom.lan"], port: 4999 });
    c.eq("allowedHosts and port are accepted from the human platform surface", [hosts.status, (await stored()).allowedHosts, (await stored()).port], [200, ["192.168.1.50", "loom.lan"], 4999]);

    const p = await c.project();
    const projectPatch = (config) => c.api.patch(`/api/projects/${p.id}/config`, { config });
    const before = (await c.api.get(`/api/projects/${p.id}`)).json.config;
    for (const [label, config] of [["remoteAccess", { remoteAccess: { enabled: true, bindHost: "example.com" } }], ["remoteAccess.allowedHosts", { remoteAccess: { allowedHosts: ["example.com"] } }], ["remoteAccess.port", { remoteAccess: { port: 4444 } }], ["allowedHosts", { allowedHosts: ["example.com"] }], ["port", { port: 4444 }]]) {
      const r = await projectPatch(config);
      c.eq(`a project config naming ${label} is refused 400 as an unknown key`, [r.status, typeof r.json?.error === "string" && r.json.error.startsWith("invalid config: ") && r.json.error.includes("Unrecognized key")], [400, true]);
    }
    c.eq("none of them reached the project's stored config", (await c.api.get(`/api/projects/${p.id}`)).json.config, before);
    c.eq("(control) the same route accepts a real project key", (await projectPatch({ orchestration: { commitLogBody: "off" } })).status, 200);
  }),

  own("rest-merge-gate-state-is-per-repo-and-a-cadence-change-clears-every-repo", "on a project with a second registered repo the merge-gate status names the repo it was asked about and defaults to the primary, gate-next owes only the repo it names, and a human cadence change (not a no-op) clears the owed flag on every repo of the project with a cleared ring row on each", ["GET /api/projects/:id/merge-gate/status", "POST /api/projects/:id/merge-gate/gate-next", "PATCH /api/projects/:id/config"], async (c) => {
    const p = await c.project(c.uniq("mg"), { repos: [{ key: "repoB", path: c.makeRepo() }] });
    const status = async (repoKey) => (await c.api.get(`/api/projects/${p.id}/merge-gate/status${repoKey ? `?repoKey=${repoKey}` : ""}`)).json;
    const cfg = (config) => c.api.patch(`/api/projects/${p.id}/config`, config);
    const last = (s) => s.recent.at(-1) ?? null;
    c.eq("the status for repoB names it and the default names the primary", [(await status("repoB")).repoKey, (await status()).repoKey], ["repoB", "primary"]);
    c.status("an unknown repo is a 404", await c.api.get(`/api/projects/${p.id}/merge-gate/status?repoKey=nope`), 404);
    c.status("gate-next for an unknown repo is a 404", await c.api.post(`/api/projects/${p.id}/merge-gate/gate-next?repoKey=nope`, {}), 404);
    c.status("the gate is turned off with an interval, so a landing is not always gated", await cfg({ config: { orchestration: { mergeGate: "off", mergeGateInterval: 3 } } }), 200);

    const gnB = await c.api.post(`/api/projects/${p.id}/merge-gate/gate-next?repoKey=repoB`, {});
    c.eq("gate-next naming repoB answers for repoB and owes it", [gnB.status, gnB.json.repoKey, gnB.json.gateOwed], [200, "repoB", true]);
    c.eq("it owes only repoB: the primary is untouched", [(await status("repoB")).gateOwed, (await status()).gateOwed], [true, false]);
    c.eq("gate-next with no repoKey owes the primary", (await c.api.post(`/api/projects/${p.id}/merge-gate/gate-next`, {})).json.repoKey, "primary");
    c.eq("so now both repos are owed", [(await status("repoB")).gateOwed, (await status()).gateOwed], [true, true]);

    c.status("a PATCH that leaves the cadence unchanged", await cfg({ config: { orchestration: { mergeGate: "off", mergeGateInterval: 3 } } }), 200);
    c.eq("clears nothing on either repo", [(await status("repoB")).gateOwed, (await status()).gateOwed], [true, true]);
    c.status("a human PATCH that changes the interval 3 to 9", await cfg({ config: { orchestration: { mergeGateInterval: 9 } } }), 200);
    const a = await status();
    const b = await status("repoB");
    c.eq("clears the owed flag on every repo", [a.gateOwed, b.gateOwed], [false, false]);
    c.eq("and files a cleared, cadence-changed ring row on each", [last(a)?.result, last(a)?.reason, last(b)?.result, last(b)?.reason], ["cleared", "cadence-changed", "cleared", "cadence-changed"]);
    c.eq("it names the repo's own interval and does not move the ungated counters", [a.interval, b.interval, a.ungatedSinceLastPass, b.ungatedSinceLastPass], [9, 9, 0, 0]);
  }),

  own("rest-remote-head-is-admitted-for-two-reads-only", "through the proxy listener a HEAD of the raw vault file and of a question attachment reaches its Tier-1 read (with the real Content-Length), no other HEAD does, and neither route is opened to another method", ["HEAD /api/projects/:id/vault/raw", "HEAD /api/questions/:id/attachments/:attachmentId", "remote tier wall"], async (c) => {
    const vault = c.makeRepo();
    const p = await c.project(c.uniq("hv"), { repoPath: c.makeRepo(), vaultPath: vault });
    const size = 4242;
    c.status("write a vault file of a known size", await c.api.post(`/api/projects/${p.id}/vault/file`, { path: "blob.txt", content: "x".repeat(size) }), 200);
    const r = await startRemote(c, { rateLimit: BIG });
    const raw = `/api/projects/${p.id}/vault/raw?path=blob.txt`;

    const none = await r.req(raw, { method: "HEAD", token: null });
    c.eq("a HEAD of the raw vault file with no token is 401", none.status, 401);
    const good = await r.req(raw, { method: "HEAD" });
    c.eq("with the token it is 200 and names the file's real size", [good.status, good.headers["content-length"]], [200, String(size)]);
    const get = await r.req(raw, {});
    c.eq("(control) the GET it mirrors answers the same size", [get.status, get.headers["content-length"], get.text.length], [200, String(size), size]);
    c.eq("a HEAD of another Tier-1 read is refused even with a valid token (HEAD is not blanket-promoted)", [(await r.req("/api/projects", { method: "HEAD" })).status, (await r.req("/api/skills", { method: "HEAD" })).status, (await r.req(`/api/projects/${p.id}/vault/file?path=blob.txt`, { method: "HEAD" })).status], [403, 403, 403]);
    c.eq("(control) the loopback surface answers that HEAD, so the refusal above is a refusal and not a missing route", (await fetch(`${c.daemon.base}/api/projects`, { method: "HEAD" })).status, 200);
    const widened = [];
    for (const m of ["DELETE", "PUT", "PATCH", "POST"]) widened.push((await r.req(raw, { method: m, body: bodyFor(m) })).status);
    c.eq("no other method reaches the raw vault path", widened, [403, 403, 403, 403]);

    const att = "/api/questions/some-question/attachments/some-attachment";
    c.eq("a HEAD of a question attachment with no token is 401", (await r.req(att, { method: "HEAD", token: null })).status, 401);
    const attHead = await r.req(att, { method: "HEAD" });
    c.check("and with the token it reaches the read (the handler's own refusal, not the wall's 403 or 401)", attHead.status !== 403 && attHead.status !== 401, String(attHead.status));
    c.eq("a HEAD of another question route stays refused", [(await r.req("/api/questions", { method: "HEAD" })).status, (await r.req("/api/questions/some-question", { method: "HEAD" })).status], [403, 403]);
    c.eq("no write method reaches the attachment path", [(await r.req(att, { method: "DELETE" })).status, (await r.req(att, { method: "PUT", body: {} })).status], [403, 403]);
  }),
];
