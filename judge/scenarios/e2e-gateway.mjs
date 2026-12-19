// Remote-origin gateway behaviour the web e2e suite leans on, driven through a trusted-proxy listener on the scenario's own daemon.
import { own } from "../lib/runner.mjs";
import { Feed } from "../lib/feed.mjs";
import { waitFor, wsProtocols } from "../lib/client.mjs";
import { startRemote } from "../lib/remote.mjs";

const TOKEN_REQUIRED = { error: "unauthorized", code: "gateway-token-required", hint: "This remote request needs a gateway token: send it as `Authorization: Bearer <token>`." };

export default [
  own("e2e-gateway-token-gate-and-tiers", "a remote request needs a valid gateway token (absent and wrong look identical), Tier-0 routes stay refused to a token holder, and the host must be the trusted one", ["trusted-proxy listener", "gateway token auth", "WS /ws/fleet"], async (c) => {
    const p = await c.project();
    const r = await startRemote(c);
    const shell = await r.req("/", { token: null });
    c.status("the static shell loads without a token", shell, 200);
    c.check("and is HTML", /text\/html/.test(shell.headers["content-type"] ?? ""), shell.headers["content-type"]);
    const none = await r.req("/api/version", { token: null });
    const wrong = await r.req("/api/version", { token: "lgw_nope.nope" });
    c.status("no token", none, 401);
    c.eq("the 401 body names the code and says how to send a token", none.json, TOKEN_REQUIRED);
    c.status("a wrong token", wrong, 401);
    c.eq("a wrong token gets the byte-identical body (no oracle)", wrong.text, none.text);
    const ok = await r.req("/api/version");
    c.eq("the valid token is accepted on a Tier-1 read", [ok.status, ok.json?.version], [200, (await c.api.get("/api/version")).json.version]);
    const proj = await r.req("/api/projects");
    c.check("a Tier-1 read lists the project the loopback surface created", proj.status === 200 && proj.json.some((x) => x.id === p.id), proj.text.slice(0, 200));
    const query = await r.req(`/api/version?token=${r.secret}`, { token: null });
    c.status("a ?token= query is NOT accepted on a plain HTTP route", query, 401);
    for (const [label, path, method] of [["platform config read", "/api/platform/config", "GET"], ["gateway token mint", "/api/gateway-tokens", "POST"], ["project create", "/api/projects", "POST"], ["task write", "/api/tasks/x", "POST"]]) {
      const res = await r.req(path, { method, body: method === "POST" ? {} : undefined });
      c.eq(`Tier-0 ${label} is refused even with a valid token`, [res.status, res.json], [403, { error: "forbidden" }]);
    }
    c.eq("minting did not happen: still exactly one token", (await c.api.get("/api/gateway-tokens")).json.length, 1);
    const badHost = await r.req("/api/version", { headers: { host: "evil.example" } });
    c.eq("an untrusted Host header is refused 403 with the host-header body even with a valid token", [badHost.status, badHost.json], [403, { error: "host header not allowed" }]);
    const loopHost = await r.req("/api/version", { headers: { host: `127.0.0.1:${r.port}` } });
    c.eq("a loopback Host on the proxy listener is refused too", [loopHost.status, loopHost.json?.error], [403, "host header not allowed"]);
    c.eq("the loopback listener still needs no gateway token", (await c.api.get("/api/version")).status, 200);

    const good = await r.ws("/ws/fleet").open();
    c.eq("a fleet socket with the token in the subprotocol opens and the daemon echoes only the marker", good.negotiated, "loom.v1");
    c.eq("and says hello", await good.next((x) => x?.t === "hello"), { t: "hello", v: 1 });
    const viaQuery = await r.ws("/ws/fleet", { token: null, query: `?token=${r.secret}` }).open().catch((e) => e);
    c.check("the documented ?token= fallback works for a WS upgrade", viaQuery.opened === true, String(viaQuery.message ?? viaQuery));
    viaQuery.close?.();
    good.close();
    const refused = r.ws("/ws/fleet", { token: "lgw_nope.nope" });
    await refused.open().then(() => c.check("a wrong token must not upgrade", false, "upgraded"), () => {});
    c.eq("a wrong token on /ws/fleet is a 401 with the same body", [refused.refused?.status, refused.refused?.json], [401, TOKEN_REQUIRED]);
    const absent = r.ws("/ws/fleet", { token: null });
    await absent.open().then(() => c.check("a socket with no token must not upgrade", false, "upgraded"), () => {});
    c.eq("no token: the upgrade is refused 401 with the token-required body", [absent.refused?.status, absent.refused?.json], [401, TOKEN_REQUIRED]);
    const companion = r.ws(`/ws/companion/${c.uniq("nosuch")}`, { token: null });
    await companion.open().then(() => c.check("companion without a token must not upgrade", false, "upgraded"), () => {});
    c.eq("/ws/companion without a gateway token is refused 401 with the token-required body", [companion.refused?.status, companion.refused?.json], [401, TOKEN_REQUIRED]);
  }),

  own("e2e-gateway-token-lifecycle-closes-sockets", "revoke, pause, rotate and delete each close a token's live sockets with 1008 and a named reason; a name edit closes nothing; the dead credential is refused afterwards", ["gateway token auth", "POST /api/gateway-tokens/:id", "POST /api/gateway-tokens/:id/rotate", "DELETE /api/gateway-tokens/:id"], async (c) => {
    const p = await c.project();
    const r = await startRemote(c);
    const s = await c.session((await c.agent(p.id)).id);
    const comp = (await c.api.post("/api/companion/provision", { name: c.uniq("comp") })).json.sessionId;
    const mint = async (name) => { const m = await c.api.post("/api/gateway-tokens", { name }); return { id: m.json.token.id, secret: m.json.plaintext }; };
    const sockets = async (secret) => {
      const fleet = await r.ws("/ws/fleet", { token: secret }).open();
      await fleet.next((x) => x?.t === "hello");
      const term = await r.ws(`/ws/term/${s.id}`, { token: secret }).open();
      await term.next((x) => x?.type === "readOnly");
      const companion = await r.ws(`/ws/companion/${comp}`, { token: secret }).open();
      return [fleet, term, companion];
    };

    const cases = [
      ["revoked", (t) => c.api.post(`/api/gateway-tokens/${t.id}`, { status: "revoked" })],
      ["paused", (t) => c.api.post(`/api/gateway-tokens/${t.id}`, { status: "paused" })],
      ["rotated", async (t) => { const res = await c.api.post(`/api/gateway-tokens/${t.id}/rotate`, {}); t.next = res.json.plaintext; return res; }],
      ["deleted", (t) => c.api.del(`/api/gateway-tokens/${t.id}`)],
    ];
    const bystander = await mint("judge-bystander");
    const [bystanderFleet] = await sockets(bystander.secret);
    for (const [change, act] of cases) {
      const t = await mint(`judge-${change}`);
      const socks = await sockets(t.secret);
      c.eq(`${change}: the token works before the change`, (await r.req("/api/version", { token: t.secret })).status, 200);
      const res = await act(t);
      c.check(`${change}: the change is accepted`, res.status === 200, `${res.status} ${res.text}`);
      for (const [i, sock] of socks.entries()) await sock.expectClosed(c, `${change}: ${["/ws/fleet", "/ws/term", "/ws/companion"][i]} is closed 1008 with the named reason`, { code: 1008, reason: `gateway token ${change}` });
      const after = await r.req("/api/version", { token: t.secret });
      c.eq(`${change}: the old secret is refused with the 401 body`, [after.status, after.json], [401, TOKEN_REQUIRED]);
      const reopen = r.ws("/ws/fleet", { token: t.secret });
      await reopen.open().then(() => c.check(`${change}: a new socket on the old secret must not open`, false, "upgraded"), () => {});
      c.eq(`${change}: a new socket on the old secret is refused 401`, reopen.refused?.status, 401);
      const companion = r.ws(`/ws/companion/${s.id}`, { token: t.secret });
      await companion.open().then(() => c.check(`${change}: a companion socket on the old secret must not open`, false, "upgraded"), () => {});
      c.eq(`${change}: a companion upgrade on the old secret is refused 401`, companion.refused?.status, 401);
      if (change === "rotated") c.eq("rotated: the NEW secret authenticates", (await r.req("/api/version", { token: t.next })).status, 200);
      if (change === "paused") {
        c.status("paused: re-activating", await c.api.post(`/api/gateway-tokens/${t.id}`, { status: "active" }), 200);
        c.eq("paused: the same secret works again after re-activation", (await r.req("/api/version", { token: t.secret })).status, 200);
      }
    }

    c.eq("a different token's socket stayed open through the revoke, pause, rotate and delete of the others", bystanderFleet.closed, null);
    const keep = await mint("judge-rename");
    const [kf, , kc] = await sockets(keep.secret);
    c.status("a name-only edit", await c.api.post(`/api/gateway-tokens/${keep.id}`, { name: "renamed" }), 200);
    c.eq("it reads back renamed", (await c.api.get("/api/gateway-tokens")).json.find((x) => x.id === keep.id).name, "renamed");
    c.eq("a round trip through the same listener still works on the secret", (await r.req("/api/version", { token: keep.secret })).status, 200);
    c.eq("the name edit closed nothing, the companion socket included", [kf.closed, kc.closed], [null, null]);
    c.status("activating an active token", await c.api.post(`/api/gateway-tokens/${keep.id}`, { status: "active" }), 200);
    c.eq("a second round trip, then: activating closed nothing either", [(await r.req("/api/version", { token: keep.secret })).status, kf.closed], [200, null]);
    c.status("an unknown status is refused", await c.api.post(`/api/gateway-tokens/${keep.id}`, { status: "frozen" }), 400);
    c.status("an unknown token is a 404", await c.api.post("/api/gateway-tokens/nope", { status: "revoked" }), 404);
    c.status("revoke ends the control socket the same way", await c.api.post(`/api/gateway-tokens/${keep.id}`, { status: "revoked" }), 200);
    await kf.expectClosed(c, "and it closes with 1008 revoked", { code: 1008, reason: "gateway token revoked" });
    const listed = (await c.api.get("/api/gateway-tokens")).json;
    c.check("the token list is public metadata only: no secret or hash", listed.every((x) => !("plaintext" in x) && !("hash" in x) && !("secret" in x)), JSON.stringify(listed[0]));
  }),

  own("e2e-gateway-remote-terminal-is-view-only", "a remote /ws/term viewer is told readOnly first, its stdin never reaches the engine while a loopback viewer's does, and host shells are refused outright", ["WS /ws/term/:sessionId", "gateway token auth"], async (c) => {
    const p = await c.project();
    const r = await startRemote(c);
    const s = await c.session((await c.agent(p.id)).id);
    const shell = await c.api.post("/api/terminals", { projectId: p.id, label: "judge shell" });
    c.status("spawn a loopback shell", shell, 201);
    c.onDone(async () => { await c.api.del(`/api/terminals/${shell.json.id}`); });

    const remote = await r.ws(`/ws/term/${s.id}`).open();
    const ro = await remote.next((x) => x?.type !== undefined, { what: "first control frame" });
    c.eq("the first frame a remote viewer gets is readOnly/remote", ro, { type: "readOnly", reason: "remote" });
    await remote.next((x) => x?.type === "geometry", { what: "geometry still sent to a remote viewer" });
    await waitFor(() => remote.frames.some((x) => typeof x?.binary === "string" && /Judge fake Claude Code/.test(x.binary)), { what: "banner on the remote socket" });
    c.check("the engine output (with its own pid line) replays to the remote viewer", remote.frames.some((x) => typeof x?.binary === "string" && x.binary.includes(`judge-pid ${s.boot().pid}`)), "no banner frame");

    const lp = await new Feed(`${c.daemon.wsBase}/ws/term/${s.id}`, wsProtocols(c.daemon.token)).open();
    c.onDone(() => lp.close());
    await lp.next((x) => x?.type === "geometry");
    c.check("a loopback viewer gets no readOnly frame", !lp.frames.some((x) => x?.type === "readOnly"), JSON.stringify(lp.frames.filter((x) => x?.type)));
    lp.send({ type: "stdin", data: "loopback-typed-line\r" });
    await waitFor(() => c.promptsOf(s.id).some((t) => t.includes("loopback-typed-line")), { what: "the loopback viewer's stdin reaching the engine (positive control)" });
    c.check("positive control: loopback stdin reached the engine", c.promptsOf(s.id).some((t) => t.includes("loopback-typed-line")), JSON.stringify(c.promptsOf(s.id)));

    remote.send({ type: "stdin", data: "remote-typed-line\r" });
    remote.send({ type: "resize", cols: 33, rows: 11 });
    const marker = c.uniq("after-remote");
    c.status("a loopback marker through the composer route after the remote frames", await c.api.post(`/api/sessions/${s.id}/input`, { text: marker }), 200);
    await waitFor(() => c.promptsOf(s.id).some((t) => t.includes(marker)), { what: "the marker reaching the engine, ordered after the remote frames" });
    c.check("the remote viewer's stdin never reached the engine", !c.promptsOf(s.id).some((t) => t.includes("remote-typed-line")), JSON.stringify(c.promptsOf(s.id)));
    const late = await new Feed(`${c.daemon.wsBase}/ws/term/${s.id}`, wsProtocols(c.daemon.token)).open();
    c.onDone(() => late.close());
    const geoNow = await late.expect(c, "a viewer attached after the remote resize reads the pinned grid", (x) => x?.type === "geometry");
    c.eq("the remote viewer's resize did not change the pinned grid", [geoNow.cols, geoNow.rows], [80, 24]);

    const sh = await r.ws(`/ws/term/${shell.json.id}`).open();
    await sh.expectClosed(c, "a host shell is refused to a remote viewer with the named 1008 reason", { code: 1008, reason: "host shell terminals are loopback-only" });
    remote.close();
  }),

  own("e2e-gateway-per-token-rate-limit", "a remote token past its per-minute cap gets 429 with a Retry-After in 1..60s while other tokens and the loopback surface are untouched", ["gateway rate limit"], async (c) => {
    const CAP = 5;
    const r = await startRemote(c, { rateLimit: { perIpPerMin: 1000, perTokenPerMin: CAP, authFailLockout: { maxAttempts: 5, windowMs: 600000, lockoutMs: 900000 } } });
    const other = (await c.api.post("/api/gateway-tokens", { name: "other" })).json.plaintext;
    const burst = [];
    for (let i = 0; i < CAP + 3; i++) burst.push((await r.req("/api/version")).status);
    c.eq("exactly CAP requests succeed, the rest are 429", burst, [...Array(CAP).fill(200), ...Array(3).fill(429)]);
    const limited = await r.req("/api/version");
    c.eq("the refusal body", limited.json, { error: "rate limit exceeded" });
    const retry = Number(limited.headers["retry-after"]);
    c.check("Retry-After is a whole number of seconds in 1..60", Number.isInteger(retry) && retry >= 1 && retry <= 60, String(limited.headers["retry-after"]));
    c.eq("another token has its own bucket", (await r.req("/api/version", { token: other })).status, 200);
    c.eq("the loopback surface is not rate limited by remote traffic", (await c.api.get("/api/version")).status, 200);
    const upgrade = r.ws("/ws/fleet");
    await upgrade.open().then(() => c.check("a WS upgrade on the exhausted token must not open", false, "upgraded"), () => {});
    c.eq("a WS upgrade on the exhausted token is refused 429 too", upgrade.refused?.status, 429);
    await waitFor(async () => (await r.req("/api/version")).status === 200, { timeoutMs: 75000, intervalMs: 3000, what: "the bucket recovering once the 60s window slides" });
    c.eq("the token recovers after the window", (await r.req("/api/version")).status, 200);
  }),
];
